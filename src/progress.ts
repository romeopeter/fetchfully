import type { FetchLike } from "./types";

/* ---------------------------------------------------------------------- */

/** How far an upload or download has got. */
export type Progress = {
  /** Bytes transferred so far. */
  loaded: number;
  /** Total bytes, when known; otherwise `undefined`. */
  total: number | undefined;
  /** 0 to 100 when the total is known; otherwise `undefined`. */
  percent: number | undefined;
};

export type ProgressHandlers = {
  /**
   * Called as the request body is sent. Needs a browser: it uses
   * XMLHttpRequest, because fetch() can't report upload progress.
   */
  upload?: (progress: Progress) => void;
  /** Called as the response body arrives. Works wherever fetch() does. */
  download?: (progress: Progress) => void;
};

const progressOf = (loaded: number, total?: number): Progress => {
  const known = total !== undefined && total > 0;
  return {
    loaded,
    total: known ? total : undefined,
    // A compressed download can pass its Content-Length, so cap it
    percent: known ? Math.min(100, Math.round((loaded / total) * 100)) : undefined,
  };
};

// The same error types fetch() rejects with, so Fetchfully classifies them
// (NetworkError, CancelError, TimeoutError) exactly as it does for fetch
const abortError = () => new DOMException("The operation was aborted.", "AbortError");

// A Response built by hand has an empty `url`; HttpError reports the final URL
const withUrl = (response: Response, url: string) =>
  Object.defineProperty(response, "url", { value: url });

// Statuses whose responses can't have a body: new Response() rejects one
const NULL_BODY_STATUSES = [101, 204, 205, 304];

const headersOf = (raw: string): Headers => {
  const headers = new Headers();
  for (const line of raw.trim().split(/[\r\n]+/)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return headers;
};

// fetch() through XMLHttpRequest, the only browser API that reports upload
// progress. XMLHttpRequest has no `mode`, `keepalive`, `redirect`,
// `referrerPolicy`, or `cache` option, so those are ignored here.
const xhrFetch =
  ({ upload, download }: ProgressHandlers): FetchLike =>
  (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const { signal } = init;
      if (signal?.aborted) return reject(abortError());

      const xhr = new XMLHttpRequest();
      xhr.open(init.method ?? "GET", url);
      xhr.responseType = "blob";
      xhr.withCredentials = init.credentials === "include";
      new Headers(init.headers).forEach((value, name) => xhr.setRequestHeader(name, value));

      // Must be set before send(). Note that an upload listener makes the
      // browser send a CORS preflight for a cross-origin request.
      if (upload) {
        xhr.upload.onprogress = (event) =>
          upload(progressOf(event.loaded, event.lengthComputable ? event.total : undefined));
      }
      if (download) {
        xhr.onprogress = (event) =>
          download(progressOf(event.loaded, event.lengthComputable ? event.total : undefined));
      }

      const abort = () => xhr.abort();
      const done = () => signal?.removeEventListener("abort", abort);
      signal?.addEventListener("abort", abort, { once: true });

      xhr.onload = () => {
        done();
        const body = NULL_BODY_STATUSES.includes(xhr.status) ? null : (xhr.response as Blob);
        const response = new Response(body, {
          status: xhr.status,
          statusText: xhr.statusText,
          headers: headersOf(xhr.getAllResponseHeaders()),
        });
        resolve(withUrl(response, xhr.responseURL || url));
      };
      xhr.onerror = () => {
        done();
        reject(new TypeError("Network request failed"));
      };
      xhr.onabort = () => {
        done();
        reject(abortError());
      };

      xhr.send((init.body as XMLHttpRequestBodyInit | null | undefined) ?? null);
    });

// fetch() with the response body counted as it streams in
const streamFetch =
  ({ download }: ProgressHandlers): FetchLike =>
  async (url, init) => {
    const response = await fetch(url, init);
    if (!download || !response.body) return response;

    const total = Number(response.headers.get("Content-Length")) || undefined;
    let loaded = 0;

    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          loaded += chunk.byteLength;
          download(progressOf(loaded, total));
          controller.enqueue(chunk);
        },
      })
    );

    const tracked = new Response(counted, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    return withUrl(tracked, response.url);
  };

/**
 * A fetch function that reports upload and download progress. Pass it as a
 * request's `fetch` option:
 *
 * @example
 * await api.post("/uploads", form, undefined, {
 *   fetch: withProgress({ upload: ({ percent }) => setProgress(percent) }),
 * });
 *
 * Upload progress uses XMLHttpRequest, so it needs a browser; where there is
 * none, the request is sent with fetch() and `upload` isn't called. Download
 * progress works everywhere. A retried request starts its progress again.
 */
export function withProgress(handlers: ProgressHandlers): FetchLike {
  const viaXhr = xhrFetch(handlers);
  const viaFetch = streamFetch(handlers);

  return (url, init) =>
    handlers.upload && typeof XMLHttpRequest === "function"
      ? viaXhr(url, init)
      : viaFetch(url, init);
}
