// wsrv.nl image proxy URLs (cost-1).
//
// Why: /_next/image billed 164K transformations in a month against a 5K Hobby
// allowance. Tayf ingests ~10K articles/day and every one carries a distinct
// cover-image URL, so the optimizer can never amortise: each new article is a
// fresh transformation plus a cache write. No TTL or `sizes` tuning closes a
// 33x gap — the optimizer itself has to go.
//
// wsrv.nl (BSD-3, Cloudflare-fronted, free "as-is") does the same job off our
// bill: resize, WebP, CDN cache. Trade-offs we accept:
//   - Best-effort uptime, and an origin-domain filter (OpenDNS tagging) that
//     may refuse an individual outlet CDN. Either way the render boundaries
//     already walk a candidate chain (hero -> next member -> logo ->
//     placeholder), so a refusal degrades to the source logo rather than
//     breaking the card.
//     ponytail: every candidate is proxied, so a full wsrv outage drops the
//     whole site to logo tier until it returns. Upgrade path if that ever
//     bites: render the last candidate as <Image unoptimized> on the origin
//     URL, which bypasses this loader.
//   - 2500 uncached requests / 10 min / visitor IP. A home-page render is ~44
//     images, so only a scraper on one IP could reach it.
//
// Side effect worth keeping: /_next/image was an open-proxy surface on our own
// origin (api-1, h30-abuse-4, middleware gate 10). Nothing reaches it now.

/** Largest width we ask the proxy for; mirrors next.config deviceSizes' top. */
export const WSRV_MAX_WIDTH = 1920;

/**
 * Proxy URL for one absolute http(s) image at one width.
 *
 * `we` = without-enlargement: never upscale an original smaller than `width`,
 * which keeps a 320px wire thumbnail from being blown up to 1920 and costing
 * bytes for no detail. `output=webp` matches what /_next/image served.
 */
export function wsrvUrl(src: string, width: number, quality = 75): string {
  const w = Math.min(Math.round(width), WSRV_MAX_WIDTH);
  return `https://wsrv.nl/?url=${encodeURIComponent(src)}&w=${w}&q=${quality}&output=webp&we`;
}

/** True for a URL the proxy can fetch: absolute http(s) only. */
export function isProxyableImageUrl(src: string): boolean {
  return /^https?:\/\//i.test(src);
}

/**
 * Hosts the proxy cannot fetch, so we hand the browser the outlet URL instead.
 *
 * teimg.com (a CDN six Turkish outlets share) answers wsrv with HTTP 422 while
 * serving any browser — no referer or user-agent trick changes it, so it is
 * wsrv's egress it objects to, not ours. Measured 2026-12-05 over the 68 image
 * hosts in the last 1,000 articles: teimg was the ONLY refusal, and it carries
 * about 5% of articles that have an image. Proxying them anyway would drop one
 * card in twenty to the logo tier.
 *
 * Bypassing costs nothing on our side — a bare outlet URL never touches Vercel,
 * which is the entire point of this file. It only forfeits the resize, so those
 * cards ship the outlet's original bytes.
 *
 * ponytail: a hand-kept list. Re-probe with the host sweep in the header above
 * if cards start falling back to logos; if this ever grows past a handful,
 * derive it from a stored per-host failure count instead.
 */
const PROXY_BYPASS_SUFFIXES = ["teimg.com"] as const;

function isBypassHost(src: string): boolean {
  let host: string;
  try {
    host = new URL(src).hostname.toLowerCase();
  } catch {
    return false;
  }
  return PROXY_BYPASS_SUFFIXES.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * The renderable URL for one absolute http(s) outlet image at one width: the
 * proxy normally, the origin URL untouched for a host the proxy cannot fetch.
 * This is the entry point every render path uses; `wsrvUrl` is the raw builder.
 */
export function proxiedImageUrl(src: string, width: number, quality = 75): string {
  return isBypassHost(src) ? src : wsrvUrl(src, width, quality);
}
