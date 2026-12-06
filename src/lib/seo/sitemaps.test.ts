import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// src/lib/seo/sitemaps.ts — pure helpers, months/parsing helpers, and the
// cached DB builders behind /sitemap.xml + /sitemaps/[file]. next/cache is
// mocked (no real cache runtime in vitest); Supabase is mocked via the
// shared chainable fake, same pattern as tests/api/sitemap.test.ts.
// ---------------------------------------------------------------------------

vi.mock("next/cache", () => ({
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
}));

const fixture = vi.hoisted(() => ({
  clusters: [] as Array<Record<string, unknown>>,
  sources: [] as Array<Record<string, unknown>>,
  clustersError: null as { message: string } | null,
  sourcesError: null as { message: string } | null,
  lastClustersState: null as unknown,
  lastSourcesState: null as unknown,
  rangeCalls: [] as Array<{ from: number; to: number }>,
  // cached-failure-sweep: the first N reads of each table fail (a blip the
  // live retry can heal), a page-2 failure (no partial month), and a count of
  // supabase-js client builds (1 = no retry, 2 = attempt + one live retry).
  sourcesBlips: 0,
  clustersBlips: 0,
  clustersFailFromPage: null as number | null,
  clientBuilds: 0,
  // h118-english-1: the news sitemap's language-isolation read
  // (cluster_articles -> articles -> sources). It records every read it gets.
  members: [] as Array<Record<string, unknown>>,
  membersError: null as { message: string } | null,
  memberStates: [] as unknown[],
}));

const supabaseFake = await vi.hoisted(async () => {
  const helper = await import("../../../tests/_helpers/supabase-fake");
  return helper.createSupabaseFake({
    tables: {
      clusters: (state) => {
        fixture.lastClustersState = state;
        if (fixture.clustersBlips > 0) {
          fixture.clustersBlips -= 1;
          return { data: null, error: { message: "blip" } };
        }
        if (fixture.clustersError) {
          return { data: null, error: fixture.clustersError };
        }
        if (
          fixture.clustersFailFromPage !== null &&
          state.range &&
          state.range.from >= fixture.clustersFailFromPage * 1000
        ) {
          return { data: null, error: { message: "page boom" } };
        }
        if (state.range) {
          fixture.rangeCalls.push({ from: state.range.from, to: state.range.to });
          const page = fixture.clusters.slice(state.range.from, state.range.to + 1);
          return { data: page, error: null };
        }
        return { data: fixture.clusters, error: null };
      },
      cluster_articles: (state) => {
        fixture.memberStates.push(state);
        if (fixture.membersError) {
          return { data: null, error: fixture.membersError };
        }
        return { data: fixture.members, error: null };
      },
      sources: (state) => {
        fixture.lastSourcesState = state;
        if (fixture.sourcesBlips > 0) {
          fixture.sourcesBlips -= 1;
          return { data: null, error: { message: "blip" } };
        }
        if (fixture.sourcesError) {
          return { data: null, error: fixture.sourcesError };
        }
        return { data: fixture.sources, error: null };
      },
    },
  });
});

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => {
    fixture.clientBuilds += 1;
    return supabaseFake.client;
  },
}));

// h114-consumers-1: static.xml lists a /konu hub only when its page 1 is
// indexable, from getTopicCounts (the cached 7-day counts the /konu index
// renders). Only that getter is stubbed; TOPIC_SLUGS and the rest stay real.
vi.mock("@/lib/clusters/topic-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/clusters/topic-query")>();
  return { ...actual, getTopicCounts: vi.fn() };
});

import {
  escapeXml,
  monthsBetween,
  parseSitemapFile,
  renderUrlset,
  renderNewsUrlset,
  renderSitemapIndex,
  getSitemapIndexXml,
  getCurrentSitemapMonth,
  utcMonthKey,
  getStaticSitemapXml,
  getSourcesSitemapXml,
  getNewsSitemapXml,
  getClustersMonthXml,
  sourcesSitemapEntries,
  sitemapArchiveWeeks,
  SITEMAP_ARCHIVE_WEEKS,
  SITEMAP_FIRST_MONTH,
  SITEMAP_INDEX_WINDOW_DAYS,
  sitemapIndexFirstMonth,
  NEWS_LIMIT,
} from "./sitemaps";
import { cacheLife } from "next/cache";
import { getTopicCounts, TOPIC_SLUGS, type TopicSlug } from "@/lib/clusters/topic-query";
import { getRecentWeekKeys, weekRange } from "@/lib/weekly/week-archive";
import { escapeXml as rssBuilderEscapeXml } from "@/lib/feeds/rss-builder";
import type { BuilderState } from "../../../tests/_helpers/supabase-fake";

const ORIGINAL_ENV = { ...process.env };

/** Seven-day cluster count per hub, as getTopicCounts returns it. */
function topicCounts(overrides: Partial<Record<TopicSlug, number>> = {}): Record<TopicSlug, number> {
  return { dunya: 120, ekonomi: 80, spor: 30, yasam: 30, teknoloji: 30, genel: 40, ...overrides };
}

beforeEach(() => {
  // Default: every hub is full enough to be indexable, so a test that does not
  // care about the /konu hubs sees today's six.
  vi.mocked(getTopicCounts).mockReset();
  vi.mocked(getTopicCounts).mockResolvedValue(topicCounts());
  fixture.clusters = [];
  fixture.sources = [];
  fixture.clustersError = null;
  fixture.sourcesError = null;
  fixture.lastClustersState = null;
  fixture.lastSourcesState = null;
  fixture.rangeCalls = [];
  fixture.sourcesBlips = 0;
  fixture.clustersBlips = 0;
  fixture.clustersFailFromPage = null;
  fixture.clientBuilds = 0;
  fixture.members = [];
  fixture.membersError = null;
  fixture.memberStates = [];
  vi.mocked(cacheLife).mockClear();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
});

afterEach(() => {
  for (const k of ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]) {
    if (k in ORIGINAL_ENV) process.env[k] = ORIGINAL_ENV[k] as string;
    else delete process.env[k];
  }
});

