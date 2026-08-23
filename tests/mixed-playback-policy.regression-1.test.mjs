import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const access = await loadTsModule(new URL("../src/lib/access.ts", import.meta.url));
const sync = await loadTsModule(new URL("../src/lib/livepeer/policy-sync.ts", import.meta.url));

test("free playback stays guest-accessible while paid modes require authentication", () => {
  assert.equal(access.requiresPlaybackAuthentication("free"), false);
  assert.equal(access.requiresPlaybackAuthentication("one-time"), true);
  assert.equal(access.requiresPlaybackAuthentication("monthly"), true);
  assert.equal(access.playbackViewerId(), "guest");
  assert.equal(access.playbackViewerId("privy-user-1"), "privy-user-1");
});

test("the playback route authenticates only gated resources", async () => {
  const source = await readFile(new URL("../src/app/api/livepeer/playback/[playbackId]/route.ts", import.meta.url), "utf8");
  assert.match(source, /requiresPlaybackAuthentication\(resource\.viewMode\)/);
  assert.match(source, /playbackViewerId\(viewer\?\.userId\)/);
});

test("existing-resource migration targets gated rows and preserves free resources", async () => {
  const source = await readFile(new URL("../scripts/livepeer-protect-existing.mjs", import.meta.url), "utf8");
  assert.match(source, /select\(["'][^"']*view_mode[^"']*["']\)/);
  assert.match(source, /resource\.viewMode !== ["']free["']/);
  assert.match(source, /for \(const resource of targets\)/);
});

test("a free-to-paid transition upgrades the provider policy before the database paywall", async () => {
  assert.equal(sync.requiresJwtPolicyUpgrade("free", "monthly", "provider-1"), true);
  assert.equal(sync.requiresJwtPolicyUpgrade("monthly", "one-time", "provider-1"), false);
  assert.equal(sync.requiresJwtPolicyUpgrade("free", "monthly", ""), false);

  const requests = [];
  const original = await sync.ensureJwtPlaybackPolicy({
    kind: "stream",
    providerId: "provider-1",
    apiKey: "secret",
    fetcher: async (url, init) => {
      requests.push({ url, init });
      return init?.method === "PATCH"
        ? new Response(JSON.stringify({ playbackPolicy: { type: "jwt" } }))
        : new Response(JSON.stringify({ playbackPolicy: { type: "public" } }));
    },
  });

  assert.deepEqual(original, { type: "public" });
  assert.equal(requests.length, 2);
  assert.deepEqual(JSON.parse(requests[1].init.body), { playbackPolicy: { type: "jwt" } });
});

test("an already-protected provider needs no mutation", async () => {
  let requests = 0;
  const original = await sync.ensureJwtPlaybackPolicy({
    kind: "asset",
    providerId: "provider-2",
    apiKey: "secret",
    fetcher: async () => {
      requests += 1;
      return new Response(JSON.stringify({ playbackPolicy: { type: "jwt" } }));
    },
  });
  assert.equal(original, null);
  assert.equal(requests, 1);
});

test("creator free-to-paid edits protect Livepeer before committing the paywall", async () => {
  const [streamRoute, videoRoute] = await Promise.all([
    readFile(new URL("../src/app/api/stream/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/api/videos/[playbackId]/route.ts", import.meta.url), "utf8"),
  ]);
  for (const source of [streamRoute, videoRoute]) {
    assert.match(source, /requiresJwtPolicyUpgrade/);
    assert.match(source, /ensureJwtPlaybackPolicy/);
  }
});
