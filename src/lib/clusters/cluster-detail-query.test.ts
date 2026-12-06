import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
//
// next/cache: the module under test is wrapped in `"use cache"` with
//   cacheLife/cacheTag side-effects. In Vitest (no Next.js SWC transform)
//   the directive is a no-op string literal; we only need the two helpers
//   to exist so the import doesn't blow up.
//
// @/lib/supabase/server: the whole point. We replace createReaderClient
//   (the 4 s capped client this module must use) with a factory that returns
//   a fake client built by `makeFakeClient` (see below). createServerClient
//   throws, so any regression to the plain client fails every test here, not
//   just the dedicated assertion. Each test sets the canned responses before
//   calling the fetcher so we can verify (a) that the builder issued the
//   right queries against the right tables/columns/filters, and (b) that the
//   builder reshapes those rows correctly.

vi.mock("next/cache", () => ({
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
}));

// Record of every (from, chain-call) pair the builder emits, so each test
// can assert the expected PostgREST query shape.
type CallLog = Array<{
  table: string;
  steps: Array<{ method: string; args: unknown[] }>;
}>;

interface FakeResult {
  data: unknown;
  error: { message: string; code?: string } | null;
  status?: number;
}

// Response lookup keyed by table name. maybeSingle responses go in a
// separate slot because the fetcher uses both terminal kinds.
// `maybeSingleOnce` is consumed first (one entry per call), so a test can
// fail the cached attempt and succeed on the live retry.
interface ResponseMap {
  [table: string]: {
    maybeSingle?: FakeResult;
    maybeSingleOnce?: FakeResult[];
    returns?: FakeResult;
  };
}

/** What a 4 s cap abort looks like once postgrest-js has swallowed it. */
const TIMEOUT_RESULT: FakeResult = {
  data: null,
  error: { message: "AbortError: Supabase request exceeded 4000 ms", code: "" },
  status: 0,
};

let callLog: CallLog = [];
let responses: ResponseMap = {};
/** Interleaved cacheTag / from() events, to pin "cacheTag before the await". */
let events: string[] = [];

function makeFakeClient() {
  return {
    from(table: string) {
      const steps: Array<{ method: string; args: unknown[] }> = [];
      callLog.push({ table, steps });
      events.push(`from:${table}`);

      // Builder object. Every intermediate method (.select, .eq, .order)
      // just records the call and returns `this`. The terminal methods
      // (.maybeSingle, .returns) resolve with the canned response for
      // the table.
      const builder: Record<string, unknown> = {};
      const chainable = ["select", "eq", "order", "gte", "limit"];
      for (const name of chainable) {
        builder[name] = (...args: unknown[]) => {
          steps.push({ method: name, args });
          return builder;
        };
      }

      builder.maybeSingle = async (...args: unknown[]) => {
        steps.push({ method: "maybeSingle", args });
        const once = responses[table]?.maybeSingleOnce?.shift();
        if (once) return once;
        const r = responses[table]?.maybeSingle;
        return r ?? { data: null, error: null };
      };

      // `.returns<T>()` is itself chainable — the fetcher calls it AFTER
      // the final .eq/.order — so in the real SDK it returns the
      // terminal Promise. We support both: it's `await`-able AND
      // chainable. PromiseLike `.then` makes `await` work.
      builder.returns = (...args: unknown[]) => {
        steps.push({ method: "returns", args });
        const r = responses[table]?.returns ?? { data: [], error: null };
        // Return a thenable so `await builder.....returns<T>()` works.
        return {
          then: (onFulfilled: (v: FakeResult) => unknown) =>
            Promise.resolve(r).then(onFulfilled),
        };
      };

      return builder;
    },
  };
}

const clientFactories = vi.hoisted(() => ({
  createReaderClient: vi.fn(),
  createServerClient: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createReaderClient: clientFactories.createReaderClient,
  createServerClient: clientFactories.createServerClient,
}));

// feed-health.ts is owned by a concurrent worker in this pack — mocked here
// so this suite never depends on its real (possibly-Supabase-backed)
// implementation. Default (set in beforeEach) is "health unknown, never
// suppress" so every pre-existing test below is unaffected.
// `degradedSilentZone` is kept REAL (imported via importOriginal, mirroring
// politics-query.test.ts) — it's pure and has no Supabase dependency, and
// cluster-detail-query.ts's own logSuppression calls it directly.
const feedHealthMock = vi.hoisted(() => ({
  getZoneFeedHealth: vi.fn(),
  shouldSuppressBlindspot: vi.fn(),
}));

vi.mock("@/lib/clusters/feed-health", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/clusters/feed-health")>();
  return {
    ...actual,
    getZoneFeedHealth: feedHealthMock.getZoneFeedHealth,
    shouldSuppressBlindspot: feedHealthMock.shouldSuppressBlindspot,
  };
});

// h106-blindspotbadges-1: the Jev recall lookup is mocked (its own test file
// covers the query); `recallQualifiedZones` stays REAL, so the zones the detail
// reports are computed by the shipped rule on the page's own voting counts.
// The default answer is "Jev matched nothing".
const recallMock = vi.hoisted(() => ({ fetchRecallMatchedZones: vi.fn() }));

vi.mock("@/lib/clusters/recall-matched-zones", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/clusters/recall-matched-zones")>();
  return { ...actual, fetchRecallMatchedZones: recallMock.fetchRecallMatchedZones };
});

// Import AFTER mocks are declared.
import { cacheLife, cacheTag } from "next/cache";
import { EXTRACTIVE_MODEL_ID, pickNeutralTitle } from "@/lib/clusters/neutral-title";
import { __resetCacheResilienceForTests } from "@/lib/cache-resilience";
import { pickHeroCandidates } from "@/lib/images/hero-candidates";
import { BLINDSPOT } from "../../../supabase/functions/_shared/cluster/blindspot";
import {
  SETTLED_AFTER_MS,
  getClusterDetail,
  getClusterDetailOrThrow,
  imageEligibleMembers,
  isSettledCluster,
} from "./cluster-detail-query";
import type { ClusterDetailMember } from "./cluster-detail-query";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkClusterRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    title_tr: "Original başlık",
    title_tr_neutral: null,
    summary_tr: "Kısa özet",
    article_count: 5,
    bias_distribution: {
      pro_government: 2,
      opposition: 3,
    },
    is_blindspot: false,
    blindspot_side: null,
    first_published: "2026-04-17T08:00:00Z",
    updated_at: "2026-04-17T12:00:00Z",
    is_archived: false,
    ...overrides,
  };
}

function mkSource(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Source ${id}`,
    slug: `src-${id}`,
    url: `https://${id}.example`,
    rss_url: `https://${id}.example/rss`,
    bias: "center",
    logo_url: null,
    active: true,
    ...overrides,
  };
}

function mkEmbeddedMember(
  articleId: string,
  sourceId: string,
  publishedAt: string,
  overrides: { article?: Record<string, unknown>; source?: Record<string, unknown> } = {}
) {
  return {
    article: {
      id: articleId,
      title: `Article ${articleId}`,
      url: `https://example.com/${articleId}`,
      published_at: publishedAt,
      image_url: null,
      content_hash: null,
      source: mkSource(sourceId, overrides.source ?? {}),
      ...(overrides.article ?? {}),
    },
  };
}

beforeEach(() => {
  // Last-good values and cooldowns are per-process module state; a test must
  // never see another test's success (or outage).
  __resetCacheResilienceForTests();
  callLog = [];
  responses = {};
  events = [];
  clientFactories.createReaderClient.mockReset();
  clientFactories.createReaderClient.mockImplementation(() => makeFakeClient());
  clientFactories.createServerClient.mockReset();
  clientFactories.createServerClient.mockImplementation(() => {
    throw new Error("cluster-detail-query must use the capped createReaderClient()");
  });
  vi.mocked(cacheLife).mockReset();
  vi.mocked(cacheTag).mockReset();
  vi.mocked(cacheTag).mockImplementation(() => {
    events.push("cacheTag");
  });
  feedHealthMock.getZoneFeedHealth.mockReset();
  feedHealthMock.shouldSuppressBlindspot.mockReset();
  feedHealthMock.getZoneFeedHealth.mockResolvedValue(null);
  feedHealthMock.shouldSuppressBlindspot.mockReturnValue(false);
  recallMock.fetchRecallMatchedZones.mockReset();
  recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map());
});


// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getClusterDetail query shape", () => {
  it("queries clusters, cluster_articles, and sources with the documented filters", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z"),
          mkEmbeddedMember("a2", "s2", "2026-04-17T09:00:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = {
      returns: {
        data: [
          mkSource("s1"),
          mkSource("s2", { name: "Other" }),
          mkSource("s3"),
        ],
        error: null,
      },
    };

    await getClusterDetail("11111111-1111-4111-8111-111111111111");

    // clusters query: select → eq("id", …) → maybeSingle
    const clustersCall = callLog.find((c) => c.table === "clusters");
    expect(clustersCall).toBeTruthy();
    const clusterSelect = clustersCall!.steps.find((s) => s.method === "select");
    expect(clusterSelect).toBeTruthy();
    // Column list must include the neutral-headline column and the
    // blindspot pair — these are load-bearing for the page render.
    const selectArg = clusterSelect!.args[0] as string;
    expect(selectArg).toMatch(/\btitle_tr_neutral\b/);
    expect(selectArg).toMatch(/\bis_blindspot\b/);
    expect(selectArg).toMatch(/\bblindspot_side\b/);
    expect(selectArg).toMatch(/\bbias_distribution\b/);
    // seo-3: archived clusters must be marked noindex on the detail page —
    // the select must fetch is_archived so the page can read it.
    expect(selectArg).toMatch(/\bis_archived\b/);
    const clusterEq = clustersCall!.steps.find((s) => s.method === "eq");
    expect(clusterEq!.args).toEqual(["id", "11111111-1111-4111-8111-111111111111"]);
    expect(
      clustersCall!.steps.some((s) => s.method === "maybeSingle")
    ).toBe(true);

    // cluster_articles query: embedded select + eq("cluster_id", …).
    const membersCall = callLog.find((c) => c.table === "cluster_articles");
    expect(membersCall).toBeTruthy();
    const embedded = membersCall!.steps.find((s) => s.method === "select")!
      .args[0] as string;
    expect(embedded).toMatch(/article:articles/);
    expect(embedded).toMatch(/source:sources/);
    expect(embedded).toMatch(/\bcontent_hash\b/);
    // The member embed must carry `kind` (voting vs non-voting source).
    expect(embedded).toMatch(/source:sources\s*\([^)]*\bkind\b/);
    // BL-13: the member embed must carry both rights flags.
    expect(embedded).toMatch(/source:sources\s*\([^)]*\bimage_allowed\b/);
    expect(embedded).toMatch(/source:sources\s*\([^)]*\bexcerpt_allowed\b/);
    // pack G3: the member embed must carry both trustee columns.
    expect(embedded).toMatch(/source:sources\s*\([^)]*\btrustee_since\b/);
    expect(embedded).toMatch(/source:sources\s*\([^)]*\btrustee_note\b/);
    const membersEq = membersCall!.steps.find((s) => s.method === "eq");
    expect(membersEq!.args).toEqual(["cluster_id", "11111111-1111-4111-8111-111111111111"]);

    // sources query: active=true, ordered by name.
    const sourcesCall = callLog.find((c) => c.table === "sources");
    expect(sourcesCall).toBeTruthy();
    const sourcesSelect = sourcesCall!.steps.find((s) => s.method === "select");
    expect(sourcesSelect).toBeTruthy();
    expect(sourcesSelect!.args[0] as string).toMatch(/\bkind\b/);
    const activeEq = sourcesCall!.steps.find((s) => s.method === "eq");
    expect(activeEq!.args).toEqual(["active", true]);
    const orderStep = sourcesCall!.steps.find((s) => s.method === "order");
    expect(orderStep!.args).toEqual(["name"]);
  });
});

