#!/usr/bin/env node
/**
 * Pilot check: prove a gated Livepeer stream or VOD is protected at the video
 * layer, not only hidden in the app. Read-only: it fetches manifests and signs
 * test JWTs, and never changes provider or database state.
 *
 *   npm run verify:protected-playback -- <livepeer-playback-id> [options]
 *
 * Options:
 *   --other <playback-id>    a second gated playback id; a JWT for it must not open the first
 *   --wait-expiry            also re-use a real 5-minute token after it expires (takes ~5.5 min)
 *   --app <https://origin>   also call TiVi's token route anonymously (needs --tivi-id)
 *   --tivi-id <id>           TiVi resource id for --app
 *   --mode live|vod          resource kind for --app (default vod)
 *
 * Env: LIVEPEER_API_KEY, LIVEPEER_PLAYBACK_ISSUER, LIVEPEER_PLAYBACK_PRIVATE_KEY,
 * LIVEPEER_PLAYBACK_PUBLIC_KEY. During key rotation, also set
 * LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY and LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY
 * after the old key is retired in Livepeer. Reads .env.local when present.
 */
import { existsSync, readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { signAccessJwt } from "@livepeer/core/crypto";
import {
  PLAYBACK_CASES,
  classifyAppResponse,
  classifyManifestResponse,
  evaluatePlaybackEvidence,
  pickHlsManifestUrl,
  readSigningConfig,
} from "./livepeer-playback-verify-helpers.mjs";

const LIVEPEER_API = "https://livepeer.studio/api";
const TOKEN_TTL_SECONDS = 5 * 60;

loadEnv();
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    other: { type: "string" },
    "wait-expiry": { type: "boolean", default: false },
    app: { type: "string" },
    "tivi-id": { type: "string" },
    mode: { type: "string", default: "vod" },
  },
});
const playbackId = positionals[0] ?? process.env.PLAYBACK_VERIFY_ID ?? "";
if (!playbackId) fail("Pass the Livepeer playback id of a gated, ready stream or VOD.");
const signing = readSigningConfig(process.env);
if (signing.missing.length) fail(`Missing configuration: ${signing.missing.join(", ")}`);
if (values.app && !values["tivi-id"]) fail("--app needs --tivi-id");

const manifestUrl = await resolveManifest(playbackId);
const observed = {};
const sign = (overrides = {}) => signAccessJwt({
  playbackId,
  issuer: signing.issuer,
  privateKey: signing.privateKey,
  publicKey: signing.publicKey,
  expiration: TOKEN_TTL_SECONDS,
  custom: { viewer_id: "pilot-verify" },
  ...overrides,
});

observed.no_token = await manifest(manifestUrl, null);
observed.fresh_token = await manifest(manifestUrl, await sign());
observed.expired_token = await manifest(manifestUrl, await sign({ expiration: -10 * 60 }));
const stranger = unregisteredKeyPair();
observed.unregistered_key = await manifest(manifestUrl, await sign(stranger));
if (values.other) {
  observed.other_playback_id = await manifest(manifestUrl, await sign({ playbackId: values.other }));
} else {
  console.log("note: --other not given; skipping the cross-resource case.");
}
if (signing.retired) observed.retired_key = await manifest(manifestUrl, await sign(signing.retired));
if (values.app) observed.app_anonymous = await appAnonymous(values.app, values["tivi-id"], values.mode);
if (values["wait-expiry"]) {
  const real = await sign();
  const before = await manifest(manifestUrl, real);
  if (before !== "allowed") {
    observed.after_expiry_wait = `inconclusive (token did not play before waiting: ${before})`;
  } else {
    console.log(`waiting ${TOKEN_TTL_SECONDS + 30}s for the token to expire...`);
    await delay((TOKEN_TTL_SECONDS + 30) * 1000);
    observed.after_expiry_wait = await manifest(manifestUrl, real);
  }
}

const result = evaluatePlaybackEvidence(observed);
for (const playbackCase of PLAYBACK_CASES) {
  const outcome = observed[playbackCase.id];
  if (outcome === undefined) continue;
  const mark = outcome === playbackCase.expect ? "PASS" : "FAIL";
  console.log(`${mark}  ${playbackCase.label}: ${outcome} (expected ${playbackCase.expect})`);
}
console.log(JSON.stringify({ playbackId, checkedAt: new Date().toISOString(), observed, passed: result.passed }));
if (!result.passed) {
  console.error(`Protected playback check failed:\n- ${result.failures.join("\n- ")}`);
  process.exit(1);
}
console.log("Protected playback check passed.");

async function resolveManifest(id) {
  const response = await fetch(`${LIVEPEER_API}/playback/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${signing.apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) fail(`Livepeer playback info failed (${response.status}). Is the id a ready, gated stream or asset?`);
  const url = pickHlsManifestUrl(await response.json());
  if (!url) fail("Livepeer returned no HLS manifest for this playback id. Is the stream live or the asset ready?");
  return url;
}

async function manifest(url, jwt) {
  // The copied URL must never carry a JWT query parameter, so strip any.
  const target = new URL(url);
  target.searchParams.delete("jwt");
  const response = await fetch(target, {
    headers: jwt ? { "Livepeer-Jwt": jwt } : {},
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  const bodyStart = response.ok ? (await response.text()).slice(0, 64) : "";
  return classifyManifestResponse({ status: response.status, bodyStart });
}

async function appAnonymous(origin, tiviId, mode) {
  const url = new URL(`/api/livepeer/playback/${encodeURIComponent(tiviId)}`, origin);
  url.searchParams.set("mode", mode === "live" ? "live" : "vod");
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const body = await response.json().catch(() => null);
  return classifyAppResponse({ status: response.status, body });
}

function unregisteredKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKey: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
    publicKey: Buffer.from(publicKey.export({ type: "spki", format: "pem" })).toString("base64"),
  };
}

function loadEnv() {
  const file = new URL("../.env.local", import.meta.url);
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