describe("escapeXml", () => {
  it("escapes the five XML-significant characters", () => {
    expect(escapeXml(`a & b < c > d ' e " f`)).toBe(
      "a &amp; b &lt; c &gt; d &apos; e &quot; f",
    );
  });

  it("strips XML-illegal control characters", () => {
    const withControls =
      "abc" +
      String.fromCharCode(0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x1f) +
      "def";
    expect(escapeXml(withControls)).toBe("abcdef");
  });

  it("keeps tab, newline and carriage return (legal XML whitespace)", () => {
    expect(escapeXml("a\tb\nc\rd")).toBe("a\tb\nc\rd");
  });

  it("strips the BMP non-characters U+FFFE and U+FFFF", () => {
    expect(escapeXml("x￾y￿z")).toBe("xyz");
  });

  it("strips lone surrogates but keeps a valid pair (emoji)", () => {
    expect(escapeXml("a\uD800b")).toBe("ab"); // lone high
    expect(escapeXml("a\uDC00b")).toBe("ab"); // lone low
    expect(escapeXml("a😀b")).toBe("a😀b");
  });

  it("is the shared RSS-builder escaper, not a second copy", () => {
    expect(escapeXml).toBe(rssBuilderEscapeXml);
  });
});

describe("monthsBetween", () => {
  it("lists months inclusively", () => {
    expect(monthsBetween("2026-04", "2026-07")).toEqual([
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
  });

  it("crosses a year boundary", () => {
    expect(monthsBetween("2026-11", "2027-02")).toEqual([
      "2026-11",
      "2026-12",
      "2027-01",
      "2027-02",
    ]);
  });

  it("returns a single-element list when first equals last", () => {
    expect(monthsBetween("2026-04", "2026-04")).toEqual(["2026-04"]);
  });
});

describe("parseSitemapFile", () => {
  it("accepts the three fixed files", () => {
    expect(parseSitemapFile("static.xml")).toBe("static");
    expect(parseSitemapFile("sources.xml")).toBe("sources");
    expect(parseSitemapFile("news.xml")).toBe("news");
  });

  it("accepts hubs.xml, the sitemap of indexable /gundem/<key> hubs", () => {
    expect(parseSitemapFile("hubs.xml")).toBe("hubs");
  });

  it("accepts a valid month file at or after SITEMAP_FIRST_MONTH", () => {
    expect(parseSitemapFile("clusters-2026-09.xml")).toEqual({ month: "2026-09" });
    expect(parseSitemapFile(`clusters-${SITEMAP_FIRST_MONTH}.xml`)).toEqual({
      month: SITEMAP_FIRST_MONTH,
    });
  });

  it("rejects an invalid month number", () => {
    expect(parseSitemapFile("clusters-2026-13.xml")).toBeNull();
    expect(parseSitemapFile("clusters-2026-00.xml")).toBeNull();
  });

  it("rejects a month before SITEMAP_FIRST_MONTH", () => {
    expect(parseSitemapFile("clusters-2025-12.xml")).toBeNull();
  });

  it("rejects a path-traversal attempt", () => {
    expect(parseSitemapFile("../x")).toBeNull();
    expect(parseSitemapFile("../../etc/passwd")).toBeNull();
  });

  it("rejects a near-miss extension", () => {
    expect(parseSitemapFile("news.xml.gz")).toBeNull();
    expect(parseSitemapFile("newsxml")).toBeNull();
    expect(parseSitemapFile("hubs.xml.gz")).toBeNull();
    expect(parseSitemapFile("hubsxml")).toBeNull();
  });

  it("does not upper-bound a future month within the year cap", () => {
    expect(parseSitemapFile("clusters-2099-01.xml")).toEqual({ month: "2099-01" });
  });

  it("caps the year at 2100 so an absurd year is a 404, not a 503 from a pointless DB read", () => {
    expect(parseSitemapFile("clusters-2100-12.xml")).toEqual({ month: "2100-12" });
    expect(parseSitemapFile("clusters-2100-01.xml")).toEqual({ month: "2100-01" });
    expect(parseSitemapFile("clusters-2101-01.xml")).toBeNull();
    expect(parseSitemapFile("clusters-9999-12.xml")).toBeNull();
    // The regex admits exactly four year digits, so five is not a month file.
    expect(parseSitemapFile("clusters-10000-01.xml")).toBeNull();
  });
});

describe("renderUrlset", () => {
  it("renders loc/lastmod/changefreq/priority for each entry", () => {
    const xml = renderUrlset([
      { loc: "https://tayf.test/a", lastmod: "2026-04-18T11:00:00.000Z", changefreq: "hourly", priority: 0.8 },
    ]);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain("<urlset");
    expect(xml).toContain("<loc>https://tayf.test/a</loc>");
    expect(xml).toContain("<lastmod>2026-04-18T11:00:00.000Z</lastmod>");
    expect(xml).toContain("<changefreq>hourly</changefreq>");
    expect(xml).toContain("<priority>0.8</priority>");
  });

  it("omits optional fields when absent", () => {
    const xml = renderUrlset([{ loc: "https://tayf.test/b" }]);
    expect(xml).toContain("<loc>https://tayf.test/b</loc>");
    expect(xml).not.toContain("<lastmod>");
    expect(xml).not.toContain("<changefreq>");
    expect(xml).not.toContain("<priority>");
  });

  it("escapes a title-adjacent loc", () => {
    const xml = renderUrlset([{ loc: "https://tayf.test/a&b" }]);
    expect(xml).toContain("<loc>https://tayf.test/a&amp;b</loc>");
  });
});

describe("renderNewsUrlset", () => {
  it("declares the news namespace and escapes the title", () => {
    const xml = renderNewsUrlset([
      { loc: "https://tayf.test/cluster/1", title: "A & B", publishedAt: "2026-09-27T10:00:00.000Z" },
    ]);
    expect(xml).toContain('xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"');
    expect(xml).toContain("<news:name>Tayf</news:name>");
    expect(xml).toContain("<news:language>tr</news:language>");
    expect(xml).toContain("<news:publication_date>2026-09-27T10:00:00.000Z</news:publication_date>");
    expect(xml).toContain("<news:title>A &amp; B</news:title>");
  });
});

describe("renderSitemapIndex", () => {
  it("lists every loc as a <sitemap> entry", () => {
    const xml = renderSitemapIndex(["https://tayf.test/a.xml", "https://tayf.test/b.xml"]);
    expect(xml).toContain("<sitemapindex");
    expect(xml).toContain("<sitemap><loc>https://tayf.test/a.xml</loc></sitemap>");
    expect(xml).toContain("<sitemap><loc>https://tayf.test/b.xml</loc></sitemap>");
  });
});

describe("utcMonthKey", () => {
  it("formats an instant as its UTC YYYY-MM", () => {
    expect(utcMonthKey(Date.parse("2026-09-28T12:00:00.000Z"))).toBe("2026-09");
  });

  it("stays in December on the last UTC minute of the year", () => {
    expect(utcMonthKey(Date.parse("2026-12-31T23:59:00.000Z"))).toBe("2026-12");
  });

  it("stays in November on the last UTC minute of the month", () => {
    expect(utcMonthKey(Date.parse("2026-11-30T23:59:00.000Z"))).toBe("2026-11");
  });

  it("rolls over exactly at the UTC month boundary (not Istanbul's)", () => {
    // 21:00Z on the 31st is already the 1st in Europe/Istanbul (UTC+3);
    // the sitemap months are UTC, so it must still be the old month.
    expect(utcMonthKey(Date.parse("2026-10-31T21:00:00.000Z"))).toBe("2026-10");
    expect(utcMonthKey(Date.parse("2026-11-01T00:00:00.000Z"))).toBe("2026-11");
  });

  it("zero-pads single-digit months", () => {
    expect(utcMonthKey(Date.parse("2027-01-05T00:00:00.000Z"))).toBe("2027-01");
  });
});

describe("getCurrentSitemapMonth", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the current UTC month key and caches for an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-03T00:30:00.000Z"));
    vi.mocked(cacheLife).mockClear();

    await expect(getCurrentSitemapMonth()).resolves.toBe("2026-11");

    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith({ revalidate: 3600 });
  });
});

