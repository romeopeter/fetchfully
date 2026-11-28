/**
 * Smoke tests for error bodies, default headers, fetch options, a custom
 * fetch, config isolation, which methods are retried, and interrupts that
 * throw
 *
 * Run: npm run build && node test/request.smoke.mjs
 *
 * Uses a mocked global fetch, so no network access is needed.
 */

import {
  Fetchfully,
  HttpError,
  NetworkError,
  CancelError,
  FetchfullyError,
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
// Mock fetch: records each call; behaviour picked per test
// ---------------------------------------------------------------

let calls = [];
let respond = () => new Response("ok", { status: 200 });

globalThis.fetch = (input, init = {}) => {
  calls.push({ url: String(input), init });

  return new Promise((resolve, reject) => {
    const abort = () =>
      reject(new DOMException("The operation was aborted.", "AbortError"));
    if (init.signal?.aborted) return abort();
    init.signal?.addEventListener("abort", abort);

    Promise.resolve()
      .then(() => respond(String(input), init))
      .then(resolve, reject);
  });
};

const reset = (handler) => {
  calls = [];
  respond = handler ?? (() => new Response("ok", { status: 200 }));
};
const never = () => new Promise(() => {});
const sentHeaders = (call = calls[0]) => [...new Request(call.url, call.init).headers];

const json = (value, status, type = "application/json") =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": type } });

const api = Fetchfully.create({ baseURL: BASE });

// ---------------------------------------------------------------
// Error bodies
// ---------------------------------------------------------------

await run("1. Error bodies are discarded by default, and their stream is cancelled", async () => {
  let cancelled = false;
  reset(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"code":"rate_limited"}'));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      )
  );

  const res = await api.get("emails");
  assert(res.error instanceof HttpError && res.error.status === 429, "429 → HttpError");
  assert(res.error.body === undefined, `body not read (got ${JSON.stringify(res.error.body)})`);
  assert(res.data === null, "data stays null");
  assert(cancelled, "unread body stream was cancelled, freeing the connection");
});

await run("2. readErrorBody puts the server's error on HttpError.body", async () => {
  const readApi = Fetchfully.create({ baseURL: BASE, readErrorBody: true });

  reset(() => json({ code: "rate_limited", message: "Too many emails requested" }, 429));
  let res = await readApi.post("emails", { to: "ada@example.com" });
  assert(res.error instanceof HttpError, "still an HttpError");
  assert(res.error.body?.message === "Too many emails requested", `JSON body parsed (got ${JSON.stringify(res.error.body)})`);
  assert(res.data === null && res.statusCode === 429, "data null, statusCode set");

  reset(() => json({ title: "Invalid email" }, 422, "application/problem+json"));
  res = await readApi.post("verify", { email: "nope" });
  assert(res.error.body?.title === "Invalid email", "application/problem+json parsed as JSON");

  reset(() => new Response("Checkout isn't configured yet.", { status: 503 }));
  res = await readApi.get("checkout");
  assert(res.error.body === "Checkout isn't configured yet.", "plain text body kept as text");

  reset(() => new Response("{not json", { status: 500, headers: { "Content-Type": "application/json" } }));
  res = await readApi.get("broken");
  assert(res.error instanceof HttpError && res.error.body === "{not json", "invalid JSON stays text; error stays HttpError");

  reset(() => new Response(null, { status: 404 }));
  res = await readApi.get("missing");
  assert(res.error.body === undefined, "empty body → undefined");

  reset(() => json({ message: "per call" }, 400));
  res = await api.get("x", undefined, { readErrorBody: true });
  assert(res.error.body?.message === "per call", "works per call too");
});

await run("3. Error classes share the FetchfullyError base", async () => {
  reset(() => new Response("no", { status: 400 }));
  const http = await api.get("x");
  reset(() => {
    throw new TypeError("Failed to fetch");
  });
  const network = await api.get("x");

  assert(http.error instanceof FetchfullyError && network.error instanceof FetchfullyError, "instanceof FetchfullyError");
  assert(http.error.name === "HttpError" && network.error.name === "NetworkError", "names kept");
  assert(network.error.stack.split("\n").length > 1, "stack has frames");

  const invalid = await api.get("x", undefined, { headers: { "X-Bad": "a\nb" } });
  assert(!(invalid.error instanceof FetchfullyError), "invalid input's TypeError isn't a FetchfullyError");
});

// ---------------------------------------------------------------
// Default headers
// ---------------------------------------------------------------

