import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const settlement = await loadTsModule(new URL("../src/lib/payment-settlement.ts", import.meta.url));
const recovery = await loadTsModule(new URL("../src/lib/payment-recovery.ts", import.meta.url));

const payer = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const txHash = `0x${"ab".repeat(32)}`;

test("settlement sends only the server-issued intent id and transaction identity", () => {
  for (const moment of ["unlock", "subscribe", "tip", "buy"]) {
    const request = settlement.settlementRequest({
      moment,
      paymentIntentId: "intent-1",
      txHash,
      payer,
      recipient,
      amountUsd: 0.000001,
      resource: { kind: "video", playbackId: "expensive-video", viewMode: "monthly" },
      product: { id: "expensive-product", name: "tampered" },
      message: "hello",
      sender: "fan",
    });

    assert.deepEqual(request, { moment, paymentIntentId: "intent-1", txHash, payer });
  }
  assert.deepEqual(settlement.settlementRequest({
    moment: "unlock", txHash, payer, recipient, amountUsd: 1,
    resource: { kind: "video", playbackId: "tampered" },
  }), { moment: "unlock", txHash, payer });
});

test("mock payment intents preserve physical checkout identity", () => {
  const id = settlement.mockPaymentIntentId("buy", "product:one", "checkout:one");
  assert.deepEqual(settlement.parseMockPaymentIntentId(id), { moment: "buy", subject: "product:one", checkoutSessionId: "checkout:one" });
});

test("pending settlement survives serialization and stays bound to its payer", () => {
  const pending = { moment: "unlock", paymentIntentId: "intent-1", txHash, payer, recipient, amountUsd: 7 };
  const encoded = recovery.serializePendingPayment(pending);
  assert.deepEqual(recovery.parsePendingPayment(encoded, payer), pending);
  assert.equal(recovery.parsePendingPayment(encoded, recipient), null);
  assert.equal(recovery.parsePendingPayment("not-json", payer), null);
});

test("every payment surface settles a persisted transaction before another send", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const recovery = flow.indexOf("loadPendingPayment(activeUser.walletAddress)");
  const settle = flow.indexOf("settlePayment(existing)", recovery);
  const send = flow.indexOf("sendUsdcPayment({");
  assert.ok(recovery >= 0 && settle > recovery && send > settle);
});

test("a changed server quote blocks the wallet send instead of silently charging a different amount", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const quote = flow.indexOf("const paymentAmount = quote.amountUsd");
  const mismatch = flow.indexOf("paymentAmount !== amountUsd", quote);
  const send = flow.indexOf("sendUsdcPayment({");
  assert.ok(quote >= 0 && mismatch > quote && send > mismatch);
});

test("local paid access is granted only after server settlement succeeds", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const settle = flow.indexOf("const settled = await settlePayment(settlement)");
  const classify = flow.indexOf("classifyCommercePaymentResult(settled)", settle);
  const unlock = flow.indexOf("grantLocalAccess(unlockKeys)", settle);
  assert.ok(settle >= 0 && classify > settle && unlock > classify);
});

test("USDC transfer matching binds contract, sender, recipient and exact quoted units", () => {
  const topicAddress = (address) => `0x${address.slice(2).padStart(64, "0")}`;
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const log = {
    address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    topics: [transferTopic, topicAddress(payer), topicAddress(recipient)],
    data: `0x${1_000_000n.toString(16).padStart(64, "0")}`,
  };
  const expected = {
    usdcContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    sender: payer,
    recipient,
    amountUnits: 1_000_000n,
  };

  assert.equal(settlement.hasExactUsdcTransfer([log], expected), true);
  assert.equal(settlement.hasExactUsdcTransfer([{ ...log, data: `0x${999_999n.toString(16).padStart(64, "0")}` }], expected), false);
  assert.equal(settlement.hasExactUsdcTransfer([{ ...log, topics: [transferTopic, topicAddress(recipient), topicAddress(recipient)] }], expected), false);
});

