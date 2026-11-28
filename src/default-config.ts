import type { FetchfullyConfig, RequestMethod } from "./types";

/* ----------------------------------------------------- */

/**
 * The methods `retries` applies to unless `retryMethods` says otherwise:
 * repeating them can't act twice. POST and PATCH aren't safe to repeat.
 */
export const SAFE_RETRY_METHODS: RequestMethod[] = ["GET", "PUT", "DELETE"];

// Default request configuration
export const defaultConfig: FetchfullyConfig = {
  method: "GET",
  credentials: "same-origin",
  keepalive: false,
  mode: "cors",
  queryArrayFormat: "comma",
  timeout: 0,
  retries: 0,
  retryDelay: 1000,
  retryMethods: SAFE_RETRY_METHODS,
  dedupe: false,
  // No default headers, so simple cross-origin requests need no preflight.
  // `Content-Type: application/json` is added when the body is JSON (engine.ts).
  // An empty object, so request interrupts can set `config.headers[...]`.
  headers: {},
};