await run("4. No default headers; JSON and string bodies get Content-Type", async () => {
  reset();
  await api.get("users");
  assert(sentHeaders().length === 0, `GET sends no headers (got ${JSON.stringify(sentHeaders())})`);

  reset();
  await api.delete("users/1");
  assert(sentHeaders().length === 0, "DELETE without a body sends no headers");

  reset();
  await api.post("users", { name: "ada" });
  assert(JSON.stringify(sentHeaders()) === '[["content-type","application/json"]]', `object body → only Content-Type: application/json (got ${JSON.stringify(sentHeaders())})`);

  reset();
  await api.post("users", '{"name":"ada"}');
  assert(new Request(calls[0].url, calls[0].init).headers.get("content-type") === "application/json", "string body → application/json");

  reset();
  await api.post("users", "a,b", undefined, { headers: { "content-type": "text/csv" } });
  assert(new Request(calls[0].url, calls[0].init).headers.get("content-type") === "text/csv", "a given Content-Type wins");

  assert(JSON.stringify(Fetchfully.defaults.headers) === "{}", `Fetchfully.defaults.headers is {} (got ${JSON.stringify(Fetchfully.defaults.headers)})`);
});

// ---------------------------------------------------------------
// Config isolation
// ---------------------------------------------------------------

await run("5. An interrupt's header never leaks into other instances or defaults", async () => {
  const userApi = Fetchfully.create({ baseURL: BASE });
  const publicApi = Fetchfully.create({ baseURL: "https://public.test" });
  userApi.interrupts.request.use((config) => {
    config.headers["Authorization"] = "Bearer user-secret";
    return config;
  });

  reset();
  await userApi.get("me");
  await userApi.get("me");
  await publicApi.get("feed");
  await Fetchfully({ url: "https://third-party.test/x" });

  const auth = (i) => new Request(calls[i].url, calls[i].init).headers.get("authorization");
  assert(auth(0) === "Bearer user-secret" && auth(1) === "Bearer user-secret", "the instance with the interrupt sends it");
  assert(auth(2) === null, `another instance doesn't (got ${auth(2)})`);
  assert(auth(3) === null, `the default instance doesn't (got ${auth(3)})`);
  assert(!("Authorization" in Fetchfully.defaults.headers), "global defaults unchanged");
  assert(!("Authorization" in userApi.defaults.headers), "the instance's own defaults unchanged");

  const callHeaders = { "X-Request": "1" };
  reset();
  await userApi.get("me", undefined, { headers: callHeaders });
  assert(JSON.stringify(callHeaders) === '{"X-Request":"1"}', "the caller's headers object isn't modified");
});

await run("6. Signals and functions are replaced, not merged", async () => {
  const instanceController = new AbortController();
  const callController = new AbortController();
  const scoped = Fetchfully.create({ baseURL: BASE, signal: instanceController.signal });

  reset(never);
  const pending = scoped.get("slow", undefined, { signal: callController.signal });
  callController.abort();
  const res = await pending;
  assert(res.error instanceof CancelError, `the call's signal cancels (got ${res.error?.name})`);

  let used = "";
  const instanceFetch = async () => { used = "instance"; return new Response("ok"); };
  const callFetch = async () => { used = "call"; return new Response("ok"); };
  const custom = Fetchfully.create({ baseURL: BASE, fetch: instanceFetch });
  await custom.get("x", undefined, { fetch: callFetch });
  assert(used === "call", `the call's fetch wins (got ${used})`);
});

// ---------------------------------------------------------------
// Fetch options and a custom fetch
// ---------------------------------------------------------------

await run("7. httpCache, referrerPolicy and other fetch options reach fetch", async () => {
  reset();
  await api.get("x", undefined, {
    httpCache: "no-store",
    referrerPolicy: "no-referrer",
    referrer: "",
    redirect: "error",
    integrity: "sha256-abc",
    priority: "high",
  });
  const init = calls[0].init;
  assert(init.cache === "no-store", `httpCache → cache (got ${init.cache})`);
  assert(init.referrerPolicy === "no-referrer", "referrerPolicy");
  assert(init.referrer === "", "referrer");
  assert(init.redirect === "error", "redirect");
  assert(init.integrity === "sha256-abc", "integrity");
  assert(init.priority === "high", "priority");

  reset();
  const bad = await api.get("x", undefined, { referrerPolicy: "sometimes" });
  assert(bad.error instanceof TypeError && calls.length === 0, "an invalid value is a TypeError, never sent");
});

await run("8. A custom fetch is used instead of the global one, called unbound", async () => {
  let thisValue = "unset";
  let seen;
  const custom = Fetchfully.create({
    baseURL: BASE,
    fetch: function (url, init) {
      thisValue = this;
      seen = { url, method: init.method };
      return Promise.resolve(json({ ok: true }, 200));
    },
  });

  reset();
  const res = await custom.post("things", { a: 1 });
  assert(res.isSuccess && res.data.ok === true, "response parsed as usual");
  assert(seen?.url === `${BASE}/things` && seen.method === "POST", "got the URL and init");
  assert(calls.length === 0, "global fetch not called");
  assert(thisValue === undefined, "called unbound (browsers reject fetch called as a method)");
});

// ---------------------------------------------------------------
// Retries
// ---------------------------------------------------------------

