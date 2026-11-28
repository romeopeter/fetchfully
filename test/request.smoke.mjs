/**
 * Smoke tests for config isolation: an interrupt's changes stay in one
 * request, and signals are replaced rather than merged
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
// Summary
// ---------------------------------------------------------------

console.log("\n===================================");
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log("===================================\n");

process.exit(failed > 0 ? 1 : 0);
