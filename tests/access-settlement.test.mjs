import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("payment subjects are discriminated and canonicalized without browser-owned payout fields", async () => {
  const settlement = await loadTsModule(new URL("../src/lib/payment-settlement.ts", import.meta.url));
  assert.deepEqual(settlement.paymentSubjectFromMoment({ moment: "unlock", resource: { kind: "stream", playbackId: "live-1" } }), {
    kind: "content_offer", resourceKind: "livestream", resourceId: "live-1",
  });
  assert.deepEqual(settlement.paymentSubjectFromMoment({ moment: "buy", productId: "prod-1" }), { kind: "store_product", productId: "prod-1" });
  assert.deepEqual(settlement.paymentSubjectFromMoment({ moment: "subscribe", planId: "11111111-1111-4111-8111-111111111111" }), {
    kind: "channel_plan", planId: "11111111-1111-4111-8111-111111111111",
  });
  assert.deepEqual(settlement.paymentSubjectFromMoment({ moment: "tip", creatorId: "0x00000000000000000000000000000000000000a1" }), {
    kind: "tip", creatorId: "0x00000000000000000000000000000000000000a1",
  });
  assert.equal(settlement.paymentSubjectFromMoment({ moment: "unlock", recipient: "spoofed" }), null);
});

test("migration stores immutable quote scope and separate payment-confirmed provisioning state", async () => {
  const sql = await read("supabase/migrations/0032_access_settlement.sql");
  assert.match(sql, /subject_kind[\s\S]*channel_plan[\s\S]*content_offer[\s\S]*store_product[\s\S]*tip/i);
  assert.match(sql, /accepted_offer_revision/i);
  assert.match(sql, /accepted_payout_recipient/i);
  assert.match(sql, /payment_confirmed[\s\S]*grant_pending[\s\S]*granted[\s\S]*rejected/i);
  assert.match(sql, /unique[\s\S]*tx_hash|tx_hash[\s\S]*unique/i);
  assert.match(sql, /accepted_payout_recipient[\s\S]*\^0x\[0-9a-f\]\{40\}/i);
  assert.match(sql, /p_paid_at\s*>\s*v\.expires_at[\s\S]*payment_arrived_after_expiry/i);
  assert.match(sql, /settled_payments[\s\S]*payment_recovery_cases[\s\S]*payment_arrived_after_expiry/i);
  assert.match(sql, /reject_access_payment_evidence/i);
});

test("reservation is single-flight by exact subject and tip operation recovery compares immutable input", async () => {
  const sql = await read("supabase/migrations/0032_access_settlement.sql");
  const reserve = sql.match(/create or replace function reserve_access_payment_intent[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.match(reserve, /payment-subject:/i);
  assert.match(reserve, /offer_changed_pending|payment_pending/i);
  assert.match(reserve, /p_tip_amount_usdc_units/i);
  assert.match(reserve, /p_message/i);
  assert.match(reserve, /p_sender/i);
  assert.match(reserve, /v_legacy_kind\s*:=\s*case when p_resource_kind='livestream'/i);
  assert.match(reserve, /published_at is not null/i);
});

test("channel and content settlement are idempotent, scope-specific, and maintain rollback mirrors atomically", async () => {
  const sql = await read("supabase/migrations/0032_access_settlement.sql");
  const channel = sql.match(/create or replace function settle_channel_access_intent[\s\S]*?\$\$;/i)?.[0] ?? "";
  const content = sql.match(/create or replace function settle_content_access_intent[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.match(channel, /for update/i);
  assert.match(channel, /channel_access_grants/i);
  assert.match(channel, /g\.grant_kind\s*=\s*'permanent'/i);
  assert.match(channel, /greatest\(now\(\),\s*coalesce\(g\.expires_at,\s*now\(\)\)\)/i);
  assert.match(channel, /subscriptions/i);
  assert.doesNotMatch(channel, /orders|commerce_entitlements/i);
  assert.match(content, /content_entitlements/i);
  assert.match(content, /paid_users/i);
  assert.doesNotMatch(content, /orders|commerce_entitlements|channel_access_grants/i);
  assert.match(sql, /source_payment_id/i);
});

test("quote route resolves canonical subject revisions and payout recipients on the server", async () => {
  const source = await read("src/app/api/payments/quote/route.ts");
  assert.match(source, /reserve_access_payment_intent/);
  assert.match(source, /channel_plan/);
  assert.match(source, /content_offer/);
  assert.match(source, /store_product/);
  assert.doesNotMatch(source, /acceptedPayoutRecipient\s*:\s*input|accepted_offer_revision\s*:\s*input/i);
});

test("settlement records confirmed chain evidence before idempotent provisioning", async () => {
  const source = await read("src/app/api/payments/settle/route.ts");
  assert.match(source, /confirm_access_payment/);
  assert.match(source, /provisionConfirmedAccessPayment/);
  assert.match(source, /verified\.blockTimestamp/);
  assert.match(source, /grant_pending/);
});

test("recovery claims rows with skip-locked semantics, re-verifies evidence, and exposes aggregate cron results only", async () => {
  const [sql, route, script, vercel] = await Promise.all([
    read("supabase/migrations/0032_access_settlement.sql"),
    read("src/app/api/internal/payments/reconcile/route.ts"),
    read("scripts/reconcile-pending-access.mjs"),
    read("vercel.json"),
  ]);
  assert.match(sql, /for update skip locked/i);
  assert.match(sql, /claim_pending_access_payments/i);
  assert.match(route, /CRON_SECRET/);
  assert.match(route, /timingSafeEqual/);
  assert.match(route, /secret\.length\s*<\s*32/);
  assert.match(route, /verifyUsdcTransfer/);
  assert.match(route, /reject_access_payment_evidence/);
  assert.match(route, /evidence_recheck_unavailable/);
  const response = route.match(/return NextResponse\.json\(\{ ok: true[\s\S]*?\}\);/)?.[0] ?? "";
  assert.doesNotMatch(response, /payer|recipient|txHash/);
  assert.match(script, /api\/internal\/payments\/reconcile/);
  const config = JSON.parse(vercel);
  assert.ok(config.crons.some((cron) => cron.path === "/api/internal/payments/reconcile" && cron.schedule === "0 1 * * *"));
});

test("ambiguous channel pass checkout requires an explicit plan and pending grants have safe UI copy", async () => {
  const [quote, flow] = await Promise.all([
    read("src/app/api/payments/quote/route.ts"),
    read("src/lib/usePaymentFlow.ts"),
  ]);
  assert.match(quote, /plan_selection_required/);
  assert.match(flow, /grant_pending/);
  assert.match(flow, /plan_selection_required/);
});

test("mainnet preflight requires the recovery secret, schedule, schema columns, and integrity marker", async () => {
  const source = await read("scripts/payment-mainnet-preflight.mjs");
  assert.match(source, /CRON_SECRET/);
  assert.match(source, /0 1 \* \* \*/);
  assert.match(source, /Hobby-compatible daily recovery schedule/i);
  assert.match(source, /vercel\.json/);
  assert.match(source, /access_settlement_integrity_version/);
  assert.match(source, /subject_kind/);
  assert.match(source, /provisioning_state/);
});