describe("sitemapIndexFirstMonth", () => {
  const at = (iso: string) => sitemapIndexFirstMonth(Date.parse(iso));

  it("floors at SITEMAP_FIRST_MONTH while the window reaches past it", () => {
    expect(at("2026-05-10T00:00:00.000Z")).toBe(SITEMAP_FIRST_MONTH);
  });

  it("walks back SITEMAP_INDEX_WINDOW_DAYS and keeps that whole month", () => {
    // 2026-12-06 minus 60 days is 2026-10-07, so October is still advertised
    // even though only its last 25 days fall inside the window.
    expect(at("2026-12-06T00:00:00.000Z")).toBe("2026-10");
  });

  it("drops a month the day the window clears its last day", () => {
    // 2026-12-31 minus 60 days is 2026-11-01: October is out, November is the
    // oldest month still touched.
    expect(at("2026-12-30T00:00:00.000Z")).toBe("2026-10");
    expect(at("2026-12-31T00:00:00.000Z")).toBe("2026-11");
  });

  it("crosses a year boundary", () => {
    expect(at("2027-02-15T00:00:00.000Z")).toBe("2026-12");
  });

  it("never advertises less than the window itself", () => {
    // The floor is a whole month, so coverage is the window rounded UP.
    const nowMs = Date.parse("2027-06-17T00:00:00.000Z");
    const first = sitemapIndexFirstMonth(nowMs);
    const firstDayOfFirstMonth = Date.parse(`${first}-01T00:00:00.000Z`);
    expect(nowMs - firstDayOfFirstMonth).toBeGreaterThanOrEqual(
      SITEMAP_INDEX_WINDOW_DAYS * 86_400_000,
    );
  });
});

