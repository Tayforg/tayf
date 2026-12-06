import { cacheLife } from "next/cache";

import { attemptCached, resolveCachedOrThrow } from "@/lib/cache-resilience";
import { escapeXml } from "@/lib/feeds/rss-builder";
import { createReaderClient } from "@/lib/supabase/server";
import { fetchLanguageIsolatedIds } from "@/lib/clusters/language-isolation-read";
import { getTopicCounts, TOPIC_SLUGS, type TopicSlug } from "@/lib/clusters/topic-query";
import { topicHubIndexable } from "@/lib/clusters/topic-page-robots";
import { hasIndexableTitle, servedClusterTitle } from "@/lib/seo/indexable-title";
import { THIN_SOURCE_MIN, THIN_SOURCE_WINDOW_DAYS, isThinSource } from "@/lib/seo/thin-source";
import { WEEK_ARCHIVE_MAX_WEEKS, shiftWeek, weekRange } from "@/lib/weekly/week-archive";
import { WEEK_ARCHIVE_FIRST, weekKeyFromMs } from "@/lib/weekly/week-key";

// seo-share — sitemap index + monthly cluster sitemaps + Google News
// sitemap. Replaces the single-file `src/app/sitemap.ts` (CLUSTER_LIMIT =
// 1000, ~5 days of coverage) with a sitemap index fanning out to one
// /sitemaps/clusters-YYYY-MM.xml per calendar month, a /sitemaps/news.xml
// (Google News sitemap: article_count >= 3, published within the last
// 48h), and /sitemaps/sources.xml for the active /source/<slug> pages that
// delivered an article in the last 7 days (silent ones are `noindex` and are
// left out, see thin-source.ts), and /sitemaps/hubs.xml for the indexable entity hubs (built in hub-sitemap.ts,
// which this file deliberately does not import).
//
// The cluster lists (the month files and the news file) hold only clusters the
// page itself offers to the index: article_count >= 2 (3 for news), not archived,
// and a served title that is not a question or an SEO explainer (h34-reader-2:
// the page marks such a cluster `noindex`, so listing it would be a Search
// Console "Submitted URL marked noindex" error). The title test is
// hasIndexableTitle (indexable-title.ts) on `title_tr_neutral ?? title_tr`, done
// in JS on the rows read: the explainer phrases are folded matches PostgREST
// cannot express, and paging stays by rows read. The news file alone also leaves
// out a cluster whose every member is an English-language outlet, because its
// entries all declare <news:language>tr</news:language> (h118-english-1).
//
// Every DB-backed builder below THROWS on a Supabase error instead of
// returning an empty result — an empty-but-cached sitemap would silently
// de-index a whole month or the entire news feed for as long as the cache
// entry lives. The route handler (src/app/sitemaps/[file]/route.ts) turns
// that throw into a 503 + Retry-After instead of a 200 with zero <url>s.
//
// The throw happens OUTSIDE the cache (a throw inside a "use cache" body fails
// `next build`'s prerender, and the lifetime must be chosen after the read's
// outcome is known). Each DB builder is three pieces:
//   readXSitemapXml          the raw read. THROWS on a Supabase error.
//   getXSitemapXmlCached     the "use cache" body: attemptCached around the
//                            read, then ONE cacheLife -- the revalidate window
//                            on success, "minutes" for a failed attempt, so the
//                            failure sentinel lives for minutes, not an hour.
//   getXSitemapXml           exported, uncached: resolveCachedOrThrow. A hit
//                            returns the XML; a failed attempt awaits the
//                            request scope and reads live once more; a
//                            still-failing read rejects (the route sends 503).
// getCurrentSitemapMonth / getSitemapIndexXml / getStaticSitemapXmlCached read
// nothing from the outside world (a clock and a pure render), so they stay
// plain cached bodies, exempt by name in tests/guards/cache-life-after-attempt.
// static.xml does need one read (the /konu hub counts, see getStaticSitemapXml),
// so it is split the same way: the exported getStaticSitemapXml is uncached and
// reads the counts through getTopicCounts (a resolveCachedOrRetry getter, which
// must never run inside a "use cache" body), then hands the result to the pure
// cached renderer as an argument.

