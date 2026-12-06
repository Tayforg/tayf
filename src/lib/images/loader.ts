// next/image custom loader -> wsrv.nl (cost-1). Wired as images.loaderFile in
// next.config.ts, so EVERY <Image> on the site bypasses /_next/image.
//
// Runs in the client bundle too, so it stays dependency-free: no allowlist
// import (the generated host list is large, and the render boundaries already
// filter with isAllowedRemoteImageUrl before a URL ever reaches an <Image>).
import { isProxyableImageUrl, proxiedImageUrl } from "./wsrv";

interface LoaderArgs {
  src: string;
  width: number;
  quality?: number;
}

export default function tayfImageLoader({ src, width, quality }: LoaderArgs): string {
  // Local assets (/icon.svg, /opengraph-image, ...) are already first-party and
  // served from our own CDN — proxying them would be a pointless round trip.
  if (!isProxyableImageUrl(src)) return src;
  return proxiedImageUrl(src, width, quality ?? 75);
}
