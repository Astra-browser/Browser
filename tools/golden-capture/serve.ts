// Static file server for the golden-capture run.
//
// The invariant lives here: a request path is percent-decoded, resolved beneath
// the capture root, and refused unless both the lexical path and its real path
// (after symlink resolution) stay inside that root. The HTTP handler does no
// path work of its own, so there is one place to audit and one place to test.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export interface ServedAsset {
  /** Canonical filesystem path inside the root. */
  readonly file: string;
  /** The decoded request path the request was made under. */
  readonly requestPath: string;
}

export type RouteResult =
  | { readonly status: 200; readonly asset: ServedAsset }
  | { readonly status: 404 };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".avif": "image/avif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function contentType(path: string): string {
  const dot = path.lastIndexOf(".");
  return MIME[path.slice(dot)] ?? "application/octet-stream";
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve one request pathname to a servable file, or null when it is not a
 * regular file beneath `root`. Every escape is refused: parent segments before
 * or after decoding, backslash separators, NUL bytes, malformed escapes and
 * symlinks that leave the root.
 */
export function resolveAssetPath(
  root: string,
  pathname: string,
): ServedAsset | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith("/") || decoded.includes("\0")) return null;
  const canonicalRoot = resolve(root);
  const requestPath = decoded === "/" ? "/golden.html" : decoded;
  const candidate = resolve(canonicalRoot, `.${requestPath}`);
  if (!isContained(canonicalRoot, candidate)) return null;
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = realpathSync.native(canonicalRoot);
    realCandidate = realpathSync.native(candidate);
  } catch {
    return null;
  }
  if (!isContained(realRoot, realCandidate)) return null;
  try {
    if (!statSync(realCandidate).isFile()) return null;
  } catch {
    return null;
  }
  return { file: realCandidate, requestPath };
}

export function serve(
  root: string,
  port: number,
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch(request) {
      const route = routeRequest(root, new URL(request.url).pathname);
      if (route.status === 404)
        return new Response("not found", { status: 404 });
      return new Response(Bun.file(route.asset.file), {
        headers: { "content-type": contentType(route.asset.file) },
      });
    },
  });
}

/**
 * The HTTP handler's whole decision: one call to the containment resolver. The
 * content type comes from the file actually served, so an in-root symlink
 * cannot label its target with a different extension.
 */
export function routeRequest(root: string, pathname: string): RouteResult {
  const asset = resolveAssetPath(root, pathname);
  return asset === null ? { status: 404 } : { status: 200, asset };
}