/** First calendar month with any non-archived, article_count >= 2 cluster.
 *  V1 (SBQ, 2026-09-28): min(first_published) among those rows is
 *  2026-04, with 0 nulls — so there is no "unknown month" bucket to fold
 *  into the current month. */
export const SITEMAP_FIRST_MONTH = "2026-04";

export const NEWS_WINDOW_HOURS = 48;
export const NEWS_MIN_ARTICLES = 3;
export const NEWS_LIMIT = 1000;

/** PostgREST's per-request row cap; `.range()` pages in chunks of this size. */
export const PAGE_SIZE = 1000;

/** Sitemap protocol caps a single file at 50,000 <url> entries. */
export const MAX_PAGES = 50;

// Verified at implementation time (2026-09-28) by reading each page's own
// `metadata`/`generateMetadata`: none of these three set `robots: noindex`,
// so all three are eligible for the static sitemap. Re-verified 2026-11-02 for
// the two additions in BASE_STATIC_ROUTES/getStaticSitemapXml: /gelistirici and
// every /hafta/<week> from WEEK_ARCHIVE_FIRST are `index, follow` with a self
// canonical (the current week is not listed: it is the rolling /hafta page). /oyun and
// /ekonomi/[ticker] are deliberately EXCLUDED, by choice and not because they
// are noindex: the ticker pages of traded companies are indexable (they carry
// a self canonical and og tags, and crawlers reach them through the chips on
// /ekonomi and the headlines), they are just not listed here, because 600+
// near-identical price pages would crowd out the news URLs. Only the thin ones
// (no company row, shares_traded false, a code under 4 characters, KTEST — see
// isThinTicker in lib/finance/ticker-index.ts) are `robots: noindex, follow`,
// and the not-found / unknown shells are noindex with no canonical. /oyun is a
// game surface that never belongs in crawl discovery. If any of
// these five pages' robots metadata changes, re-check this list by hand;
// it is intentionally not derived at build/runtime to keep this file
// DB-free and import-side-effect-free (the candidate pages pull in
// finance/game query modules that should not run at sitemap build time).
const STATIC_OPTIONAL_ROUTES: readonly string[] = ["/trends", "/timeline", "/ekonomi"];

// "Today's" static route list, unchanged from the old src/app/sitemap.ts
// (minus the dynamic cluster rows, which now live in the monthly files).
const BASE_STATIC_ROUTES: ReadonlyArray<{
  path: string;
  changefreq: string;
  priority: number;
}> = [
  { path: "/", changefreq: "hourly", priority: 1 },
  { path: "/blindspots", changefreq: "hourly", priority: 0.9 },
  { path: "/sources", changefreq: "daily", priority: 0.7 },
  { path: "/kaynaklar/durum", changefreq: "hourly", priority: 0.6 },
  { path: "/durum", changefreq: "hourly", priority: 0.4 },
  { path: "/metodoloji", changefreq: "monthly", priority: 0.5 },
  { path: "/gelistirici", changefreq: "monthly", priority: 0.4 },
  { path: "/kalite", changefreq: "daily", priority: 0.5 },
  { path: "/duzeltmeler", changefreq: "daily", priority: 0.4 },
  { path: "/hafta", changefreq: "daily", priority: 0.6 },
  // Pack C ("Konu"): the /konu index, always listed. The hub slugs (TOPIC_SLUGS)
  // are added in getStaticSitemapXml, one per hub whose page 1 is indexable
  // (sitemapTopicSlugs). politika is deliberately absent — it 308s to "/" and
  // is not a hub.
  { path: "/konu", changefreq: "daily", priority: 0.6 },
  // Entity hubs (roadmap G2): the /gundem index only. The indexable
  // /gundem/<key> hubs are listed in /sitemaps/hubs.xml (hub-sitemap.ts), which
  // applies the page's own thin-hub rule so a sitemap never submits a URL the
  // page itself asks crawlers to skip. This file keeps no entity code.
  { path: "/gundem", changefreq: "daily", priority: 0.5 },
];