describe("getClusterDetail row shaping", () => {
  it("returns a structured detail with deduped members sorted newest-first", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          // Same source s1 appears twice — dedupe should keep the earliest
          // published (11:00) and drop the later (12:00).
          mkEmbeddedMember("a-late-s1", "s1", "2026-04-17T12:00:00Z"),
          mkEmbeddedMember("a-early-s1", "s1", "2026-04-17T11:00:00Z"),
          mkEmbeddedMember("a-s2", "s2", "2026-04-17T13:00:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [mkSource("s1")], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result).not.toBeNull();

    // Two distinct sources survive dedupe.
    expect(result!.members).toHaveLength(2);

    // Newest-first: s2 (13:00) before s1 (11:00, the earlier article kept).
    expect(result!.members[0].source.id).toBe("s2");
    expect(result!.members[0].article.id).toBe("a-s2");
    expect(result!.members[1].source.id).toBe("s1");
    expect(result!.members[1].article.id).toBe("a-early-s1");

    // article_count reflects the POST-dedupe truth, not the DB column.
    expect(result!.cluster.article_count).toBe(2);
    // But everything else comes from the cluster row.
    expect(result!.cluster.id).toBe("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.summary_tr).toBe("Kısa özet");
    expect(result!.cluster.is_blindspot).toBe(false);

    // allSources is passed through.
    expect(result!.allSources).toHaveLength(1);
    expect(result!.allSources[0].id).toBe("s1");
  });

  it("prefers the neutral headline when non-empty and falls back to title_tr otherwise", async () => {
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    // 1. neutral present and non-empty → wins
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          title_tr: "orig",
          title_tr_neutral: "neutral version",
        }),
        error: null,
      },
    };
    let result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("neutral version");
    expect(result!.cluster.title_original).toBe("orig");
    expect(result!.cluster.title_method).toBe("llm");

    // 1b. extractive provenance → labelled as such, still discloses original
    callLog = [];
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          title_tr: "orig",
          title_tr_neutral: "picked version",
          title_neutral_model: "extractive-v1",
        }),
        error: null,
      },
    };
    result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("picked version");
    expect(result!.cluster.title_original).toBe("orig");
    expect(result!.cluster.title_method).toBe("extractive");

    // 1c. every extractive version is labelled extractive, so a title written
    // under an older rule version (still waiting for the cron's re-pick) is
    // not mislabelled "llm" when EXTRACTIVE_MODEL_ID moves on.
    for (const model of ["extractive-v1", "extractive-v2", EXTRACTIVE_MODEL_ID]) {
      callLog = [];
      responses.clusters = {
        maybeSingle: {
          data: mkClusterRow({
            title_tr: "orig",
            title_tr_neutral: "picked version",
            title_neutral_model: model,
          }),
          error: null,
        },
      };
      result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
      expect(result!.cluster.title_method, model).toBe("extractive");
    }
    // An LLM model id, or no model at all, is not extractive.
    for (const model of ["claude-haiku-4-5-20251001", null]) {
      callLog = [];
      responses.clusters = {
        maybeSingle: {
          data: mkClusterRow({
            title_tr: "orig",
            title_tr_neutral: "picked version",
            title_neutral_model: model,
          }),
          error: null,
        },
      };
      result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
      expect(result!.cluster.title_method, String(model)).toBe("llm");
    }

    // 2. neutral present but whitespace-only → falls back
    callLog = [];
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ title_tr: "orig", title_tr_neutral: "   " }),
        error: null,
      },
    };
    result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("orig");
    expect(result!.cluster.title_original).toBeNull();

    // 3. neutral null → falls back
    callLog = [];
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ title_tr: "orig", title_tr_neutral: null }),
        error: null,
      },
    };
    result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("orig");
    expect(result!.cluster.title_original).toBeNull();

    // 4. neutral equals title_tr → nothing was actually replaced, so
    // there's nothing to disclose.
    callLog = [];
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ title_tr: "Aynı", title_tr_neutral: "Aynı" }),
        error: null,
      },
    };
    result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("Aynı");
    expect(result!.cluster.title_original).toBeNull();
  });

  it("repairs entity residue in the headline (page, metadata and og:title read cluster.title_tr)", async () => {
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    // 1. the raw seed title carries the residue (49 archived prod rows do)
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          title_tr: "Bakan &quot;T&uuml;rkiye&quot; dedi &amp; &#39;ayrıldı&#39;",
          title_tr_neutral: null,
        }),
        error: null,
      },
    };
    let result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("Bakan \"Türkiye\" dedi & 'ayrıldı'");
    expect(result!.cluster.title_original).toBeNull();
    expect(result!.cluster.title_method).toBeNull();

    // 2. the neutral rewrite is repaired too, and the disclosed original with it
    callLog = [];
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          title_tr: "Orijinal &quot;ba&scedil;l&imath;k&quot;",
          title_tr_neutral: "N&ouml;tr ba&scedil;l&imath;k",
        }),
        error: null,
      },
    };
    result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe("Nötr başlık");
    expect(result!.cluster.title_original).toBe('Orijinal "başlık"');
    expect(result!.cluster.title_method).toBe("llm");

    // 3. a neutral title that only differs by encoding replaced nothing, so
    // there is nothing to disclose.
    callLog = [];
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          title_tr: "&quot;Aynı&quot;",
          title_tr_neutral: '"Aynı"',
        }),
        error: null,
      },
    };
    result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.title_tr).toBe('"Aynı"');
    expect(result!.cluster.title_original).toBeNull();
    expect(result!.cluster.title_method).toBeNull();
  });

  it("normalizes malformed bias_distribution blobs to the empty shape", async () => {
    // bias_distribution may come back as string / number / wrong keys.
    // normalizeDistribution should return the canonical all-zero shape
    // with only valid numeric entries copied through.
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          bias_distribution: {
            pro_government: 3,
            not_a_real_key: 99, // ignored
            opposition: "not a number", // ignored
            center: Number.NaN, // ignored (not finite)
          },
        }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const dist = result!.cluster.bias_distribution;

    // Real numeric entry preserved.
    expect(dist.pro_government).toBe(3);
    // Invalid entries zeroed.
    expect(dist.opposition).toBe(0);
    expect(dist.center).toBe(0);
    // All ten keys present.
    expect(Object.keys(dist).sort()).toEqual(
      [
        "center",
        "gov_leaning",
        "international",
        "islamist_conservative",
        "nationalist",
        "opposition",
        "opposition_leaning",
        "pro_government",
        "pro_kurdish",
        "state_media",
      ].sort()
    );
  });

  it("returns the empty distribution when bias_distribution is null/undefined", async () => {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ bias_distribution: null }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.bias_distribution.pro_government).toBe(0);
    expect(result!.cluster.bias_distribution.opposition).toBe(0);
  });

  it("drops member rows with null embedded article or null source (dangling FK)", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          { article: null }, // dangling FK: no article
          {
            article: {
              id: "a-no-source",
              title: "t",
              url: "u",
              published_at: "2026-04-17T10:00:00Z",
              image_url: null,
              source: null, // dangling FK: no source
            },
          },
          mkEmbeddedMember("a-ok", "s-ok", "2026-04-17T10:00:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.members).toHaveLength(1);
    expect(result!.members[0].source.id).toBe("s-ok");
  });

  it("normalizes each member's source kind", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-aggregator", "s-aggregator", "2026-04-17T10:00:00Z", {
            source: { kind: "aggregator" },
          }),
          mkEmbeddedMember("a-null-kind", "s-null-kind", "2026-04-17T09:00:00Z", {
            source: { kind: null },
          }),
          // No `kind` key at all — same as the pre-migration select shape.
          mkEmbeddedMember("a-no-kind", "s-no-kind", "2026-04-17T08:00:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const bySource = Object.fromEntries(
      result!.members.map((m) => [m.source.id, m.source.kind])
    );
    expect(bySource["s-aggregator"]).toBe("aggregator");
    expect(bySource["s-null-kind"]).toBe("outlet");
    expect(bySource["s-no-kind"]).toBe("outlet");
  });
});

// h42-latency-1: until the headline cron's first write (every 5 minutes) a
// cluster of 2+ members showed the seed article's raw outlet headline on its
// page, in <title>, og:title and the JSON-LD. The detail now computes the
// cron's own first pick from the member titles it already loads. Cluster
// 7d502c04 on 2026-11-05 is the real case.
describe("getClusterDetail first-pick headline (h42-latency-1)", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const SEED = "Eski Ulaştırma Bakanı Denizolgun’un ölüm nedeni netleşti... İşte detaylar!";
  const SECOND = "Eski Bakan Denizolgun'un şüpheli ölümüyle ilgili Adli Tıp raporu netleşti";

  const cronPick = (newestFirst: string[]) =>
    pickNeutralTitle(
      newestFirst.map((title) => ({ title })),
      { floor: true },
    );

  function debutMembers() {
    return [
      // Newest member first or last: the detail must not care.
      mkEmbeddedMember("a-second", "s2", "2026-04-17T08:48:39Z", { article: { title: SECOND } }),
      mkEmbeddedMember("a-seed", "s1", "2026-04-17T08:41:00Z", { article: { title: SEED } }),
    ];
  }

  function load(clusterOverrides: Record<string, unknown>, members: unknown[] = debutMembers()) {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ title_tr: SEED, title_tr_neutral: null, ...clusterOverrides }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: members, error: null } };
    responses.sources = { returns: { data: [], error: null } };
    return getClusterDetail(ID);
  }

  it("shows the cron's first pick, labels it as picked from the sources, and discloses the original", async () => {
    const result = await load({});
    const expected = cronPick([SECOND, SEED]);

    expect(expected).not.toBe(SEED);
    expect(result!.cluster.title_tr).toBe(expected);
    expect(result!.cluster.title_tr).not.toMatch(/İşte detaylar/i);
    // The "Özgün başlık" disclosure still shows the outlet's original.
    expect(result!.cluster.title_original).toBe(SEED);
    // A pick from member headlines is extractive, even though no model id is stored yet.
    expect(result!.cluster.title_method).toBe("extractive");
  });

  it("treats a blank neutral title like a missing one", async () => {
    const result = await load({ title_tr_neutral: "   " });
    expect(result!.cluster.title_tr).toBe(cronPick([SECOND, SEED]));
    expect(result!.cluster.title_original).toBe(SEED);
    expect(result!.cluster.title_method).toBe("extractive");
  });

  it("gives the same title whatever order the members come back in", async () => {
    const a = await load({}, debutMembers());
    callLog = [];
    __resetCacheResilienceForTests();
    const b = await load({}, [...debutMembers()].reverse());
    expect(a!.cluster.title_tr).toBe(b!.cluster.title_tr);
  });

  it("feeds the picker every member, including a second article of the same source (the cron does)", async () => {
    const THIRD = "Eski Bakan Arif Ahmet Denizolgun'un ölüm nedeni belli oldu: Adli Tıp raporu ortaya çıktı";
    const members = [
      mkEmbeddedMember("a-seed", "s1", "2026-04-17T08:41:00Z", { article: { title: SEED } }),
      mkEmbeddedMember("a-second", "s2", "2026-04-17T08:48:39Z", { article: { title: SECOND } }),
      mkEmbeddedMember("a-third", "s2", "2026-04-17T08:55:00Z", { article: { title: THIRD } }),
    ];
    const result = await load({}, members);

    expect(result!.members).toHaveLength(2); // the card list is still deduped by source
    expect(cronPick([THIRD, SECOND, SEED])).not.toBe(cronPick([SECOND, SEED]));
    expect(result!.cluster.title_tr).toBe(cronPick([THIRD, SECOND, SEED]));
  });

  it("leaves a stored neutral title and its provenance exactly as they were", async () => {
    const stored = "Eski bakan Denizolgun’un ölüm nedeni belli oldu: Adli Tıp raporu ortaya çıktı";
    const result = await load({ title_tr_neutral: stored, title_neutral_model: EXTRACTIVE_MODEL_ID });
    expect(result!.cluster.title_tr).toBe(stored);
    expect(result!.cluster.title_original).toBe(SEED);
    expect(result!.cluster.title_method).toBe("extractive");

    const llm = await load({ title_tr_neutral: stored, title_neutral_model: "claude-haiku-4-5-20251001" });
    expect(llm!.cluster.title_tr).toBe(stored);
    expect(llm!.cluster.title_method).toBe("llm");
  });

  it("keeps title_tr for a one-member cluster: the cron never titles it", async () => {
    const raw = "SON DAKİKA: Tek kaynaklı haber!";
    const result = await load({ title_tr: raw }, [
      mkEmbeddedMember("only", "s1", "2026-04-17T08:41:00Z", { article: { title: raw } }),
    ]);
    expect(result!.cluster.title_tr).toBe(raw);
    expect(result!.cluster.title_original).toBeNull();
    expect(result!.cluster.title_method).toBeNull();
  });

  it("keeps title_tr for an archived cluster: the cron skips archived rows", async () => {
    const result = await load({ is_archived: true });
    expect(result!.cluster.title_tr).toBe(SEED);
    expect(result!.cluster.title_original).toBeNull();
    expect(result!.cluster.title_method).toBeNull();
  });

  it("repairs entity residue in a picked title like it does in a stored one", async () => {
    const members = [
      mkEmbeddedMember("e1", "s1", "2026-04-17T08:41:00Z", {
        article: { title: "Bakan Yılmaz &quot;istifa&quot; iddialarını yalanladı" },
      }),
      mkEmbeddedMember("e2", "s2", "2026-04-17T08:48:00Z", {
        article: { title: "Bakan Yılmaz &quot;istifa&quot; iddialarına yanıt verdi" },
      }),
    ];
    const result = await load({ title_tr: "Bakan Yılmaz &quot;istifa&quot; dedi" }, members);
    const picked = cronPick([members[1]!.article.title, members[0]!.article.title])!;
    expect(picked).toContain("&quot;"); // the picker keeps the residue; the detail repairs it
    expect(result!.cluster.title_tr).toBe(picked.replaceAll("&quot;", '"'));
    expect(result!.cluster.title_tr).not.toBe('Bakan Yılmaz "istifa" dedi');
  });

  it("reads the picked title from the members it already loaded: no extra query", async () => {
    await load({});
    expect(callLog.map((c) => c.table).sort()).toEqual(["cluster_articles", "clusters", "sources"]);
  });
});

