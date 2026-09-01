import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const recovery = await loadTsModule(new URL("../src/lib/payment-recovery.ts", import.meta.url));
const payer = "0x1111111111111111111111111111111111111111";
const creator = "0x2222222222222222222222222222222222222222";
const txHash = `0x${"ab".repeat(32)}`;

test("pending settlement recovery matches the complete canonical action and subject", () => {
  const cases = [
    {
      pending: { moment: "buy", paymentIntentId: "buy-1", txHash, payer, recipient: creator, amountUsd: 5, product: { id: "download-a" } },
      requested: { moment: "buy", amountUsd: 5, recipient: creator, product: { id: "download-a" } },
      crossSubject: { moment: "buy", amountUsd: 5, recipient: creator, product: { id: "download-b" } },
    },
    {
      pending: { moment: "unlock", paymentIntentId: "unlock-1", txHash, payer, recipient: creator, amountUsd: 7, resource: { kind: "video", playbackId: "vod-a" } },
      requested: { moment: "unlock", amountUsd: 7, recipient: creator, resource: { kind: "video", playbackId: "vod-a" } },
      crossSubject: { moment: "unlock", amountUsd: 7, recipient: creator, resource: { kind: "video", playbackId: "vod-b" } },
    },
    {
      pending: { moment: "subscribe", paymentIntentId: "sub-1", txHash, payer, recipient: creator, amountUsd: 9 },
      requested: { moment: "subscribe", amountUsd: 9, recipient: creator },
      crossSubject: { moment: "subscribe", amountUsd: 9, recipient: "0x3333333333333333333333333333333333333333" },
    },
    {
      pending: { moment: "tip", paymentIntentId: "tip-1", txHash, payer, recipient: creator, amountUsd: 2, resource: { kind: "stream", playbackId: "live-a" } },
      requested: { moment: "tip", amountUsd: 2, recipient: creator, resource: { kind: "stream", playbackId: "live-a" } },
      crossSubject: { moment: "tip", amountUsd: 2, recipient: creator, resource: { kind: "stream", playbackId: "live-b" } },
    },
  ];
  assert.equal(typeof recovery.samePendingSettlement, "function");
  for (const { pending, requested, crossSubject } of cases) {
    assert.equal(recovery.samePendingSettlement(pending, requested), true);
    assert.equal(recovery.samePendingSettlement(pending, crossSubject), false);
  }
});

test("the payment hook never settles a pending transfer for a different requested subject", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const existing = flow.indexOf("if (existing)");
  const settle = flow.indexOf("await settlePayment(existing)", existing);
  const canonicalMatch = flow.indexOf("samePendingSettlement(existing", existing);
  assert.ok(existing >= 0 && canonicalMatch > existing && settle > canonicalMatch);
});

test("wallet withdrawal fails closed when its pre-send identity cannot be persisted", async () => {
  const wallet = await readFile(new URL("../src/lib/payments/wallet-actions.ts", import.meta.url), "utf8");
  const persist = wallet.indexOf("savePendingTransfer(pending)");
  const send = wallet.indexOf("await sendUsdcPayment", persist);
  assert.ok(persist >= 0 && send > persist);
  assert.match(wallet.slice(Math.max(0, persist - 10), send), /if\s*\(!savePendingTransfer\(pending\)\)[\s\S]*return/);
});

