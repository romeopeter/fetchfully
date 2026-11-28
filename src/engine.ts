import parseResponse from "./parse-response";
import { SAFE_RETRY_METHODS } from "./default-config";
import { constructUrl } from "./utils/url-parameters";
import { mergeConfig } from "./utils/mergeConfig";
import {
  NetworkError,
  CorsError,
  TimeoutError,
  CancelError,
} from "./utils/custom-request-errors";
import { errorResponse, toError, type ParsedResponse } from "./response";
import { attachActionMethods } from "./consumable-methods";
import { createInFlight, requestKey } from "./in-flight";
import { createCache } from "./cache";
import {
  createInterrupts,
  runRequestInterrupts,
  runResponseInterrupts,
} from "./interrupts";
import {
  type FetchfullyConfig,
  type FetchfullyResponse,
  type FetchfullyInstance,
  type RequestHeaders,
  type RequestMethod,
} from "./types";

/* ------------------------------------------------------------------------------------ */

// The URL that paths are joined onto: `baseURL` (trailing slashes removed) or `url`
const baseUrlOf = (config: FetchfullyConfig) =>
  config.baseURL ? config.baseURL.replace(/\/+$/, "") : config.url ?? "";

// Bodies fetch() can send as they are
const isNativeBody = (body: unknown): body is BodyInit =>
  typeof body === "string" ||
  body instanceof FormData ||
  body instanceof Blob ||
  body instanceof URLSearchParams ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body);

// GET sends no body. Anything fetch() can't send as it is (an object, an
// array) is sent as JSON.
const requestBody = ({ body, method }: FetchfullyConfig): BodyInit | undefined => {
  if (!body || method === "GET") return undefined;

  return isNativeBody(body) ? body : JSON.stringify(body);
};

const isJsonType = (value: unknown) =>
  String(value).split(";")[0].trim().toLowerCase() === "application/json";

// The headers to send:
// - Names are case-insensitive, so when two differ only in case (one added
//   by an interrupt, say), the last one wins.
// - A header set to `undefined` is left out.
// - A JSON or string body is labelled `Content-Type: application/json`
//   unless a Content-Type was given (`undefined` counts: it means "none").
//   Requests without a body get no Content-Type, so a simple cross-origin
//   GET needs no preflight.
// - `Content-Type: application/json` doesn't describe a FormData, Blob,
//   binary or URLSearchParams body (an instance may set it for every request),
//   so it's dropped and fetch() sets the right one: the multipart boundary,
//   the Blob's own type, or form encoding. FormData drops any Content-Type,
//   since only fetch() knows the boundary.
const headersFor = (
  headers: RequestHeaders | undefined,
  body: BodyInit | undefined
): RequestHeaders => {
  const nativeBody = body !== undefined && typeof body !== "string";
  const byName = new Map<string, [string, unknown]>();
  let contentTypeGiven = false;

  for (const [name, value] of Object.entries(headers ?? {})) {
    const lowerName = name.toLowerCase();
    byName.delete(lowerName);
    if (lowerName === "content-type") contentTypeGiven = true;

    const dropped =
      value === undefined ||
      (nativeBody &&
        lowerName === "content-type" &&
        (body instanceof FormData || isJsonType(value)));

    if (!dropped) byName.set(lowerName, [name, value]);
  }

  if (typeof body === "string" && !contentTypeGiven) {
    byName.set("content-type", ["Content-Type", "application/json"]);
  }

  return Object.fromEntries(byName.values());
};

// fetch() rejects with a TypeError whenever the network fails, and every
// runtime words it differently: "fetch failed" (Node), "Failed to fetch"
// (Chrome), "NetworkError when attempting to fetch resource." (Firefox),
// "Load failed" (Safari). So the type decides, not the wording. Browsers hide
// why a cross-origin request failed, so CorsError needs a message that says
// so. Anything else (an AbortError) passes through.
const fetchFailure = (error: unknown): unknown => {
  if (!(error instanceof TypeError)) return error;

  return /CORS|cross-origin/.test(error.message)
    ? new CorsError("CORS error occurred")
    : new NetworkError("Network error occurred");
};

