import { createHmac } from "node:crypto";

const TOKEN_TTL_SECONDS = 5 * 60;

type PlaybackTokenInput = {
  playbackId: string;
  viewerId: string;
  secret: string;
  now?: number;
};

/**
 * HS256 JWT accepted by Livepeer's `playbackPolicy: { type: "jwt" }`.
 * `sub` is the provider playback id, never TVinBio's public resource id.
 */
export function createPlaybackToken({ playbackId, viewerId, secret, now = Date.now() }: PlaybackTokenInput): string {
  if (!playbackId || !viewerId || !secret) throw new Error("playback_token_unconfigured");
  const iat = Math.floor(now / 1000);
  const header = base64url({ alg: "HS256", typ: "JWT" });
  const payload = base64url({ sub: playbackId, aud: "livepeer", viewer_id: viewerId, iat, exp: iat + TOKEN_TTL_SECONDS });
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export function playbackTokenExpiresAt(now = Date.now()): number {
  return now + TOKEN_TTL_SECONDS * 1000;
}

/** Provider creation payload for media that must reject direct manifests. */
export function enforceJwtPlaybackPolicy(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, playbackPolicy: { type: "jwt" } };
}

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
