import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

// Regression: ISSUE-002 — commerce purchases did not unlock JWT playback.
const access = await loadTsModule(new URL("../src/lib/commerce-playback-access.ts", import.meta.url));

test("only active commerce entitlements for the requested resource grant playback", () => {
  const now = Date.parse("2026-08-22T12:00:00Z");
  const wallet = "0x0000000000000000000000000000000000000001";
  const active = { buyerAddress: wallet, resourceReference: "video-1", expiresAt: null, revokedAt: null };
  assert.equal(access.hasCommercePlaybackAccess([active], [wallet.toUpperCase()], "video-1", now), true);
  assert.equal(access.hasCommercePlaybackAccess([{ ...active, resourceReference: "video-2" }], [wallet], "video-1", now), false);
  assert.equal(access.hasCommercePlaybackAccess([{ ...active, revokedAt: "2026-08-22T11:00:00Z" }], [wallet], "video-1", now), false);
  assert.equal(access.hasCommercePlaybackAccess([{ ...active, expiresAt: "2026-08-22T11:00:00Z" }], [wallet], "video-1", now), false);
  assert.equal(access.hasCommercePlaybackAccess([{ ...active, expiresAt: "2026-08-23T11:00:00Z" }], [wallet], "video-1", now), true);
});