describe("getSitemapIndexXml", () => {
  it("lists the 4 fixed files plus only the months inside the window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-28T12:00:00.000Z"));
    try {
      return getSitemapIndexXml("https://tayf.test").then((xml) => {
        expect(xml).toContain("https://tayf.test/sitemaps/static.xml");
        expect(xml).toContain("https://tayf.test/sitemaps/sources.xml");
        expect(xml).toContain("https://tayf.test/sitemaps/news.xml");
        expect(xml).toContain("https://tayf.test/sitemaps/hubs.xml");
        // 2026-09-28 minus 60 days is 2026-07-30.
        for (const m of ["2026-07", "2026-08", "2026-09"]) {
          expect(xml).toContain(`https://tayf.test/sitemaps/clusters-${m}.xml`);
        }
        // Advertised before cost-3, out of the window now. The files
        // themselves still serve: parseSitemapFile is unchanged.
        for (const m of ["2026-04", "2026-05", "2026-06"]) {
          expect(xml).not.toContain(`clusters-${m}.xml`);
        }
        expect(xml).not.toContain("clusters-2026-10.xml");
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps serving a month it no longer advertises", () => {
    // The de-indexing risk of cost-3 is the index losing a month AND the file
    // 404ing. Only the first is intended.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-28T12:00:00.000Z"));
    try {
      return getSitemapIndexXml("https://tayf.test").then((xml) => {
        expect(xml).not.toContain("clusters-2026-04.xml");
        expect(parseSitemapFile("clusters-2026-04.xml")).toEqual({ month: "2026-04" });
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds the new month as soon as the UTC month rolls over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-31T23:59:00.000Z"));
      const before = await getSitemapIndexXml("https://tayf.test");
      expect(before).toContain("clusters-2026-10.xml");
      expect(before).not.toContain("clusters-2026-11.xml");

      vi.setSystemTime(new Date("2026-11-01T00:00:00.000Z"));
      const after = await getSitemapIndexXml("https://tayf.test");
      expect(after).toContain("clusters-2026-11.xml");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("getStaticSitemapXml", () => {
  /** Every /konu and /konu/<slug> <loc> in `xml`, in document order. */
  const konuLocs = (xml: string): string[] =>
    [...xml.matchAll(/<loc>(https:\/\/tayf\.test\/konu(?:\/[^<]*)?)<\/loc>/g)].map((m) => m[1]!);

  describe("h114-consumers-1: a /konu hub is listed only when its page 1 is indexable", () => {
    it("lists /konu and the full hubs, and none of the thin ones or /konu/politika", async () => {
      vi.mocked(getTopicCounts).mockResolvedValue(
        topicCounts({ dunya: 120, ekonomi: 80, spor: 6, yasam: 12, teknoloji: 4, genel: 40 }),
      );

      const xml = await getStaticSitemapXml("https://tayf.test");

      expect(xml).toContain("<loc>https://tayf.test/konu</loc>");
      expect(xml).toContain("<loc>https://tayf.test/konu/dunya</loc>");
      expect(xml).toContain("<loc>https://tayf.test/konu/ekonomi</loc>");
      expect(xml).toContain("<loc>https://tayf.test/konu/genel</loc>");
      expect(xml).not.toContain("/konu/spor");
      expect(xml).not.toContain("/konu/yasam");
      expect(xml).not.toContain("/konu/teknoloji");
      expect(xml).not.toContain("/konu/politika");
      expect(konuLocs(xml)).toEqual([
        "https://tayf.test/konu",
        "https://tayf.test/konu/dunya",
        "https://tayf.test/konu/ekonomi",
        "https://tayf.test/konu/genel",
      ]);
    });

    it("lists all six hubs and never /konu/politika when every hub is full (today's list)", async () => {
      const xml = await getStaticSitemapXml("https://tayf.test");

      expect(konuLocs(xml)).toEqual([
        "https://tayf.test/konu",
        ...TOPIC_SLUGS.map((slug) => `https://tayf.test/konu/${slug}`),
      ]);
      expect(xml).not.toContain("/konu/politika");
    });

    it("keeps a hub entry as it was: hourly, priority 0.6", async () => {
      const xml = await getStaticSitemapXml("https://tayf.test");
      const at = xml.indexOf("<loc>https://tayf.test/konu/dunya</loc>");
      expect(at).toBeGreaterThan(-1);
      const entry = xml.slice(at, xml.indexOf("</url>", at));
      expect(entry).toContain("<changefreq>hourly</changefreq>");
      expect(entry).toContain("<priority>0.6</priority>");
    });

    it("lists all six hubs when the counts could not be read (null): a read blip never drops URLs", async () => {
      vi.mocked(getTopicCounts).mockResolvedValue(null);

      const xml = await getStaticSitemapXml("https://tayf.test");

      expect(konuLocs(xml)).toEqual([
        "https://tayf.test/konu",
        ...TOPIC_SLUGS.map((slug) => `https://tayf.test/konu/${slug}`),
      ]);
      expect(xml).not.toContain("/konu/politika");
    });

    it("the boundary is 20 clusters: 19 is left out, 20 is listed", async () => {
      vi.mocked(getTopicCounts).mockResolvedValue(topicCounts({ spor: 19, yasam: 20 }));

      const xml = await getStaticSitemapXml("https://tayf.test");

      expect(xml).not.toContain("<loc>https://tayf.test/konu/spor</loc>");
      expect(xml).toContain("<loc>https://tayf.test/konu/yasam</loc>");
    });

    it("lists only the /konu index when every hub is thin (it is always listed)", async () => {
      vi.mocked(getTopicCounts).mockResolvedValue(
        topicCounts({ dunya: 0, ekonomi: 0, spor: 0, yasam: 0, teknoloji: 0, genel: 0 }),
      );

      const xml = await getStaticSitemapXml("https://tayf.test");

      expect(konuLocs(xml)).toEqual(["https://tayf.test/konu"]);
      // The rest of the file is untouched: the neighbours are still there.
      expect(xml).toContain("<loc>https://tayf.test/gundem</loc>");
    });

    it("a hub that fills up is listed again on the next build, a hub that thins out drops (no deploy, no stale list)", async () => {
      vi.mocked(getTopicCounts).mockResolvedValue(topicCounts({ spor: 6, genel: 40 }));
      const thin = await getStaticSitemapXml("https://tayf.test");
      expect(thin).not.toContain("/konu/spor");
      expect(thin).toContain("/konu/genel");

      vi.mocked(getTopicCounts).mockResolvedValue(topicCounts({ spor: 31, genel: 3 }));
      const refilled = await getStaticSitemapXml("https://tayf.test");
      expect(refilled).toContain("<loc>https://tayf.test/konu/spor</loc>");
      expect(refilled).not.toContain("/konu/genel");
    });

    it("reads the counts once per build, through getTopicCounts, and builds no Supabase client of its own", async () => {
      await getStaticSitemapXml("https://tayf.test");
      expect(getTopicCounts).toHaveBeenCalledTimes(1);
      expect(fixture.clientBuilds).toBe(0);
    });
  });

  it("lists the /gundem index right after /konu (daily, 0.5) but none of the /gundem/<key> hubs", async () => {
    const xml = await getStaticSitemapXml("https://tayf.test");
    expect(xml).toContain("<loc>https://tayf.test/gundem</loc>");
    const konu = xml.indexOf("<loc>https://tayf.test/konu</loc>");
    const gundem = xml.indexOf("<loc>https://tayf.test/gundem</loc>");
    expect(konu).toBeGreaterThan(-1);
    expect(gundem).toBeGreaterThan(konu);
    // the very next <url> after /konu is /gundem
    expect(xml.indexOf("<loc>", konu + 1)).toBe(gundem);
    const entry = xml.slice(gundem, xml.indexOf("</url>", gundem));
    expect(entry).toContain("<changefreq>daily</changefreq>");
    expect(entry).toContain("<priority>0.5</priority>");
    // Thin hubs are noindexed, so none of the 62 hubs is submitted.
    expect(xml).not.toContain("/gundem/");
    expect(xml.match(/<loc>[^<]*\/gundem[^<]*<\/loc>/g)).toHaveLength(1);
  });

  it("lists /durum (Sistem durumu) right after /kaynaklar/durum, hourly at priority 0.4", async () => {
    const xml = await getStaticSitemapXml("https://tayf.test");
    expect(xml).toContain("<loc>https://tayf.test/durum</loc>");
    const sourcesStatus = xml.indexOf("<loc>https://tayf.test/kaynaklar/durum</loc>");
    const status = xml.indexOf("<loc>https://tayf.test/durum</loc>");
    expect(sourcesStatus).toBeGreaterThan(-1);
    expect(status).toBeGreaterThan(sourcesStatus);
    // the very next <url> after /kaynaklar/durum is /durum
    expect(xml.indexOf("<loc>", sourcesStatus + 1)).toBe(status);
    const entry = xml.slice(status, xml.indexOf("</url>", status));
    expect(entry).toContain("<changefreq>hourly</changefreq>");
    expect(entry).toContain("<priority>0.4</priority>");
    // listed exactly once
    expect(xml.split("<loc>https://tayf.test/durum</loc>")).toHaveLength(2);
  });

  describe("seo-1: /gelistirici and the past weekly archive", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("lists /gelistirici exactly once, right after /metodoloji (monthly, 0.4)", async () => {
      const xml = await getStaticSitemapXml("https://tayf.test");
      expect(xml.split("<loc>https://tayf.test/gelistirici</loc>")).toHaveLength(2);
      const metodoloji = xml.indexOf("<loc>https://tayf.test/metodoloji</loc>");
      const dev = xml.indexOf("<loc>https://tayf.test/gelistirici</loc>");
      expect(metodoloji).toBeGreaterThan(-1);
      expect(xml.indexOf("<loc>", metodoloji + 1)).toBe(dev);
      const entry = xml.slice(dev, xml.indexOf("</url>", dev));
      expect(entry).toContain("<changefreq>monthly</changefreq>");
      expect(entry).toContain("<priority>0.4</priority>");
    });

    it("lists the four past weeks with the week's end as lastmod, never the current week", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-02T00:30:00.000Z"));

      const xml = await getStaticSitemapXml("https://tayf.test");

      for (const key of ["2026-W44", "2026-W43", "2026-W42", "2026-W41"]) {
        const loc = `<loc>https://tayf.test/hafta/${key}</loc>`;
        expect(xml.split(loc)).toHaveLength(2);
        const endIso = weekRange(key)!.endIso;
        const at = xml.indexOf(loc);
        const entry = xml.slice(at, xml.indexOf("</url>", at));
        expect(entry).toContain(`<lastmod>${endIso}</lastmod>`);
      }
      // 2026-W44 ends Sunday 2026-11-01 24:00 Istanbul = 21:00Z.
      expect(xml).toContain("<lastmod>2026-11-01T21:00:00.000Z</lastmod>");
      // The current week is the rolling /hafta page; W40 is past the window.
      expect(xml).not.toContain("/hafta/2026-W45");
      expect(xml).not.toContain("/hafta/2026-W40");
      // The rolling page itself is unchanged.
      expect(xml).toContain("<loc>https://tayf.test/hafta</loc>");
    });

    it("stays far under the 50,000 <url> cap", async () => {
      const xml = await getStaticSitemapXml("https://tayf.test");
      expect((xml.match(/<url>/g) ?? []).length).toBeLessThan(50_000);
    });
  });
});

describe("sitemapArchiveWeeks (seo-1)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists SITEMAP_ARCHIVE_WEEKS weeks", () => {
    expect(SITEMAP_ARCHIVE_WEEKS).toBe(4);
    expect(sitemapArchiveWeeks(Date.parse("2026-11-02T00:30:00.000Z"))).toHaveLength(4);
  });

  it("carries each week's end (next Monday 00:00 Istanbul) as lastmod", () => {
    expect(sitemapArchiveWeeks(Date.parse("2026-11-02T00:30:00.000Z"))[0]).toEqual({
      key: "2026-W44",
      lastmod: "2026-11-01T21:00:00.000Z",
    });
  });

  // The hand-copied loop must not drift from the /hafta archive nav: the
  // sitemap lists exactly the weeks the nav links to (until the nav is longer).
  it.each([
    ["2026-11-02T00:30:00.000Z", ["2026-W44", "2026-W43", "2026-W42", "2026-W41"]],
    ["2026-09-22T00:00:00.000Z", ["2026-W38"]],
    ["2026-09-15T00:00:00.000Z", []],
    // The Istanbul Monday rollover: 21:00Z Sunday is already Monday 00:00 +03.
    ["2026-11-08T21:00:00.000Z", ["2026-W45", "2026-W44", "2026-W43", "2026-W42"]],
  ])("matches getRecentWeekKeys().previous at %s", async (iso, expected) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));

    const keys = sitemapArchiveWeeks(Date.now()).map((w) => w.key);
    const nav = (await getRecentWeekKeys()).previous.slice(0, SITEMAP_ARCHIVE_WEEKS);

    expect(keys).toEqual(expected);
    expect(keys).toEqual(nav);
  });

  it("never lists a week before the archive's first servable week", () => {
    const keys = sitemapArchiveWeeks(Date.parse("2026-09-29T00:00:00.000Z")).map((w) => w.key);
    expect(keys).toEqual(["2026-W39", "2026-W38"]);
  });
});

