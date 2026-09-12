import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

// Regression: ISSUE-001 — settlement retry could send USDC twice
// Found by /qa on 2026-08-22
// Report: review findings in the Codex task
const recovery = await loadTsModule(new URL("../src/lib/payment-recovery.ts", import.meta.url));
const settlementAdapter = await loadTsModule(new URL("../src/lib/payment-settlement.ts", import.meta.url));

test("a known transaction always retries settlement without another transfer", () => {
  const pending = {
    txHash: "0xpaid",
    moment: "buy",
    payer: "0x0000000000000000000000000000000000000001",
    recipient: "0x0000000000000000000000000000000000000002",
    amountUsd: 40,
    product: { id: "prod-1" },
  };

  assert.equal(recovery.paymentRecoveryAction(pending), "settle_only");
  assert.equal(recovery.paymentRecoveryAction(null), "send_then_settle");
});

test("verified terminal commerce outcomes remain paid receipts", () => {
  for (const outcome of ["duplicate_purchase", "oversold", "checkout_expired", "delivery_required", "price_or_product_changed", "duplicate_payment_recovery_required"]) {
    const response = settlementAdapter.settlementResponse({ ok: false, error: outcome, outcome });
    assert.deepEqual(recovery.classifyCommercePaymentResult(response), {
      kind: "paid_terminal",
      outcome,
    });
  }
  assert.deepEqual(recovery.classifyCommercePaymentResult({ ok: true, outcome: "settled" }), { kind: "settled" });
  assert.deepEqual(recovery.classifyCommercePaymentResult({ ok: false, error: "settle_unreachable" }), {
    kind: "retryable",
    error: "settle_unreachable",
  });
  assert.deepEqual(recovery.classifyCommercePaymentResult({ ok: false, error: "tx_unverified" }), {
    kind: "rejected",
    error: "tx_unverified",
  });
});

test("conclusively invalid evidence stops automatic settlement retries", async () => {
  let attempts = 0;
  const result = await recovery.retryPendingSettlement({}, async () => {
    attempts += 1;
    return { ok: false, error: "tx_unverified" };
  }, async () => {}, 5);
  assert.equal(attempts, 1);
  assert.deepEqual(result, { ok: false, error: "tx_unverified" });
});
