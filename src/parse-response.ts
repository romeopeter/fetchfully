import filterByContentType from "./utils/filter-by-content-type";
import { HttpError } from "./utils/custom-request-errors";
import { successResponse, errorResponse, type ParsedResponse } from "./response";

/* ------------------------------------------------------ */

type ParseOptions = {
  /** GET succeeds on 2xx only; other methods also on 304 (Not Modified). */
  isGet: boolean;
  /** Read an error response's body into `HttpError.body`. */
  readErrorBody?: boolean;
};

// An error body as the server sent it: parsed JSON when the response says
// it's JSON (`application/json`, `application/problem+json`, ...), otherwise
// the text. A body labelled JSON that doesn't parse stays text, so the
// HttpError is never replaced by a SyntaxError.
async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  if (!/json/i.test(response.headers.get("Content-Type") ?? "")) return text;

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// An unread body keeps the connection busy in Node until it's garbage
// collected, so it's cancelled when not wanted
async function discardBody(response: Response): Promise<undefined> {
  try {
    await response.body?.cancel();
  } catch {
    // The stream was already closed or errored: nothing left to free
  }
  return undefined;
}

/**
 * Turns a fetch Response into a settled response. A success is any 2xx, plus
 * 304 for methods other than GET. Anything else is an HttpError.
 */
export default async function parseResponse(
  originResponse: Response,
  { isGet, readErrorBody }: ParseOptions
): Promise<ParsedResponse> {
  const { status, statusText, url, headers } = originResponse;

  if (originResponse.ok || (!isGet && status === 304)) {
    return successResponse(await filterByContentType(originResponse), status, headers);
  }

  const body = readErrorBody
    ? await readBody(originResponse)
    : await discardBody(originResponse);

  return errorResponse(new HttpError(status, statusText, url, body), status, headers);
}
