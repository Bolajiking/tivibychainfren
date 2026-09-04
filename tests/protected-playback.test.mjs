import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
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

test("Livepeer playback token is an ES256 provider access JWT bound to the mapped provider id", async () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const token = await tokens.createPlaybackToken({
    playbackId: "provider-playback-1",
    viewerId: "privy-user-1",
    issuer: "https://tivi.example",
    privateKey: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
    publicKey: "provider-issued-public-key-base64",
  });
  const [header, encoded] = token.split(".");
  const jwtHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  assert.equal(jwtHeader.alg, "ES256");
  assert.equal(claims.sub, "provider-playback-1");
  assert.equal(claims.iss, "https://tivi.example");
  assert.equal(claims.pub, "provider-issued-public-key-base64");
  assert.equal(claims.action, "pull");
  assert.equal(claims.video, "none");
  assert.equal(claims.exp - claims.iat, 300);
  assert.equal(claims.custom.viewer_id, "privy-user-1");
  assert.ok(tokens.playbackTokenExpiresAt() - Date.now() >= 299_000);
});

test("provider creation forces JWT playback so direct manifests cannot bypass TiVi access", () => {
  assert.deepEqual(tokens.enforceJwtPlaybackPolicy({ name: "private replay", playbackPolicy: { type: "public" } }), {
    name: "private replay",
    playbackPolicy: { type: "jwt" },
  });
});

test("playback authorization no longer consults Store commerce resources", async () => {
  const route = await readFile(new URL("../src/app/api/livepeer/playback/[playbackId]/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /commerce_entitlements|product_private_resources|findCommerceEntitlements|hasCommercePlaybackAccess/);
  assert.match(route, /choosePlaybackDecision/);
  assert.match(route, /resolvePlaybackAccess/);
});