describe("sourcesSitemapEntries (seo-1)", () => {
  it("keeps only sources with an article in the window", () => {
    expect(
      sourcesSitemapEntries(
        [{ slug: "a", recent: [{ id: "x" }] }, { slug: "b", recent: [] }, { slug: "c" }],
        "https://tayf.test",
      ),
    ).toEqual([{ loc: "https://tayf.test/source/a" }]);
  });

  it("treats a null embed like an empty one", () => {
    expect(sourcesSitemapEntries([{ slug: "n", recent: null }], "https://tayf.test")).toEqual([]);
  });

  it("returns nothing for no rows", () => {
    expect(sourcesSitemapEntries([], "https://tayf.test")).toEqual([]);
  });
});

describe("getSourcesSitemapXml", () => {
  it("emits one /source/<slug> per active source, filtered by active=true", async () => {
    fixture.sources = [
      { slug: "kaynak-a", active: true, recent: [{ id: "a1" }] },
      { slug: "kaynak-b", active: true, recent: [{ id: "b1" }] },
    ];
    const xml = await getSourcesSitemapXml("https://tayf.test");
    expect(xml).toContain("<loc>https://tayf.test/source/kaynak-a</loc>");
    expect(xml).toContain("<loc>https://tayf.test/source/kaynak-b</loc>");

    const state = fixture.lastSourcesState as BuilderState;
    expect(state.eq).toEqual([{ col: "active", val: true }]);
  });

  describe("seo-1: empty source pages are not submitted", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("probes for one article in the last 7 days per source and drops the silent ones", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-02T00:30:00.000Z"));
      fixture.sources = [
        { slug: "a", active: true, recent: [{ id: "x" }] },
        { slug: "b", active: true, recent: [] },
      ];

      const xml = await getSourcesSitemapXml("https://tayf.test");

      const state = fixture.lastSourcesState as BuilderState;
      expect(state.selectArgs[0]).toBe("slug, recent:articles(id)");
      expect(state.eq).toEqual([{ col: "active", val: true }]);
      expect(state.gte).toContainEqual({
        col: "recent.published_at",
        val: "2026-10-26T00:30:00.000Z",
      });
      expect(state.limit).toBe(1);
      expect(xml).toContain("<loc>https://tayf.test/source/a</loc>");
      expect(xml).not.toContain("/source/b");
    });

    it("an all-silent registry is a legitimate empty urlset, not an error", async () => {
      fixture.sources = [{ slug: "b", active: true, recent: [] }];
      const xml = await getSourcesSitemapXml("https://tayf.test");
      expect(xml).toContain("<urlset");
      expect(xml).not.toContain("<url>");
    });
  });

  it("throws on a Supabase error instead of caching an empty sitemap", async () => {
    fixture.sourcesError = { message: "boom" };
    await expect(getSourcesSitemapXml("https://tayf.test")).rejects.toThrow(/boom/);
  });
});