test("mainnet settlement migration makes content settlement intent-bound and atomic", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0022_mainnet_payment_safety.sql", import.meta.url), "utf8");
  for (const invariant of [
    /create table if not exists payment_intents/i,
    /expires_at timestamptz not null/i,
    /create or replace function settle_creator_payment/i,
    /p_paid_at timestamptz/i,
    /p_paid_at > v_intent\.expires_at/i,
    /security definer/i,
    /from payment_intents[\s\S]*for update/i,
    /insert into settled_payments/i,
    /update streams[\s\S]*paid_users/i,
    /update videos[\s\S]*paid_users/i,
    /insert into subscriptions/i,
    /insert into notifications/i,
    /revoke all on payment_intents from public, anon, authenticated/i,
    /grant execute on function settle_creator_payment[\s\S]*to service_role/i,
    /revoke all on function sync_creator_payment_prices\(\) from public, anon, authenticated/i,
    /update creators c[\s\S]*subscription_price_usdc_units[\s\S]*view_mode = 'monthly'/i,
  ]) assert.match(sql, invariant);
});

test("rollback-only database harness executes creator intent settlement and replay", async () => {
  const harness = await readFile(new URL("../scripts/commerce-db-integration.mjs", import.meta.url), "utf8");
  assert.match(harness, /insert into payment_intents/i);
  assert.match(harness, /settle_creator_payment/i);
  assert.match(harness, /paid_users/i);
  assert.match(harness, /creator settlement replay/i);
});

test("server quote and settlement routes use payment intents instead of browser prices", async () => {
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  const settle = await readFile(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), "utf8");
  assert.match(quote, /payment_intents/);
  assert.match(quote, /subscription_price_usdc_units/);
  assert.match(quote, /one_time_price_usdc_units/);
  assert.match(settle, /paymentIntentId/);
  assert.match(settle, /settle_creator_payment/);
  assert.doesNotMatch(settle, /expectedAmountUsd:\s*amountUsd/);
  assert.doesNotMatch(settle, /creator_id:\s*recipient/);
  assert.match(quote, /paid_users,disabled,status/);
  assert.match(quote, /row\.data\?\.disabled/);
  assert.match(quote, /inventory,allow_repeat_purchase/);
  assert.match(quote, /commerce_purchase_claims/);
  assert.match(quote, /product_unavailable/);
  assert.match(quote, /duplicate_purchase/);
  assert.match(quote, /ENABLE_MAINNET_PHYSICAL_COMMERCE/);
  assert.match(quote, /physical_payments_unavailable/);
  assert.match(quote, /paid_users/);
  assert.match(quote, /subscriptions/);
  assert.match(quote, /subscriber_address/);
});

test("receipt verification waits for configured confirmations", async () => {
  const source = await readFile(new URL("../src/lib/payments/verify.ts", import.meta.url), "utf8");
  assert.match(source, /waitForTransactionReceipt/);
  assert.match(source, /getBlock/);
  assert.match(source, /blockTimestamp/);
  assert.match(source, /PAYMENT_CONFIRMATIONS/);
  assert.doesNotMatch(source, /value\s*>=\s*want/);
  assert.match(source, /fallback\(/);
});

test("settlement accepts a delayed retry only when the transfer itself was mined before intent expiry", async () => {
  const route = await readFile(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), "utf8");
  assert.match(route, /verified\.blockTimestamp/);
  assert.match(route, /p_paid_at/);
});

test("the root provider mounts automatic pending-settlement recovery", async () => {
  const providers = await readFile(new URL("../src/app/providers.tsx", import.meta.url), "utf8");
  assert.match(providers, /PaymentRecoveryBridge/);
});