export type ParsedSitemapFile =
  | "static"
  | "sources"
  | "news"
  | "hubs"
  | { month: string };

export interface SitemapUrlEntry {
  loc: string;
  lastmod?: string;
  changefreq?: string;
  priority?: number;
}

export interface NewsUrlEntry {
  loc: string;
  title: string;
  publishedAt: string;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// One XML escaper for the whole repo: it lives in the RSS builder and strips
// everything XML 1.0 forbids (C0 controls, U+FFFE/U+FFFF, lone surrogates)
// before escaping the five entities. A raw illegal character anywhere in a
// feed-sourced title would otherwise produce a document no XML parser accepts.
// tests/guards/xml-escaper-single-source.test.ts forbids a second definition.
export { escapeXml };

function urlEntryXml(entry: SitemapUrlEntry): string {
  const parts = [`<loc>${escapeXml(entry.loc)}</loc>`];
  if (entry.lastmod) parts.push(`<lastmod>${escapeXml(entry.lastmod)}</lastmod>`);
  if (entry.changefreq) parts.push(`<changefreq>${escapeXml(entry.changefreq)}</changefreq>`);
  if (entry.priority !== undefined) parts.push(`<priority>${entry.priority}</priority>`);
  return `<url>${parts.join("")}</url>`;
}

export function renderUrlset(entries: SitemapUrlEntry[]): string {
  const body = entries.map(urlEntryXml).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`;
}

export function renderNewsUrlset(entries: NewsUrlEntry[]): string {
  const body = entries
    .map((entry) => {
      const news =
        `<news:news>` +
        `<news:publication><news:name>Tayf</news:name><news:language>tr</news:language></news:publication>` +
        `<news:publication_date>${escapeXml(entry.publishedAt)}</news:publication_date>` +
        `<news:title>${escapeXml(entry.title)}</news:title>` +
        `</news:news>`;
      return `<url><loc>${escapeXml(entry.loc)}</loc>${news}</url>`;
    })
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">` +
    `${body}</urlset>`
  );
}

