import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const settlement = await loadTsModule(new URL("../src/lib/payment-settlement.ts", import.meta.url));
const recovery = await loadTsModule(new URL("../src/lib/payment-recovery.ts", import.meta.url));
const paymentSafetyMigration = new URL("../supabase/migrations/0023_payment_replay_and_retry_safety.sql", import.meta.url);
const paymentSingleFlightMigration = new URL("../supabase/migrations/0024_payment_single_flight.sql", import.meta.url);
const checkoutPaymentGapsMigration = new URL("../supabase/migrations/0025_checkout_payment_gaps.sql", import.meta.url);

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
  const id = settlement.mockPaymentIntentId("buy", payer.toUpperCase(), "product:one", "checkout:one");
  assert.deepEqual(settlement.parseMockPaymentIntentId(id), { moment: "buy", payer, subject: "product:one", checkoutSessionId: "checkout:one" });
});

test("pending settlement survives serialization and stays bound to its payer", () => {
  const pending = { moment: "unlock", paymentIntentId: "intent-1", txHash, payer, recipient, amountUsd: 7 };
  const encoded = recovery.serializePendingPayment(pending);
  assert.deepEqual(recovery.parsePendingPayment(encoded, payer), pending);
  assert.equal(recovery.parsePendingPayment(encoded, recipient), null);
  assert.equal(recovery.parsePendingPayment("not-json", payer), null);
});

test("pending withdrawal identity survives retry and stays bound to its payer and request details", () => {
  const pending = { requestId: "withdrawal-1", payer, recipient, amountUsd: 1.25 };
  const encoded = recovery.serializePendingTransfer(pending);
  assert.deepEqual(recovery.parsePendingTransfer(encoded, payer), pending);
  assert.equal(recovery.parsePendingTransfer(encoded, recipient), null);
  assert.equal(recovery.parsePendingTransfer(JSON.stringify({ ...pending, requestId: "bad id" }), payer), null);
});

test("pending commerce transfer preserves the original intent before a transaction hash exists", () => {
  const pending = { moment: "unlock", paymentIntentId: "intent-1", payer, recipient, amountUsd: 7 };
  const encoded = recovery.serializePendingPaymentAction(pending);
  assert.deepEqual(recovery.parsePendingPaymentAction(encoded, payer), pending);
  assert.equal(recovery.parsePendingPaymentAction(encoded, recipient), null);
});

