import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("payment evidence distinguishes invalid transfers from unavailable RPC verification", async () => {
  const [verify, settle, reconcile, renew] = await Promise.all([
    read("src/lib/payments/verify.ts"),
    read("src/app/api/payments/settle/route.ts"),
    read("src/app/api/internal/payments/reconcile/route.ts"),
    read("src/app/api/internal/memberships/renew/route.ts"),
  ]);
  assert.match(verify, /status:\s*"valid"/);
  assert.match(verify, /status:\s*"invalid"/);
  assert.match(verify, /status:\s*"unavailable"/);
  assert.match(settle, /verified\.status\s*===\s*"unavailable"[\s\S]*status:\s*503/);
  assert.match(reconcile, /evidence\.status\s*===\s*"unavailable"[\s\S]*mark_access_payment_provision_failure/);
  assert.match(renew, /evidence\.status\s*===\s*"unavailable"/);
});

test("recurring charge ownership is persisted before the external provider call", async () => {
  const [route, migration] = await Promise.all([
    read("src/app/api/internal/memberships/renew/route.ts"),
    read("supabase/migrations/0035_release_blockers.sql"),
  ]);
  const start = route.indexOf("mark_recurring_charge_started");
  const charge = route.indexOf("chargeRecurringPermission");
  assert.ok(start >= 0 && charge > start, "the durable charging state must precede the provider call");
  assert.match(route, /fail_recurring_renewal/);
  assert.match(migration, /create or replace function mark_recurring_charge_started/i);
  assert.match(migration, /state\s*=\s*'charging'/i);
  assert.match(migration, /v_attempt\.state\s*=\s*'charging'[\s\S]*manual_reconcile/i);
});

test("compare-mode UI access uses the same legacy decision as protected playback", async () => {
  const route = await read("src/app/api/content/[kind]/[resourceId]/policy/route.ts");
  assert.match(route, /readAccessFeaturePhase/);
  assert.match(route, /hasProtectedPlaybackAccess/);
  assert.match(route, /choosePlaybackDecision/);
  assert.match(route, /phase:\s*featureState\.phase/);
});

test("media metadata and access policy changes use atomic database functions", async () => {
  const [stream, videoPatch, videoCreate, migration, followup] = await Promise.all([
    read("src/app/api/stream/route.ts"),
    read("src/app/api/videos/[playbackId]/route.ts"),
    read("src/app/api/videos/route.ts"),
    read("supabase/migrations/0035_release_blockers.sql"),
    read("supabase/migrations/0036_release_blocker_followups.sql"),
  ]);
  assert.match(stream, /write_stream_with_policy/);
  assert.match(videoPatch, /write_video_with_policy/);
  assert.match(videoCreate, /create_video_with_policy/);
  assert.match(migration, /create or replace function write_stream_with_policy/i);
  assert.match(migration, /create or replace function write_video_with_policy/i);
  assert.match(migration, /create or replace function create_video_with_policy/i);
  assert.doesNotMatch(followup, /view_mode=case when p_patch\?'view_mode'/i);
  assert.doesNotMatch(followup, /amount=case when p_patch\?'amount'/i);
  const createFn = followup.match(/create or replace function create_video_with_policy[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.match(
    createFn,
    /select persisted\.\* into strict v from videos persisted[\s\S]*playback_id=v\.playback_id/i,
    "video creation must return the row after policy-inheritance triggers finish",
  );
});

test("digital delivery is authorized from the immutable purchase-time entitlement", async () => {
  const [route, migration] = await Promise.all([
    read("src/app/api/orders/[orderId]/digital/route.ts"),
    read("supabase/migrations/0035_release_blockers.sql"),
  ]);
  assert.match(route, /commerce_entitlements/);
  assert.match(route, /fulfillment_kind/);
  assert.match(migration, /sold products cannot change fulfillment kind/i);
  assert.match(migration, /new\.fulfillment_kind\s+is\s+distinct\s+from\s+old\.fulfillment_kind/i);
  assert.match(migration, /commerce_entitlement_quarantine/i);
  assert.match(migration, /commerce entitlement identity is immutable/i);
});

test("canonical replay replacement preserves independently purchased VOD playback", async () => {
  const migration = await read("supabase/migrations/0036_release_blocker_followups.sql");
  const fn = migration.match(/create or replace function replace_content_canonical_replay[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.ok(fn, "replacement function must be redefined");
  assert.doesNotMatch(fn, /update videos set disabled\s*=\s*true/i);
  assert.match(fn, /content_replay_replacement_audit/i);
  assert.match(fn, /surviving[\s\S]*canonical_replay_id/i);
  assert.match(fn, /accepted\.offer_revision\s*=\s*ticket\.source_offer_revision/i);
});

test("release gate covers archived digital purchase history", async () => {
  const migration = await read("supabase/migrations/0036_release_blocker_followups.sql");
  const fn = migration.match(/create or replace function release_blocker_integrity_version[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.ok(fn, "follow-up release integrity marker must be defined");
  assert.doesNotMatch(fn, /p\.status\s*=\s*'active'/i);
  assert.match(fn, /current_fulfillment_kind\s*=\s*'digital'/i);
  assert.match(fn, /return 36/i);
});

test("mainnet preflights merge partial worktree and project environment files", async () => {
  const scripts = await Promise.all([
    read("scripts/payment-mainnet-preflight.mjs"),
    read("scripts/recurring-mainnet-preflight.mjs"),
  ]);
  for (const source of scripts) {
    const loader = source.match(/async function loadLocalEnv\(\)[\s\S]*?\n}/)?.[0] ?? "";
    assert.ok(loader, "preflight must define its local environment loader");
    assert.doesNotMatch(loader, /\n\s*return;\s*\n/, "a partial nearest env file must not stop fallback loading");
  }
});
