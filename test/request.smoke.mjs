/**
 * Smoke tests for config isolation (an interrupt's changes stay in one
 * request, and signals are replaced rather than merged) and interrupts that
 * throw
 *
 * Run: npm run build && node test/request.smoke.mjs
 *
 * Uses a mocked global fetch, so no network access is needed.
 */

import { Fetchfully, CancelError } from "../dist/fetchfully.mjs";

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

// ---------------------------------------------------------------
// Config isolation
// ---------------------------------------------------------------

await run("1. An interrupt's header never leaks into other instances or defaults", async () => {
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

await run("2. A call's signal replaces the instance's", async () => {
  const instanceController = new AbortController();
  const callController = new AbortController();
  const scoped = Fetchfully.create({ baseURL: BASE, signal: instanceController.signal });

  reset(never);
  const pending = scoped.get("slow", undefined, { signal: callController.signal });
  callController.abort();
  const res = await pending;
  assert(res.error instanceof CancelError, `the call's signal cancels (got ${res.error?.name})`);
});

// ---------------------------------------------------------------
// Interrupts that throw
// ---------------------------------------------------------------

class TokenError extends Error {}

await run("3. A request interrupt that throws comes back as res.error", async () => {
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

await run("4. A response interrupt that throws turns the response into an error", async () => {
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
