import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const access = await loadTsModule(new URL("../src/lib/access.ts", import.meta.url));
const tokens = await loadTsModule(new URL("../src/lib/livepeer/playback-token.ts", import.meta.url));

const resource = {
  playbackId: "tivi-resource-1",
  creatorId: "0x1111111111111111111111111111111111111111",
  viewMode: "monthly",
  paidUsers: [],
};
const buyer = "0x2222222222222222222222222222222222222222";

test("protected playback denies anonymous, expired, and non-owner viewers", () => {
  assert.equal(access.hasProtectedPlaybackAccess({ resource, wallets: [], subscriptions: [] }), false);
  assert.equal(access.hasProtectedPlaybackAccess({ resource: { ...resource, paidUsers: [buyer] }, wallets: [buyer], subscriptions: [{ subscriberAddress: buyer, expiresAt: "2020-01-01T00:00:00.000Z" }] }), false);
  assert.equal(access.hasProtectedPlaybackAccess({ resource, wallets: [buyer], subscriptions: [] }), false);
});

test("protected playback admits the owner and an active member", () => {
  assert.equal(access.hasProtectedPlaybackAccess({ resource, wallets: [resource.creatorId], subscriptions: [] }), true);
  assert.equal(access.hasProtectedPlaybackAccess({ resource, wallets: [buyer], subscriptions: [{ subscriberAddress: buyer, expiresAt: "2999-01-01T00:00:00.000Z" }] }), true);
});

test("Livepeer playback token is short-lived and bound to the mapped provider id", () => {
  const token = tokens.createPlaybackToken({ playbackId: "provider-playback-1", viewerId: "privy-user-1", secret: "test-secret", now: 1_700_000_000_000 });
  const [, encoded] = token.split(".");
  const claims = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  assert.equal(claims.sub, "provider-playback-1");
  assert.equal(claims.aud, "livepeer");
  assert.equal(claims.exp - claims.iat, 300);
  assert.equal(claims.viewer_id, "privy-user-1");
  assert.equal(tokens.playbackTokenExpiresAt(1_700_000_000_000), 1_700_000_300_000);
});

test("provider creation forces JWT playback so direct manifests cannot bypass TiVi access", () => {
  assert.deepEqual(tokens.enforceJwtPlaybackPolicy({ name: "private replay", playbackPolicy: { type: "public" } }), {
    name: "private replay",
    playbackPolicy: { type: "jwt" },
  });
});