test("Privy payments use the Transfer API required for USDC-paid gas", async () => {
  const payments = await readFile(new URL("../src/lib/payments.ts", import.meta.url), "utf8");
  const transfer = await readFile(new URL("../src/app/api/payments/transfer/route.ts", import.meta.url), "utf8");
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const config = await readFile(new URL("../src/lib/config.ts", import.meta.url), "utf8");
  assert.match(payments, /\/api\/payments\/transfer/);
  assert.match(payments, /getAuthorizationSigner/);
  assert.match(payments, /phase:\s*"prepare"/);
  assert.match(payments, /phase:\s*"submit"/);
  assert.doesNotMatch(payments, /encodeFunctionData|erc20Abi|eth_sendTransaction/);
  assert.match(flow, /paymentIntentId:\s*quote\.paymentIntentId/);
  assert.match(transfer, /payment_intents/);
  assert.match(transfer, /formatRequestForAuthorizationSignature/);
  assert.match(transfer, /phase\s*===\s*"prepare"/);
  assert.match(transfer, /authorizationSignature/);
  assert.doesNotMatch(transfer, /user_jwts|x-privy-user-jwt/);
  assert.match(transfer, /privy-idempotency-key/);
  assert.match(transfer, /\/actions\//);
  assert.match(transfer, /bundle_transaction_hash/);
  assert.match(transfer, /transaction_hash/);
  assert.doesNotMatch(transfer, /sponsor:\s*true/);
  assert.match(config, /gasSponsored:\s*false/);
});

test("failed USDC reads never masquerade as a real zero balance", async () => {
  const balance = await readFile(new URL("../src/lib/payments/balance.ts", import.meta.url), "utf8");
  assert.doesNotMatch(balance, /catch\s*\{[\s\S]*?return 0;/);
  assert.match(balance, /throw/);
});

test("balance refresh ignores stale reads and wallet identity changes", async () => {
  const refresh = await readFile(new URL("../src/lib/payments/refresh.ts", import.meta.url), "utf8");
  assert.match(refresh, /latestBalanceRequest/);
  assert.match(refresh, /requestId\s*!==\s*latestBalanceRequest/);
  assert.match(refresh, /walletAddress[\s\S]*requestedAddress/);
});

test("Privy identity resync preserves the current wallet balance", async () => {
  const bridge = await readFile(new URL("../src/lib/auth/SessionBridge.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(bridge, /setUser\(\{[\s\S]*?balanceUsd:\s*0\s*\}\)/);
  assert.match(bridge, /refreshBalance/);
});

test("wallet balance effects do not loop after each balance write", async () => {
  const wallet = await readFile(new URL("../src/components/wallet/WalletSheet.tsx", import.meta.url), "utf8");
  assert.match(wallet, /const walletAddress = user\?\.walletAddress/);
  assert.doesNotMatch(wallet, /\}, \[open, user\]\)/);
  assert.doesNotMatch(wallet, /\}, \[user\]\)/);
});

test("production schema preflight covers unified commerce and payment intents", async () => {
  const preflight = await readFile(new URL("../scripts/schema-drift-check.mjs", import.meta.url), "utf8");
  for (const name of ["payment_intents", "commerce_entitlements", "commerce_checkout_sessions", "settle_commerce_payment", "settle_creator_payment", "settle_commerce_intent"]) {
    assert.match(preflight, new RegExp(name));
  }
});

test("mainnet preflight verifies chain, token, schema, user-paid gas mode and optional canary receipt", async () => {
  const preflightUrl = new URL("../scripts/payment-mainnet-preflight.mjs", import.meta.url);
  const preflight = await readFile(preflightUrl, "utf8");
  for (const invariant of ["eth_chainId", "eth_getCode", "313ce567", "payment_intents", "settle_creator_payment", "MAINNET_CANARY_TX_HASH", "PAYMENT_CONFIRMATIONS"]) {
    assert.match(preflight, new RegExp(invariant));
  }
  assert.match(preflight, /user-paid gas/i);
  assert.doesNotMatch(preflight, /sponsor:\\s\*true/);
  assert.doesNotMatch(preflight, /eth_sendRawTransaction|wallet_sendTransaction/);
  const syntax = spawnSync(process.execPath, ["--check", fileURLToPath(preflightUrl)], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});