describe("seo-3 is_archived pass-through", () => {
  it("threads is_archived: true from the row to cluster.is_archived", async () => {
    responses.clusters = {
      maybeSingle: { data: mkClusterRow({ is_archived: true }), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.is_archived).toBe(true);
  });

  it("threads is_archived: false from the row to cluster.is_archived", async () => {
    responses.clusters = {
      maybeSingle: { data: mkClusterRow({ is_archived: false }), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.is_archived).toBe(false);
  });
});

describe("BL-13 per-source rights flags", () => {
  it("threads image_allowed/excerpt_allowed through to each member's source, defaulting missing flags to true", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-blocked", "s-blocked", "2026-04-17T10:00:00Z", {
            source: { image_allowed: false, excerpt_allowed: false },
          }),
          // Legacy row: no rights columns in the select response at all —
          // must be treated exactly like `true`.
          mkEmbeddedMember("a-legacy", "s-legacy", "2026-04-17T09:00:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const bySource = Object.fromEntries(
      result!.members.map((m) => [m.source.id, m.source]),
    );
    expect(bySource["s-blocked"].image_allowed).toBe(false);
    expect(bySource["s-blocked"].excerpt_allowed).toBe(false);
    expect(bySource["s-legacy"].image_allowed).toBe(true);
    expect(bySource["s-legacy"].excerpt_allowed).toBe(true);
  });
});

describe("gif-filter article image_url (http-1)", () => {
  it("nulls a member whose article image is a .gif and keeps a .jpg member's image", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-gif", "s-gif", "2026-04-17T10:00:00Z", {
            article: { image_url: "https://i12.haber7.net/x/rlQtL_1579004365_7688.gif" },
          }),
          mkEmbeddedMember("a-jpg", "s-jpg", "2026-04-17T09:00:00Z", {
            article: { image_url: "https://cdn.example/a-jpg.jpg" },
          }),
          mkEmbeddedMember("a-upper", "s-upper", "2026-04-17T08:00:00Z", {
            article: { image_url: "https://cdn.example/PH.GIF?v=2" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const byArticle = Object.fromEntries(
      result!.members.map((m) => [m.article.id, m.article]),
    );
    expect(byArticle["a-gif"].image_url).toBeNull();
    expect(byArticle["a-jpg"].image_url).toBe("https://cdn.example/a-jpg.jpg");
    expect(byArticle["a-upper"].image_url).toBeNull();
  });

  // db-4: a publisher logo card / 'son dakika' stand-in is nulled at the same
  // boundary, so the hero and credit fall through to the next member's photo.
  it("nulls a member whose article image is a known placeholder and keeps a .jpg member's image", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-logo", "s-logo", "2026-04-17T10:00:00Z", {
            article: { image_url: "https://image.cnnturk.com/i/cnnturk/75/1200x675/57834bf8f0dc1e53e4fccb9d.jpg" },
          }),
          mkEmbeddedMember("a-sd", "s-sd", "2026-04-17T09:30:00Z", {
            article: { image_url: "https://foto.haberler.com/haber/2026/07/03/son-dakika_o.jpg" },
          }),
          mkEmbeddedMember("a-jpg", "s-jpg", "2026-04-17T09:00:00Z", {
            article: { image_url: "https://cdn.example/a-jpg.jpg" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const byArticle = Object.fromEntries(
      result!.members.map((m) => [m.article.id, m.article]),
    );
    expect(byArticle["a-logo"].image_url).toBeNull();
    expect(byArticle["a-sd"].image_url).toBeNull();
    expect(byArticle["a-jpg"].image_url).toBe("https://cdn.example/a-jpg.jpg");
  });

  // h164-heroimg-1: IndyTurk's 300x168 'no picture' default image is the newest
  // member of the story, and it was the cluster page's LCP hero although dokuz8
  // had a photo. The query boundary nulls it, so the photo is hero candidate [0].
  it("an IndyTurk default image (newest member) never leads the hero: the dokuz8 photo is candidate [0]", async () => {
    const indy = "https://www.indyturk.com/sites/default/files/default_images/index1.png";
    const dokuz8 = "https://cdn.dokuz8haber.net/uploads/2024/10/kadir-ozkaya-1.webp";
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-indy", "s-indy", "2026-04-17T10:00:00Z", {
            article: { image_url: indy },
          }),
          mkEmbeddedMember("a-dokuz8", "s-dokuz8", "2026-04-17T09:00:00Z", {
            article: { image_url: dokuz8 },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const byArticle = Object.fromEntries(
      result!.members.map((m) => [m.article.id, m.article]),
    );
    expect(byArticle["a-indy"].image_url).toBeNull();
    expect(byArticle["a-dokuz8"].image_url).toBe(dokuz8);
    // The page builds its hero exactly this way (cluster/[id]/page.tsx).
    const candidates = pickHeroCandidates(
      imageEligibleMembers(result!.members).map((m) => m.article.image_url),
    );
    expect(candidates[0]).toBe(dokuz8);
    expect(candidates).toEqual([dokuz8]);
  });

  it("nulls the four Karar / Istiklal cards of h164 and keeps the gold-shop stock photo", async () => {
    const cards = [
      "https://cdn.karar.com/news/1946618.jpg",
      "https://cdn.karar.com/news/1947232.jpg",
      "https://cdn.istiklal.com.tr/news/668615.jpg",
      "https://cdn.istiklal.com.tr/news/625929.jpg",
    ];
    const photo = "https://cdn.karar.com/news/1946513.jpg";
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          ...cards.map((image_url, i) =>
            mkEmbeddedMember(`a-card-${i}`, `s-card-${i}`, `2026-04-17T10:0${i}:00Z`, {
              article: { image_url },
            }),
          ),
          mkEmbeddedMember("a-photo", "s-photo", "2026-04-17T09:00:00Z", {
            article: { image_url: photo },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const byArticle = Object.fromEntries(
      result!.members.map((m) => [m.article.id, m.article]),
    );
    for (let i = 0; i < cards.length; i++) expect(byArticle[`a-card-${i}`].image_url).toBeNull();
    expect(byArticle["a-photo"].image_url).toBe(photo);
    expect(
      pickHeroCandidates(imageEligibleMembers(result!.members).map((m) => m.article.image_url)),
    ).toEqual([photo]);
  });

  it("leaves a null article image_url null", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [mkEmbeddedMember("a-none", "s-none", "2026-04-17T10:00:00Z")],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.members[0].article.image_url).toBeNull();
  });
});

describe("outbound article url (h24-feeds-3)", () => {
  // The stored articles.url is the upsert key and stays untouched in the
  // database; the page gets the cleaned href (a literal '&#038;' would turn
  // the publisher query into a '#038;utm_medium=...' fragment).
  it("hands the page a cleaned url: '&#038;' and utm tags gone, the path and real params kept", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-diken", "s-diken", "2026-04-17T10:00:00Z", {
            article: {
              url: "https://www.diken.com.tr/dem-parti-ibb-meclisinde/?utm_source=rss&#038;utm_medium=rss&#038;utm_campaign=dem-parti-ibb-meclisinde",
            },
          }),
          mkEmbeddedMember("a-evrensel", "s-evrensel", "2026-04-17T09:30:00Z", {
            article: {
              url: "https://www.evrensel.net/haber/6007631/akaryakita-zam?utm_source=rss_feed&utm_medium=rss&utm_campaign=rss_syndication",
            },
          }),
          mkEmbeddedMember("a-keep", "s-keep", "2026-04-17T09:00:00Z", {
            article: { url: "https://example.com/a?id=5&utm_source=rss#yorumlar" },
          }),
          mkEmbeddedMember("a-plain", "s-plain", "2026-04-17T08:30:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const byArticle = Object.fromEntries(
      result!.members.map((m) => [m.article.id, m.article]),
    );
    expect(byArticle["a-diken"].url).toBe("https://www.diken.com.tr/dem-parti-ibb-meclisinde/");
    expect(byArticle["a-evrensel"].url).toBe("https://www.evrensel.net/haber/6007631/akaryakita-zam");
    expect(byArticle["a-keep"].url).toBe("https://example.com/a?id=5#yorumlar");
    expect(byArticle["a-plain"].url).toBe("https://example.com/a-plain");
  });
});

describe("pack G3 trustee plumbing", () => {
  it("threads trustee_since/trustee_note through to each member's source, defaulting missing fields to null", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a-trustee", "s-trustee", "2026-04-17T10:00:00Z", {
            source: {
              trustee_since: "2025-09-11",
              trustee_note: "TMSF kayyum atandı, 11.09.2025",
            },
          }),
          // Legacy row: no trustee columns in the select response at all —
          // must default to null, not undefined (same rule as the BL-13
          // rights flags above, mirrored for the two trustee fields).
          mkEmbeddedMember("a-legacy", "s-legacy", "2026-04-17T09:00:00Z"),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const bySource = Object.fromEntries(
      result!.members.map((m) => [m.source.id, m.source]),
    );
    expect(bySource["s-trustee"].trustee_since).toBe("2025-09-11");
    expect(bySource["s-trustee"].trustee_note).toBe(
      "TMSF kayyum atandı, 11.09.2025",
    );
    expect(bySource["s-legacy"].trustee_since).toBeNull();
    expect(bySource["s-legacy"].trustee_note).toBeNull();
  });
});

describe("BL-13 imageEligibleMembers", () => {
  function member(id: string, imageAllowed: boolean | undefined): ClusterDetailMember {
    return {
      source: {
        id,
        name: id,
        slug: id,
        url: "https://x",
        rss_url: "https://x/r",
        bias: "center",
        logo_url: null,
        active: true,
        image_allowed: imageAllowed,
        trustee_since: null,
        trustee_note: null,
      },
      article: {
        id,
        title: id,
        url: "https://x",
        published_at: "2026-04-17T10:00:00Z",
        image_url: `https://cdn.example/${id}.jpg`,
        content_hash: null,
      },
    };
  }

  it("drops a member whose source has image_allowed: false", () => {
    const blocked = member("s-blocked", false);
    const allowed = member("s-allowed", true);
    expect(imageEligibleMembers([blocked, allowed])).toEqual([allowed]);
  });

  it("keeps a member whose source has image_allowed absent (legacy, treated as allowed)", () => {
    const legacy = member("s-legacy", undefined);
    expect(imageEligibleMembers([legacy])).toEqual([legacy]);
  });
});

describe("getClusterDetail error handling", () => {
  // NOTE: a throw that crosses the "use cache" boundary fails `next
  // build`'s prerender even when every caller catches (see
  // src/lib/cache-resilience.ts) — so `getClusterDetail` never throws.
  // Internally `fetchClusterDetail` still throws on a real query error
  // (kept out of the cache write); `getClusterDetail` catches that via
  // `attemptCached`, retries live once, and only then falls back to
  // `null`. A genuine maybeSingle miss (no error) still maps to
  // null/notFound directly, on the first attempt.

  it("returns null when the cluster is not found (maybeSingle → null)", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    const result = await getClusterDetail("does-not-exist");
    expect(result).toBeNull();
  });

  it("never throws when the cluster query errors — retries live and falls back to null", async () => {
    // Every attempt (cache + live retry) sees the same erroring fixture,
    // so getClusterDetail must still resolve to null rather than reject.
    responses.clusters = {
      maybeSingle: { data: null, error: { message: "cluster boom" } },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getClusterDetail("11111111-1111-4111-8111-111111111111"),
      ).resolves.toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("never throws when the members query errors — retries live and falls back to null", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: { data: null, error: { message: "members boom" } },
    };
    responses.sources = { returns: { data: [], error: null } };

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getClusterDetail("11111111-1111-4111-8111-111111111111"),
      ).resolves.toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("still renders when only the supplemental sources query errored", async () => {
    // The 144-source directory is supplemental (MediaDna dimming) — a
    // failure there degrades gracefully to an empty list rather than
    // taking down the whole detail page.
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = {
      returns: { data: null, error: { message: "sources boom" } },
    };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result).not.toBeNull();
    expect(result!.allSources).toEqual([]);
    // The empty directory is a FAILED read, not an empty directory: the flag
    // lets the page say so instead of printing "Hiç kaynak yok".
    expect(result!.sourcesUnavailable).toBe(true);
    expect(result!.cluster.id).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("a healthy sources read leaves sourcesUnavailable false", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = {
      returns: { data: [mkSource("s1")], error: null },
    };
    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.sourcesUnavailable).toBe(false);
  });

  it("gracefully handles empty member + source results", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.members).toEqual([]);
    expect(result!.allSources).toEqual([]);
    expect(result!.cluster.article_count).toBe(0); // post-dedupe count
  });
});

