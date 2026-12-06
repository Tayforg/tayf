import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  PUBLIC_SUFFIXES,
  SHARED_PLATFORM_DOMAINS,
  collapseHosts,
  isPublicSuffix,
} from "../../scripts/gen-image-hosts.mjs";
import { GENERATED_IMAGE_HOSTS } from "../../src/lib/images/remote-image-hosts.data";
import {
  IMAGE_REMOTE_PATTERNS,
  QUERY_HOSTS,
} from "../../src/lib/images/remote-image-hosts";

// ---------------------------------------------------------------------------
// Permanent CI guard (api-1): /_next/image must never be an open proxy again.
//
// The endpoint takes `?url=<anything>`, so `remotePatterns: [{hostname: "**"}]`
// (what next.config.ts used to say, over https AND http) let anyone use our
// origin to fetch, resize and re-serve any image on the internet, and to make
// our server connect to arbitrary hosts. The allowlist is now generated from
// the hosts the site really renders (scripts/gen-image-hosts.mjs ->
// src/lib/images/remote-image-hosts.data.ts) and this guard pins the shape of
// what next.config.ts hands to Next:
//
//   (a) next.config.ts reads the list from IMAGE_REMOTE_PATTERNS and holds no
//       catch-all or plain-http pattern of its own;
//   (b) every entry is https-only with an explicit empty port;
//   (c) no entry is a catch-all, a bare TLD, a public suffix or a wildcard
//       over a shared hosting platform (cloudfront.net, blogspot.com, ...),
//       where one wildcard would let a stranger's tenant through;
//   (d) the list is generator output (no hand edits), non-empty, and small
//       enough for Next's own schema (remotePatterns .max(50), fatal under
//       `images`);
//   (e) every producer of a /_next/image request in src/ applies the same
//       allowlist predicate: next/image THROWS in dev for an unlisted host, so
//       a new `<Image src={remote}>` that skips the filter would crash pages;
//   (f) h30-abuse-4: a host allows NO query string unless it is in QUERY_HOSTS
//       (`?cb=N` on an allowlisted host was a fresh origin fetch + transform
//       per variant), and next.config.ts images has no catch-all and caps the
//       origin response size.
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../..");

/**
 * Blanks block comments and whole-line `//` comments, keeping offsets and
 * newlines, so prose that quotes the old `hostname: "**"` cannot trip the
 * source checks (or satisfy them).
 */
function blankComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|^[ \t]*\/\/[^\n]*/gm, (m) =>
    m.replace(/[^\n]/g, " "),
  );
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(name) && !/\.test\./.test(name) && !/\.d\.ts$/.test(name)) out.push(full);
  }
  return out;
}

const configSource = blankComments(readFileSync(resolve(ROOT, "next.config.ts"), "utf8"));

interface Members {
  wildcard: boolean;
  hosts: string[];
}

/**
 * Expands a pattern hostname into the hosts it stands for. The generated list
 * packs members into picomatch brace groups (`**.{a.net,b.com}`) to stay under
 * Next's 50-entry cap, so a guard that only looked at the raw string would miss
 * a bad member hiding inside a group.
 */
function membersOf(hostname: string): Members {
  const m = /^(\*\*\.)?(?:\{([^{}]+)\}|([^{}*]+))$/.exec(hostname);
  if (!m) throw new Error(`unsupported hostname syntax in IMAGE_REMOTE_PATTERNS: ${hostname}`);
  const list = m[2] ?? m[3] ?? "";
  return { wildcard: m[1] !== undefined, hosts: list.split(",") };
}

/**
 * The text between the braces of the first `<key>: {` in `src` (a character
 * scan, so nested braces are counted and no regex backtracks over the file), or
 * null when the key or its closing brace is missing.
 */
function objectBody(src: string, key: string): string | null {
  const marker = `${key}: {`;
  const at = src.indexOf(marker);
  if (at === -1) return null;
  const start = at + marker.length;
  let depth = 1;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i);
    }
  }
  return null;
}

