import { signAccessJwt } from "@livepeer/core/crypto";

const TOKEN_TTL_SECONDS = 5 * 60;

type PlaybackTokenInput = {
  playbackId: string;
  viewerId: string;
  issuer: string;
  privateKey: string;
  publicKey: string;
};

/**
 * Mint Livepeer's ES256 pull-access JWT. The installed SDK emits the exact
 * provider claim shape (`iss`, `pub`, `sub`, `action: pull`, `video: none`,
 * `iat`, and `exp`) instead of accepting an arbitrary HMAC secret.
 */
export async function createPlaybackToken({ playbackId, viewerId, issuer, privateKey, publicKey }: PlaybackTokenInput): Promise<string> {
  if (!playbackId || !viewerId || !issuer || !privateKey || !publicKey) throw new Error("playback_token_unconfigured");
  return signAccessJwt({
    playbackId,
    issuer,
    privateKey,
    publicKey,
    expiration: TOKEN_TTL_SECONDS,
    custom: { viewer_id: viewerId },
  });
}

export function playbackTokenExpiresAt(now = Date.now()): number {
  return now + TOKEN_TTL_SECONDS * 1000;
}

/** Provider creation payload for media that must reject direct manifests. */
export function enforceJwtPlaybackPolicy(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, playbackPolicy: { type: "jwt" } };
}
