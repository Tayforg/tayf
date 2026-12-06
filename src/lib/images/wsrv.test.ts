import { describe, expect, it } from "vitest";
import { WSRV_MAX_WIDTH, isProxyableImageUrl, proxiedImageUrl, wsrvUrl } from "./wsrv";
import loader from "./loader";

const OUTLET = "https://i.sabah.com.tr/sb/album/2026/12/01/x.jpg";

describe("wsrvUrl", () => {
  it("encodes the whole outlet URL into one `url` parameter", () => {
    expect(wsrvUrl(OUTLET, 640)).toBe(
      `https://wsrv.nl/?url=${encodeURIComponent(OUTLET)}&w=640&q=75&output=webp&we`,
    );
  });

  it("keeps a query-bearing outlet URL intact (its & must not split our own params)", () => {
    const u = "https://cdn.example.com/a.jpg?w=1&h=2";
    const built = new URL(wsrvUrl(u, 320));
    expect(built.searchParams.get("url")).toBe(u);
    expect(built.searchParams.get("w")).toBe("320");
  });

  it("clamps above the largest deviceSize instead of asking for an arbitrary width", () => {
    expect(new URL(wsrvUrl(OUTLET, 9000)).searchParams.get("w")).toBe(String(WSRV_MAX_WIDTH));
  });

  it("passes quality through", () => {
    expect(wsrvUrl(OUTLET, 128, 50)).toContain("&q=50&");
  });
});

describe("proxiedImageUrl — teimg bypass", () => {
  it("proxies an ordinary outlet host", () => {
    expect(proxiedImageUrl(OUTLET, 640)).toBe(wsrvUrl(OUTLET, 640));
  });

  it.each([
    "https://dirilispostasicom.teimg.com/crop/1280x720/a.jpg",
    "https://milatgazetesicom.teimg.com/x.jpg",
    "https://teimg.com/x.jpg",
  ])("hands back %s untouched — wsrv answers 422 for that CDN", (u) => {
    expect(proxiedImageUrl(u, 640)).toBe(u);
  });

  it("does not let a lookalike host escape the proxy", () => {
    const evil = "https://teimg.com.evil.tld/x.jpg";
    expect(proxiedImageUrl(evil, 640)).toBe(wsrvUrl(evil, 640));
  });

  it("treats an unparseable src as proxyable rather than throwing", () => {
    expect(() => proxiedImageUrl("not a url", 640)).not.toThrow();
  });
});

describe("isProxyableImageUrl / the next/image loader", () => {
  it("only absolute http(s) is proxyable", () => {
    expect(isProxyableImageUrl(OUTLET)).toBe(true);
    expect(isProxyableImageUrl("/icon.svg")).toBe(false);
    expect(isProxyableImageUrl("data:image/png;base64,AA")).toBe(false);
  });

  it("leaves first-party assets on our own origin", () => {
    expect(loader({ src: "/icon.svg", width: 64 })).toBe("/icon.svg");
  });

  it("routes a remote image through the proxy at the requested width", () => {
    expect(loader({ src: OUTLET, width: 828, quality: 50 })).toBe(wsrvUrl(OUTLET, 828, 50));
  });

  it("defaults quality to 75 when next/image passes none", () => {
    expect(loader({ src: OUTLET, width: 384 })).toContain("&q=75&");
  });
});
