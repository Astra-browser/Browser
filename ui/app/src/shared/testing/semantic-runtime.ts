/** The semantic runtime a content document installs; narrowed once here. */
export type SemanticRuntime = {
  invoke(input: string): string | Promise<string>;
  nextCdpAction(attempt: number, index: number, abort: boolean): string | Promise<string>;
};

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

/** The runtime value itself, for identity comparisons across documents. */
export function semanticRuntimeValue(win: Window | null): unknown {
  return win?.__astraSemanticRuntimeV1;
}

/** The runtime with its two probe methods, or a named failure. */
export function semanticRuntime(win: Window | null): SemanticRuntime {
  const api: unknown = semanticRuntimeValue(win);
  if (
    typeof api !== "object" ||
    api === null ||
    !isFunction(Reflect.get(api, "invoke")) ||
    !isFunction(Reflect.get(api, "nextCdpAction"))
  )
    throw new Error("the content document has no semantic runtime");
  return api as SemanticRuntime;
}