await run("9. Only GET, PUT and DELETE are retried by default", async () => {
  const offline = () => {
    throw new TypeError("Failed to fetch");
  };
  const options = { retries: 2, retryDelay: 1 };

  for (const [method, expected] of [["get", 3], ["put", 3], ["delete", 3], ["post", 1], ["patch", 1]]) {
    reset(offline);
    const res =
      method === "get" || method === "delete"
        ? await api[method]("x", undefined, options)
        : await api[method]("x", { a: 1 }, undefined, options);
    assert(res.error instanceof NetworkError && calls.length === expected, `${method.toUpperCase()}: ${expected} attempt(s) (got ${calls.length})`);
  }

  reset(never);
  const timedOut = await api.post("verify", { token: "single-use" }, undefined, { timeout: 5, retries: 2, retryDelay: 1 });
  assert(timedOut.error instanceof TimeoutError && calls.length === 1, `a timed-out POST isn't repeated (${calls.length} attempt)`);
});

await run("10. retryMethods opts other methods in", async () => {
  reset(() => {
    throw new TypeError("Failed to fetch");
  });
  await api.post("reports", { a: 1 }, undefined, { retries: 1, retryDelay: 1, retryMethods: ["POST"] });
  assert(calls.length === 2, `POST retried when listed (${calls.length} attempts)`);

  reset(() => {
    throw new TypeError("Failed to fetch");
  });
  await api.get("x", undefined, { retries: 1, retryDelay: 1, retryMethods: [] });
  assert(calls.length === 1, `an empty list turns retries off (${calls.length} attempt)`);

  reset(() => {
    throw new TypeError("Failed to fetch");
  });
  await api({ method: "get", path: "x", retries: 1, retryDelay: 1 });
  assert(calls.length === 2 && calls[0].init.method === "GET", "a lowercase method is normalised");
});

// ---------------------------------------------------------------
// Interrupts that throw
// ---------------------------------------------------------------

class TokenError extends Error {}

await run("11. A request interrupt that throws comes back as res.error", async () => {
  const authed = Fetchfully.create({ baseURL: BASE });
  let refreshFails = true;
  let laterRan = 0;
  const seen = [];
  authed.interrupts.request.use(async (config) => {
    if (refreshFails) throw new TokenError("token refresh failed");
    config.headers["Authorization"] = "Bearer fresh";
    return config;
  });
  authed.interrupts.request.use((config) => {
    laterRan++;
    return config;
  });
  authed.interrupts.response.use(undefined, (response) => {
    seen.push(response.error);
    return response;
  });

  reset();
  const res = await authed.get("me");
  assert(res.isError && res.error instanceof TokenError && res.error.message === "token refresh failed", "the promise resolves with the thrown error");
  assert(calls.length === 0 && laterRan === 0, "nothing sent, and later request interrupts skipped");
  assert(seen.length === 1 && seen[0] === res.error, "response interrupts see it in onRejected");

  refreshFails = false;
  const again = await res.refetch();
  assert(again.isSuccess && calls.length === 1 && laterRan === 1, "refetch() runs the interrupts again");
  assert(sentHeaders().some(([name, value]) => name === "authorization" && value === "Bearer fresh"), "and sends the new token");

  const noSession = Fetchfully.create({ baseURL: BASE });
  noSession.interrupts.request.use(() => Promise.reject("no session"));
  const rejected = await noSession.post("notes", { text: "hi" });
  assert(rejected.error instanceof Error && rejected.error.message === "no session", "a rejected non-Error value is wrapped in an Error");
});

await run("12. A response interrupt that throws turns the response into an error", async () => {
  const strict = Fetchfully.create({ baseURL: BASE });
  const seen = [];
  strict.interrupts.response.use((response) => {
    if (!response.data.id) throw new TypeError("response has no id");
    return response;
  });
  strict.interrupts.response.use(undefined, (response) => {
    seen.push(response);
    return response;
  });

  reset(() => json({ name: "no id" }, 200));
  const res = await strict.get("users/1");
  assert(res.isError && res.error instanceof TypeError && res.error.message === "response has no id", "the promise resolves with the thrown error");
  assert(res.status === "error" && !res.isSuccess && res.data === null, "it's a full error response");
  assert(res.statusCode === 200 && res.headers.get("content-type") === "application/json", "status code and headers kept");
  assert(res.requestUrl === `${BASE}/users/1` && typeof res.refetch === "function", "requestUrl and refetch kept");
  assert(seen.length === 1 && seen[0].error === res.error, "a later handler gets it in onRejected");

  const redirecting = Fetchfully.create({ baseURL: BASE });
  redirecting.interrupts.response.use(undefined, () => {
    throw new Error("redirect failed");
  });
  reset(() => new Response("missing", { status: 404 }));
  const missing = await redirecting.get("gone");
  assert(missing.error?.message === "redirect failed" && missing.statusCode === 404, "an onRejected that throws replaces the error");
});

// ---------------------------------------------------------------
// Summary
// ---------------------------------------------------------------

console.log("\n===================================");
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log("===================================\n");

process.exit(failed > 0 ? 1 : 0);