describe("getClusterDetail wire signal", () => {
  it("flags wire redistribution when 5 members collapse to 2 distinct hashes", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a2", "s2", "2026-04-17T09:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a3", "s3", "2026-04-17T08:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a4", "s4", "2026-04-17T07:00:00Z", {
            article: { content_hash: "hash-b" },
          }),
          mkEmbeddedMember("a5", "s5", "2026-04-17T06:00:00Z", {
            article: { content_hash: "hash-b" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(true);
    expect(result!.wire.effectiveArticleCount).toBe(2);
    expect(result!.wire.memberCount).toBe(5);
  });

  it("does not flag wire redistribution when 5 members have 5 distinct hashes", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z", {
            article: { content_hash: "hash-1" },
          }),
          mkEmbeddedMember("a2", "s2", "2026-04-17T09:00:00Z", {
            article: { content_hash: "hash-2" },
          }),
          mkEmbeddedMember("a3", "s3", "2026-04-17T08:00:00Z", {
            article: { content_hash: "hash-3" },
          }),
          mkEmbeddedMember("a4", "s4", "2026-04-17T07:00:00Z", {
            article: { content_hash: "hash-4" },
          }),
          mkEmbeddedMember("a5", "s5", "2026-04-17T06:00:00Z", {
            article: { content_hash: "hash-5" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(false);
    expect(result!.wire.effectiveArticleCount).toBe(5);
    expect(result!.wire.memberCount).toBe(5);
  });

  it("never collapses null content_hash members into a wire signal", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z", {
            article: { content_hash: null },
          }),
          mkEmbeddedMember("a2", "s2", "2026-04-17T09:00:00Z", {
            article: { content_hash: null },
          }),
          mkEmbeddedMember("a3", "s3", "2026-04-17T08:00:00Z", {
            article: { content_hash: null },
          }),
          mkEmbeddedMember("a4", "s4", "2026-04-17T07:00:00Z", {
            article: { content_hash: null },
          }),
          mkEmbeddedMember("a5", "s5", "2026-04-17T06:00:00Z", {
            article: { content_hash: null },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(false);
    expect(result!.wire.effectiveArticleCount).toBe(5);
  });

  it("never flags wire when fewer than 3 members share the same hash", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a2", "s2", "2026-04-17T09:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(false);
    expect(result!.wire.effectiveArticleCount).toBe(2);
    expect(result!.wire.memberCount).toBe(2);
  });

  it("computes the wire signal over per-source-deduped members, not raw rows", async () => {
    // 4 raw rows, but 3 of them share source s1 (same-source dedupe keeps
    // only the earliest). Raw: 2 unique hashes / 4 rows = 0.5 → would read
    // as wire if computed before dedupe. After dedupe: 2 members (s1, s2),
    // below the 3-member wire floor, so it must NOT be flagged.
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a2", "s1", "2026-04-17T09:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a3", "s1", "2026-04-17T08:00:00Z", {
            article: { content_hash: "hash-a" },
          }),
          mkEmbeddedMember("a4", "s2", "2026-04-17T07:00:00Z", {
            article: { content_hash: "hash-b" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.article_count).toBe(2);
    expect(result!.wire.memberCount).toBe(2);
    expect(result!.wire.effectiveArticleCount).toBe(2);
    expect(result!.wire.isWireRedistribution).toBe(false);
  });
});

describe("getClusterDetail wire signal — independent headlines (reader-data)", () => {
  it("folds 3 same-headline members with distinct hashes into independentHeadlineCount 1", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z", {
            article: { content_hash: "hash-1", title: "Mansur Yavaş CHP'den istifa etti" },
          }),
          mkEmbeddedMember("a2", "s2", "2026-04-17T09:00:00Z", {
            article: { content_hash: "hash-2", title: "mansur yavaş chp'den istifa etti" },
          }),
          mkEmbeddedMember("a3", "s3", "2026-04-17T08:00:00Z", {
            article: { content_hash: "hash-3", title: "MANSUR YAVAŞ CHP'DEN İSTİFA ETTİ" },
          }),
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.independentHeadlineCount).toBe(1);
    expect(result!.wire.effectiveArticleCount).toBe(3);
    expect(result!.wire.isWireRedistribution).toBe(false);
  });
});

describe("getClusterDetail wire signal — same agency lead (h138-roadmap2-1)", () => {
  const LEAD =
    "Anadolu Ajansının edindiği bilgiye göre, Bakanlık yeni düzenlemeyi yarından itibaren uygulamaya koyacağını açıkladı.";

  function reprintMembers(descriptions: Array<string | null>) {
    return descriptions.map((description, i) =>
      mkEmbeddedMember(`a${i + 1}`, `s${i + 1}`, `2026-04-17T${String(10 - i).padStart(2, "0")}:00:00Z`, {
        article: {
          content_hash: `hash-${i + 1}`,
          title: `Her kaynağın kendi yazdığı farklı başlık ${i + 1}`,
          description,
        },
      }),
    );
  }

  it("flags 5 members with 5 distinct hashes and headlines but one agency lead as wire, 1 effective source", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: { data: reprintMembers([LEAD, LEAD, LEAD, LEAD, LEAD]), error: null },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(true);
    expect(result!.wire.effectiveArticleCount).toBe(1);
    expect(result!.wire.memberCount).toBe(5);
    // "N bağımsız başlık" keeps its headline meaning: five different headlines.
    expect(result!.wire.independentHeadlineCount).toBe(5);
  });

  it("does not flag the same members when each description is its own", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: {
        data: reprintMembers([1, 2, 3, 4, 5].map((n) => `${LEAD} Ek bilgi ${n}.`)),
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(false);
    expect(result!.wire.effectiveArticleCount).toBe(5);
  });

  it("a null description never links anything: today's hash-only result", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = {
      returns: { data: reprintMembers([null, null, null, null, null]), error: null },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.wire.isWireRedistribution).toBe(false);
    expect(result!.wire.effectiveArticleCount).toBe(5);
  });
});

describe("getClusterDetail feed-health suppression", () => {
  // A shared link must never show a blindspot claim the /blindspots feed has
  // already withdrawn — same gate, applied to the DB-stored `is_blindspot`
  // flag instead of a live re-tally.

  it("withdraws the is_blindspot claim when the silent pole is degraded, logging once", async () => {
    const health = {
      iktidar: { total: 10, healthy: 9, healthyShare: 0.9, degraded: false },
      muhalefet: { total: 10, healthy: 2, healthyShare: 0.2, degraded: true },
      bagimsiz: { total: 5, healthy: 5, healthyShare: 1, degraded: false },
    };
    feedHealthMock.getZoneFeedHealth.mockResolvedValue(health);
    feedHealthMock.shouldSuppressBlindspot.mockImplementation(
      (zone: string) => zone === "iktidar",
    );

    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "pro_government",
          // Dominant zone must be derivable as "iktidar" from the
          // distribution alone (mirrors politics-query's zone-summary
          // derivation) — 5 pro_government votes, nothing else.
          bias_distribution: { pro_government: 5 },
        }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");

      expect(result!.cluster.is_blindspot).toBe(false);
      // The DB invariant (migration 032) is blindspot_side non-null only
      // when is_blindspot is true — a withdrawn claim must not still
      // expose the side it withdrew (mirrors politics-query.ts).
      expect(result!.cluster.blindspot_side).toBeNull();
      // Lets the page distinguish this from a genuine non-blindspot so it
      // can explain the withdrawal instead of silently changing wording.
      expect(result!.blindspotSuppressed).toBe(true);
      expect(feedHealthMock.shouldSuppressBlindspot).toHaveBeenCalledWith(
        "iktidar",
        health,
      );

      const suppressionLogs = logSpy.mock.calls.filter((args) =>
        String(args[0]).includes("[feed-health] suppressed blindspot"),
      );
      expect(suppressionLogs).toHaveLength(1);
      expect(suppressionLogs[0]?.[0]).toContain(
        "suppressed blindspot for cluster 11111111-1111-4111-8111-111111111111",
      );
      expect(suppressionLogs[0]?.[0]).toContain("muhalefet");
      expect(suppressionLogs[0]?.[0]).toContain("2/10 feeds healthy");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("leaves is_blindspot unaffected when health is null (unknown)", async () => {
    feedHealthMock.getZoneFeedHealth.mockResolvedValue(null);
    // Mirrors the real contract: shouldSuppressBlindspot is false whenever
    // health is null/undefined, regardless of zone.
    feedHealthMock.shouldSuppressBlindspot.mockImplementation(
      (_zone: string, health: unknown) => health != null,
    );

    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "opposition",
          bias_distribution: { opposition: 5 },
        }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");

      expect(result!.cluster.is_blindspot).toBe(true);
      // Passthrough: health unknown -> the DB-stored side is untouched
      // (mirrors politics-query.test.ts's null-health passthrough case).
      expect(result!.cluster.blindspot_side).toBe("opposition");
      expect(result!.blindspotSuppressed).toBe(false);
      const suppressionLogs = logSpy.mock.calls.filter((args) =>
        String(args[0]).includes("[feed-health] suppressed blindspot"),
      );
      expect(suppressionLogs).toHaveLength(0);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("never calls shouldSuppressBlindspot for a cluster that isn't already a blindspot", async () => {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ is_blindspot: false, blindspot_side: null }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");

    expect(result!.cluster.is_blindspot).toBe(false);
    expect(feedHealthMock.shouldSuppressBlindspot).not.toHaveBeenCalled();
  });
});

describe("getClusterDetail blindspot recall veto (migration 071)", () => {
  function setVetoRow(veto: boolean | null | undefined) {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "pro_government",
          bias_distribution: { pro_government: 5 },
          ...(veto !== undefined ? { blindspot_recall_veto: veto } : {}),
        }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
  }

  it("selects blindspot_recall_veto on the cluster row", async () => {
    setVetoRow(false);
    await getClusterDetail("11111111-1111-4111-8111-111111111111");
    const clusterCall = callLog.find((c) => c.table === "clusters");
    const select = clusterCall!.steps.find((s) => s.method === "select");
    expect(String(select!.args[0])).toMatch(/\bblindspot_recall_veto\b/);
  });

  it("withdraws the claim, flags blindspotRecallVetoed, and never asks feed health", async () => {
    setVetoRow(true);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
      expect(result!.cluster.is_blindspot).toBe(false);
      expect(result!.cluster.blindspot_side).toBeNull();
      expect(result!.blindspotRecallVetoed).toBe(true);
      // A matching fact, not a feed outage.
      expect(result!.blindspotSuppressed).toBe(false);
      expect(feedHealthMock.getZoneFeedHealth).not.toHaveBeenCalled();
      expect(feedHealthMock.shouldSuppressBlindspot).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(
        "[recall-veto] withdrew blindspot for cluster 11111111-1111-4111-8111-111111111111",
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it.each([
    ["false", false],
    ["null", null],
    ["absent (pre-071 row)", undefined],
  ])("keeps the blindspot and runs the feed-health gate when the veto is %s", async (_l, veto) => {
    setVetoRow(veto);
    const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
    expect(result!.cluster.is_blindspot).toBe(true);
    expect(result!.cluster.blindspot_side).toBe("pro_government");
    expect(result!.blindspotRecallVetoed).toBe(false);
    expect(feedHealthMock.getZoneFeedHealth).toHaveBeenCalledTimes(1);
  });

  it("feed-health suppression still works for a non-vetoed blindspot (regression)", async () => {
    setVetoRow(false);
    feedHealthMock.getZoneFeedHealth.mockResolvedValue({
      iktidar: { total: 10, healthy: 9, healthyShare: 0.9, degraded: false },
      muhalefet: { total: 10, healthy: 2, healthyShare: 0.2, degraded: true },
      bagimsiz: { total: 5, healthy: 5, healthyShare: 1, degraded: false },
    });
    feedHealthMock.shouldSuppressBlindspot.mockReturnValue(true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await getClusterDetail("11111111-1111-4111-8111-111111111111");
      expect(result!.cluster.is_blindspot).toBe(false);
      expect(result!.blindspotSuppressed).toBe(true);
      expect(result!.blindspotRecallVetoed).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// h106-blindspotbadges-1: clusters.blindspot_recall_suspect (migration 064) says
// Jev's recall stage matched a silent-side article with this cluster's event.
// The detail reads the flag and, only then, asks which zones Jev matched; it
// returns the ones the page shows as an empty column (no voting member), so the
// framing comparison can stop printing absolute silence there. The claim, the
// veto and every count are unchanged; a failed lookup is today's page.
// ---------------------------------------------------------------------------

describe("getClusterDetail recall-matched zones (h106-blindspotbadges-1)", () => {
  const ID = "11111111-1111-4111-8111-111111111111";

  /** Five voting İktidar outlets (the BLINDSPOT.minSources floor) and anything extra, flagged or not. */
  function setRow(
    suspect: boolean | null | undefined,
    extraMembers: Array<ReturnType<typeof mkEmbeddedMember>> = [],
    rowOverrides: Record<string, unknown> = {},
  ) {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "pro_government",
          bias_distribution: { pro_government: 3, gov_leaning: 2 },
          // Old enough that the feed delay is not what this test is about.
          first_published: "2026-04-10T08:00:00Z",
          ...(suspect !== undefined ? { blindspot_recall_suspect: suspect } : {}),
          ...rowOverrides,
        }),
        error: null,
      },
    };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "g1", "2026-04-17T10:00:00Z", { source: { bias: "pro_government" } }),
          mkEmbeddedMember("a2", "g2", "2026-04-17T09:00:00Z", { source: { bias: "pro_government" } }),
          mkEmbeddedMember("a3", "g3", "2026-04-17T08:30:00Z", { source: { bias: "pro_government" } }),
          mkEmbeddedMember("a4", "g4", "2026-04-17T08:20:00Z", { source: { bias: "gov_leaning" } }),
          mkEmbeddedMember("a5", "g5", "2026-04-17T08:10:00Z", { source: { bias: "gov_leaning" } }),
          ...extraMembers,
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };
  }

  it("selects blindspot_recall_suspect on the cluster row", async () => {
    setRow(false);
    await getClusterDetail(ID);
    const clusterCall = callLog.find((c) => c.table === "clusters");
    const select = clusterCall!.steps.find((s) => s.method === "select");
    expect(String(select!.args[0])).toMatch(/\bblindspot_recall_suspect\b/);
    // Next to the veto column, which stays selected.
    expect(String(select!.args[0])).toMatch(/\bblindspot_recall_veto\b/);
  });

  it.each([
    ["false", false],
    ["null", null],
    ["absent (a row before the column was read)", undefined],
  ])("never calls the lookup when the flag is %s, and reports no zones", async (_l, suspect) => {
    setRow(suspect);
    const result = await getClusterDetail(ID);
    expect(recallMock.fetchRecallMatchedZones).not.toHaveBeenCalled();
    expect(result!.recallMatchedZones).toEqual([]);
  });

  it("calls the lookup once, for this cluster only, with the capped reader client, when the flag is true", async () => {
    setRow(true);
    await getClusterDetail(ID);

    expect(recallMock.fetchRecallMatchedZones).toHaveBeenCalledTimes(1);
    const [client, ids] = recallMock.fetchRecallMatchedZones.mock.calls[0]!;
    expect(ids).toEqual([ID]);
    expect(typeof (client as { from?: unknown }).from).toBe("function");
    // Every client this module built is the capped reader one (the plain one throws).
    expect(clientFactories.createServerClient).not.toHaveBeenCalled();
  });

  it("only a literal true counts as the flag (a truthy string does not)", async () => {
    setRow("true" as unknown as boolean);
    await getClusterDetail(ID);
    expect(recallMock.fetchRecallMatchedZones).not.toHaveBeenCalled();
  });

  it("reports the matched zones that are empty columns on the page (the 0746c9d2 shape: İktidar voters only, Muhalefet matched)", async () => {
    setRow(true);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["muhalefet"]);
  });

  it("drops a matched zone that has a voting member: it is not an empty column", async () => {
    setRow(true, [mkEmbeddedMember("a6", "c1", "2026-04-17T08:00:00Z", { source: { bias: "center" } })]);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["bagimsiz", "muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["muhalefet"]);
  });

  it("a toplayıcı / niş member of a zone is not a voting member: that zone is still an empty column", async () => {
    setRow(true, [
      mkEmbeddedMember("a6", "n1", "2026-04-17T08:00:00Z", { source: { bias: "opposition", kind: "niche" } }),
      mkEmbeddedMember("a7", "n2", "2026-04-17T07:00:00Z", { source: { bias: "center", kind: "aggregator" } }),
    ]);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["bagimsiz", "muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
  });

  it("is computed on the de-duplicated voting members, one vote per source", async () => {
    // A second article of the same İktidar source changes nothing.
    setRow(true, [mkEmbeddedMember("a1b", "g1", "2026-04-17T11:00:00Z", { source: { bias: "pro_government" } })]);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["muhalefet"]);
    expect(result!.members).toHaveLength(5);
  });

  it("a cluster with no voting member is still looked up once flagged; every matched zone is then an empty column (moot: the page draws no framing block there)", async () => {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({ is_blindspot: false, blindspot_recall_suspect: true, bias_distribution: {} }),
        error: null,
      },
    };
    responses.cluster_articles = {
      returns: {
        data: [mkEmbeddedMember("a1", "n1", "2026-04-17T10:00:00Z", { source: { bias: "opposition", kind: "niche" } })],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(recallMock.fetchRecallMatchedZones).toHaveBeenCalledTimes(1);
    expect(result!.recallMatchedZones).toEqual(["muhalefet"]);
  });

  it("fails open: an empty lookup answer is today's page (no zones)", async () => {
    setRow(true);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map());

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual([]);
    expect(result!.cluster.is_blindspot).toBe(true);
  });

  it("keeps the claim, the veto and the counts exactly as without the flag", async () => {
    setRow(false);
    const without = await getClusterDetail(ID);

    __resetCacheResilienceForTests();
    setRow(true);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["bagimsiz", "muhalefet"]]]));
    const withFlag = await getClusterDetail(ID);

    expect(withFlag!.cluster).toEqual(without!.cluster);
    expect(withFlag!.members).toEqual(without!.members);
    expect(withFlag!.blindspotSuppressed).toBe(without!.blindspotSuppressed);
    expect(withFlag!.blindspotRecallVetoed).toBe(without!.blindspotRecallVetoed);
  });

  it("still asks once for a vetoed AND flagged cluster, and reports every empty column (h196-blindspot-1: the veto's superset of Jev's ['muhalefet'])", async () => {
    setRow(true, [], { blindspot_recall_veto: true });
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["muhalefet"]]]));
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await getClusterDetail(ID);

      expect(result!.blindspotRecallVetoed).toBe(true);
      expect(result!.cluster.is_blindspot).toBe(false);
      expect(recallMock.fetchRecallMatchedZones).toHaveBeenCalledTimes(1);
      expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("an unknown cluster never reaches the lookup", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };

    const result = await getClusterDetail(ID);

    expect(result).toBeNull();
    expect(recallMock.fetchRecallMatchedZones).not.toHaveBeenCalled();
  });

  it("the reported zones are a plain array that survives the cache payload", async () => {
    setRow(true);
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(JSON.parse(JSON.stringify(result)).recallMatchedZones).toEqual(["muhalefet"]);
  });
});

