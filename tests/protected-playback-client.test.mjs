import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const bridge = await loadTsModule(new URL("../src/lib/auth/privy-bridge.ts", import.meta.url));
const client = await loadTsModule(new URL("../src/lib/livepeer/playback-client.ts", import.meta.url));

afterEach(() => bridge.registerGetToken(null));

test("protected playback obtains the current Privy token and sends it as Bearer auth", async () => {
  let requested = false;
  bridge.registerGetToken(async () => {
    requested = true;
    return "privy-access-token";
  });
  let request;
  await client.fetchProtectedPlayback("tivi-video-1", "vod", async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({ state: "processing" }));
  });
  assert.equal(requested, true);
  assert.equal(request.url, "/api/livepeer/playback/tivi-video-1?mode=vod");
  assert.equal(new Headers(request.init.headers).get("authorization"), "Bearer privy-access-token");
});

test("protected playback sends no forged authorization header when Privy has no session", async () => {
  bridge.registerGetToken(async () => null);
  let request;
  await client.fetchProtectedPlayback("tivi-stream-1", "live", async (_url, init) => {
    request = init;
    return new Response(JSON.stringify({ state: "denied" }), { status: 401 });
  });
  assert.equal(new Headers(request.headers).has("authorization"), false);
});