test("physical pending actions recover only the exact checkout and delivery envelope", async () => {
  assert.equal(typeof recovery.samePendingPaymentAction, "function", "checkout-aware pending comparison must be shared and testable");
  const pending = {
    moment: "buy",
    paymentIntentId: "intent-physical",
    payer,
    recipient,
    amountUsd: 12,
    product: { id: "physical-product", name: "Physical product" },
    checkoutSessionId: "checkout-original",
  };
  const requested = {
    moment: "buy", amountUsd: 12, recipient,
    product: { id: "physical-product", name: "Physical product" },
    checkoutSessionId: "checkout-original",
  };
  assert.equal(recovery.samePendingPaymentAction(pending, requested), true, "same checkout must recover the original action");
  assert.equal(recovery.samePendingPaymentAction(pending, { ...requested, checkoutSessionId: "checkout-new-address" }), false,
    "changed checkout must not reuse the old transfer under new delivery state");

  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const sheet = await readFile(new URL("../src/components/money/PurchaseSheet.tsx", import.meta.url), "utf8");
  assert.match(flow, /samePendingPaymentAction\(existingAction,\s*\{[\s\S]*checkoutSessionId/);
  assert.doesNotMatch(flow, /\.\.\.pendingSettlement,\s*\.\.\.\(checkoutSessionId/,
    "settlement retry must never replace the intent's original checkout identity");
  const pendingLookup = sheet.indexOf("loadPendingPaymentAction(");
  const paidPendingLookup = sheet.indexOf("loadPendingPayment(");
  const checkoutCreate = sheet.indexOf("await createCheckout(");
  assert.ok(pendingLookup >= 0 && paidPendingLookup >= 0 && checkoutCreate > pendingLookup && checkoutCreate > paidPendingLookup,
    "physical UI must recover saved pre-transfer and paid settlement checkouts before creating another delivery envelope");
});

test("every payment surface settles a persisted transaction before another send", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const recovery = flow.indexOf("loadPendingPayment(activeUser.walletAddress)");
  const settle = flow.indexOf("settlePayment(existing)", recovery);
  const send = flow.indexOf("sendUsdcPayment({");
  assert.ok(recovery >= 0 && settle > recovery && send > settle);
});

test("payment retries recover the original transfer action before creating another quote", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const load = flow.indexOf("loadPendingPaymentAction(activeUser.walletAddress)");
  const quote = flow.indexOf("await getPaymentQuote({", load);
  const save = flow.indexOf("savePendingPaymentAction(paymentAction)", load);
  const send = flow.indexOf("sendUsdcPayment({", load);
  const terminalProjection = flow.indexOf("projectTerminalPayment(settlement", send);
  assert.ok(load >= 0 && quote > load && save > load && send > save && terminalProjection > send);
  assert.match(flow.slice(load, quote), /existingAction/);
  assert.match(flow, /paymentIntentId:\s*paymentAction\.paymentIntentId/);
  const recovery = await readFile(new URL("../src/lib/payment-recovery.ts", import.meta.url), "utf8");
  assert.match(recovery, /completeTerminalPaymentProjection[\s\S]*clearPendingPaymentAction/);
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
  const settle = flow.indexOf("const confirmation = await settleWithBestEffortRecovery(");
  const result = flow.indexOf("const settled = confirmation.settlement", settle);
  const classify = flow.indexOf("classifyCommercePaymentResult(settled)", settle);
  const projection = flow.indexOf("projectTerminalPayment(settlement, settled", settle);
  assert.ok(settle >= 0 && result > settle && classify > result && projection > classify);
  const recovery = await readFile(new URL("../src/lib/payment-recovery.ts", import.meta.url), "utf8");
  assert.match(recovery, /shouldGrantLocalAccess\(args\.result\)[\s\S]*grantAccess/);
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
  const reservations = await readFile(new URL("../supabase/migrations/0026_payment_quote_integrity.sql", import.meta.url), "utf8");
  assert.match(quote, /payment_intents/);
  assert.match(quote, /subscription_price_usdc_units/);
  assert.match(quote, /one_time_price_usdc_units/);
  assert.match(settle, /paymentIntentId/);
  assert.match(settle, /settle_creator_payment/);
  assert.doesNotMatch(settle, /expectedAmountUsd:\s*amountUsd/);
  assert.doesNotMatch(settle, /creator_id:\s*recipient/);
  assert.match(quote, /paid_users,view_mode,disabled,status/);
  assert.match(quote, /row\.data\?\.disabled/);
  assert.match(quote, /status,allow_repeat_purchase/);
  assert.match(quote, /reserve_nonrepeatable_commerce_intent/);
  assert.match(reservations, /commerce_purchase_claims/);
  assert.match(quote, /duplicate_purchase/);
  assert.doesNotMatch(quote, /ENABLE_MAINNET_PHYSICAL_COMMERCE/);
  assert.match(quote, /physical_payments_unavailable/);
  assert.match(quote, /paid_users/);
  assert.match(quote, /reserve_subscription_intent/);
  assert.match(reservations, /from subscriptions/);
  assert.match(reservations, /subscriber_address/);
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

test("settlement rejects a transfer mined before the server created its intent", async () => {
  const route = await readFile(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), "utf8");
  const sql = await readFile(paymentSafetyMigration, "utf8").catch(() => "");
  assert.match(route, /created_at/);
  assert.match(route, /verified\.blockTimestamp\s*<\s*createdAt/);
  for (const name of ["settle_creator_payment", "settle_commerce_intent"]) {
    const body = sql.match(new RegExp(`create or replace function ${name}[\\s\\S]*?\\$\\$;`, "i"))?.[0] ?? "";
    assert.match(body, /p_paid_at\s*<\s*v_intent\.created_at/i, `${name} must independently reject historical transfers`);
  }
});

test("one-time quotes and settlement stay bound to a resource that is still one-time", async () => {
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  const sql = await readFile(paymentSafetyMigration, "utf8").catch(() => "");
  const playback = await readFile(new URL("../src/app/api/livepeer/playback/[playbackId]/route.ts", import.meta.url), "utf8");
  assert.match(quote, /one_time_price_usdc_units,paid_users,view_mode/);
  assert.match(quote, /row\.data\?\.view_mode\s*!==\s*"one-time"/);
  assert.match(sql, /select creator_id, view_mode[\s\S]*for update/i);
  assert.match(sql, /v_resource_view_mode\s*<>\s*'one-time'/i);
  assert.match(sql, /resource_not_one_time/i);
  assert.match(playback, /\.eq\("view_mode",\s*"monthly"\)/);
});

test("one-time unlock quotes reuse one active intent and duplicate paid transfers require recovery", async () => {
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  const sql = await readFile(checkoutPaymentGapsMigration, "utf8").catch(() => "");
  assert.match(quote, /reserve_one_time_unlock_intent/);
  assert.match(sql, /create or replace function reserve_one_time_unlock_intent/i);
  assert.match(sql, /from (streams|videos)[\s\S]*for update/i);
  assert.match(sql, /moment\s*=\s*'unlock'[\s\S]*settled_at is null[\s\S]*expires_at > now\(\)/i);
  assert.match(sql, /paid_users[\s\S]*duplicate_purchase/i);
  const settlement = sql.match(/create or replace function settle_creator_payment[\s\S]*?\$\$;/i)?.[0] ?? "";
  assert.match(settlement, /v_intent\.moment\s*=\s*'unlock'[\s\S]*paid_users[\s\S]*duplicate_payment_recovery_required/i);
  assert.match(settlement, /commerce_outcome[\s\S]*duplicate_payment_recovery_required/i);
  assert.match(settlement, /update payment_intents[\s\S]*settlement_outcome\s*=\s*'duplicate_payment_recovery_required'/i);
});

test("duplicate monthly settlements keep one canonical row and extend paid-through without double-counting followers", async () => {
  const sql = await readFile(paymentSingleFlightMigration, "utf8").catch(() => "");
  const lock = sql.indexOf("pg_advisory_xact_lock");
  const upsert = sql.indexOf("insert into subscriptions", lock);
  assert.ok(lock >= 0 && upsert > lock, "creator/payer renewal must serialize before updating its canonical row");
  assert.match(sql, /delete from subscriptions[\s\S]*view_mode\s*=\s*'monthly'/i);
  assert.match(sql, /create unique index[\s\S]*lower\(creator_id\)[\s\S]*lower\(subscriber_address\)[\s\S]*where view_mode\s*=\s*'monthly'/i);
  assert.match(sql, /on conflict\s*\(lower\(creator_id\),\s*lower\(subscriber_address\)\)[\s\S]*do update/i);
  assert.match(sql, /expires_at\s*=\s*greatest\(now\(\),\s*coalesce\(subscriptions\.expires_at,\s*now\(\)\)\)\s*\+\s*interval '30 days'/i);
  assert.match(sql, /select exists\([\s\S]*expires_at is null or expires_at > now\(\)[\s\S]*into v_had_active_subscription/i);
  assert.match(sql, /if not v_had_active_subscription then[\s\S]*subscriber_count = subscriber_count \+ 1/i);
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

test("Privy submit reserves one payer-scoped attempt before create and replays the same provider identity after timeout", async () => {
  const route = await readFile(new URL("../src/app/api/payments/transfer/route.ts", import.meta.url), "utf8");
  const payments = await readFile(new URL("../src/lib/payments.ts", import.meta.url), "utf8");
  const walletActions = await readFile(new URL("../src/lib/payments/wallet-actions.ts", import.meta.url), "utf8");
  const sql = await readFile(paymentSingleFlightMigration, "utf8").catch(() => "");

  assert.match(sql, /create or replace function reserve_privy_transfer_attempt/i);
  assert.match(sql, /insert into privy_transfer_actions[\s\S]*on conflict \(payer, request_id\) do nothing/i);
  assert.match(sql, /where payer = lower\(p_payer\)[\s\S]*and request_id = p_request_id[\s\S]*for update/i);
  assert.match(sql, /create_lease_until[\s\S]*owns_create/i);
  assert.match(sql, /revoke all on function reserve_privy_transfer_attempt[\s\S]*from public, anon, authenticated/i);
  assert.match(route, /phase\s*!==\s*"status"/);
  assert.match(route, /\.eq\("payer",\s*payer\)[\s\S]*\.eq\("transfer_key",\s*transferKey\)[\s\S]*\.is\("retired_at",\s*null\)/);
  assert.match(route, /transfer_request_conflict/);
  assert.match(route, /message\s*===\s*"transfer_request_conflict"[\s\S]*bad\("transfer_request_conflict",\s*409\)/);
  const reserve = route.indexOf("await reserveTransferAttempt(");
  const create = route.indexOf("await fetch(transferUrl", reserve);
  assert.ok(reserve >= 0 && create > reserve, "the durable attempt must be reserved before provider create");
  assert.match(route, /if \(!attempt\.owns_create\)[\s\S]*recoverTransferAttempt/);
  assert.match(route, /"privy-idempotency-key": requestId/g);
  assert.match(sql, /provider_status[\s\S]*'creating'/i);
  assert.match(route, /transfer_pending/);
  assert.match(route, /actionId/);

  const status = payments.indexOf('phase: "status"');
  const prepare = payments.indexOf('phase: "prepare"');
  assert.ok(status >= 0 && prepare > status, "client must recover the original action before preparing another");
  assert.match(payments, /const requestId\s*=\s*args\.clientOperationId\s*\?\?\s*args\.paymentIntentId\s*\?\?\s*args\.requestId/);
  assert.match(walletActions, /loadPendingTransfer/);
  assert.match(walletActions, /savePendingTransfer/);
  assert.match(walletActions, /requestId:\s*pending\.requestId/);
});

test("terminal Privy failure atomically resets to one new payer-scoped attempt generation", async () => {
  const route = await readFile(new URL("../src/app/api/payments/transfer/route.ts", import.meta.url), "utf8");
  const payments = await readFile(new URL("../src/lib/payments.ts", import.meta.url), "utf8");
  const sql = await readFile(checkoutPaymentGapsMigration, "utf8").catch(() => "");
  assert.match(sql, /add column if not exists transfer_key/i);
  assert.match(sql, /create unique index[\s\S]*payer, transfer_key[\s\S]*where retired_at is null/i);
  assert.match(sql, /create or replace function reset_privy_transfer_attempt/i);
  assert.match(sql, /provider_status\s*<>\s*'failed'[\s\S]*terminal_status_required/i);
  assert.match(sql, /update privy_transfer_actions[\s\S]*retired_at\s*=\s*now\(\)[\s\S]*insert into privy_transfer_actions/i);
  assert.match(sql, /gen_random_uuid\(\)::text/i);
  assert.match(sql, /revoke all on function reset_privy_transfer_attempt[\s\S]*from public, anon, authenticated/i);
  assert.match(route, /phase\s*!==\s*"reset"/);
  assert.match(route, /requirePrivyUser\(req\)[\s\S]*const payer\s*=\s*normalizeAddress\(owner\.walletAddress\)/);
  assert.match(route, /reset_privy_transfer_attempt/);
  assert.match(route, /\.eq\("payer",\s*payer\)[\s\S]*\.eq\("transfer_key",\s*transferKey\)[\s\S]*\.is\("retired_at",\s*null\)/);
  const status = payments.indexOf('phase: "status"');
  const reset = payments.indexOf('phase: "reset"', status);
  const prepare = payments.indexOf('phase: "prepare"', reset);
  assert.ok(status >= 0 && reset > status && prepare > reset,
    "client must receive terminal status, reset server state, then prepare the one replacement attempt");
  assert.match(payments, /transfer_failed_terminal/);
  assert.match(payments, /transferAttemptId/);
  assert.match(route, /create_lease_until\s*===\s*null[\s\S]*return true/,
    "the reset generation must be preparable before it has claimed a create lease");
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
  for (const name of ["payment_intents", "privy_transfer_actions", "commerce_entitlements", "commerce_checkout_sessions", "settle_commerce_payment", "settle_creator_payment", "settle_commerce_intent"]) {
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
