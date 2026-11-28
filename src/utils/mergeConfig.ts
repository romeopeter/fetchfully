import type { FetchfullyConfig, RequestHeaders } from "../types";

/* ----------------------------------------------------- */

// Only plain objects ({...}) merge key by key. Anything else, such as a
// function (`fetch`), an AbortSignal, or a FormData body, is a value that the
// more specific level replaces whole.
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// Header names are case-insensitive: a source header replaces any target
// header with the same name in another spelling, so `content-type` set on a
// call replaces an instance's `Content-Type` instead of being sent beside it
const mergeHeaders = (
  target: RequestHeaders,
  source: RequestHeaders
): RequestHeaders => {
  const replaced = new Set(Object.keys(source).map((name) => name.toLowerCase()));
  const kept = Object.entries(target).filter(
    ([name]) => !replaced.has(name.toLowerCase())
  );

  return { ...Object.fromEntries(kept), ...source };
};

const merge = (
  target: Record<string, unknown>,
  source: Record<string, unknown>
): Record<string, unknown> => {
  for (const key of Object.keys(source)) {
    const from = source[key];
    const into = target[key];

    if (isPlainObject(from) && isPlainObject(into)) {
      target[key] =
        key === "headers" ? mergeHeaders(into, from) : merge({ ...into }, from);
    } else {
      target[key] = from;
    }
  }
  return target;
};

// A copy whose top-level plain objects (`headers`, `query`, `cache`) are
// copies too. Without this, a config that doesn't set `headers` would share
// the base's headers object, and a request interrupt doing
// `config.headers[...] = x` would write into the instance's (or the global)
// defaults, sending that header on every later request from every instance.
// Arrays (`path`, `retryMethods`) are copied for the same reason. `body` is
// sent as it is, so it isn't copied.
const copyConfig = (config: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      key === "body"
        ? value
        : Array.isArray(value)
          ? [...value]
          : isPlainObject(value)
            ? { ...value }
            : value,
    ])
  );

/**
 * Merges a more specific config over a more general one. Plain objects
 * (`headers`, `query`, `cache`) merge key by key; everything else is replaced.
 * The result shares no plain objects with either argument, and neither
 * argument is changed.
 *
 * @param baseConfig The more general config, e.g. the instance's
 * @param overrideConfig The more specific config, e.g. the call's
 */
export function mergeConfig(
  baseConfig: FetchfullyConfig,
  overrideConfig: Partial<FetchfullyConfig>
): FetchfullyConfig {
  return merge(copyConfig(baseConfig), copyConfig(overrideConfig)) as FetchfullyConfig;
}
