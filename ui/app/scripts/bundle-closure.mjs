const HTML_ASSET = /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
const JS_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.\.?\/[^"']+)["']/g;

export function htmlAssetRefs(text) {
  return [...text.matchAll(HTML_ASSET)]
    .map((match) => match[1])
    .filter((url) => url.startsWith("./"))
    .map((url) => url.slice(2).split(/[?#]/)[0]);
}

export function jsImportRefs(text) {
  return [...text.matchAll(JS_IMPORT)].map((match) => match[1]);
}

export function resolveRelative(from, spec) {
  const parts = from.split("/").slice(0, -1);
  for (const segment of spec.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}
