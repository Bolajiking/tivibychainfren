import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const recovery = await loadTsModule(new URL("../src/lib/payment-recovery.ts", import.meta.url));
const commerceMock = await loadTsModule(new URL("../src/lib/commerce-mock.ts", import.meta.url));
const payer = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";

test("only a settled outcome can grant local content access", async () => {
  assert.equal(typeof recovery.shouldGrantLocalAccess, "function");
  assert.equal(recovery.shouldGrantLocalAccess({ ok: true, outcome: "settled" }), true);
  for (const outcome of ["payment_recovery_required", "duplicate_purchase", "price_or_product_changed"]) {
    assert.equal(recovery.shouldGrantLocalAccess({ ok: false, error: outcome, outcome }), false);
  }

  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  assert.match(flow, /shouldGrantLocalAccess\(settled\)[\s\S]{0,100}grantLocalAccess/);
  const gate = await readFile(new URL("../src/components/money/UnlockGate.tsx", import.meta.url), "utf8");
  assert.match(gate, /tx\?\.outcome === "settled"[\s\S]{0,80}onUnlocked/);
  assert.match(gate, /payment_recovery_required|recovery/i,
    "paid terminal outcomes need a receipt/recovery state rather than an unlocked success");
});

test("a fresh durable client operation identity scopes every intentional payment", async () => {
  assert.equal(typeof recovery.createClientPaymentOperationId, "function");
  const first = recovery.createClientPaymentOperationId();
  const second = recovery.createClientPaymentOperationId();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(first, second);
  const action = {
    clientOperationId: first, moment: "tip", paymentIntentId: "intent-1", payer,
    recipient, amountUsd: 1,
  };
  assert.deepEqual(recovery.parsePendingPaymentAction(JSON.stringify(action), payer), action);

  const payments = await readFile(new URL("../src/lib/payments.ts", import.meta.url), "utf8");
  assert.match(payments, /clientOperationId/);
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  assert.match(flow, /createClientPaymentOperationId\(\)/);
  assert.match(flow, /clientOperationId:\s*paymentAction\.clientOperationId/);
  const persist = flow.indexOf("savePendingPaymentAction(paymentAction)");
  const send = flow.indexOf("await sendUsdcPayment({", persist);
  assert.ok(persist >= 0 && send > persist);
  assert.match(flow.slice(Math.max(0, persist - 120), send), /actionPersisted[\s\S]*if\s*\(\s*!actionPersisted\s*\)\s*throw/,
    "the client must fail closed if its pre-send operation identity cannot be persisted");
  assert.ok(flow.indexOf("clearPendingPaymentAction", send) > flow.indexOf("settleWithBestEffortRecovery", send),
    "the operation identity must survive until a durable settlement response");
});

test("mock creator payments preserve same-operation recovery and intentional repeat tips", () => {
  commerceMock.resetMockCommerceForTests();
  const base = { payer, moment: "tip", creatorId: recipient, amountUsd: 1 };
  const first = commerceMock.reserveMockCreatorPaymentIntent({
    ...base, clientOperationId: "50000000-0000-4000-8000-000000000001",
  });
  const retry = commerceMock.reserveMockCreatorPaymentIntent({
    ...base, clientOperationId: "50000000-0000-4000-8000-000000000001",
  });
  const repeat = commerceMock.reserveMockCreatorPaymentIntent({
    ...base, clientOperationId: "50000000-0000-4000-8000-000000000002",
  });
  assert.equal(retry.paymentIntentId, first.paymentIntentId);
  assert.notEqual(repeat.paymentIntentId, first.paymentIntentId);
});

test("migration 0028 keys retries by operation id and supersedes only unsent stale intents", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0028_payment_operation_integrity.sql", import.meta.url), "utf8").catch(() => "");
  assert.match(sql, /add column if not exists client_operation_id text/i);
  assert.match(sql, /unique[\s\S]*payer[\s\S]*client_operation_id/i);
  assert.match(sql, /p_client_operation_id text/i);
  assert.match(sql, /client_operation_id\s*=\s*lower\(p_client_operation_id\)/i,
    "same-operation retries must find the exact prior intent, including settled/expired intents");
  assert.match(sql, /privy_transfer_actions/i);
  assert.match(sql, /superseded_at/i);
  assert.match(sql, /not exists\s*\([\s\S]*from privy_transfer_actions/i,
    "stale intents are safe to supersede only if no provider transfer action exists");
  assert.match(sql, /offer_changed_pending|payment_pending/i,
    "a stale intent with a pending/succeeded transfer must block or recover instead of being superseded");
  assert.match(sql, /create or replace function reserve_privy_transfer_attempt[\s\S]*from payment_intents[\s\S]*for update[\s\S]*superseded_at/i,
    "transfer reservation must serialize with quote supersession before any provider create");
});

test("every verified unfulfilled commerce outcome creates a durable recovery case", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0028_payment_operation_integrity.sql", import.meta.url), "utf8").catch(() => "");
  for (const reason of ["duplicate_purchase", "oversold", "checkout_expired", "delivery_required", "price_or_product_changed"]) {
    assert.match(sql, new RegExp(reason, "i"));
  }
  assert.match(sql, /insert into payment_recovery_cases[\s\S]*v_result->>'outcome'/i);
  assert.match(sql, /pending_manual/i);
});

test("mainnet checks require the operation-integrity schema through 0028", async () => {
  const preflight = await readFile(new URL("../scripts/payment-mainnet-preflight.mjs", import.meta.url), "utf8");
  const drift = await readFile(new URL("../scripts/schema-drift-check.mjs", import.meta.url), "utf8");
  assert.match(preflight, /0028/);
  assert.match(preflight, /client_operation_id/);
  assert.match(drift, /0028/);
  assert.match(drift, /client_operation_id/);
});
