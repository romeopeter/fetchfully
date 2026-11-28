/**
 * Error classes for the failures Fetchfully reports on `res.error`.
 */

/**
 * Base class of every error Fetchfully classifies, so
 * `res.error instanceof FetchfullyError` tells them apart from other errors
 * (such as the `TypeError` for invalid input).
 */
export class FetchfullyError extends Error {
  constructor(name: string, message: string) {
    super(message);
    // Set explicitly: minifiers rename classes, so the constructor's own
    // name can't be relied on
    this.name = name;

    // Start the stack trace at the caller, not inside this constructor
    // (V8 only; elsewhere the default trace is kept)
    Error.captureStackTrace?.(this, new.target);
  }
}

/** No response arrived: offline, DNS failure, connection refused. */
export class NetworkError extends FetchfullyError {
  constructor(message: string) {
    super("NetworkError", message);
  }
}

/** The server answered with a status that isn't a success. */
export class HttpError extends FetchfullyError {
  // `declare`: the constructor assigns these, so no class-field code (and no
  // defineProperty helper in the ES2020 build) is emitted for them
  /** Final URL of the response, after redirects */
  declare readonly URL: string;
  /** HTTP status code, e.g. 404 */
  declare readonly status: number | string;
  /** HTTP status text, e.g. "Not Found" */
  declare readonly statusText: string;
  /**
   * The response body, read when `readErrorBody` is on: parsed JSON when the
   * response says it's JSON, otherwise the text. `undefined` when it's off or
   * the body is empty.
   */
  declare readonly body: unknown;

  constructor(
    status: number | string,
    statusText: string,
    url: string,
    body?: unknown
  ) {
    super("HttpError", `HTTP Error! Status: ${status} - ${statusText}`);
    this.URL = url;
    this.status = status;
    this.statusText = statusText;
    this.body = body;
  }
}

/** The runtime's error says a cross-origin request was blocked. */
export class CorsError extends FetchfullyError {
  constructor(message: string) {
    super("CorsError", message);
  }
}

/** The `timeout` elapsed before the response arrived. */
export class TimeoutError extends FetchfullyError {
  constructor(message: string) {
    super("TimeoutError", message);
  }
}

/** The caller's `signal` aborted the request. */
export class CancelError extends FetchfullyError {
  constructor(message: string) {
    super("CancelError", message);
  }
}