describe("getNewsSitemapXml", () => {
  it("filters article_count >= 3, a 48h published window, and limits to 1000", async () => {
    fixture.clusters = [
      {
        id: "n1",
        title_tr: "Ham başlık",
        title_tr_neutral: "  ",
        first_published: "2026-09-27T10:00:00.000Z",
      },
      {
        id: "n2",
        title_tr: "İkinci başlık",
        title_tr_neutral: "Tarafsız başlık",
        first_published: "2026-09-27T11:00:00.000Z",
      },
    ];
    const xml = await getNewsSitemapXml("https://tayf.test");

    const state = fixture.lastClustersState as BuilderState;
    expect(state.eq).toEqual([{ col: "is_archived", val: false }]);
    expect(state.gte.find((f) => f.col === "article_count")).toEqual({
      col: "article_count",
      val: 3,
    });
    expect(state.gte.find((f) => f.col === "first_published")).toBeDefined();
    expect(state.lte.find((f) => f.col === "first_published")).toBeDefined();
    expect(state.limit).toBe(NEWS_LIMIT);

    // title fallback: blank neutral title falls back to title_tr.
    expect(xml).toContain("<news:title>Ham başlık</news:title>");
    expect(xml).toContain("<news:title>Tarafsız başlık</news:title>");
  });

  it("throws on a Supabase error instead of caching an empty sitemap", async () => {
    fixture.clustersError = { message: "db down" };
    await expect(getNewsSitemapXml("https://tayf.test")).rejects.toThrow(/db down/);
  });

  // h34-reader-2 follow-up: the cluster page serves a question / explainer title
  // `noindex`, so the news sitemap must not submit it ("Submitted URL marked
  // noindex"). The test is on the SERVED title: the neutral one when it has text.
  it("leaves out a cluster whose served title is a question or an explainer", async () => {
    fixture.clusters = [
      { id: "ok-1", title_tr: "Merkez Bankası faizi sabit tuttu", title_tr_neutral: null, first_published: "2026-09-27T10:00:00.000Z" },
      { id: "q-mark", title_tr: "Saniye Caran kimdir? Kaç yaşında, nereli?", title_tr_neutral: null, first_published: "2026-09-27T10:01:00.000Z" },
      { id: "q-phrase", title_tr: "Saniye Caran kimdir kaç yaşında nereli", title_tr_neutral: "  ", first_published: "2026-09-27T10:02:00.000Z" },
      { id: "q-neutral", title_tr: "Faiz kararı açıklandı", title_tr_neutral: "Faiz kararı ne olacak?", first_published: "2026-09-27T10:03:00.000Z" },
      { id: "ok-neutral", title_tr: "Saniye Caran kimdir?", title_tr_neutral: "Saniye Caran CHP'den istifa etti", first_published: "2026-09-27T10:04:00.000Z" },
    ];
    const xml = await getNewsSitemapXml("https://tayf.test");

    expect(xml).toContain("https://tayf.test/cluster/ok-1<");
    expect(xml).toContain("https://tayf.test/cluster/ok-neutral<");
    expect(xml).not.toContain("/cluster/q-mark<");
    expect(xml).not.toContain("/cluster/q-phrase<");
    expect(xml).not.toContain("/cluster/q-neutral<");
    expect((xml.match(/<url>/g) ?? []).length).toBe(2);
    // The served title of a listed cluster is still the neutral one.
    expect(xml).toContain("<news:title>Saniye Caran CHP&apos;den istifa etti</news:title>");
  });

  it("an all-question window is a legitimate empty urlset, not an error", async () => {
    fixture.clusters = [
      { id: "q-1", title_tr: "Bu ne zaman bitecek?", title_tr_neutral: null, first_published: "2026-09-27T10:00:00.000Z" },
    ];
    const xml = await getNewsSitemapXml("https://tayf.test");
    expect((xml.match(/<url>/g) ?? []).length).toBe(0);
    expect(xml).toContain("<urlset");
  });

  // h118-english-1: a cluster whose members are all English-language outlets has
  // an English title, but the sitemap declares <news:language>tr</news:language>
  // for every entry. The home feed and /rss.xml already leave such clusters out
  // (politics-query admit gate); the news sitemap now does too, from one bounded
  // member-sources read over the rows it listed. clusters-YYYY-MM.xml is not
  // touched, and a failed read leaves the sitemap exactly as it was.
  describe("h118-english-1: English-only clusters are not submitted", () => {
    const sourceRow = (clusterId: string, slug: string, name: string) => ({
      cluster_id: clusterId,
      articles: { sources: { slug, name } },
    });
    const newsRow = (id: string, title: string, articleCount: number) => ({
      id,
      title_tr: title,
      title_tr_neutral: null,
      article_count: articleCount,
      first_published: "2026-09-27T10:00:00.000Z",
    });

    it("drops an English-only cluster of 3 articles; Turkish and mixed clusters stay; the language stays 'tr'", async () => {
      fixture.clusters = [
        newsRow("en-1", "Türkiye remembers Atatürk on 88th anniversary of his death", 3),
        newsRow("tr-1", "Merkez Bankası faizi sabit tuttu", 3),
        newsRow("mixed-1", "NATO chief visits Türkiye ahead of key summit", 3),
      ];
      fixture.members = [
        sourceRow("en-1", "daily-sabah", "Daily Sabah"),
        sourceRow("en-1", "trt-world", "TRT World"),
        sourceRow("en-1", "a-news", "A News"),
        sourceRow("tr-1", "sozcu", "Sözcü"),
        sourceRow("tr-1", "a-haber", "A Haber"),
        sourceRow("tr-1", "hurriyet", "Hürriyet"),
        sourceRow("mixed-1", "daily-sabah", "Daily Sabah"),
        sourceRow("mixed-1", "a-haber", "A Haber"),
        sourceRow("mixed-1", "a-news", "A News"),
      ];

      const xml = await getNewsSitemapXml("https://tayf.test");

      expect(xml).not.toContain("/cluster/en-1<");
      expect(xml).not.toContain("Atatürk");
      expect(xml).toContain("https://tayf.test/cluster/tr-1<");
      expect(xml).toContain("https://tayf.test/cluster/mixed-1<");
      expect((xml.match(/<url>/g) ?? []).length).toBe(2);
      expect((xml.match(/<news:language>tr<\/news:language>/g) ?? []).length).toBe(2);
    });

    it("selects article_count, and asks the isolation read about the listed rows only", async () => {
      fixture.clusters = [
        newsRow("c-a", "Merkez Bankası faizi sabit tuttu", 3),
        newsRow("c-b", "Dolar güne yükselişle başladı", 5),
      ];

      await getNewsSitemapXml("https://tayf.test");

      const state = fixture.lastClustersState as BuilderState;
      expect(String(state.selectArgs[0])).toMatch(/\barticle_count\b/);
      expect(fixture.memberStates).toHaveLength(1);
      const read = fixture.memberStates[0] as BuilderState;
      expect(read.table).toBe("cluster_articles");
      expect(read.in).toEqual([{ col: "cluster_id", vals: ["c-a", "c-b"] }]);
    });

    it("a cluster of more than 12 articles is not asked about (and so stays listed)", async () => {
      fixture.clusters = [newsRow("big", "Büyük hikâye", 40), newsRow("small", "Küçük hikâye", 3)];

      const xml = await getNewsSitemapXml("https://tayf.test");

      const read = fixture.memberStates[0] as BuilderState;
      expect(read.in).toEqual([{ col: "cluster_id", vals: ["small"] }]);
      expect(xml).toContain("/cluster/big<");
    });

    it("English rows fewer than article_count do not drop the cluster (a short read is not a verdict)", async () => {
      fixture.clusters = [newsRow("en-short", "Türkiye commemorates Atatürk", 3)];
      fixture.members = [
        sourceRow("en-short", "daily-sabah", "Daily Sabah"),
        sourceRow("en-short", "trt-world", "TRT World"),
      ];

      const xml = await getNewsSitemapXml("https://tayf.test");

      expect(xml).toContain("/cluster/en-short<");
    });

    it("a failed isolation read keeps the sitemap exactly as before and does not throw", async () => {
      fixture.clusters = [newsRow("en-1", "Türkiye remembers Atatürk", 3)];
      fixture.members = [
        sourceRow("en-1", "daily-sabah", "Daily Sabah"),
        sourceRow("en-1", "trt-world", "TRT World"),
        sourceRow("en-1", "a-news", "A News"),
      ];
      fixture.membersError = { message: "members timed out" };
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});

      const xml = await getNewsSitemapXml("https://tayf.test");

      expect(xml).toContain("/cluster/en-1<");
      expect(spy).toHaveBeenCalledWith(expect.stringContaining("members timed out"));
      // Still one successful attempt: no live retry, cached for the normal window.
      expect(fixture.clientBuilds).toBe(1);
      expect(vi.mocked(cacheLife)).toHaveBeenCalledWith({ revalidate: 600 });
      spy.mockRestore();
    });

    it("a row-read error still throws, and no isolation read is attempted", async () => {
      fixture.clustersError = { message: "db down" };

      await expect(getNewsSitemapXml("https://tayf.test")).rejects.toThrow(/db down/);
      expect(fixture.memberStates).toHaveLength(0);
    });

    it("the isolation filter runs before the title filter: an English-only question cluster is dropped once, not twice", async () => {
      fixture.clusters = [newsRow("en-q", "Who is the new minister?", 3)];
      fixture.members = [
        sourceRow("en-q", "daily-sabah", "Daily Sabah"),
        sourceRow("en-q", "trt-world", "TRT World"),
        sourceRow("en-q", "a-news", "A News"),
      ];

      const xml = await getNewsSitemapXml("https://tayf.test");

      expect((xml.match(/<url>/g) ?? []).length).toBe(0);
    });

    it("clusters-YYYY-MM.xml is unchanged: it does not read members and still lists an English-only cluster", async () => {
      fixture.clusters = [
        {
          id: "en-month",
          updated_at: "2026-09-01T00:00:00.000Z",
          title_tr: "Türkiye remembers Atatürk",
          title_tr_neutral: null,
          article_count: 3,
        },
      ];
      fixture.members = [
        sourceRow("en-month", "daily-sabah", "Daily Sabah"),
        sourceRow("en-month", "trt-world", "TRT World"),
        sourceRow("en-month", "a-news", "A News"),
      ];

      const xml = await getClustersMonthXml("https://tayf.test", "2026-09");

      expect(fixture.memberStates).toHaveLength(0);
      expect(xml).toContain("/cluster/en-month<");
    });
  });
});