// ---------------------------------------------------------------------------
// h196-blindspot-1: a VETOED claim (migration 071) means the system itself found
// a same-event headline from the silent side in another cluster. The page then
// withdraws the "Kör nokta" ribbon, so it must not state that side's silence
// flatly either: every EMPTY voting column that is not the dominant one gets the
// "benzer haber başka kümede olabilir" qualifier (recallMatchedZones), without a
// Jev read (the veto is the evidence) and without ever qualifying a column that
// has headlines. Not-vetoed clusters (recount-withdrawn, pending, plain) are
// unchanged.
// ---------------------------------------------------------------------------

describe("getClusterDetail vetoed claim qualifies every empty column (h196-blindspot-1)", () => {
  const ID = "11111111-1111-4111-8111-111111111111";

  /** Five voting İktidar outlets (the BLINDSPOT.minSources floor) plus anything extra. */
  function setVetoedRow(
    extraMembers: Array<ReturnType<typeof mkEmbeddedMember>> = [],
    rowOverrides: Record<string, unknown> = {},
  ) {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "pro_government",
          bias_distribution: { pro_government: 3, gov_leaning: 2 },
          // Old enough that the feed delay is not what this test is about.
          first_published: "2026-04-10T08:00:00Z",
          blindspot_recall_veto: true,
          blindspot_recall_suspect: false,
          ...rowOverrides,
        }),
        error: null,
      },
    };
    responses.cluster_articles = {
      returns: {
        data: [
          mkEmbeddedMember("a1", "g1", "2026-04-17T10:00:00Z", { source: { bias: "pro_government" } }),
          mkEmbeddedMember("a2", "g2", "2026-04-17T09:00:00Z", { source: { bias: "pro_government" } }),
          mkEmbeddedMember("a3", "g3", "2026-04-17T08:30:00Z", { source: { bias: "pro_government" } }),
          mkEmbeddedMember("a4", "g4", "2026-04-17T08:20:00Z", { source: { bias: "gov_leaning" } }),
          mkEmbeddedMember("a5", "g5", "2026-04-17T08:10:00Z", { source: { bias: "gov_leaning" } }),
          ...extraMembers,
        ],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };
  }

  let infoSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    infoSpy.mockRestore();
  });

  it("(a) vetoed, not flagged, İktidar voters only: both silent columns are qualified, with no Jev read", async () => {
    setVetoedRow();

    const result = await getClusterDetail(ID);

    expect(result!.blindspotRecallVetoed).toBe(true);
    expect(result!.cluster.is_blindspot).toBe(false);
    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
    expect(recallMock.fetchRecallMatchedZones).not.toHaveBeenCalled();
  });

  it("(b) one voting Muhalefet member: that column has a headline and is never qualified", async () => {
    setVetoedRow([
      mkEmbeddedMember("a6", "m1", "2026-04-17T08:00:00Z", { source: { bias: "opposition" } }),
    ]);

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["bagimsiz"]);
    expect(recallMock.fetchRecallMatchedZones).not.toHaveBeenCalled();
  });

  it("a Muhalefet-dominant vetoed page qualifies İktidar and Bağımsız, in sorted order", async () => {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "opposition",
          bias_distribution: { opposition: 5 },
          first_published: "2026-04-10T08:00:00Z",
          blindspot_recall_veto: true,
        }),
        error: null,
      },
    };
    responses.cluster_articles = {
      returns: {
        data: ["a1", "a2", "a3", "a4", "a5"].map((a, i) =>
          mkEmbeddedMember(a, `m${i}`, `2026-04-17T0${i}:00:00Z`, { source: { bias: "opposition" } }),
        ),
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "iktidar"]);
  });

  it("a toplayıcı / niş member is not a voting member: its zone stays an empty column", async () => {
    setVetoedRow([
      mkEmbeddedMember("a6", "n1", "2026-04-17T08:00:00Z", { source: { bias: "opposition", kind: "niche" } }),
    ]);

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
  });

  it("is computed on the de-duplicated voting members, one vote per source", async () => {
    // A second article of the same Muhalefet source still leaves ONE voting member there.
    setVetoedRow([
      mkEmbeddedMember("a6", "m1", "2026-04-17T08:00:00Z", { source: { bias: "opposition" } }),
      mkEmbeddedMember("a6b", "m1", "2026-04-17T08:30:00Z", { source: { bias: "opposition" } }),
    ]);

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["bagimsiz"]);
  });

  it("(c) vetoed AND flagged: still exactly one Jev read, and the result is the superset of Jev's answer", async () => {
    setVetoedRow([], { blindspot_recall_suspect: true });
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map([[ID, ["muhalefet"]]]));

    const result = await getClusterDetail(ID);

    expect(recallMock.fetchRecallMatchedZones).toHaveBeenCalledTimes(1);
    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
  });

  it("(c) vetoed AND flagged with a failed Jev lookup still qualifies the empty columns (the veto is the evidence)", async () => {
    setVetoedRow([], { blindspot_recall_suspect: true });
    recallMock.fetchRecallMatchedZones.mockResolvedValue(new Map());

    const result = await getClusterDetail(ID);

    expect(recallMock.fetchRecallMatchedZones).toHaveBeenCalledTimes(1);
    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
  });

  it("(d) a claim that is not vetoed (veto false, null or absent) stays []", async () => {
    for (const veto of [false, null, undefined]) {
      __resetCacheResilienceForTests();
      setVetoedRow([], veto === undefined ? { blindspot_recall_veto: undefined } : { blindspot_recall_veto: veto });

      const result = await getClusterDetail(ID);

      expect(result!.blindspotRecallVetoed).toBe(false);
      expect(result!.recallMatchedZones).toEqual([]);
    }
    expect(recallMock.fetchRecallMatchedZones).not.toHaveBeenCalled();
  });

  it("(d) the veto flag on a row that never made a claim vetoes nothing: stays []", async () => {
    // applyRecallVeto only withdraws a REAL claim (is_blindspot true).
    setVetoedRow([], { is_blindspot: false, blindspot_side: null });

    const result = await getClusterDetail(ID);

    expect(result!.blindspotRecallVetoed).toBe(false);
    expect(result!.recallMatchedZones).toEqual([]);
  });

  it("(e) a recount-withdrawn claim (h63: stored flag fails the voting recount) is not a veto: stays []", async () => {
    // 5 İktidar + 3 Muhalefet voters: top share 5/8 < BLINDSPOT.dominantShare (0.8).
    setVetoedRow(
      ["m1", "m2", "m3"].map((s, i) =>
        mkEmbeddedMember(`b${i}`, s, `2026-04-17T07:0${i}:00Z`, { source: { bias: "opposition" } }),
      ),
      { blindspot_recall_veto: false },
    );

    const result = await getClusterDetail(ID);

    expect(result!.cluster.is_blindspot).toBe(false);
    expect(result!.blindspotRecallVetoed).toBe(false);
    expect(result!.recallMatchedZones).toEqual([]);
  });

  it("(e) a pending claim (first published < 24 h ago) is not a veto: stays []", async () => {
    setVetoedRow([], {
      blindspot_recall_veto: false,
      first_published: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });

    const result = await getClusterDetail(ID);

    expect(result!.cluster.is_blindspot).toBe(false);
    expect(result!.blindspotRecallVetoed).toBe(false);
    expect(result!.recallMatchedZones).toEqual([]);
  });

  it("a vetoed young cluster still outranks the delay: it is vetoed, so its empty columns are qualified", async () => {
    setVetoedRow([], { first_published: new Date(Date.now() - 60 * 60 * 1000).toISOString() });

    const result = await getClusterDetail(ID);

    expect(result!.blindspotRecallVetoed).toBe(true);
    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
  });

  it("a vetoed cluster with no voting member has no dominant zone: every column is empty (moot: the page draws no framing block)", async () => {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "pro_government",
          bias_distribution: { pro_government: 5 },
          blindspot_recall_veto: true,
        }),
        error: null,
      },
    };
    responses.cluster_articles = {
      returns: {
        data: [mkEmbeddedMember("a1", "n1", "2026-04-17T10:00:00Z", { source: { bias: "opposition", kind: "niche" } })],
        error: null,
      },
    };
    responses.sources = { returns: { data: [], error: null } };

    const result = await getClusterDetail(ID);

    expect(result!.recallMatchedZones).toEqual(["bagimsiz", "iktidar", "muhalefet"]);
  });

  it("changes only the wording field: the claim, the veto, the members and the counts are the same as without the veto qualifier", async () => {
    setVetoedRow();
    const vetoed = await getClusterDetail(ID);

    expect(vetoed!.cluster.is_blindspot).toBe(false);
    expect(vetoed!.cluster.blindspot_side).toBeNull();
    expect(vetoed!.blindspotSuppressed).toBe(false);
    expect(vetoed!.members).toHaveLength(5);
    // The veto stays a matching fact, not a feed outage.
    expect(feedHealthMock.getZoneFeedHealth).not.toHaveBeenCalled();
  });

  it("(f) the reported zones are a plain array that survives the cache payload", async () => {
    setVetoedRow();

    const result = await getClusterDetail(ID);

    expect(JSON.parse(JSON.stringify(result)).recallMatchedZones).toEqual(["bagimsiz", "muhalefet"]);
  });
});

