import assert from "node:assert/strict";
import test from "node:test";

import {
  PLAYBACK_CASES,
  classifyAppResponse,
  classifyManifestResponse,
  evaluatePlaybackEvidence,
  pickHlsManifestUrl,
  readSigningConfig,
} from "../scripts/livepeer-playback-verify-helpers.mjs";

const required = Object.fromEntries(PLAYBACK_CASES.filter((c) => !c.optional).map((c) => [c.id, c.expect]));

test("only a fresh token may open the manifest; every other required case must be refused", () => {
  assert.deepEqual(required, {
    no_token: "denied",
    fresh_token: "allowed",
    expired_token: "denied",
    unregistered_key: "denied",
  });
  for (const optional of PLAYBACK_CASES.filter((c) => c.optional)) assert.equal(optional.expect, "denied");
});

test("the HLS manifest is picked from Livepeer playback info", () => {
  const info = { meta: { source: [
    { hrn: "MP4", type: "html5/video/mp4", url: "https://cdn.example/a.mp4" },
    { hrn: "HLS (TS)", type: "html5/application/vnd.apple.mpegurl", url: "https://cdn.example/hls/x/index.m3u8" },
  ] } };
  assert.equal(pickHlsManifestUrl(info), "https://cdn.example/hls/x/index.m3u8");
  assert.equal(pickHlsManifestUrl({ meta: { source: [{ type: "html5/application/vnd.apple.mpegurl", url: "https://cdn.example/b.m3u8" }] } }), "https://cdn.example/b.m3u8");
  assert.equal(pickHlsManifestUrl({ meta: { source: [{ hrn: "HLS (TS)", url: "http://insecure.example/x.m3u8" }] } }), null);
  assert.equal(pickHlsManifestUrl({}), null);
});

test("only an explicit provider refusal counts as denied, and only a real playlist counts as allowed", () => {
  assert.equal(classifyManifestResponse({ status: 401, bodyStart: "" }), "denied");
  assert.equal(classifyManifestResponse({ status: 403, bodyStart: "" }), "denied");
  assert.equal(classifyManifestResponse({ status: 200, bodyStart: "#EXTM3U\n#EXT-X-VERSION:3" }), "allowed");
  assert.equal(classifyManifestResponse({ status: 200, bodyStart: "<html>" }), "inconclusive");
  assert.equal(classifyManifestResponse({ status: 404, bodyStart: "" }), "inconclusive");
  assert.equal(classifyManifestResponse({ status: 502, bodyStart: "" }), "inconclusive");
});

test("the app route must refuse without returning a token", () => {
  assert.equal(classifyAppResponse({ status: 401, body: { state: "denied" } }), "denied");
  assert.equal(classifyAppResponse({ status: 403, body: { state: "denied", token: "leak" } }), "inconclusive");
  assert.equal(classifyAppResponse({ status: 200, body: { token: "jwt" } }), "allowed");
  assert.equal(classifyAppResponse({ status: 503, body: null }), "inconclusive");
});

test("evidence passes only when every required case ran and matched", () => {
  assert.deepEqual(evaluatePlaybackEvidence(required), { passed: true, failures: [] });
  assert.equal(evaluatePlaybackEvidence({ ...required, retired_key: "denied", app_anonymous: "denied" }).passed, true);
  assert.equal(evaluatePlaybackEvidence({ ...required, no_token: "allowed" }).passed, false);
  assert.equal(evaluatePlaybackEvidence({ ...required, expired_token: "inconclusive" }).passed, false);
  assert.equal(evaluatePlaybackEvidence({ ...required, retired_key: "allowed" }).passed, false);
  const missing = { ...required };
  delete missing.fresh_token;
  assert.deepEqual(evaluatePlaybackEvidence(missing).failures, ["fresh_token: not run"]);
});

test("signing config reports missing values by name and never by value", () => {
  const env = {
    LIVEPEER_API_KEY: "k", LIVEPEER_PLAYBACK_ISSUER: "i",
    LIVEPEER_PLAYBACK_PRIVATE_KEY: "secret-private", LIVEPEER_PLAYBACK_PUBLIC_KEY: "pub-a",
  };
  assert.deepEqual(readSigningConfig(env).missing, []);
  assert.equal(readSigningConfig(env).retired, null);
  assert.deepEqual(readSigningConfig({ ...env, LIVEPEER_PLAYBACK_PRIVATE_KEY: "" }).missing, ["LIVEPEER_PLAYBACK_PRIVATE_KEY"]);
  assert.equal(readSigningConfig({ ...env, LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY: "old" }).missing.length, 1);
  assert.equal(readSigningConfig({ ...env, LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY: "old", LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY: "pub-a" }).missing.length, 1);
  assert.deepEqual(readSigningConfig({ ...env, LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY: "old", LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY: "pub-b" }).retired, { privateKey: "old", publicKey: "pub-b" });
  assert.ok(!JSON.stringify(readSigningConfig({ ...env, LIVEPEER_PLAYBACK_PUBLIC_KEY: "" }).missing).includes("secret-private"));
});