describe("getClustersMonthXml", () => {
  it("pages through .range() until a short page, filtering is_archived/article_count/first_published", async () => {
    fixture.clusters = [
      ...Array.from({ length: 1000 }, (_, i) => ({
        id: `page1-${i}`,
        updated_at: "2026-09-01T00:00:00.000Z",
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `page2-${i}`,
        updated_at: "2026-09-02T00:00:00.000Z",
      })),
    ];

    const xml = await getClustersMonthXml("https://tayf.test", "2026-09");

    expect(fixture.rangeCalls).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
    ]);
    const urlCount = (xml.match(/<url>/g) ?? []).length;
    expect(urlCount).toBe(1003);

    const state = fixture.lastClustersState as BuilderState;
    expect(state.eq).toEqual([{ col: "is_archived", val: false }]);
    expect(state.gte.find((f) => f.col === "article_count")).toEqual({
      col: "article_count",
      val: 2,
    });
    expect(state.gte.find((f) => f.col === "first_published")).toBeDefined();
    expect(state.lt.find((f) => f.col === "first_published")).toBeDefined();
  });

  it("throws on a Supabase error instead of caching an empty sitemap", async () => {
    fixture.clustersError = { message: "range boom" };
    await expect(getClustersMonthXml("https://tayf.test", "2026-09")).rejects.toThrow(
      /range boom/,
    );
  });

  // h34-reader-2 follow-up: same rule as the news sitemap (the page serves a
  // question / explainer title `noindex`). The select carries the two title
  // columns for it.
  it("reads the two title columns and leaves out a cluster whose served title is a question", async () => {
    fixture.clusters = [
      { id: "m-ok", updated_at: "2026-09-01T00:00:00.000Z", title_tr: "Merkez Bankası faizi sabit tuttu", title_tr_neutral: null },
      { id: "m-q", updated_at: "2026-09-02T00:00:00.000Z", title_tr: "Saniye Caran kimdir? Kaç yaşında, nereli?", title_tr_neutral: null },
      { id: "m-q-neutral", updated_at: "2026-09-03T00:00:00.000Z", title_tr: "Faiz kararı", title_tr_neutral: "Faiz ne olacak?" },
      { id: "m-ok-neutral", updated_at: "2026-09-04T00:00:00.000Z", title_tr: "Kimdir bu?", title_tr_neutral: "Bakan Çiftçi İtalyan mevkidaşıyla görüştü" },
      { id: "m-bare", updated_at: "2026-09-05T00:00:00.000Z" },
    ];
    const xml = await getClustersMonthXml("https://tayf.test", "2026-09");

    const state = fixture.lastClustersState as BuilderState;
    const columns = String((state.selectArgs as unknown[])[0]);
    expect(columns).toContain("title_tr");
    expect(columns).toContain("title_tr_neutral");
    expect(columns).toContain("updated_at");

    expect(xml).toContain("/cluster/m-ok<");
    expect(xml).toContain("/cluster/m-ok-neutral<");
    expect(xml).toContain("/cluster/m-bare<"); // no title on the row: nothing to judge
    expect(xml).not.toContain("/cluster/m-q<");
    expect(xml).not.toContain("/cluster/m-q-neutral<");
    expect((xml.match(/<url>/g) ?? []).length).toBe(3);
  });

  it("paging is by rows read, not rows listed: a full page of questions still asks for the next page", async () => {
    fixture.clusters = [
      ...Array.from({ length: 1000 }, (_, i) => ({
        id: `q-${i}`,
        updated_at: "2026-09-01T00:00:00.000Z",
        title_tr: "Bu kimdir?",
        title_tr_neutral: null,
      })),
      { id: "last-ok", updated_at: "2026-09-02T00:00:00.000Z", title_tr: "Düz başlık", title_tr_neutral: null },
    ];
    const xml = await getClustersMonthXml("https://tayf.test", "2026-09");

    expect(fixture.rangeCalls).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
    ]);
    expect((xml.match(/<url>/g) ?? []).length).toBe(1);
    expect(xml).toContain("/cluster/last-ok<");
  });
});