/** The generator-form entries a pattern's hostname stands for. */
const entriesOf = (hostname: string): string[] => {
  const { wildcard, hosts } = membersOf(hostname);
  return hosts.map((h) => (wildcard ? `**.${h}` : h));
};

const underShared = (host: string): boolean =>
  SHARED_PLATFORM_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));

describe("next.config.ts images.remotePatterns (api-1)", () => {
  it("reads the generated allowlist", () => {
    expect(configSource).toContain("remotePatterns: IMAGE_REMOTE_PATTERNS");
    expect(configSource).toMatch(
      /import\s*\{\s*IMAGE_REMOTE_PATTERNS\s*\}\s*from\s*["']\.\/src\/lib\/images\/remote-image-hosts["']/,
    );
  });

  it('holds no `hostname: "**"` catch-all', () => {
    expect(configSource).not.toMatch(/hostname:\s*["'`]\*{1,2}["'`]/);
    expect(configSource).not.toContain('hostname: "**"');
  });

  it("holds no plain-http pattern", () => {
    expect(configSource).not.toMatch(/protocol:\s*["'`]http["'`]/);
    expect(configSource).not.toContain('protocol: "http"');
  });

  it("keeps no inline pattern literal or images.domains next to the generated list", () => {
    expect(configSource).not.toMatch(/remotePatterns:\s*\[/);
    expect(configSource).not.toMatch(/\bdomains\s*:/);
    expect(configSource).not.toMatch(/unoptimized\s*:\s*true/);
  });

  it("the guard's own comment blanking works", () => {
    const sample = [
      '// remotePatterns: [{ hostname: "**" }]',
      '/* protocol: "http" */',
      "const a = 1;",
    ].join("\n");
    const blanked = blankComments(sample);
    expect(blanked).not.toContain("hostname");
    expect(blanked).not.toContain("protocol");
    expect(blanked).toContain("const a = 1;");
    expect(blanked.split("\n")).toHaveLength(3);
  });
});

describe("next.config.ts images block (h30-abuse-4)", () => {
  const imagesBody = objectBody(configSource, "images");

  it("is found by the guard's own brace scan", () => {
    expect(imagesBody).not.toBeNull();
    expect(imagesBody).toContain("remotePatterns: IMAGE_REMOTE_PATTERNS");
    expect(imagesBody).toContain("minimumCacheTTL");
  });

  it("the brace scan counts nested braces and returns null for a missing key", () => {
    expect(objectBody("a: { b: { c: 1 }, d: 2 }, e: 3", "a")).toBe(" b: { c: 1 }, d: 2 ");
    expect(objectBody("a: { b: 1", "a")).toBeNull();
    expect(objectBody("x: 1", "images")).toBeNull();
  });

  it("has no catch-all: no hostname, domains, wildcard string or search wildcard of its own", () => {
    const body = imagesBody ?? "";
    expect(body).not.toMatch(/\bhostname\b/);
    expect(body).not.toMatch(/\bdomains\b/);
    expect(body).not.toMatch(/\bsearch\b/);
    expect(body).not.toContain('"**"');
    expect(body).not.toContain("'**'");
    expect(body).not.toContain("`**`");
  });

  it("caps the origin response body at 10 MB (Next's default is 50 MB)", () => {
    expect(imagesBody ?? "").toMatch(/maximumResponseBody:\s*10_000_000\b/);
  });
});

describe("IMAGE_REMOTE_PATTERNS", () => {
  it("is not vacuous: at least 20 entries", () => {
    expect(IMAGE_REMOTE_PATTERNS.length).toBeGreaterThanOrEqual(20);
    expect(GENERATED_IMAGE_HOSTS.length).toBeGreaterThanOrEqual(60);
  });

  it("stays inside Next's schema (remotePatterns .max(50) is a fatal `images` error)", async () => {
    expect(IMAGE_REMOTE_PATTERNS.length).toBeLessThanOrEqual(50);
    // Run the real validator too, so a field Next rejects fails here, not in `next build`.
    const { configSchema } = (await import("next/dist/server/config-schema")) as {
      configSchema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } };
    };
    const result = configSchema.safeParse({ images: { remotePatterns: IMAGE_REMOTE_PATTERNS } });
    expect(result.success, JSON.stringify(result.error ?? null).slice(0, 400)).toBe(true);
  });

  it("every entry is https with an explicit empty port", () => {
    for (const p of IMAGE_REMOTE_PATTERNS) {
      expect(p.protocol, p.hostname).toBe("https");
      expect(p.port, p.hostname).toBe("");
    }
  });

  it("no hostname is '**', '*', a bare label, a public suffix or a wildcard over a shared platform", () => {
    for (const p of IMAGE_REMOTE_PATTERNS) {
      expect(p.hostname).not.toBe("**");
      expect(p.hostname).not.toBe("*");
      const { wildcard, hosts } = membersOf(p.hostname);
      expect(hosts.length, p.hostname).toBeGreaterThan(0);
      for (const host of hosts) {
        expect(host, `${p.hostname}: empty member`).not.toBe("");
        expect(host, `${p.hostname}: '${host}' has a wildcard char`).not.toMatch(/[*?[\]]/);
        expect(host.split(".").length, `${host} is a bare label`).toBeGreaterThanOrEqual(2);
        expect(isPublicSuffix(host), `${host} is a public suffix`).toBe(false);
        expect(PUBLIC_SUFFIXES, `${host} is a public suffix`).not.toContain(host);
        if (wildcard) {
          expect(
            underShared(host),
            `**.${host} is a wildcard over a shared hosting platform; list the exact hosts instead`,
          ).toBe(false);
        }
      }
    }
  });

  it("no hostname literally spells a wildcard over a shared platform domain", () => {
    for (const p of IMAGE_REMOTE_PATTERNS) {
      for (const d of SHARED_PLATFORM_DOMAINS) {
        expect(p.hostname).not.toBe(`**.${d}`);
        expect(p.hostname).not.toBe(`*.${d}`);
      }
    }
  });

  it("no hostname is an explicit public suffix from the spec", () => {
    for (const suffix of [
      "com.tr",
      "net.tr",
      "org.tr",
      "gov.tr",
      "edu.tr",
      "gen.tr",
      "web.tr",
      "bel.tr",
      "k12.tr",
      "av.tr",
      "biz.tr",
      "info.tr",
      "tv.tr",
      "co.uk",
      "org.uk",
      "com.cy",
      "com.au",
      "com",
      "tr",
    ]) {
      for (const p of IMAGE_REMOTE_PATTERNS) {
        const { hosts } = membersOf(p.hostname);
        expect(hosts, `${p.hostname} lists ${suffix}`).not.toContain(suffix);
      }
    }
  });

  it("QUERY_HOSTS is a non-empty subset of GENERATED_IMAGE_HOSTS", () => {
    expect(QUERY_HOSTS.size).toBeGreaterThan(0);
    for (const entry of QUERY_HOSTS) {
      expect(GENERATED_IMAGE_HOSTS, `${entry} is not a generated entry`).toContain(entry);
    }
  });

  it("every generated pattern has search '' unless its hostname group holds only QUERY_HOSTS members", () => {
    const generated = IMAGE_REMOTE_PATTERNS.filter((p) => p.pathname === undefined);
    expect(generated.length).toBeGreaterThan(20);
    let queryGroups = 0;
    for (const p of generated) {
      const entries = entriesOf(p.hostname);
      const onlyQuery = entries.every((e) => QUERY_HOSTS.has(e));
      const anyQuery = entries.some((e) => QUERY_HOSTS.has(e));
      const search = (p as { search?: string }).search;
      if (onlyQuery) {
        queryGroups++;
        expect(search, `${p.hostname}: a query-host group must not constrain search`).toBeUndefined();
      } else {
        expect(anyQuery, `${p.hostname} mixes query and non-query hosts in one group`).toBe(false);
        expect(search, `${p.hostname}: must allow no query string`).toBe("");
      }
    }
    expect(queryGroups).toBeGreaterThanOrEqual(1);
  });

  it("every QUERY_HOSTS entry is reachable through a query-free-search group, and only those", () => {
    const withoutSearch = new Set<string>();
    for (const p of IMAGE_REMOTE_PATTERNS) {
      if (p.pathname !== undefined) continue;
      if ((p as { search?: string }).search !== undefined) continue;
      for (const e of entriesOf(p.hostname)) withoutSearch.add(e);
    }
    expect([...withoutSearch].sort()).toEqual([...QUERY_HOSTS].sort());
  });

  it("the Google S2 patterns have no search (their URLs are the query)", () => {
    const s2 = IMAGE_REMOTE_PATTERNS.filter((p) => p.pathname !== undefined);
    expect(s2).toHaveLength(2);
    for (const p of s2) expect("search" in p, p.hostname).toBe(false);
  });

  it("has no more than 50 patterns in total (Next's fatal schema cap)", () => {
    expect(IMAGE_REMOTE_PATTERNS.length).toBeLessThanOrEqual(50);
  });

  it("only the Google S2 favicon hosts carry a pathname, and it is /s2/favicons", () => {
    const withPath = IMAGE_REMOTE_PATTERNS.filter((p) => p.pathname !== undefined);
    expect(withPath.map((p) => p.hostname).sort()).toEqual(["google.com", "www.google.com"]);
    for (const p of withPath) expect(p.pathname).toBe("/s2/favicons");
  });

  it("no google.com or gstatic.com host is listed without that pathname", () => {
    for (const p of IMAGE_REMOTE_PATTERNS) {
      if (p.pathname !== undefined) continue;
      for (const host of membersOf(p.hostname).hosts) {
        expect(host === "google.com" || host.endsWith(".google.com"), host).toBe(false);
        // The S2 301 target is not re-checked by the optimizer, so gstatic is never needed.
        expect(host === "gstatic.com" || host.endsWith(".gstatic.com"), host).toBe(false);
      }
    }
  });

  it("covers every GENERATED_IMAGE_HOSTS member, and nothing else", () => {
    const fromPatterns = new Set<string>();
    for (const p of IMAGE_REMOTE_PATTERNS) {
      if (p.pathname !== undefined) continue;
      const { wildcard, hosts } = membersOf(p.hostname);
      for (const h of hosts) fromPatterns.add(wildcard ? `**.${h}` : h);
    }
    expect([...fromPatterns].sort()).toEqual([...GENERATED_IMAGE_HOSTS].sort());
  });
});

describe("GENERATED_IMAGE_HOSTS", () => {
  it("is a fixed point of the generator's collapse rules (no hand edits)", () => {
    // Feed every entry back as a seen host (wildcard -> a host under it, apex
    // and exact entries as themselves): the generator must reproduce the list.
    const seen = GENERATED_IMAGE_HOSTS.map((e) => (e.startsWith("**.") ? `zz.${e.slice(3)}` : e));
    expect(collapseHosts(seen)).toEqual([...GENERATED_IMAGE_HOSTS]);
  });

  it("contains no catch-all, bare TLD, public suffix or shared-platform wildcard", () => {
    for (const entry of GENERATED_IMAGE_HOSTS) {
      expect(entry).not.toBe("**");
      const wildcard = entry.startsWith("**.");
      const host = wildcard ? entry.slice(3) : entry;
      expect(host.split(".").length, entry).toBeGreaterThanOrEqual(2);
      expect(isPublicSuffix(host), entry).toBe(false);
      if (wildcard) expect(underShared(host), entry).toBe(false);
    }
  });
});

describe("the generator's safety lists", () => {
  it("name the shared hosting platforms a wildcard must never cover", () => {
    for (const d of [
      "amazonaws.com",
      "cloudfront.net",
      "googleusercontent.com",
      "blogspot.com",
      "wordpress.com",
      "vercel.app",
      "netlify.app",
      "github.io",
      "supabase.co",
      "google.com",
      "youtube.com",
    ]) {
      expect(SHARED_PLATFORM_DOMAINS, d).toContain(d);
    }
  });

  it("flag the Turkish and British second-level suffixes as public", () => {
    for (const s of ["com.tr", "net.tr", "org.tr", "gov.tr", "co.uk", "org.uk", "com.cy", "com.au"]) {
      expect(isPublicSuffix(s), s).toBe(true);
    }
  });
});

describe("every /_next/image producer in src/ applies the allowlist (e)", () => {
  const files = walk(resolve(ROOT, "src")).map((file) => ({
    rel: relative(ROOT, file).split(sep).join("/"),
    code: blankComments(readFileSync(file, "utf8")),
  }));

  it("is not vacuous: walks the site's source", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.rel === "src/components/story/cluster-card-image.tsx")).toBe(true);
    expect(files.some((f) => f.rel === "src/lib/images/image-url.ts")).toBe(true);
  });

  // h160-1: the home shell preloads the first card's banner, which needs the
  // URLs next/image would write for it. That is getImageProps (a plain function,
  // callable from a Server Component, which the client ClusterCardImage is not),
  // used by ClusterCard's mobileBannerPreload. It does not filter its argument
  // itself; instead its one caller feeds it the first entry of cardHeroCandidates,
  // which is pickHeroCandidates, which applies isAllowedRemoteImageUrl. So the
  // card module is the one other importer, pinned tightly: the named
  // getImageProps import only (never the Image component), one call, and every
  // use of mobileBannerPreload fed from the allowlisted candidate list.
  it("only ClusterCardImage and the card's banner-preload helper import next/image, each behind the allowlist", () => {
    const importers = files.filter((f) => /from\s*["']next\/image["']/.test(f.code));
    expect(importers.map((f) => f.rel).sort()).toEqual([
      "src/components/story/cluster-card-image.tsx",
      "src/components/story/cluster-card.tsx",
    ]);

    const image = importers.find((f) => f.rel === "src/components/story/cluster-card-image.tsx");
    expect(image?.code).toContain("isAllowedRemoteImageUrl(");

    const card = importers.find((f) => f.rel === "src/components/story/cluster-card.tsx");
    expect(card?.code).toContain('import { getImageProps } from "next/image";');
    expect(card?.code.split("getImageProps(").length).toBe(2); // exactly one call
    // The only source of its candidates is the allowlisted pick.
    expect(card?.code).toContain("pickHeroCandidates(");
    expect(card?.code).toContain("export function mobileBannerPreload(");
  });

  // The one binding the preload caller may use for its argument.
  const HERO_BINDING =
    "const src = card ? cardHeroCandidates(card.articles, card.sources)[0] : undefined;";

  /**
   * True only when `code` has exactly one `mobileBannerPreload(` call, that call
   * takes the bare identifier `src`, and `src` is bound exactly once, to the
   * first of cardHeroCandidates(...) (which is allowlist-filtered). A fallback
   * (`src ?? other`), another expression, a second binding or a shadowing of
   * `src` all make it false. indexOf / slice / split only, no regex.
   */
  function feedsOnlyHeroCandidate(code: string): boolean {
    if (code.split(HERO_BINDING).length !== 2) return false;
    if (code.split(" src =").length !== 2) return false;
    const call = "mobileBannerPreload(";
    if (code.split(call).length !== 2) return false;
    const argFrom = code.indexOf(call) + call.length;
    return code.slice(argFrom, code.indexOf(")", argFrom)) === "src";
  }

  it("mobileBannerPreload is only ever fed an allowlisted hero candidate", () => {
    const users = files.filter(
      (f) => f.code.includes("mobileBannerPreload(") && !f.rel.endsWith(".test.ts"),
    );
    expect(users.map((f) => f.rel).sort()).toEqual([
      "src/components/home/home-lcp-preload.tsx",
      "src/components/story/cluster-card.tsx",
    ]);
    const caller = users.find((f) => f.rel === "src/components/home/home-lcp-preload.tsx");
    expect(caller).toBeDefined();
    // The argument is `src`, and `src` is the first of cardHeroCandidates(...),
    // nothing else: no fallback, no second binding, no other expression.
    expect(feedsOnlyHeroCandidate(caller!.code)).toBe(true);

    // The card module only defines the helper; it never calls it.
    const card = users.find((f) => f.rel === "src/components/story/cluster-card.tsx");
    expect(card).toBeDefined();
    expect(card!.code.split("mobileBannerPreload(").length).toBe(2);
    expect(card!.code).toContain("export function mobileBannerPreload(");
  });

  it("feedsOnlyHeroCandidate rejects a caller that feeds the helper anything but the hero candidate", () => {
    const caller = files.find((f) => f.rel === "src/components/home/home-lcp-preload.tsx");
    expect(caller).toBeDefined();
    const code = caller!.code;
    expect(feedsOnlyHeroCandidate(code)).toBe(true);

    const mutate = (from: string, to: string): string => {
      expect(code, from).toContain(from);
      const out = code.replace(from, to);
      expect(out).not.toBe(code);
      return out;
    };

    // A fallback to an off-list URL.
    expect(
      feedsOnlyHeroCandidate(
        mutate("mobileBannerPreload(src)", 'mobileBannerPreload(src ?? "https://evil.example/x.jpg")'),
      ),
    ).toBe(false);
    // An unrelated expression.
    expect(
      feedsOnlyHeroCandidate(mutate("mobileBannerPreload(src)", "mobileBannerPreload(card!.cluster.title)")),
    ).toBe(false);
    // A second, unfiltered binding that the call uses instead.
    expect(
      feedsOnlyHeroCandidate(
        mutate("mobileBannerPreload(src)", "mobileBannerPreload(src2)").replace(
          HERO_BINDING,
          `${HERO_BINDING}\n  const src2 = "https://evil.example/x.jpg";`,
        ),
      ),
    ).toBe(false);
    // `src` re-bound to an off-list URL while the call still says `src`.
    expect(
      feedsOnlyHeroCandidate(
        code.replace(HERO_BINDING, `${HERO_BINDING}\n  const other = 1;\n  let src = "https://evil.example/x.jpg";`),
      ),
    ).toBe(false);
    // The binding itself loosened to a non-allowlisted source.
    expect(
      feedsOnlyHeroCandidate(
        mutate(HERO_BINDING, "const src = card ? card.cluster.og_image_url : undefined;"),
      ),
    ).toBe(false);
    // A second call.
    expect(
      feedsOnlyHeroCandidate(mutate("mobileBannerPreload(src)", "mobileBannerPreload(src); mobileBannerPreload(src)")),
    ).toBe(false);
  });

  // cost-1: /_next/image is gone — next.config sets images.loaderFile, and the
  // two hand-rolled builders (firstPartyLogoUrl, optimizedThumbUrl) mint wsrv.nl
  // URLs. The guard's point is unchanged: exactly one module turns an outlet URL
  // into a renderable one, and it still checks the allowlist first.
  it("nothing builds a /_next/image?url= string any more (cost-1)", () => {
    expect(files.filter((f) => f.code.includes("/_next/image?url=")).map((f) => f.rel)).toEqual([]);
  });

  it("only image-url.ts mints a proxy URL from an outlet URL, and it gates it on the allowlist", () => {
    // wsrv.ts defines wsrvUrl; loader.ts is next/image's loader and is reached
    // only AFTER a render boundary has filtered with isAllowedRemoteImageUrl,
    // so it is deliberately ungated (it also ships to the client bundle, where
    // the generated host list has no business being). Everything else that
    // turns a stored image_url into a renderable src goes through image-url.ts.
    const callers = files
      .filter((f) => f.code.includes("proxiedImageUrl(") && f.rel !== "src/lib/images/wsrv.ts")
      .map((f) => f.rel)
      .sort();
    expect(callers).toEqual(["src/lib/images/image-url.ts", "src/lib/images/loader.ts"]);
    const imageUrl = files.find((f) => f.rel === "src/lib/images/image-url.ts");
    expect(imageUrl?.code).toContain("isAllowedRemoteImageUrl(");
  });

  it("no source file switches the optimizer off or re-opens it", () => {
    for (const f of files) {
      expect(f.code, f.rel).not.toMatch(/dangerouslyAllowSVG|dangerouslyAllowLocalIP|unoptimized\s*[=:]\s*\{?\s*true/);
    }
  });
});