export function renderSitemapIndex(locs: string[]): string {
  const body = locs.map((loc) => `<sitemap><loc>${escapeXml(loc)}</loc></sitemap>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</sitemapindex>`;
}

/** Parses a 'YYYY-MM' string into its numeric parts. Callers own validating
 *  the string shape (this file only ever builds/consumes it internally). */
function parseYearMonth(yearMonth: string): { year: number; month: number } {
  const parts = yearMonth.split("-");
  const year = Number(parts[0] ?? NaN);
  const month = Number(parts[1] ?? NaN);
  return { year, month };
}

/** Inclusive list of 'YYYY-MM' strings from `first` through `last`. */
export function monthsBetween(first: string, last: string): string[] {
  const { year: firstYear, month: firstMonth } = parseYearMonth(first);
  const { year: lastYear, month: lastMonth } = parseYearMonth(last);

  const months: string[] = [];
  let year = firstYear;
  let month = firstMonth;

  while (year < lastYear || (year === lastYear && month <= lastMonth)) {
    months.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }

  return months;
}

const MONTH_FILE_RE = /^clusters-(\d{4})-(\d{2})\.xml$/;

/** Last calendar year a month file is accepted for. The route handler maps a
 *  parse failure to 404 but a valid month to a DB read, so without a ceiling
 *  /sitemaps/clusters-9999-12.xml is "valid", reads nothing and (when the
 *  read hiccups) answers 503. 2100 stays far beyond any real month while
 *  keeping the parser pure (no clock): 2099-01 and 2100-12 still parse. */
export const SITEMAP_LAST_YEAR = 2100;

/** Parses a `/sitemaps/[file]` path segment. Returns `null` for anything
 *  that is not exactly one of the fixed files or a valid month file — this
 *  is also the path-traversal guard, since the regex is fully anchored and
 *  admits no `/` or `.` beyond the one before `xml`. */
export function parseSitemapFile(file: string): ParsedSitemapFile | null {
  if (file === "static.xml") return "static";
  if (file === "sources.xml") return "sources";
  if (file === "news.xml") return "news";
  if (file === "hubs.xml") return "hubs";

  const match = MONTH_FILE_RE.exec(file);
  if (!match) return null;

  const [, yearStr, monthStr] = match;
  const monthNum = Number(monthStr);
  if (monthNum < 1 || monthNum > 12) return null;
  if (Number(yearStr) > SITEMAP_LAST_YEAR) return null;

  const month = `${yearStr}-${monthStr}`;
  // No clock-based upper bound: a future month up to SITEMAP_LAST_YEAR renders
  // an empty urlset (keeps Date out of this pure, synchronous parser).
  if (month < SITEMAP_FIRST_MONTH) return null;

  return { month };
}

function monthRangeUtc(month: string): { start: string; end: string } {
  const { year, month: monthNum } = parseYearMonth(month);
  const start = new Date(Date.UTC(year, monthNum - 1, 1));
  const nextMonthYear = monthNum === 12 ? year + 1 : year;
  const nextMonthNum = monthNum === 12 ? 1 : monthNum + 1;
  const end = new Date(Date.UTC(nextMonthYear, nextMonthNum - 1, 1));
  return { start: start.toISOString(), end: end.toISOString() };
}

// ---------------------------------------------------------------------------
// Cached builders
// ---------------------------------------------------------------------------

/** The UTC `YYYY-MM` key of an instant. Sitemap months are UTC, matching
 *  `monthRangeUtc` below. */
export function utcMonthKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The current UTC month, as the route handler needs it to tell a CLOSED
 *  month (long CDN cache) from the current one. The handler itself must not
 *  read the clock (Next 16 prerender rule), so the read lives in this
 *  `"use cache"` function. The hour of cache lag is harmless and errs on the
 *  safe side: for up to an hour after a month boundary the just-closed
 *  month still looks "current" and keeps the short cache header, never the
 *  other way round. */
export async function getCurrentSitemapMonth(): Promise<string> {
  "use cache";
  cacheLife({ revalidate: 3600 });

  return utcMonthKey(Date.now());
}

/** How far back the sitemap index advertises cluster months (cost-3).
 *
 *  Every request from a UA in `htmlLimitedBots` is an uncached full render:
 *  measured on prod 2026-12-06, Googlebot and GPTBot get
 *  `X-Vercel-Cache: BYPASS` + `Cache-Control: private, no-cache, no-store` on
 *  every page, ~56 KB brotli each, while a browser UA and the non-blocking
 *  bots get a CDN HIT. Route caching cannot change that — the bypass is a
 *  per-UA matcher `next build` writes into prerender-manifest.json. So the
 *  only lever on crawl-driven Fast Origin Transfer is how many URLs we invite
 *  bots to walk, and the index advertised 38,003 of them (37,664 clusters).
 *
 *  What this does NOT do: the month files themselves stay reachable.
 *  `parseSitemapFile` still accepts every month from SITEMAP_FIRST_MONTH, and
 *  the cluster pages stay crawlable and indexable with self canonicals. An
 *  archive URL already in the index keeps working and keeps ranking; it just
 *  loses its discovery path, so the archive decays out of the index over
 *  months instead of being de-indexed. Lower this number to trade more of the
 *  archive's long tail for less transfer; raise it to buy the tail back. */
export const SITEMAP_INDEX_WINDOW_DAYS = 60;

/** The earliest month the index lists at `nowMs`: the UTC month containing
 *  `nowMs - SITEMAP_INDEX_WINDOW_DAYS`, floored at SITEMAP_FIRST_MONTH.
 *
 *  Month granularity means the real coverage is the window rounded UP to whole
 *  months — a 60-day window spans 3 calendar months on most days and never
 *  advertises less than the window itself. Pure, so sitemaps.test.ts can pin
 *  the boundary without a clock. */
export function sitemapIndexFirstMonth(nowMs: number): string {
  const earliest = utcMonthKey(nowMs - SITEMAP_INDEX_WINDOW_DAYS * 86_400_000);
  return earliest < SITEMAP_FIRST_MONTH ? SITEMAP_FIRST_MONTH : earliest;
}

/** No DB. Lists the 4 fixed files plus one clusters-YYYY-MM.xml per month from
 *  `sitemapIndexFirstMonth` through the current UTC month. The index route
 *  awaits `connection()` first, so this runs per request (not frozen at
 *  build) and a new month appears within the hour its cache entry lives. */
export async function getSitemapIndexXml(baseUrl: string): Promise<string> {
  "use cache";
  cacheLife({ revalidate: 3600 });

  // ONE clock read, shared by the window floor and the current-month ceiling.
  const now = Date.now();
  const months = monthsBetween(sitemapIndexFirstMonth(now), utcMonthKey(now));

  const locs = [
    `${baseUrl}/sitemaps/static.xml`,
    `${baseUrl}/sitemaps/sources.xml`,
    `${baseUrl}/sitemaps/hubs.xml`,
    `${baseUrl}/sitemaps/news.xml`,
    ...months.map((month) => `${baseUrl}/sitemaps/clusters-${month}.xml`),
  ];

  return renderSitemapIndex(locs);
}

/** How many completed past weeks static.xml lists. The /hafta nav links the
 *  same four, so a crawler finds each archive week from both places. */
export const SITEMAP_ARCHIVE_WEEKS = 4;

/** The completed ISO weeks static.xml submits at `nowMs`, newest first, each
 *  with the week's end as `lastmod` (a week never changes after it closes).
 *  A pure mirror of the loop in `getRecentWeekKeys` (week-archive.ts) so this
 *  file does not call that "use cache" function, which carries its own
 *  cacheLife; sitemaps.test.ts pins the two against each other. The current
 *  week is excluded: it is the rolling /hafta page and still changing. */
export function sitemapArchiveWeeks(nowMs: number): Array<{ key: string; lastmod: string }> {
  const out: Array<{ key: string; lastmod: string }> = [];
  let cursor = weekKeyFromMs(nowMs);
  for (let i = 0; i < WEEK_ARCHIVE_MAX_WEEKS && out.length < SITEMAP_ARCHIVE_WEEKS; i += 1) {
    const prev = shiftWeek(cursor, -1);
    if (!prev || prev < WEEK_ARCHIVE_FIRST) break;
    const range = weekRange(prev);
    if (!range) break;
    out.push({ key: prev, lastmod: range.endIso });
    cursor = prev;
  }
  return out;
}

/** The /konu hubs static.xml submits for `counts` (the 7-day cluster count per
 *  hub, from getTopicCounts), in TOPIC_SLUGS order: a hub is listed only when
 *  its page 1 is indexable (topicHubIndexable), because a thin hub serves
 *  `noindex, follow` and submitting it is a Search Console "Submitted URL marked
 *  noindex" error, as for the thin sources and the question-titled clusters.
 *  `null` (the counts could not be read) lists all six, which is what the file
 *  held before this rule: a sitemap must not drop URLs on a read blip. Pure. */
export function sitemapTopicSlugs(
  counts: Readonly<Record<TopicSlug, number>> | null,
): readonly TopicSlug[] {
  if (counts === null) return TOPIC_SLUGS;
  return TOPIC_SLUGS.filter((slug) => topicHubIndexable(counts[slug]));
}

/** The pure cached renderer behind getStaticSitemapXml: the static routes, the
 *  `hubSlugs` /konu hubs, the eligible optional pages and the past weekly
 *  archive. It reads nothing but a clock, which is legal inside this cache body
 *  (as in getSitemapIndexXml); the hub list arrives as an argument, so it is
 *  part of the cache key and a change in the list is a new entry at once. */
async function getStaticSitemapXmlCached(
  baseUrl: string,
  hubSlugs: readonly string[],
): Promise<string> {
  "use cache";
  cacheLife({ revalidate: 3600 });

  const entries: SitemapUrlEntry[] = [
    ...BASE_STATIC_ROUTES.map((route) => ({
      loc: `${baseUrl}${route.path}`,
      changefreq: route.changefreq,
      priority: route.priority,
    })),
    ...hubSlugs.map((slug) => ({
      loc: `${baseUrl}/konu/${slug}`,
      changefreq: "hourly",
      priority: 0.6,
    })),
    ...STATIC_OPTIONAL_ROUTES.map((path) => ({ loc: `${baseUrl}${path}` })),
    ...sitemapArchiveWeeks(Date.now()).map((week) => ({
      loc: `${baseUrl}/hafta/${week.key}`,
      lastmod: week.lastmod,
    })),
  ];

  return renderUrlset(entries);
}

/** Today's static routes + the /konu hubs whose page 1 is indexable + the
 *  eligible optional pages + the past weekly archive. One cached count read:
 *  getTopicCounts (the 7-day counts with the hub page's own filter, cached for
 *  the `cluster-feed` window) decides the hubs (sitemapTopicSlugs). It is a
 *  resolveCachedOrRetry getter, so it is awaited HERE, in the uncached wrapper,
 *  never inside the "use cache" renderer (tests/guards/cache-retry-prerender).
 *  The rendered file keeps its one revalidate:3600 window. getTopicCounts never
 *  throws for a data failure, so a read blip lists all six hubs rather than
 *  failing the file. */
export async function getStaticSitemapXml(baseUrl: string): Promise<string> {
  const hubSlugs = sitemapTopicSlugs(await getTopicCounts());
  return getStaticSitemapXmlCached(baseUrl, hubSlugs);
}

/** One `sources` row of the existence probe. `recent` is the aliased
 *  `articles` embed: at most THIN_SOURCE_MIN rows, empty for a silent source. */
export interface SourceSitemapRow {
  slug: string;
  recent?: Array<{ id: string }> | null;
}

/** The /source/<slug> entries for sources.xml: every row with an article in the
 *  window. A silent source's page is `noindex` (thin-source.ts), so it is not
 *  submitted. Pure. */
export function sourcesSitemapEntries(
  rows: ReadonlyArray<SourceSitemapRow>,
  baseUrl: string,
): SitemapUrlEntry[] {
  return rows
    .filter((row) => !isThinSource(row.recent?.length ?? 0))
    .map((row) => ({ loc: `${baseUrl}/source/${row.slug}` }));
}

// Existence probe, the pattern of src/lib/sources/active-count.ts:
// `recent:articles(id)` with the embed filtered to the window and capped at
// THIN_SOURCE_MIN rows. The embed filter keeps every active parent and yields
// `recent: []` for a silent one, so one cheap index range scan per source
// (idx_articles_source_published) replaces a per-source count. The clock read
// is legal here: this runs inside the "use cache" body, or after the request
// scope was awaited on the live retry (like readNewsSitemapXml).
async function readSourcesSitemapXml(baseUrl: string): Promise<string> {
  const sinceIso = new Date(Date.now() - THIN_SOURCE_WINDOW_DAYS * 86_400_000).toISOString();

  const supabase = createReaderClient();
  const { data, error } = await supabase
    .from("sources")
    .select("slug, recent:articles(id)")
    .eq("active", true)
    .gte("recent.published_at", sinceIso)
    .limit(THIN_SOURCE_MIN, { referencedTable: "recent" })
    .returns<SourceSitemapRow[]>();

  if (error) {
    throw new Error(`sources sitemap query failed: ${error.message}`);
  }

  return renderUrlset(sourcesSitemapEntries(data ?? [], baseUrl));
}

async function getSourcesSitemapXmlCached(baseUrl: string) {
  "use cache";
  const r = await attemptCached("sources-sitemap", () => readSourcesSitemapXml(baseUrl));
  // One literal per call: Next 16.4 types cacheLife as single-literal overloads.
  if (r.ok) cacheLife({ revalidate: 3600 });
  else cacheLife("minutes");
  return r;
}

export async function getSourcesSitemapXml(baseUrl: string): Promise<string> {
  return resolveCachedOrThrow(
    "sources-sitemap",
    () => getSourcesSitemapXmlCached(baseUrl),
    () => readSourcesSitemapXml(baseUrl),
  );
}

interface NewsClusterRow {
  id: string;
  title_tr: string;
  title_tr_neutral: string | null;
  article_count: number;
  first_published: string;
}

async function readNewsSitemapXml(baseUrl: string): Promise<string> {
  const now = new Date();
  const since = new Date(now.getTime() - NEWS_WINDOW_HOURS * 3600 * 1000);

  const supabase = createReaderClient();
  const { data, error } = await supabase
    .from("clusters")
    .select("id, title_tr, title_tr_neutral, article_count, first_published")
    .eq("is_archived", false)
    .gte("article_count", NEWS_MIN_ARTICLES)
    .gte("first_published", since.toISOString())
    .lte("first_published", now.toISOString())
    .order("first_published", { ascending: false })
    .limit(NEWS_LIMIT)
    .returns<NewsClusterRow[]>();

  if (error) {
    throw new Error(`news sitemap query failed: ${error.message}`);
  }

  const rows = data ?? [];

  // h118-english-1: renderNewsUrlset declares <news:language>tr</news:language>
  // for every entry, so a cluster formed among English-language outlets only (its
  // title is English) is not submitted; the home feed and /rss.xml already leave
  // such clusters out. One bounded member-sources read over the rows listed, in
  // this same cache scope; it never throws, and a failure leaves the list as it
  // was. clusters-YYYY-MM.xml keeps every cluster: the page itself is indexable.
  const isolated = await fetchLanguageIsolatedIds(supabase, rows);

  const entries: NewsUrlEntry[] = rows
    .filter((row) => !isolated.has(row.id))
    .filter((row) => hasIndexableTitle(row))
    .map((row) => ({
      loc: `${baseUrl}/cluster/${row.id}`,
      title: servedClusterTitle(row),
      publishedAt: row.first_published,
    }));

  return renderNewsUrlset(entries);
}

async function getNewsSitemapXmlCached(baseUrl: string) {
  "use cache";
  const r = await attemptCached("news-sitemap", () => readNewsSitemapXml(baseUrl));
  if (r.ok) cacheLife({ revalidate: 600 });
  else cacheLife("minutes");
  return r;
}

export async function getNewsSitemapXml(baseUrl: string): Promise<string> {
  return resolveCachedOrThrow(
    "news-sitemap",
    () => getNewsSitemapXmlCached(baseUrl),
    () => readNewsSitemapXml(baseUrl),
  );
}

interface MonthClusterRow {
  id: string;
  updated_at: string;
  title_tr: string | null;
  title_tr_neutral: string | null;
}

async function readClustersMonthXml(baseUrl: string, month: string): Promise<string> {
  const { start, end } = monthRangeUtc(month);
  const supabase = createReaderClient();

  const entries: SitemapUrlEntry[] = [];

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const { data, error } = await supabase
      .from("clusters")
      .select("id, updated_at, title_tr, title_tr_neutral")
      .eq("is_archived", false)
      .gte("article_count", 2)
      .gte("first_published", start)
      .lt("first_published", end)
      .order("first_published", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
      .returns<MonthClusterRow[]>();

    if (error) {
      throw new Error(`clusters-${month} sitemap query failed: ${error.message}`);
    }

    const rows = data ?? [];
    for (const row of rows) {
      if (!hasIndexableTitle(row)) continue;
      entries.push({ loc: `${baseUrl}/cluster/${row.id}`, lastmod: row.updated_at });
    }

    if (rows.length < PAGE_SIZE) break;
  }

  return renderUrlset(entries);
}

async function getClustersMonthXmlCached(baseUrl: string, month: string) {
  "use cache";
  const r = await attemptCached("clusters-month-sitemap", () => readClustersMonthXml(baseUrl, month));
  if (r.ok) cacheLife({ revalidate: 3600 });
  else cacheLife("minutes");
  return r;
}

export async function getClustersMonthXml(baseUrl: string, month: string): Promise<string> {
  return resolveCachedOrThrow(
    "clusters-month-sitemap",
    () => getClustersMonthXmlCached(baseUrl, month),
    () => readClustersMonthXml(baseUrl, month),
  );
}