// ---------------------------------------------------------------------------
// cached-failure-sweep: the three DB-backed builders choose their cacheLife
// AFTER the read. A failed read is memoised for 'minutes' only, is retried
// live once per request (behind awaitRequestScope), and a still-failing retry
// REJECTS -- the sitemap route maps that to 503 no-store. It is never rendered
// as an empty <urlset>, which would de-index a month or the news feed.
// ---------------------------------------------------------------------------

describe("cached-failure-sweep: DB sitemap builders", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  const BASE = "https://tayf.test";
  const BUILDERS = [
    {
      name: "getSourcesSitemapXml",
      build: () => getSourcesSitemapXml(BASE),
      profile: { revalidate: 3600 },
      fail: () => {
        fixture.sourcesError = { message: "sources down" };
      },
      blip: () => {
        fixture.sourcesBlips = 1;
        fixture.sources = [{ slug: "kaynak-a", active: true, recent: [{ id: "a1" }] }];
      },
      healed: "<loc>https://tayf.test/source/kaynak-a</loc>",
    },
    {
      name: "getNewsSitemapXml",
      build: () => getNewsSitemapXml(BASE),
      profile: { revalidate: 600 },
      fail: () => {
        fixture.clustersError = { message: "clusters down" };
      },
      blip: () => {
        fixture.clustersBlips = 1;
        fixture.clusters = [
          { id: "n1", title_tr: "Başlık", title_tr_neutral: null, first_published: "2026-09-27T10:00:00.000Z" },
        ];
      },
      healed: "<news:title>Başlık</news:title>",
    },
    {
      name: "getClustersMonthXml",
      build: () => getClustersMonthXml(BASE, "2026-09"),
      profile: { revalidate: 3600 },
      fail: () => {
        fixture.clustersError = { message: "clusters down" };
      },
      blip: () => {
        fixture.clustersBlips = 1;
        fixture.clusters = [{ id: "c1", updated_at: "2026-09-02T00:00:00.000Z" }];
      },
      healed: "<loc>https://tayf.test/cluster/c1</loc>",
    },
  ] as const;

  it.each(BUILDERS)(
    "$name: a failing read rejects after one live retry, never resolving to a urlset; the failure is cached for 'minutes'",
    async ({ build, fail }) => {
      fail();

      let resolved: string | null = null;
      await expect(
        build().then((xml) => {
          resolved = xml;
          return xml;
        }),
      ).rejects.toThrow(/down/);

      expect(resolved).toBeNull();
      expect(cacheLife).toHaveBeenCalledTimes(1);
      expect(cacheLife).toHaveBeenCalledWith("minutes");
      expect(cacheLife).not.toHaveBeenCalledWith(expect.objectContaining({ revalidate: expect.anything() }));
      // The cached attempt + exactly one live retry.
      expect(fixture.clientBuilds).toBe(2);
    },
  );

  it.each(BUILDERS)(
    "$name: a blip on the cached attempt is healed by the live retry (real urlset), cached for 'minutes' only",
    async ({ build, blip, healed }) => {
      blip();

      const xml = await build();

      expect(xml).toContain("<urlset");
      expect(xml).toContain(healed);
      expect(fixture.clientBuilds).toBe(2);
      expect(cacheLife).toHaveBeenCalledTimes(1);
      expect(cacheLife).toHaveBeenCalledWith("minutes");
    },
  );

  it.each(BUILDERS)(
    "$name: a successful read keeps its revalidate profile and builds one client",
    async ({ build, profile }) => {
      const xml = await build();

      expect(xml).toContain("<urlset");
      expect(cacheLife).toHaveBeenCalledTimes(1);
      expect(cacheLife).toHaveBeenCalledWith(profile);
      expect(fixture.clientBuilds).toBe(1);
    },
  );

  it("a legitimately empty result is a success: an empty urlset cached for the full window", async () => {
    fixture.sources = [];
    const xml = await getSourcesSitemapXml(BASE);
    expect(xml).toContain("<urlset");
    expect(xml).not.toContain("<url>");
    expect(cacheLife).toHaveBeenCalledWith({ revalidate: 3600 });
    expect(cacheLife).not.toHaveBeenCalledWith("minutes");
  });

  it("getClustersMonthXml never serves a partial month: a page-2 failure rejects the whole build", async () => {
    fixture.clusters = Array.from({ length: 1000 }, (_, i) => ({
      id: `p1-${i}`,
      updated_at: "2026-09-01T00:00:00.000Z",
    }));
    fixture.clustersFailFromPage = 1;

    await expect(getClustersMonthXml(BASE, "2026-09")).rejects.toThrow(/page boom/);

    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith("minutes");
  });
});

describe("cached-failure-sweep: the pure builders are unchanged", () => {
  it("getStaticSitemapXml (its counts come from the mocked getTopicCounts) and getSitemapIndexXml build no client and keep one revalidate:3600", async () => {
    await getStaticSitemapXml("https://tayf.test");
    await getSitemapIndexXml("https://tayf.test");
    expect(fixture.clientBuilds).toBe(0);
    expect(cacheLife).toHaveBeenCalledTimes(2);
    expect(vi.mocked(cacheLife).mock.calls).toEqual([[{ revalidate: 3600 }], [{ revalidate: 3600 }]]);
  });
});