// ---------------------------------------------------------------------------
// h37-content-1 — the cluster page, share card, embed and oEmbed all read this
// row, so the public claim waits BLINDSPOT.feedDelayHours here, like /blindspots.
// ---------------------------------------------------------------------------

describe("getClusterDetail blindspot feed delay (h37-content-1)", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const HOUR_MS = 60 * 60 * 1000;
  const NOW = Date.parse("2026-11-05T12:00:00.000Z");

  function setFlaggedRow(ageMs: number, overrides: Record<string, unknown> = {}) {
    responses.clusters = {
      maybeSingle: {
        data: mkClusterRow({
          is_blindspot: true,
          blindspot_side: "pro_government",
          blindspot_recall_veto: false,
          bias_distribution: { pro_government: 5 },
          first_published: new Date(NOW - ageMs).toISOString(),
          ...overrides,
        }),
        error: null,
      },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
  }

  let nowSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => {
    nowSpy.mockRestore();
  });

  it("holds back the claim for a flagged cluster 1 h old with healthy feeds: no isBlindspot, no side, no suppression flags, and the feed-health gate still runs once", async () => {
    setFlaggedRow(HOUR_MS);
    const result = await getClusterDetail(ID);
    expect(result!.cluster.is_blindspot).toBe(false);
    expect(result!.cluster.blindspot_side).toBeNull();
    expect(result!.blindspotSuppressed).toBe(false);
    expect(result!.blindspotRecallVetoed).toBe(false);
    // A held-back claim still asks the feed-health gate: a young cluster is
    // exactly the one a current outage touches (review fix).
    expect(feedHealthMock.getZoneFeedHealth).toHaveBeenCalledTimes(1);
  });

  it("keeps the feed-health note for a flagged cluster 1 h old whose silent pole is degraded: blindspotSuppressed true, still no claim, no side, not vetoed", async () => {
    const health = {
      iktidar: { total: 10, healthy: 9, healthyShare: 0.9, degraded: false },
      muhalefet: { total: 10, healthy: 2, healthyShare: 0.2, degraded: true },
      bagimsiz: { total: 5, healthy: 5, healthyShare: 1, degraded: false },
    };
    feedHealthMock.getZoneFeedHealth.mockResolvedValue(health);
    feedHealthMock.shouldSuppressBlindspot.mockImplementation((zone: string) => zone === "iktidar");
    setFlaggedRow(HOUR_MS);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await getClusterDetail(ID);
      expect(result!.cluster.is_blindspot).toBe(false);
      expect(result!.cluster.blindspot_side).toBeNull();
      expect(result!.blindspotSuppressed).toBe(true);
      expect(result!.blindspotRecallVetoed).toBe(false);
      expect(feedHealthMock.shouldSuppressBlindspot).toHaveBeenCalledWith("iktidar", health);
      const suppressionLogs = logSpy.mock.calls.filter((args) =>
        String(args[0]).includes("[feed-health] suppressed blindspot"),
      );
      expect(suppressionLogs).toHaveLength(1);
      expect(suppressionLogs[0]?.[0]).toContain(`suppressed blindspot for cluster ${ID}`);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("a flagged young cluster with no derivable dominant zone skips the feed-health fetch (nothing to ask about)", async () => {
    setFlaggedRow(HOUR_MS, { bias_distribution: {} });
    const result = await getClusterDetail(ID);
    expect(result!.cluster.is_blindspot).toBe(false);
    expect(result!.blindspotSuppressed).toBe(false);
    expect(feedHealthMock.getZoneFeedHealth).not.toHaveBeenCalled();
  });

  it("a vetoed young cluster and a never-flagged one still skip the feed-health fetch", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      setFlaggedRow(HOUR_MS, { blindspot_recall_veto: true });
      await getClusterDetail(ID);
      expect(feedHealthMock.getZoneFeedHealth).not.toHaveBeenCalled();

      __resetCacheResilienceForTests();
      setFlaggedRow(HOUR_MS, { is_blindspot: false, blindspot_side: null });
      await getClusterDetail(ID);
      expect(feedHealthMock.getZoneFeedHealth).not.toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("keeps the claim and the stored side for a cluster 25 h old, and runs the feed-health gate", async () => {
    setFlaggedRow(25 * HOUR_MS);
    const result = await getClusterDetail(ID);
    expect(result!.cluster.is_blindspot).toBe(true);
    expect(result!.cluster.blindspot_side).toBe("pro_government");
    expect(feedHealthMock.getZoneFeedHealth).toHaveBeenCalledTimes(1);
  });

  it("shows the claim at exactly BLINDSPOT.feedDelayHours old and holds it back one millisecond earlier", async () => {
    setFlaggedRow(BLINDSPOT.feedDelayHours * HOUR_MS);
    expect((await getClusterDetail(ID))!.cluster.is_blindspot).toBe(true);

    __resetCacheResilienceForTests();
    setFlaggedRow(BLINDSPOT.feedDelayHours * HOUR_MS - 1);
    expect((await getClusterDetail(ID))!.cluster.is_blindspot).toBe(false);
  });

  it("reads 'now' from the clock inside the fetch: the same row flips when the clock moves past the delay", async () => {
    setFlaggedRow(23 * HOUR_MS);
    expect((await getClusterDetail(ID))!.cluster.is_blindspot).toBe(false);

    __resetCacheResilienceForTests();
    nowSpy.mockReturnValue(NOW + 2 * HOUR_MS);
    // Same stored first_published as the row above (setFlaggedRow measures from
    // the fixed NOW), read 2 h later: now 25 h old.
    setFlaggedRow(23 * HOUR_MS);
    expect((await getClusterDetail(ID))!.cluster.is_blindspot).toBe(true);
  });

  it("still reports a vetoed young cluster as vetoed (the veto outranks the delay)", async () => {
    setFlaggedRow(HOUR_MS, { blindspot_recall_veto: true });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await getClusterDetail(ID);
      expect(result!.cluster.is_blindspot).toBe(false);
      expect(result!.blindspotRecallVetoed).toBe(true);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("does not touch a cluster that was never flagged, however young", async () => {
    setFlaggedRow(HOUR_MS, { is_blindspot: false, blindspot_side: null });
    const result = await getClusterDetail(ID);
    expect(result!.cluster.is_blindspot).toBe(false);
    expect(result!.cluster.blindspot_side).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// E3: UUID guard — a malformed id must never reach Supabase / the cache.
// ---------------------------------------------------------------------------

describe("getClusterDetail UUID guard", () => {
  it("returns null for a non-UUID id without issuing any query", async () => {
    callLog = [];
    const result = await getClusterDetail("not-a-uuid");
    expect(result).toBeNull();
    expect(callLog).toHaveLength(0);
  });

  it("accepts a well-formed UUID and proceeds to query", async () => {
    callLog = [];
    responses = {
      clusters: { maybeSingle: { data: null, error: null } },
    };
    const result = await getClusterDetail("123e4567-e89b-12d3-a456-426614174000");
    expect(result).toBeNull();
    expect(callLog.length).toBeGreaterThan(0);
  });
});

describe("migration 099 merged_into pass-through", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const TARGET = "22222222-2222-4222-8222-222222222222";

  async function detailWith(mergedInto: unknown) {
    responses.clusters = {
      maybeSingle: { data: mkClusterRow({ merged_into: mergedInto }), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    return getClusterDetail(ID);
  }

  it("selects merged_into on the cluster row", async () => {
    await detailWith(null);
    const clusterCall = callLog.find((c) => c.table === "clusters");
    const select = clusterCall!.steps.find((s) => s.method === "select");
    expect(String(select!.args[0])).toMatch(/\bmerged_into\b/);
  });

  it("exposes merged_into when it is a UUID different from the id", async () => {
    expect((await detailWith(TARGET))!.cluster.merged_into).toBe(TARGET);
  });

  it.each([[null], [undefined], [ID], ["not-a-uuid"], [42]])("exposes null for %j", async (v) => {
    expect((await detailWith(v))!.cluster.merged_into).toBeNull();
  });
});

// İlgili haberler needs the cluster's topic to pick a feed. It rides on the
// EXISTING cluster-row read (round-trip 1): one more column, not one more query.
describe("topic7 pass-through (related stories)", () => {
  const ID = "11111111-1111-4111-8111-111111111111";

  async function detailWith(topic7: unknown) {
    responses.clusters = {
      maybeSingle: { data: mkClusterRow({ topic7 }), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    return getClusterDetail(ID);
  }

  it("selects topic7 on the cluster row", async () => {
    await detailWith("ekonomi");
    const clusterCall = callLog.find((c) => c.table === "clusters");
    const select = clusterCall!.steps.find((s) => s.method === "select");
    expect(String(select!.args[0])).toMatch(/\btopic7\b/);
  });

  it("adds no query: the cluster row is still read exactly once", async () => {
    await detailWith("ekonomi");
    expect(clustersQueryCount()).toBe(1);
  });

  it("an unknown id still ends after that one read (h30-abuse-2 shape kept)", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    expect(await getClusterDetail(ID)).toBeNull();
    expect(callLog.map((c) => c.table)).toEqual(["clusters"]);
  });

  it.each([["ekonomi"], ["politika"], ["dunya"], ["genel"]])(
    "exposes %j as stored",
    async (v) => {
      expect((await detailWith(v))!.cluster.topic7).toBe(v);
    },
  );

  it.each([[null], [undefined], [42], [{}], [["ekonomi"]]])(
    "exposes null for %j",
    async (v) => {
      expect((await detailWith(v))!.cluster.topic7).toBeNull();
    },
  );
});

// ---------------------------------------------------------------------------
// Cold-read resilience (wave 2): capped client, failure cached for minutes
// only, and "a timeout is not a 404" via getClusterDetailOrThrow.
// ---------------------------------------------------------------------------

const GOOD_ID = "11111111-1111-4111-8111-111111111111";

// A LIVE cluster: complete read, and `updated_at` inside the settled window so
// the cached body picks `cluster-feed` (cost-2). mkClusterRow's own date is the
// file's fixed story date (2026-04-17) and is months in the past by now, which
// would otherwise make every "healthy" seed look like an archive entry.
function seedHealthyDetail(updatedAt: string = new Date().toISOString()) {
  responses.clusters = {
    maybeSingle: { data: mkClusterRow({ updated_at: updatedAt }), error: null },
  };
  responses.cluster_articles = { returns: { data: [], error: null } };
  responses.sources = { returns: { data: [], error: null } };
}

/** `updated_at` for a cluster that settled `days` ago. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * The narrowest input isSettledCluster actually reads. Cast rather than built
 * from a full fixture on purpose: if the function ever starts reading a second
 * field, this stops compiling instead of quietly passing a half-built detail.
 */
function mkDetailWithUpdatedAt(updatedAt: string) {
  return { cluster: { updated_at: updatedAt } } as unknown as Parameters<
    typeof isSettledCluster
  >[0];
}

function clustersQueryCount(): number {
  return callLog.filter((c) => c.table === "clusters").length;
}

describe("cluster detail read profile", () => {
  it("builds its data client with the capped createReaderClient, never the plain one", async () => {
    seedHealthyDetail();
    await getClusterDetail(GOOD_ID);
    expect(clientFactories.createReaderClient).toHaveBeenCalled();
    expect(clientFactories.createServerClient).not.toHaveBeenCalled();
  });
});

describe("cluster detail cache lifetime", () => {
  it("tags the entry before issuing any query", async () => {
    seedHealthyDetail();
    await getClusterDetail(GOOD_ID);
    expect(events[0]).toBe("cacheTag");
    expect(cacheTag).toHaveBeenCalledWith(`cluster-detail:${GOOD_ID}`, "clusters");
  });

  it("success: one cacheLife per cache body, source-directory (inner) then cluster-feed (outer)", async () => {
    seedHealthyDetail();
    await getClusterDetail(GOOD_ID);
    // The sources directory has its own `"use cache: remote"` body (inner,
    // runs first); the detail body is the outer one. One literal each.
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["source-directory"], ["cluster-feed"]]);
  });

  // cost-2 -------------------------------------------------------------------
  // A settled cluster takes the long window so a crawl of the archive is a
  // cache hit, not a re-render. Correctness rests on TAG invalidation
  // (cluster-detail:<id>), which these tests pin alongside the window.

  it("a cluster untouched past the settled threshold takes cluster-archive", async () => {
    seedHealthyDetail(daysAgo(8));
    await getClusterDetail(GOOD_ID);
    expect(vi.mocked(cacheLife).mock.calls).toEqual([
      ["source-directory"],
      ["cluster-archive"],
    ]);
  });

  it("still tags the settled entry per id, so a later change drops it at once", async () => {
    seedHealthyDetail(daysAgo(30));
    await getClusterDetail(GOOD_ID);
    expect(cacheTag).toHaveBeenCalledWith(`cluster-detail:${GOOD_ID}`, "clusters");
  });

  it("a cluster still inside the threshold keeps cluster-feed", async () => {
    seedHealthyDetail(daysAgo(6));
    await getClusterDetail(GOOD_ID);
    expect(cacheLife).toHaveBeenCalledWith("cluster-feed");
    expect(cacheLife).not.toHaveBeenCalledWith("cluster-archive");
  });

  it("settles exactly at the threshold, not a millisecond before", async () => {
    const now = Date.now();
    const justInside = new Date(now - SETTLED_AFTER_MS + 1000).toISOString();
    const justOutside = new Date(now - SETTLED_AFTER_MS - 1000).toISOString();
    expect(isSettledCluster(mkDetailWithUpdatedAt(justInside), now)).toBe(false);
    expect(isSettledCluster(mkDetailWithUpdatedAt(justOutside), now)).toBe(true);
  });

  it("a degraded read beats settled: sources down still caches for minutes", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    responses.clusters = {
      maybeSingle: { data: mkClusterRow({ updated_at: daysAgo(90) }), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = {
      returns: { data: null, error: { message: "sources boom" } },
    };
    const detail = await getClusterDetail(GOOD_ID);
    expect(detail!.sourcesUnavailable).toBe(true);
    expect(cacheLife).not.toHaveBeenCalledWith("cluster-archive");
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["minutes"], ["minutes"]]);
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("isSettledCluster: a missing cluster and an unparseable stamp are never settled", () => {
    const now = Date.now();
    expect(isSettledCluster(null, now)).toBe(false);
    expect(isSettledCluster(mkDetailWithUpdatedAt("not-a-date"), now)).toBe(false);
    expect(isSettledCluster(mkDetailWithUpdatedAt(""), now)).toBe(false);
  });

  it("a genuine missing row is a successful answer: cluster-feed, and no live retry", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    await expect(getClusterDetail(GOOD_ID)).resolves.toBeNull();
    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith("cluster-feed");
    expect(clustersQueryCount()).toBe(1);
  });

  it("failure: exactly one cacheLife, minutes (the live retry is uncached)", async () => {
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(getClusterDetail(GOOD_ID)).resolves.toBeNull();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith("minutes");
    expect(cacheLife).not.toHaveBeenCalledWith("cluster-feed");
    // cached attempt + live retry
    expect(clustersQueryCount()).toBe(2);
  });
});

describe("getClusterDetailOrThrow (a timeout is not a 404)", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("rejects when the cached attempt AND the live retry both time out", async () => {
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    await expect(getClusterDetailOrThrow(GOOD_ID)).rejects.toThrow(/AbortError/);
    // cached attempt + live retry, then the throw reaches the caller
    expect(clustersQueryCount()).toBe(2);
    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith("minutes");
  });

  it("rejects on a members-query failure too (a memberless detail must not render)", async () => {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = { returns: { data: null, error: { message: "members boom" } } };
    responses.sources = { returns: { data: [], error: null } };

    await expect(getClusterDetailOrThrow(GOOD_ID)).rejects.toThrow("members boom");
  });

  it("returns the detail when the live retry succeeds after a failed cached attempt", async () => {
    responses.clusters = {
      maybeSingleOnce: [TIMEOUT_RESULT],
      maybeSingle: { data: mkClusterRow(), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    const detail = await getClusterDetailOrThrow(GOOD_ID);
    expect(detail).not.toBeNull();
    expect(detail!.cluster.id).toBe(GOOD_ID);
    expect(clustersQueryCount()).toBe(2);
  });

  it("returns the cached detail without a live retry when the first attempt succeeds", async () => {
    seedHealthyDetail();
    const detail = await getClusterDetailOrThrow(GOOD_ID);
    expect(detail!.cluster.id).toBe(GOOD_ID);
    expect(clustersQueryCount()).toBe(1);
  });

  it("returns null (and does not throw) for a row that is genuinely missing", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    await expect(getClusterDetailOrThrow(GOOD_ID)).resolves.toBeNull();
    expect(clustersQueryCount()).toBe(1);
  });

  it("returns null for a non-UUID id without issuing any query", async () => {
    await expect(getClusterDetailOrThrow("not-a-uuid")).resolves.toBeNull();
    await expect(getClusterDetailOrThrow("")).resolves.toBeNull();
    expect(callLog).toHaveLength(0);
    expect(cacheLife).not.toHaveBeenCalled();
  });

  it("getClusterDetail keeps its never-throw contract on the same sustained timeout", async () => {
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };

    await expect(getClusterDetail(GOOD_ID)).resolves.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// W3 (h27-resilience-2): a failed sources-directory read must not be cached
// as a successful detail for the whole cluster-feed window, and a failed
// attempt plus a failed live retry serves the last good detail this instance
// saw (stale-if-error), with concurrent live retries sharing one read.
// ---------------------------------------------------------------------------

describe("cluster detail: sources-directory failure (partial read)", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  function seedSourcesDown() {
    responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = {
      returns: { data: null, error: { message: "sources boom" } },
    };
  }

  it("a sources error caches for 'minutes' only, never for the cluster-feed window", async () => {
    seedSourcesDown();
    const detail = await getClusterDetail(GOOD_ID);
    expect(detail!.sourcesUnavailable).toBe(true);
    // Inner (directory) and outer (detail) bodies both choose `minutes`.
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["minutes"], ["minutes"]]);
    expect(cacheLife).not.toHaveBeenCalledWith("cluster-feed");
    expect(cacheLife).not.toHaveBeenCalledWith("source-directory");
    // The detail itself was a successful read: no live retry.
    expect(clustersQueryCount()).toBe(1);
  });

  it("a healthy detail still caches for cluster-feed, with sourcesUnavailable false", async () => {
    seedHealthyDetail();
    const detail = await getClusterDetail(GOOD_ID);
    expect(detail!.sourcesUnavailable).toBe(false);
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["source-directory"], ["cluster-feed"]]);
  });

  it("a genuinely missing cluster stays a cluster-feed answer (null has no sourcesUnavailable)", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = {
      returns: { data: null, error: { message: "sources boom" } },
    };
    await expect(getClusterDetailOrThrow(GOOD_ID)).resolves.toBeNull();
    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith("cluster-feed");
  });

  it("getClusterDetailOrThrow also caches a sources error for 'minutes'", async () => {
    seedSourcesDown();
    const detail = await getClusterDetailOrThrow(GOOD_ID);
    expect(detail!.sourcesUnavailable).toBe(true);
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["minutes"], ["minutes"]]);
  });

  it("a sourcesUnavailable hit is not recorded as last-good", async () => {
    seedSourcesDown();
    await getClusterDetail(GOOD_ID);
    // Now the cluster read dies too: nothing good was remembered.
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    await expect(getClusterDetail(GOOD_ID)).resolves.toBeNull();
    await expect(getClusterDetailOrThrow(GOOD_ID)).rejects.toThrow(/AbortError/);
  });
});

describe("cluster detail: a degraded live copy never replaces the last good detail", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  /**
   * A complete detail is remembered from a cache hit; then the cache entry is
   * replaced by `{ ok: false }` (the cached attempt's clusters read times out
   * once) while the LIVE retry reads the cluster fine but loses the sources
   * directory: `sourcesUnavailable: true`, served to this request.
   */
  async function rememberGoodThenDegradedLive(read: typeof getClusterDetail) {
    seedHealthyDetail();
    const good = await read(GOOD_ID);
    expect(good!.sourcesUnavailable).toBe(false);

    responses.clusters = {
      maybeSingleOnce: [TIMEOUT_RESULT],
      maybeSingle: { data: mkClusterRow(), error: null },
    };
    responses.sources = { returns: { data: null, error: { message: "sources boom" } } };
    const degraded = await read(GOOD_ID);
    expect(degraded!.sourcesUnavailable).toBe(true);
    return good;
  }

  it("getClusterDetail still serves the complete detail when the outage turns total", async () => {
    const good = await rememberGoodThenDegradedLive(getClusterDetail);
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    const during = await getClusterDetail(GOOD_ID);
    expect(during).toBe(good);
    expect(during!.sourcesUnavailable).toBe(false);
  });

  it("getClusterDetailOrThrow still serves the complete detail when the outage turns total", async () => {
    const good = await rememberGoodThenDegradedLive(getClusterDetailOrThrow);
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    const during = await getClusterDetailOrThrow(GOOD_ID);
    expect(during).toBe(good);
    expect(during!.sourcesUnavailable).toBe(false);
  });

  it("a degraded live copy is not remembered when nothing good was", async () => {
    responses.clusters = {
      maybeSingleOnce: [TIMEOUT_RESULT],
      maybeSingle: { data: mkClusterRow(), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: null, error: { message: "sources boom" } } };
    const degraded = await getClusterDetail(GOOD_ID);
    expect(degraded!.sourcesUnavailable).toBe(true);
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    await expect(getClusterDetail(GOOD_ID)).resolves.toBeNull();
  });

  it("a complete live copy is still remembered", async () => {
    responses.clusters = {
      maybeSingleOnce: [TIMEOUT_RESULT],
      maybeSingle: { data: mkClusterRow(), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    const live = await getClusterDetail(GOOD_ID);
    expect(live!.sourcesUnavailable).toBe(false);
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    await expect(getClusterDetail(GOOD_ID)).resolves.toBe(live);
  });
});

describe("cluster detail: stale-if-error and single-flight", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  const OTHER_ID = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("getClusterDetail serves the last good detail when the attempt and the live retry both fail", async () => {
    seedHealthyDetail();
    const good = await getClusterDetail(GOOD_ID);
    expect(good!.cluster.id).toBe(GOOD_ID);

    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    const during = await getClusterDetail(GOOD_ID);
    expect(during).toBe(good);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[cluster-detail] serving last-good"),
    );
  });

  it("getClusterDetailOrThrow serves the last good detail instead of rejecting", async () => {
    seedHealthyDetail();
    const good = await getClusterDetailOrThrow(GOOD_ID);
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    await expect(getClusterDetailOrThrow(GOOD_ID)).resolves.toBe(good);
  });

  it("the last good detail is per cluster id", async () => {
    seedHealthyDetail();
    await getClusterDetail(GOOD_ID);
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    await expect(getClusterDetail(OTHER_ID)).resolves.toBeNull();
    await expect(getClusterDetailOrThrow(OTHER_ID)).rejects.toThrow(/AbortError/);
  });

  it("a genuinely missing cluster is never remembered and never served in place of an outage", async () => {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    await expect(getClusterDetailOrThrow(GOOD_ID)).resolves.toBeNull();
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    await expect(getClusterDetailOrThrow(GOOD_ID)).rejects.toThrow(/AbortError/);
  });

  it("an outage with nothing remembered still gives getClusterDetail null and getClusterDetailOrThrow a rejection", async () => {
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    await expect(getClusterDetail(GOOD_ID)).resolves.toBeNull();
    await expect(getClusterDetailOrThrow(GOOD_ID)).rejects.toThrow(/AbortError/);
  });

  it("10 concurrent callers of one id make ONE live retry", async () => {
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => getClusterDetail(GOOD_ID)),
    );
    expect(results.every((r) => r === null)).toBe(true);
    // 10 cached attempts + 1 shared live retry.
    expect(clustersQueryCount()).toBe(11);
  });

  it("different cluster ids never share a live retry", async () => {
    responses.clusters = { maybeSingle: TIMEOUT_RESULT };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    await Promise.all([getClusterDetail(GOOD_ID), getClusterDetail(OTHER_ID)]);
    // 2 cached attempts + 2 live retries.
    expect(clustersQueryCount()).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// h30-abuse-2: an unknown or case-varied cluster UUID must cost at most ONE
// clusters read, case variants must share one cache entry, and the 41 kB
// active-sources directory is read once per cache life through its own
// parameterless `"use cache: remote"` body, never per cluster id.
// ---------------------------------------------------------------------------

describe("cluster detail: case-folded key (h30-abuse-2)", () => {
  // A UUID with hex letters, so upper-casing it changes the string.
  const LOWER = "6ea8b39a-6ca7-4efe-ab30-71fdf1a2187b";
  const UPPER = LOWER.toUpperCase();
  const MIXED = "6EA8b39A-6ca7-4EFE-ab30-71FDF1a2187B";
  const OTHER_LOWER = "0f1e2d3c-4b5a-4968-8776-655443322110";

  function seedFor(id: string) {
    responses.clusters = { maybeSingle: { data: mkClusterRow({ id }), error: null } };
    responses.cluster_articles = {
      returns: {
        data: [mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z")],
        error: null,
      },
    };
    responses.sources = { returns: { data: [mkSource("s1")], error: null } };
  }

  /** The `.eq("id", ...)` argument of the Nth clusters query. */
  function clustersEqId(n: number): unknown {
    const calls = callLog.filter((c) => c.table === "clusters");
    return calls[n]?.steps.find((s) => s.method === "eq")?.args[1];
  }

  it("getClusterDetail(UPPER) queries clusters with the lower-case id, tags the lower-case key, and equals the lower-case result", async () => {
    seedFor(LOWER);
    const fromLower = await getClusterDetail(LOWER);
    const lowerEq = clustersEqId(0);
    vi.mocked(cacheTag).mockClear();
    callLog = [];

    const fromUpper = await getClusterDetail(UPPER);

    expect(lowerEq).toBe(LOWER);
    expect(clustersEqId(0)).toBe(LOWER);
    const memberEq = callLog
      .find((c) => c.table === "cluster_articles")!
      .steps.find((s) => s.method === "eq");
    expect(memberEq!.args).toEqual(["cluster_id", LOWER]);
    expect(cacheTag).toHaveBeenCalledWith(`cluster-detail:${LOWER}`, "clusters");
    expect(cacheTag).not.toHaveBeenCalledWith(`cluster-detail:${UPPER}`, "clusters");
    expect(fromUpper).not.toBeNull();
    expect(fromUpper).toEqual(fromLower);
  });

  it("getClusterDetailOrThrow(UPPER) does the same", async () => {
    seedFor(LOWER);
    const fromLower = await getClusterDetailOrThrow(LOWER);
    vi.mocked(cacheTag).mockClear();
    callLog = [];

    const fromUpper = await getClusterDetailOrThrow(UPPER);

    expect(clustersEqId(0)).toBe(LOWER);
    expect(cacheTag).toHaveBeenCalledWith(`cluster-detail:${LOWER}`, "clusters");
    expect(cacheTag).not.toHaveBeenCalledWith(`cluster-detail:${UPPER}`, "clusters");
    expect(fromUpper).not.toBeNull();
    expect(fromUpper).toEqual(fromLower);
  });

  it("a mixed-case spelling reaches PostgREST as the lower-case id too", async () => {
    seedFor(LOWER);
    await getClusterDetail(MIXED);
    expect(clustersEqId(0)).toBe(LOWER);
  });

  it("an upper-case id on the live-retry path is folded as well", async () => {
    responses.clusters = {
      maybeSingleOnce: [TIMEOUT_RESULT],
      maybeSingle: { data: mkClusterRow({ id: LOWER }), error: null },
    };
    responses.cluster_articles = { returns: { data: [], error: null } };
    responses.sources = { returns: { data: [], error: null } };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const detail = await getClusterDetail(UPPER);
      expect(detail!.cluster.id).toBe(LOWER);
    } finally {
      errorSpy.mockRestore();
    }
    // cached attempt (timed out) + live retry, both with the folded id.
    expect(clustersEqId(0)).toBe(LOWER);
    expect(clustersEqId(1)).toBe(LOWER);
  });

  it("case variants share ONE last-good entry (the stale-if-error key is folded)", async () => {
    seedFor(LOWER);
    const good = await getClusterDetail(LOWER);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      responses.clusters = { maybeSingle: TIMEOUT_RESULT };
      // The outage serves the entry remembered under the lower-case key to
      // the upper-case spelling; a different id still gets nothing.
      await expect(getClusterDetail(UPPER)).resolves.toBe(good);
      await expect(getClusterDetailOrThrow(UPPER)).resolves.toBe(good);
      await expect(getClusterDetail(OTHER_LOWER)).resolves.toBeNull();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("a malformed id is still rejected before any key is built", async () => {
    await expect(getClusterDetail(`${UPPER}x`)).resolves.toBeNull();
    await expect(getClusterDetailOrThrow(`${UPPER}x`)).resolves.toBeNull();
    expect(callLog).toHaveLength(0);
    expect(cacheTag).not.toHaveBeenCalled();
  });
});

describe("cluster detail: an unknown cluster costs ONE read (h30-abuse-2)", () => {
  const UNKNOWN = "0a1b2c3d-4e5f-4a6b-8c7d-9e8f7a6b5c4d";

  function seedUnknown() {
    responses.clusters = { maybeSingle: { data: null, error: null } };
    // Would be returned if (wrongly) read; the null path must not touch them.
    responses.cluster_articles = { returns: { data: [mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z")], error: null } };
    responses.sources = { returns: { data: [mkSource("s1")], error: null } };
  }

  it("getClusterDetail: only the clusters table is queried and the result is null", async () => {
    seedUnknown();
    await expect(getClusterDetail(UNKNOWN)).resolves.toBeNull();
    expect(callLog.map((c) => c.table)).toEqual(["clusters"]);
  });

  it("getClusterDetailOrThrow: only the clusters table is queried and the result is null", async () => {
    seedUnknown();
    await expect(getClusterDetailOrThrow(UNKNOWN)).resolves.toBeNull();
    expect(callLog.map((c) => c.table)).toEqual(["clusters"]);
  });

  it("an upper-case unknown id is the same single read", async () => {
    seedUnknown();
    await expect(getClusterDetail(UNKNOWN.toUpperCase())).resolves.toBeNull();
    expect(callLog.map((c) => c.table)).toEqual(["clusters"]);
  });

  it("an unknown id never opens (or tags) the sources directory", async () => {
    seedUnknown();
    await getClusterDetail(UNKNOWN);
    expect(cacheTag).not.toHaveBeenCalledWith("sources");
    // Only the outer detail body ran: a missing row is a cluster-feed answer.
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["cluster-feed"]]);
  });
});

describe("cluster detail: the sources directory is its own cache body (h30-abuse-2)", () => {
  it("a real cluster reads clusters first, then members and the directory", async () => {
    seedHealthyDetail();
    responses.sources = {
      returns: { data: [mkSource("s1"), mkSource("s2")], error: null },
    };
    const detail = await getClusterDetail(GOOD_ID);

    const tables = callLog.map((c) => c.table);
    expect(tables[0]).toBe("clusters");
    expect(tables.slice(1).sort()).toEqual(["cluster_articles", "sources"]);
    expect(tables).toHaveLength(3);
    expect(detail!.allSources.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(detail!.sourcesUnavailable).toBe(false);

    // The directory select is the plain column list (no member rights flags).
    const sourcesCall = callLog.find((c) => c.table === "sources")!;
    expect(sourcesCall.steps.find((s) => s.method === "select")!.args).toEqual([
      "id, name, slug, url, rss_url, bias, logo_url, active, kind",
    ]);
    expect(sourcesCall.steps.find((s) => s.method === "eq")!.args).toEqual(["active", true]);
    expect(sourcesCall.steps.find((s) => s.method === "order")!.args).toEqual(["name"]);
  });

  it("the cluster row is awaited before the members and directory are requested", async () => {
    seedHealthyDetail();
    await getClusterDetail(GOOD_ID);
    const fromEvents = events.filter((e) => e.startsWith("from:"));
    expect(fromEvents[0]).toBe("from:clusters");
    expect(fromEvents.slice(1).sort()).toEqual(["from:cluster_articles", "from:sources"]);
  });

  it("tags the directory 'sources', and its cacheLife is source-directory (inner) then cluster-feed (outer)", async () => {
    seedHealthyDetail();
    await getClusterDetail(GOOD_ID);
    expect(cacheTag).toHaveBeenCalledWith("sources");
    expect(cacheTag).toHaveBeenCalledWith(`cluster-detail:${GOOD_ID}`, "clusters");
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["source-directory"], ["cluster-feed"]]);
  });

  describe("when the directory read fails", () => {
    let errorSpy: ReturnType<typeof vi.spyOn>;
    let warnSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    });

    function seedDirectoryDown(error: { message: string } = { message: "sources boom" }) {
      responses.clusters = { maybeSingle: { data: mkClusterRow(), error: null } };
      responses.cluster_articles = {
        returns: { data: [mkEmbeddedMember("a1", "s1", "2026-04-17T10:00:00Z")], error: null },
      };
      responses.sources = { returns: { data: null, error } };
    }

    it("the detail still resolves with sourcesUnavailable and an empty directory, minutes inner and outer", async () => {
      seedDirectoryDown();
      const detail = await getClusterDetail(GOOD_ID);
      expect(detail).not.toBeNull();
      expect(detail!.sourcesUnavailable).toBe(true);
      expect(detail!.allSources).toEqual([]);
      expect(detail!.members).toHaveLength(1);
      expect(vi.mocked(cacheLife).mock.calls).toEqual([["minutes"], ["minutes"]]);
    });

    it("logs the failure with the established warn text", async () => {
      seedDirectoryDown({ message: "sources boom" });
      await getClusterDetail(GOOD_ID);
      expect(warnSpy).toHaveBeenCalledWith(
        "[cluster-detail] sources query error:",
        expect.stringContaining("sources boom"),
      );
    });

    it("the directory is not retried live: one sources query, one clusters query", async () => {
      seedDirectoryDown();
      await getClusterDetail(GOOD_ID);
      expect(callLog.filter((c) => c.table === "sources")).toHaveLength(1);
      expect(clustersQueryCount()).toBe(1);
    });

    it("a directory read that throws (not just an error envelope) degrades the same way", async () => {
      seedDirectoryDown();
      const realFactory = clientFactories.createReaderClient.getMockImplementation()!;
      clientFactories.createReaderClient.mockImplementation(() => {
        const client = realFactory();
        const from = client.from.bind(client);
        client.from = (table: string) => {
          if (table === "sources") throw new Error("sources client exploded");
          return from(table);
        };
        return client;
      });
      const detail = await getClusterDetail(GOOD_ID);
      expect(detail!.sourcesUnavailable).toBe(true);
      expect(detail!.allSources).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        "[cluster-detail] sources query error:",
        expect.stringContaining("sources client exploded"),
      );
    });
  });
});

describe("cluster detail: source-text guard for the directory cache body (h30-abuse-2)", () => {
  const SRC = readFileSync(
    fileURLToPath(new URL("./cluster-detail-query.ts", import.meta.url)),
    "utf8",
  );
  const SIGNATURE = "async function getActiveSourceDirectoryCached()";

  /** The text between the signature's opening brace and the next column-0 `}`. */
  function directoryBody(): string {
    const at = SRC.indexOf(SIGNATURE);
    expect(at, "getActiveSourceDirectoryCached must be declared parameterless").toBeGreaterThanOrEqual(0);
    const open = SRC.indexOf("{", at);
    const close = SRC.indexOf("\n}", open);
    expect(close).toBeGreaterThan(open);
    return SRC.slice(open + 1, close);
  }

  it("is declared once, with no parameters (one cache entry, whatever the cluster id)", () => {
    expect(SRC.indexOf(SIGNATURE)).toBeGreaterThanOrEqual(0);
    expect(SRC.indexOf(SIGNATURE, SRC.indexOf(SIGNATURE) + 1)).toBe(-1);
  });

  it('its body starts with "use cache: remote"', () => {
    expect(directoryBody().trimStart().startsWith('"use cache: remote"')).toBe(true);
  });

  it('calls cacheTag("sources") before attemptCached', () => {
    const body = directoryBody();
    const tag = body.indexOf('cacheTag("sources")');
    const attempt = body.indexOf("attemptCached(");
    expect(tag).toBeGreaterThanOrEqual(0);
    expect(attempt).toBeGreaterThan(tag);
  });

  it("chooses its lifetime after the attempt, one literal per call", () => {
    const body = directoryBody();
    const attempt = body.indexOf("attemptCached(");
    expect(body.indexOf('cacheLife("source-directory")')).toBeGreaterThan(attempt);
    expect(body.indexOf('cacheLife("minutes")')).toBeGreaterThan(attempt);
    expect(body.split("cacheLife(").length - 1).toBe(2);
  });

  it("the detail body is fed by it and the cluster row is read before it", () => {
    const fetchStart = SRC.indexOf("async function fetchClusterDetail(");
    expect(fetchStart).toBeGreaterThanOrEqual(0);
    const fetchBody = SRC.slice(fetchStart, SRC.indexOf("\n}\n", fetchStart));
    const clusterRead = fetchBody.indexOf('.from("clusters")');
    const directoryRead = fetchBody.indexOf("getActiveSourceDirectoryCached()");
    expect(clusterRead).toBeGreaterThanOrEqual(0);
    expect(directoryRead).toBeGreaterThan(clusterRead);
    // The directory is no longer read inline from fetchClusterDetail.
    expect(fetchBody).not.toContain('.from("sources")');
  });
});