test("all payment moments recover one server-durable active intent and reject stale offer reuse", async () => {
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const sql = await readFile(new URL("../supabase/migrations/0027_payment_final_quality.sql", import.meta.url), "utf8").catch(() => "");
  assert.match(quote, /reserve_creator_payment_intent/);
  assert.match(quote, /reserve_commerce_payment_intent/);
  assert.match(sql, /create or replace function reserve_creator_payment_intent/i);
  assert.match(sql, /create or replace function reserve_commerce_payment_intent/i);
  assert.match(sql, /amount_usdc_units\s*=\s*v_(creator|units|product)/i);
  assert.match(sql, /recipient\s*=\s*lower\(/i);
  assert.match(sql, /offer_changed_pending/i);
  assert.match(sql, /settled_at is null[\s\S]*expires_at > now\(\)/i);
  assert.match(sql, /p_resource_id is not null or recipient = lower\(p_recipient\)/i,
    "a re-owned resource must find and reject the old recipient's active intent");
  assert.match(sql, /settled_at is null or \(p_moment = 'tip'/i,
    "a recently settled tip must keep its durable operation identity");
  assert.match(sql, /moment = 'buy'[\s\S]*expires_at > now\(\)[\s\S]*order by created_at/i,
    "a recently settled repeat purchase must keep its durable operation identity");
  assert.match(flow, /case "offer_changed_pending"[\s\S]*previous payment/i);
});

test("verified but unfulfillable or late payments are durably queued for manual recovery", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0027_payment_final_quality.sql", import.meta.url), "utf8").catch(() => "");
  const settle = await readFile(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), "utf8");
  assert.match(sql, /create table if not exists payment_recovery_cases/i);
  assert.match(sql, /pending_manual/i);
  for (const reason of ["unlock_resource_missing", "resource_owner_changed", "resource_not_one_time", "payment_arrived_after_expiry"]) {
    assert.match(sql, new RegExp(reason, "i"));
  }
  assert.match(sql, /insert into settled_payments[\s\S]*payment_recovery_required/i);
  assert.match(sql, /insert into payment_recovery_cases/i);
  assert.match(sql, /settlement_outcome\s*=\s*'payment_recovery_required'/i);
  assert.doesNotMatch(settle, /verified\.blockTimestamp\s*>\s*expiresAt\)\s*return bad\("intent_expired"/);
  assert.match(settle, /recoveryReason/);
  assert.match(settle, /recoveryStatus/);
});

test("transfers require an intent expiry safety window before provider creation", async () => {
  const transfer = await readFile(new URL("../src/app/api/payments/transfer/route.ts", import.meta.url), "utf8");
  assert.match(transfer, /PAYMENT_INTENT_SEND_SAFETY_MS/);
  assert.match(transfer, /intentExpiresAt\s*<=\s*Date\.now\(\)\s*\+\s*PAYMENT_INTENT_SEND_SAFETY_MS/);
});

test("payment recovery uses bounded exponential settle-only retries", async () => {
  assert.equal(typeof recovery.retryPendingSettlement, "function");
  const delays = [];
  let attempts = 0;
  const pending = { moment: "tip", paymentIntentId: "tip-1", txHash, payer, recipient: creator, amountUsd: 1 };
  const result = await recovery.retryPendingSettlement(
    pending,
    async () => {
      attempts += 1;
      return attempts < 4 ? { ok: false, error: attempts === 1 ? "unauthorized" : "settle_unreachable" } : { ok: true, outcome: "settled" };
    },
    async (ms) => { delays.push(ms); },
  );
  assert.deepEqual(result, { ok: true, outcome: "settled" });
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [750, 1500, 3000]);

  attempts = 0;
  const exhausted = await recovery.retryPendingSettlement(
    pending,
    async () => { attempts += 1; return { ok: false, error: "settle_unreachable" }; },
    async () => {},
  );
  assert.equal(attempts, 5, "retry loop must be bounded");
  assert.deepEqual(exhausted, { ok: false, error: "settle_unreachable" });

  const bridge = await readFile(new URL("../src/lib/payments/PaymentRecoveryBridge.tsx", import.meta.url), "utf8");
  assert.match(bridge, /retryPendingSettlement/);
  assert.doesNotMatch(bridge, /sendUsdcPayment/);
});

test("mainnet preflight requires every real-mode secret and schema dependency through 0027", async () => {
  const preflight = await readFile(new URL("../scripts/payment-mainnet-preflight.mjs", import.meta.url), "utf8");
  const env = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  assert.doesNotMatch(env, /ENABLE_MAINNET_PHYSICAL_COMMERCE/);
  for (const name of ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_PRIVY_APP_ID", "PRIVY_APP_SECRET"]) {
    assert.match(preflight, new RegExp(name));
  }
  assert.match(preflight, /mock mode/i);
  for (const target of ["privy_transfer_actions", "payment_recovery_cases", "reserve_one_time_unlock_intent", "reserve_nonrepeatable_commerce_intent", "reserve_subscription_intent", "reserve_creator_payment_intent", "reserve_commerce_payment_intent", "reset_privy_transfer_attempt"]) {
    assert.match(preflight, new RegExp(target));
  }
});
