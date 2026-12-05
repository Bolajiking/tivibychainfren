/**
 * Pure helpers for `npm run verify:protected-playback`. Kept separate from the
 * network script so the pass/fail rules are unit tested.
 */

/** Every case the provider check runs, with the outcome a protected resource must produce. */
export const PLAYBACK_CASES = [
  { id: "no_token", expect: "denied", label: "copied manifest URL with no JWT" },
  { id: "fresh_token", expect: "allowed", label: "fresh server-signed JWT" },
  { id: "expired_token", expect: "denied", label: "JWT past its expiry" },
  { id: "unregistered_key", expect: "denied", label: "JWT signed by a key Livepeer has never seen" },
  { id: "other_playback_id", expect: "denied", label: "valid JWT minted for a different playback id", optional: true },
  { id: "retired_key", expect: "denied", label: "JWT signed by the retired key (rotation only)", optional: true },
  { id: "after_expiry_wait", expect: "denied", label: "real 5-minute token re-used after waiting past expiry", optional: true },
  { id: "app_anonymous", expect: "denied", label: "TiVi token route called with no Privy session", optional: true },
];

/** Livepeer's playback info lists sources under meta.source; prefer the HLS manifest. */
export function pickHlsManifestUrl(info) {
  const sources = Array.isArray(info?.meta?.source) ? info.meta.source : [];
  const hls = sources.find((source) => source?.hrn === "HLS (TS)")
    ?? sources.find((source) => typeof source?.type === "string" && source.type.toLowerCase().includes("mpegurl"));
  return typeof hls?.url === "string" && /^https:\/\//.test(hls.url) ? hls.url : null;
}

/** The provider must answer 401/403 for a refusal; anything else is not proof either way. */
export function classifyManifestResponse({ status, bodyStart }) {
  if (status === 401 || status === 403) return "denied";
  if (status === 200 && typeof bodyStart === "string" && bodyStart.trimStart().startsWith("#EXTM3U")) return "allowed";
  return "inconclusive";
}

/** The TiVi route must refuse with 401/403 and must not hand back a token. */
export function classifyAppResponse({ status, body }) {
  const token = body && typeof body === "object" ? body.token : undefined;
  if ((status === 401 || status === 403) && !token) return "denied";
  if (status === 200 && typeof token === "string" && token.length > 0) return "allowed";
  return "inconclusive";
}

/**
 * Compare observed outcomes with PLAYBACK_CASES. Required cases must all be
 * present and match; optional cases count only when they ran.
 */
export function evaluatePlaybackEvidence(observed) {
  const failures = [];
  for (const playbackCase of PLAYBACK_CASES) {
    const outcome = observed?.[playbackCase.id];
    if (outcome === undefined) {
      if (!playbackCase.optional) failures.push(`${playbackCase.id}: not run`);
      continue;
    }
    if (outcome !== playbackCase.expect) failures.push(`${playbackCase.id}: expected ${playbackCase.expect}, got ${outcome}`);
  }
  return { passed: failures.length === 0, failures };
}

/** Read the signing configuration without ever echoing a key. */
export function readSigningConfig(env) {
  const missing = ["LIVEPEER_API_KEY", "LIVEPEER_PLAYBACK_ISSUER", "LIVEPEER_PLAYBACK_PRIVATE_KEY", "LIVEPEER_PLAYBACK_PUBLIC_KEY"]
    .filter((name) => !env[name]);
  const retiredPrivate = env.LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY ?? "";
  const retiredPublic = env.LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY ?? "";
  if (Boolean(retiredPrivate) !== Boolean(retiredPublic)) {
    missing.push("LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY and LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY (set both or neither)");
  }
  if (retiredPublic && retiredPublic === env.LIVEPEER_PLAYBACK_PUBLIC_KEY) {
    missing.push("LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY must differ from the active key");
  }
  return {
    missing,
    apiKey: env.LIVEPEER_API_KEY ?? "",
    issuer: env.LIVEPEER_PLAYBACK_ISSUER ?? "",
    privateKey: env.LIVEPEER_PLAYBACK_PRIVATE_KEY ?? "",
    publicKey: env.LIVEPEER_PLAYBACK_PUBLIC_KEY ?? "",
    retired: retiredPrivate ? { privateKey: retiredPrivate, publicKey: retiredPublic } : null,
  };
}
