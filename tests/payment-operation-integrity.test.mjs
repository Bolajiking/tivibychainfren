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

  const projection = await readFile(new URL("../src/lib/payment-recovery.ts", import.meta.url), "utf8");
  assert.match(projection, /shouldGrantLocalAccess\(args\.result\)[\s\S]{0,100}grantAccess/);
  const gate = await readFile(new URL("../src/components/money/UnlockGate.tsx", import.meta.url), "utf8");
  assert.match(gate, /tx\?\.outcome === "settled"[\s\S]{0,80}onUnlocked/);
  assert.match(gate, /payment_recovery_required|recovery/i,
    "paid terminal outcomes need a receipt/recovery state rather than an unlocked success");
});

test("all terminal settlement branches share an idempotent settled-only local projection", async () => {
  assert.equal(typeof recovery.runTerminalPaymentProjection, "function");
  assert.equal(typeof recovery.hasProjectedTransaction, "function");
  const txHash = `0x${"ac".repeat(32)}`;
  assert.equal(recovery.hasProjectedTransaction(txHash, [{ txHash: txHash.toUpperCase() }]), true);
  assert.equal(recovery.hasProjectedTransaction(txHash, [{ txHash: `0x${"bd".repeat(32)}` }]), false);

  const effects = [];
  recovery.runTerminalPaymentProjection({
    settlement: { txHash }, result: { ok: false, error: "payment_recovery_required", outcome: "payment_recovery_required" },
    unlockKeys: ["stream_access_one"], projectLedger: () => effects.push("ledger"),
    grantAccess: () => effects.push("access"),
  });
  assert.deepEqual(effects, ["ledger"], "manual recovery is paid terminal but never an access grant");
  recovery.runTerminalPaymentProjection({
    settlement: { txHash }, result: { ok: true, outcome: "settled" }, unlockKeys: ["stream_access_one"],
    projectLedger: () => effects.push("ledger-2"), grantAccess: (keys) => effects.push(`access:${keys.join(",")}`),
  });
  assert.deepEqual(effects, ["ledger", "ledger-2", "access:stream_access_one"]);

  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  assert.ok((flow.match(/projectTerminalPayment\(/g) ?? []).length >= 3,
    "normal, existing-pending, and explicit retry branches must share one terminal projection");
  assert.match(flow, /hasProjectedTransaction\([\s\S]*transactions/,
    "ledger and optimistic balance projection must be idempotent by transaction hash");
  assert.match(flow, /unlockKeys:\s*settlement\.unlockKeys[\s\S]*projectTerminalPayment\(attempt, settled\)/,
    "explicit settlement retry must recover the original local access scope");
});

test("automatic reload recovery applies the shared terminal projection and clears only matching recovery state", async () => {
  assert.equal(typeof recovery.completeTerminalPaymentProjection, "function");
  const txHash = `0x${"ce".repeat(32)}`;
  const settlement = {
    moment: "unlock", paymentIntentId: "intent-reload", txHash, payer, recipient,
    amountUsd: 2, unlockKeys: ["stream_access_reload"],
  };
  const effects = [];
  recovery.completeTerminalPaymentProjection({
    settlement,
    result: { ok: true, outcome: "settled" },
    unlockKeys: settlement.unlockKeys,
    hasProjectedLedger: () => false,
    projectLedger: () => effects.push("ledger"),
    grantAccess: (keys) => effects.push(`access:${keys.join(",")}`),
    clearSettlement: (hash) => effects.push(`clear-settlement:${hash}`),
    clearAction: (intent) => effects.push(`clear-action:${intent}`),
  });
  assert.deepEqual(effects, [
    "ledger", "access:stream_access_reload", `clear-settlement:${txHash}`, "clear-action:intent-reload",
  ]);

  effects.length = 0;
  recovery.completeTerminalPaymentProjection({
    settlement,
    result: { ok: false, error: "payment_recovery_required", outcome: "payment_recovery_required" },
    unlockKeys: settlement.unlockKeys,
    hasProjectedLedger: () => true,
    projectLedger: () => effects.push("duplicate-ledger"),
    grantAccess: () => effects.push("access"),
    clearSettlement: () => effects.push("clear-settlement"),
    clearAction: () => effects.push("clear-action"),
  });
  assert.deepEqual(effects, ["clear-settlement", "clear-action"],
    "manual recovery must not grant access or duplicate a transaction, but must retire terminal recovery state");

  const bridge = await readFile(new URL("../src/lib/payments/PaymentRecoveryBridge.tsx", import.meta.url), "utf8");
  assert.match(bridge, /completeTerminalPaymentProjection/);
  assert.match(bridge, /pending\.unlockKeys\s*\?\?\s*\[\]/);
  assert.match(bridge, /hasProjectedTransaction/);
  assert.match(bridge, /clearPendingPaymentAction/);
  assert.doesNotMatch(bridge, /clearPendingPayment\([^)]*\)[\s\S]{0,120}refreshBalance/,
    "the bridge must not bypass the shared terminal projection with cleanup-only recovery");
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

test("one operation id cannot cross creator resources, tip recipients, amounts, or products", () => {
  commerceMock.resetMockCommerceForTests();
  const operation = "60000000-0000-4000-8000-000000000001";
  const firstUnlock = commerceMock.reserveMockCreatorPaymentIntent({
    payer, moment: "unlock", creatorId: recipient, amountUsd: 2, clientOperationId: operation,
    resource: { kind: "video", playbackId: "vod-one" },
  });
  assert.equal(firstUnlock.outcome, "reserved");
  assert.equal(commerceMock.reserveMockCreatorPaymentIntent({
    payer, moment: "unlock", creatorId: recipient, amountUsd: 2, clientOperationId: operation,
    resource: { kind: "video", playbackId: "vod-two" },
  }).outcome, "operation_conflict");

  commerceMock.resetMockCommerceForTests();
  assert.equal(commerceMock.reserveMockCreatorPaymentIntent({
    payer, moment: "tip", creatorId: recipient, amountUsd: 1, clientOperationId: operation,
  }).outcome, "reserved");
  assert.equal(commerceMock.reserveMockCreatorPaymentIntent({
    payer, moment: "tip", creatorId: "0x3333333333333333333333333333333333333333", amountUsd: 1,
    clientOperationId: operation,
  }).outcome, "operation_conflict");
  assert.equal(commerceMock.reserveMockCreatorPaymentIntent({
    payer, moment: "tip", creatorId: recipient, amountUsd: 2, clientOperationId: operation,
  }).outcome, "operation_conflict");

  commerceMock.resetMockCommerceForTests();
  assert.equal(commerceMock.reserveMockCommercePaymentIntent({
    payer, productId: "product-one", clientOperationId: operation, recipient, amountUsd: 5, offerRevision: 1,
  }).outcome, "reserved");
  assert.equal(commerceMock.reserveMockCommercePaymentIntent({
    payer, productId: "product-two", clientOperationId: operation, recipient, amountUsd: 5, offerRevision: 1,
  }).outcome, "operation_conflict");
});

test("migration 0029 binds exact operation retries to their canonical subject", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0029_payment_operation_subject.sql", import.meta.url), "utf8").catch(() => "");
  assert.match(sql, /create or replace function reserve_creator_payment_intent/i);
  for (const field of ["recipient", "resource_kind", "resource_id", "amount_usdc_units"]) {
    assert.match(sql, new RegExp(`v_intent\\.${field}[\\s\\S]{0,100}(p_|v_)`, "i"));
  }
  assert.match(sql, /operation_conflict/i);
  assert.match(sql, /create or replace function reserve_commerce_payment_intent/i);
  assert.match(sql, /v_intent\.product_id[\s\S]{0,100}p_product_id/i);
  assert.match(sql, /v_intent\.offer_revision[\s\S]{0,100}p_offer_revision/i);
  assert.match(sql, /v_intent\.amount_usdc_units[\s\S]{0,100}p_amount_usdc_units/i);
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  assert.match(quote, /operation_conflict/);
  assert.match(quote, /reserve_access_payment_intent/);
  assert.match(quote, /p_subject_kind:\s*subject\.kind/);
  assert.match(quote, /p_client_operation_id:\s*clientOperationId/);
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
  assert.match(preflight, /0029/);
  assert.match(preflight, /payment_operation_subject_version/);
  assert.match(drift, /0029/);
  assert.match(drift, /payment_operation_subject_version/);
});

test("migration 0030 disables every legacy payment reservation overload", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0030_payment_legacy_rpc_lockdown.sql", import.meta.url), "utf8").catch(() => "");
  const normalizedSignatures = sql.replace(/\bp_[a-z_]+\s+(text|bigint)\b/gi, "$1");
  for (const signature of [
    String.raw`reserve_commerce_payment_intent\(\s*text,\s*text\s*\)`,
    String.raw`reserve_commerce_payment_intent\(\s*text,\s*text,\s*text\s*\)`,
    String.raw`reserve_creator_payment_intent\(\s*text,\s*text,\s*text,\s*bigint,\s*text,\s*text,\s*text,\s*text\s*\)`,
  ]) {
    assert.match(normalizedSignatures, new RegExp(`create or replace function\\s+${signature}`, "i"));
    assert.match(sql, new RegExp(`revoke all on function\\s+${signature}\\s+from public, anon, authenticated`, "i"));
  }
  assert.ok((sql.match(/operation_identity_required/gi) ?? []).length >= 3);
  assert.match(sql, /payment_reservation_integrity_version[\s\S]*select\s+30/i);

  const preflight = await readFile(new URL("../scripts/payment-mainnet-preflight.mjs", import.meta.url), "utf8");
  const drift = await readFile(new URL("../scripts/schema-drift-check.mjs", import.meta.url), "utf8");
  for (const source of [preflight, drift]) {
    assert.match(source, /0030/);
    assert.match(source, /payment_reservation_integrity_version/);
    assert.match(source, /operation_identity_required/);
    assert.match(source, /reserve_commerce_payment_intent\(text,text\)/);
    assert.match(source, /reserve_commerce_payment_intent\(text,text,text\)/);
    assert.match(source, /reserve_creator_payment_intent\(text,text,text,bigint,text,text,text,text\)/);
  }
});