/**
 * Creates an instance of the core fetcher function
 *
 * @param defaultConfig FetchfullyConfig
 *
 */
export function createFetch(
  factoryConfig: FetchfullyConfig = {}
): FetchfullyInstance {
  const interrupts = createInterrupts();
  const inFlight = createInFlight();
  const cache = createCache({
    // Read lazily, so `Fetchfully.defaults.cache = {...}` set later applies
    getMaxEntries: () => (factoryConfig.cache ? factoryConfig.cache.maxEntries : undefined),
    resolvePath: (path) => constructUrl(baseUrlOf(factoryConfig), path),
  });

  async function fetcher<T = any>(
    initConfig: FetchfullyConfig
  ): Promise<FetchfullyResponse<T>> {
    // Refetching always goes to the network; with caching on, it skips the
    // cache read but still updates the stored entry
    const refetchWith =
      (cache: FetchfullyConfig["cache"]) => (override?: Partial<FetchfullyConfig>) =>
        fetcher<T>({
          ...initConfig,
          ...(cache ? { cache: { ...cache, staleTime: 0 } } : {}),
          ...override,
        });

    // A failure before anything is sent, as a value that response
    // interrupts see like any other error
    const failBeforeSending = (
      error: unknown,
      refetch: FetchfullyResponse<T>["refetch"]
    ): Promise<FetchfullyResponse<T>> =>
      runResponseInterrupts(
        { ...errorResponse<T>(toError(error)), refetch },
        interrupts.response
      );

    const merged = mergeConfig(factoryConfig, initConfig);

    // A request interrupt that throws, such as a failed token refresh, fails
    // this request without sending it. refetch() runs the interrupts again.
    let config: FetchfullyConfig;
    try {
      config = await runRequestInterrupts(merged, interrupts.request);
    } catch (error) {
      return failBeforeSending(error, refetchWith(merged.cache));
    }

    const refetch = refetchWith(config.cache);

    if (config.baseURL && config.url) {
      throw new Error(
        "Fetchfully: cannot set both 'baseURL' and 'url'. Use 'baseURL' with 'path' for path segments, or 'url' for a full URL."
      );
    }

    // fetch() accepts any case; Fetchfully compares methods, so normalise
    const method = (config.method ?? "GET").toUpperCase() as RequestMethod;

    let fullUrl: string;
    let headers: RequestHeaders;
    let fetchConfig: RequestInit;

    try {
      fullUrl = constructUrl(baseUrlOf(config), config.path, {
        query: config.query,
        queryArrayFormat: config.queryArrayFormat,
      });

      const body = requestBody({ ...config, method });
      headers = headersFor(config.headers, body);

      // No signal here: the in-flight registry gives each network request its
      // own, and this caller's signal only decides when the caller leaves
      fetchConfig = {
        method,
        body,
        headers,
        credentials: config.credentials,
        keepalive: config.keepalive,
        mode: config.mode,
        cache: config.httpCache,
        referrerPolicy: config.referrerPolicy,
        referrer: config.referrer,
        redirect: config.redirect,
        integrity: config.integrity,
        priority: config.priority,
      };

      // Input fetch() would reject (a bad URL, header or mode) fails here as a
      // plain TypeError, before any attempt, so a TypeError from fetch() itself
      // can only mean the network failed. The body is left out so a large
      // upload isn't copied just to be checked. Skipped where `Request` is
      // missing, e.g. a test environment that only mocks `fetch`.
      if (typeof Request === "function") {
        new Request(fullUrl, { ...fetchConfig, body: undefined });
      }
    } catch (error) {
      // Invalid input, or a query or body value JSON.stringify can't handle;
      // errors stay values
      return failBeforeSending(error, refetch);
    }

    // Each caller gets its own response object with its own refetch
    const finalize = (response: ParsedResponse): FetchfullyResponse<T> => ({
      ...response,
      requestUrl: fullUrl,
      refetch,
    });

    // Keyed on the headers actually sent, so spelling and `undefined` values
    // don't split identical requests
    const isGet = method === "GET";
    const cacheOptions = isGet && config.cache ? config.cache : null;
    const key =
      isGet && (config.dedupe || cacheOptions)
        ? requestKey({ ...config, headers }, fullUrl)
        : null;

    if (cacheOptions && key !== null) {
      const hit = cache.read(key, cacheOptions.staleTime ?? 0);
      if (hit) return runResponseInterrupts(finalize(hit), interrupts.response);
    }

    // Only methods that are safe to repeat are retried: a POST that timed
    // out may still have reached the server
    const maxRetries = (config.retryMethods ?? SAFE_RETRY_METHODS).includes(method)
      ? config.retries ?? 0
      : 0;
    const retryDelay = config.retryDelay ?? 1000;

    let result: FetchfullyResponse<T> | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Fresh controller per attempt — aborted controllers cannot be reused
      const internalController = new AbortController();
      const forwardAbort = () => internalController.abort(config.signal?.reason);
      let timeoutID: ReturnType<typeof setTimeout> | undefined;

      try {
        // Added inside `try` so `finally` always removes it: a long-lived
        // caller signal would otherwise keep one listener (and this request's
        // config) per attempt
        if (config.signal?.aborted) {
          internalController.abort(config.signal.reason);
        } else {
          config.signal?.addEventListener("abort", forwardAbort, { once: true });
        }

        if (config.timeout) {
          timeoutID = setTimeout(() => internalController.abort(), config.timeout);
        }

        // Taken before the request starts: an invalidation after this point
        // stops the result from being cached and from being joined below
        const epoch = cache.epoch();

        const execute = async (signal: AbortSignal) => {
          let originResponse: Response;

          // Read here, not at import, so a fetch set up later (or mocked in a
          // test) is the one used. Called unbound: browsers reject fetch()
          // called as a method of another object.
          const send = config.fetch ?? fetch;

          try {
            originResponse = await send(fullUrl, { ...fetchConfig, signal });
          } catch (error) {
            throw fetchFailure(error);
          }

          const response = await parseResponse(originResponse, {
            isGet,
            readErrorBody: config.readErrorBody,
          });

          if (cacheOptions && key !== null && response.isSuccess) {
            cache.write(key, fullUrl, response, epoch);
          }

          return response;
        };

        // Joins an identical in-flight GET when `dedupe` or `cache` is on;
        // otherwise runs alone. Rejects with an AbortError if this caller's
        // signal or timeout fires first.
        const shared = await inFlight.join(
          key === null ? null : `${epoch} ${key}`,
          execute,
          internalController.signal
        );

        result = finalize(shared);

        break; // success — exit retry loop, response interrupts will run below
      } catch (error: any) {
        // NetworkError and CorsError come from fetchFailure(); anything else
        // that isn't an abort (e.g. a body that fails to parse) is kept as is
        let fetchError: Error = error;
        let retryable = error instanceof NetworkError;

        if (error?.name === "AbortError") {
          if (config.signal?.aborted) {
            // User cancelled — never retry
            fetchError = new CancelError("Request cancelled");
          } else {
            fetchError = new TimeoutError("Request timed out");
            retryable = true;
          }
        }

        if (retryable && attempt < maxRetries) {
          await new Promise<void>((resolve) => setTimeout(resolve, retryDelay));
          continue;
        }

        result = finalize(errorResponse(fetchError));
        break;
      } finally {
        clearTimeout(timeoutID);
        config.signal?.removeEventListener("abort", forwardAbort);
      }
    }

    // Unreachable at runtime — `result` is always set inside the loop
    if (!result) {
      result = finalize(errorResponse(new NetworkError("Request failed")));
    }

    return runResponseInterrupts(result, interrupts.response);
  }

  fetcher.defaults = factoryConfig;
  fetcher.interrupts = interrupts;
  fetcher.cache = cache.public;

  return attachActionMethods(fetcher as FetchfullyInstance);
}
