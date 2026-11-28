/**
 * Smoke tests for withProgress(): upload progress through XMLHttpRequest and
 * download progress through fetch
 *
 * Run: npm run build && node test/progress.smoke.mjs
 *
 * Node has no XMLHttpRequest, so a fake one stands in for the browser's. It
 * fires the same events in the same order. fetch is mocked as well.
 */

import {
  Fetchfully,
  withProgress,
  HttpError,
  NetworkError,
  CancelError,
  TimeoutError,
} from "../dist/fetchfully.mjs";

const BASE = "https://api.test";

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL  ${label}`);
    failed++;
  }
}

async function run(name, fn) {
  console.log(`\n--- ${name} ---`);
  try {
    await fn();
  } catch (err) {
    console.log(`  FAIL  threw unexpectedly: ${err.message}`);
    failed++;
  }
}

// ---------------------------------------------------------------
// A fake XMLHttpRequest: records what was sent, then plays `script`
// ---------------------------------------------------------------

let requests = [];
let script = () => ({ status: 200, body: "ok" });

class FakeXHR {
  constructor() {
    this.upload = {};
    this.headers = {};
    this.status = 0;
    this.statusText = "";
    requests.push(this);
  }
  open(method, url) {
    Object.assign(this, { method, url });
  }
  setRequestHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }
  getAllResponseHeaders() {
    return Object.entries(this.responseHeaders ?? {})
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("");
  }
  abort() {
    this.aborted = true;
    clearTimeout(this.timer);
    this.onabort?.();
  }
  send(body) {
    this.sentBody = body;
    const plan = script(this);
    this.timer = setTimeout(() => {
      if (plan.networkError) return this.onerror?.();
      if (plan.hang) return;

      const total = typeof body === "string" ? body.length : 100;
      for (const loaded of [total / 2, total]) {
        this.upload.onprogress?.({ loaded, total, lengthComputable: true });
      }
      this.onprogress?.({ loaded: 3, total: 0, lengthComputable: false });

      Object.assign(this, {
        status: plan.status,
        statusText: plan.statusText ?? "",
        responseHeaders: plan.headers ?? {},
        responseURL: plan.responseURL ?? this.url,
        response: new Blob([plan.body ?? ""]),
      });
      this.onload?.();
    }, 1);
  }
}

const resetXhr = (plan) => {
  requests = [];
  script = plan ?? (() => ({ status: 200, body: "ok" }));
};

const api = Fetchfully.create({ baseURL: BASE });

// ---------------------------------------------------------------
// Upload progress (browser path)
// ---------------------------------------------------------------

globalThis.XMLHttpRequest = FakeXHR;

await run("1. Upload progress is reported, and the response parsed as usual", async () => {
  resetXhr(() => ({
    status: 201,
    body: '{"id":7}',
    headers: { "Content-Type": "application/json", "X-Request-Id": "r1" },
  }));

  const events = [];
  const res = await api.post("uploads", "0123456789", undefined, {
    fetch: withProgress({ upload: (progress) => events.push(progress) }),
    headers: { "X-Client": "web" },
  });

  assert(res.isSuccess && res.data.id === 7 && res.statusCode === 201, "JSON response parsed");
  assert(res.headers.get("x-request-id") === "r1", "response headers kept");
  assert(events.length === 2, `two upload events (got ${events.length})`);
  assert(events[0].loaded === 5 && events[0].total === 10 && events[0].percent === 50, `first event is 50% (got ${JSON.stringify(events[0])})`);
  assert(events[1].percent === 100, "last event is 100%");

  const xhr = requests[0];
  assert(xhr.method === "POST" && xhr.url === `${BASE}/uploads`, "method and URL sent");
  assert(xhr.headers["x-client"] === "web" && xhr.headers["content-type"] === "application/json", "headers sent");
  assert(xhr.sentBody === "0123456789", "body sent");
});

await run("2. A download with an unknown size reports no total or percent", async () => {
  resetXhr();
  const downloads = [];
  await api.post("uploads", "abc", undefined, {
    fetch: withProgress({ upload: () => {}, download: (progress) => downloads.push(progress) }),
  });
  assert(downloads[0]?.loaded === 3 && downloads[0].total === undefined && downloads[0].percent === undefined, `unknown total (got ${JSON.stringify(downloads[0])})`);
});

await run("3. Errors keep their usual classes", async () => {
  const track = { fetch: withProgress({ upload: () => {} }), readErrorBody: true };

  resetXhr(() => ({ status: 413, statusText: "Payload Too Large", body: '{"message":"File too big"}', headers: { "Content-Type": "application/json" }, responseURL: `${BASE}/uploads/final` }));
  let res = await api.post("uploads", "x", undefined, track);
  assert(res.error instanceof HttpError && res.error.status === 413, "413 → HttpError");
  assert(res.error.URL === `${BASE}/uploads/final`, `HttpError.URL is the final URL (got ${res.error.URL})`);
  assert(res.error.body?.message === "File too big", "error body readable");

  resetXhr(() => ({ networkError: true }));
  res = await api.post("uploads", "x", undefined, track);
  assert(res.error instanceof NetworkError, `connection failure → NetworkError (got ${res.error?.name})`);

  resetXhr(() => ({ hang: true }));
  const controller = new AbortController();
  const pending = api.post("uploads", "x", undefined, { ...track, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  res = await pending;
  assert(res.error instanceof CancelError && requests[0].aborted, "abort → CancelError, XHR aborted");

  resetXhr(() => ({ hang: true }));
  res = await api.post("uploads", "x", undefined, { ...track, timeout: 5 });
  assert(res.error instanceof TimeoutError && requests[0].aborted, "timeout → TimeoutError, XHR aborted");
});

await run("4. 204 responses and credentials are handled", async () => {
  resetXhr(() => ({ status: 204 }));
  const res = await api.put("files/1", "x", undefined, {
    fetch: withProgress({ upload: () => {} }),
    credentials: "include",
  });
  assert(res.isSuccess && res.data === "", "204 → success with empty data");
  assert(requests[0].withCredentials === true, "credentials: include → withCredentials");
});

// ---------------------------------------------------------------
// Download progress, and no XMLHttpRequest (Node, workers)
// ---------------------------------------------------------------

let fetchCalls = 0;
globalThis.fetch = async (url, init) => {
  fetchCalls++;
  const chunks = ["{\"items\":", "[1,2,3]", "}"];
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/json", "Content-Length": "16" },
  });
};

await run("5. Download progress streams through fetch, with no XMLHttpRequest needed", async () => {
  resetXhr();
  fetchCalls = 0;
  const events = [];
  const res = await api.get("big", undefined, {
    fetch: withProgress({ download: (progress) => events.push(progress) }),
  });

  assert(res.isSuccess && res.data.items.length === 3, "body parsed after counting");
  assert(fetchCalls === 1 && requests.length === 0, "used fetch, not XMLHttpRequest");
  assert(events.map((e) => e.loaded).join(",") === "9,16,17", `bytes counted per chunk (got ${events.map((e) => e.loaded)})`);
  assert(events.at(-1).percent === 100, "percent capped at 100 when the body passes Content-Length");
});

await run("6. Without XMLHttpRequest, an upload falls back to fetch", async () => {
  delete globalThis.XMLHttpRequest;
  fetchCalls = 0;
  let uploads = 0;
  const res = await api.post("uploads", "x", undefined, {
    fetch: withProgress({ upload: () => uploads++ }),
  });
  assert(res.isSuccess && fetchCalls === 1, "sent with fetch");
  assert(uploads === 0, "upload handler not called (fetch can't report it)");
});

// ---------------------------------------------------------------
// Summary
// ---------------------------------------------------------------

console.log("\n===================================");
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log("===================================\n");

process.exit(failed > 0 ? 1 : 0);
