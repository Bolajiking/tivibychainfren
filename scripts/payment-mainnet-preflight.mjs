#!/usr/bin/env node
/** Read-only launch gate for Base USDC payments. Never creates or sends a transaction. */
import { createDecipheriv } from "node:crypto";
import { readFile } from "node:fs/promises";

await loadLocalEnv();

if (process.env.ENABLE_MAINNET_PHYSICAL_COMMERCE !== undefined) {
  fail("ENABLE_MAINNET_PHYSICAL_COMMERCE is retired; direct physical mainnet payments must remain disabled");
}

const rpcUrl = process.env.BASE_RPC_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const privyAppId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;
const privyAppSecret = process.env.PRIVY_APP_SECRET;
const cronSecret = process.env.CRON_SECRET;
const usdc = (process.env.NEXT_PUBLIC_BASE_USDC_CONTRACT ?? "").toLowerCase();
const configuredChain = Number(process.env.NEXT_PUBLIC_BASE_CHAIN_ID);
const PAYMENT_CONFIRMATIONS = positiveInteger(process.env.PAYMENT_CONFIRMATIONS, 2);

for (const [name, value] of Object.entries({
  BASE_RPC_URL: rpcUrl,
  NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
  SUPABASE_SERVICE_ROLE_KEY: serviceKey,
  NEXT_PUBLIC_PRIVY_APP_ID: privyAppId,
  PRIVY_APP_SECRET: privyAppSecret,
  CRON_SECRET: cronSecret,
  NEXT_PUBLIC_BASE_USDC_CONTRACT: usdc,
})) {
  if (!value) fail(`${name} is missing`);
}
if (!supabaseUrl || !anonKey) fail("mock mode would be enabled; real Supabase browser credentials are required");
if (!cronSecret || cronSecret.length < 32) fail("CRON_SECRET must contain at least 32 characters");
if (configuredChain !== 8453) fail(`configured chain is ${configuredChain}, expected Base mainnet 8453`);
if (!/^0x[a-f0-9]{40}$/.test(usdc)) fail("USDC contract is malformed");

const chainId = Number(BigInt(await rpc("eth_chainId", [])));
if (chainId !== 8453) fail(`RPC returned chain ${chainId}, expected 8453`);
const code = await rpc("eth_getCode", [usdc, "latest"]);
if (code === "0x") fail("configured USDC address has no contract code");
const decimals = Number(BigInt(await rpc("eth_call", [{ to: usdc, data: "0x313ce567" }, "latest"])));
if (decimals !== 6) fail(`configured token has ${decimals} decimals, expected 6`);
ok("Base mainnet RPC and 6-decimal USDC contract");

const schemaResponse = await fetch(`${supabaseUrl}/rest/v1/`, {
  headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, accept: "application/openapi+json" },
});
if (!schemaResponse.ok) fail(`Supabase schema request failed (${schemaResponse.status})`);
const schema = await schemaResponse.json();
for (const table of [
  "payment_intents", "privy_transfer_actions", "payment_recovery_cases", "commerce_checkout_sessions",
  "commerce_entitlements", "commerce_purchase_claims", "order_delivery_envelopes", "channel_follows",
  "channel_access_plans", "channel_access_grants", "content_access_policies", "content_entitlements",
  "access_migration_quarantine", "access_feature_state", "recurring_payment_agreements",
  "recurring_renewal_attempts", "product_private_resources",
  "commerce_entitlement_quarantine",
]) {
  if (!schema.paths?.[`/${table}`]) fail(`production schema is missing table ${table}`);
}
for (const procedure of [
  "settle_commerce_payment", "settle_creator_payment", "settle_commerce_intent",
  "reserve_privy_transfer_attempt", "reset_privy_transfer_attempt", "reserve_one_time_unlock_intent",
  "reserve_nonrepeatable_commerce_intent", "reserve_subscription_intent",
  "reserve_creator_payment_intent", "reserve_commerce_payment_intent", "finalize_payment_recovery",
  "payment_operation_subject_version",
  "payment_reservation_integrity_version",
  "reserve_access_payment_intent", "confirm_access_payment",
  "settle_channel_access_intent", "settle_content_access_intent",
  "claim_pending_access_payments", "reject_access_payment_evidence",
  "access_settlement_integrity_version",
  "reserve_recurring_agreement", "begin_recurring_renewal_attempt", "mark_recurring_charge_submitted",
  "settle_recurring_renewal", "disable_recurring_agreement", "confirm_recurring_revocation",
  "recurring_access_integrity_version", "write_creator_product_with_resource", "store_scope_integrity_version",
  "mark_recurring_charge_started", "write_stream_with_policy", "write_video_with_policy",
  "create_video_with_policy", "release_blocker_integrity_version",
  "physical_checkout_integrity_version",
]) {
  if (!schema.paths?.[`/rpc/${procedure}`]) fail(`production schema is missing procedure ${procedure}`);
}
ok("production payment, access, recurring, and Store procedures through migration 0038");
const intentSchema = schema.definitions?.payment_intents ?? schema.components?.schemas?.payment_intents;
const intentSchemaText = JSON.stringify(intentSchema ?? {});
if (!intentSchemaText.includes("client_operation_id") || !intentSchemaText.includes("superseded_at")) {
  fail("production payment_intents is missing operation-integrity columns from migration 0028");
}
ok("durable client payment operations through migration 0028");
for (const column of ["subject_kind", "accepted_offer_revision", "accepted_payout_recipient", "provisioning_state", "payment_confirmed_at", "paid_at"]) {
  if (!intentSchemaText.includes(column)) fail(`production payment_intents is missing ${column} from migration 0032`);
}
const accessSettlementVersion = await supabaseRpc("access_settlement_integrity_version", {});
if (accessSettlementVersion !== 32) fail("access settlement integrity marker is not migration 0032");
ok("exact-scope payment confirmation and recoverable provisioning through migration 0032");
for (const [procedure, expected] of [
  ["access_settlement_integrity_version", 32],
  ["recurring_access_integrity_version", 33],
  ["store_scope_integrity_version", 34],
  ["release_blocker_integrity_version", 36],
  ["physical_checkout_integrity_version", 38],
]) {
  const actual = await supabaseRpc(procedure, {});
  if (actual !== expected) fail(`${procedure} is ${String(actual)}, expected ${expected}`);
}
ok("unified access and physical checkout integrity markers through migration 0038");
const commerceReservationRpc = JSON.stringify(schema.paths?.["/rpc/reserve_commerce_payment_intent"] ?? {});
if (!commerceReservationRpc.includes("p_offer_revision") || !commerceReservationRpc.includes("p_amount_usdc_units")) {
  fail("production payment operation subject binding from migration 0029 is missing");
}
ok("exact payment operation subjects through migration 0029");
const legacyReservationSignatures = [
  "reserve_commerce_payment_intent(text,text)",
  "reserve_commerce_payment_intent(text,text,text)",
  "reserve_creator_payment_intent(text,text,text,bigint,text,text,text,text)",
];
const legacyReservationCalls = [
  ["reserve_commerce_payment_intent", { p_payer: "0x0000000000000000000000000000000000000000", p_product_id: "preflight" }],
  ["reserve_commerce_payment_intent", { p_payer: "0x0000000000000000000000000000000000000000", p_product_id: "preflight", p_client_operation_id: "preflight" }],
  ["reserve_creator_payment_intent", {
    p_payer: "0x0000000000000000000000000000000000000000", p_moment: "tip",
    p_recipient: "0x0000000000000000000000000000000000000000", p_amount_usdc_units: 1,
    p_resource_kind: null, p_resource_id: null, p_message: null, p_sender: null,
  }],
];
for (let index = 0; index < legacyReservationCalls.length; index += 1) {
  const [procedure, args] = legacyReservationCalls[index];
  const outcome = await supabaseRpc(procedure, args);
  if (outcome?.outcome !== "operation_identity_required") {
    fail(`legacy RPC ${legacyReservationSignatures[index]} is not fail-closed through migration 0030`);
  }
}
const reservationVersion = await supabaseRpc("payment_reservation_integrity_version", {});
if (reservationVersion !== 30) fail("payment reservation integrity marker is not migration 0030");
ok("legacy payment reservation overloads are fail-closed through migration 0030");

const paymentSource = await readFile(new URL("../src/lib/payments.ts", import.meta.url), "utf8");
const transferSource = await readFile(new URL("../src/app/api/payments/transfer/route.ts", import.meta.url), "utf8");
const quoteSource = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
const checkoutSource = await readFile(new URL("../src/app/api/checkout/route.ts", import.meta.url), "utf8");
const physicalSwitchSource = await readFile(new URL("../src/lib/physical-checkout.ts", import.meta.url), "utf8");
const vercelConfig = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
if (!Array.isArray(vercelConfig.crons) || !vercelConfig.crons.some((cron) => cron.path === "/api/internal/payments/reconcile" && cron.schedule === "0 1 * * *")) {
  fail("payment reconciliation cron is missing or has the wrong schedule in vercel.json");
}
ok("payment reconciliation secret and Hobby-compatible daily recovery schedule");
const physicalGate = /if\s*\(!physicalCheckoutEnabled\(\w+\)\)\s*return bad\("physical_payments_unavailable"\)/;
if (quoteSource.includes("ENABLE_MAINNET_PHYSICAL_COMMERCE")
  || !physicalGate.test(quoteSource) || !physicalGate.test(checkoutSource)
  || !/p_checkout_session_id:\s*checkoutSessionId/.test(quoteSource)
  || !/mode === "enabled"/.test(physicalSwitchSource) || !/mode !== "canary"\) return false/.test(physicalSwitchSource)) {
  fail("production physical quotes and delivery checkout are not closed behind the physical checkout switch");
}
await checkPhysicalCheckout();
if (!paymentSource.includes("/api/payments/transfer")) fail("payments do not use Privy's Transfer API");
if (/encodeFunctionData|erc20Abi|eth_sendTransaction/.test(paymentSource)) fail("payments still construct a raw EVM transfer");
if (!transferSource.includes('asset: "usdc"') || !transferSource.includes('chain: "base"')) fail("Transfer API is not bound to Base USDC");
if (!paymentSource.includes("getAuthorizationSigner") || !paymentSource.includes('phase: "prepare"') || !paymentSource.includes('phase: "submit"')) fail("payments do not use Privy's client authorization-signature flow");
if (!transferSource.includes("formatRequestForAuthorizationSignature") || !transferSource.includes("authorizationSignature")) fail("Transfer API does not bind and submit the user's authorization signature");
if (/user_jwts|x-privy-user-jwt/.test(transferSource)) fail("Transfer API still depends on unavailable user JWT exchange");
if (transferSource.includes("sponsor: true")) fail("wallet transactions still force app sponsorship");
ok("wallet requests use Privy's Base USDC Transfer API for user-paid gas");

const canaryHash = process.env.MAINNET_CANARY_TX_HASH?.toLowerCase();
if (canaryHash) await verifyCanary(canaryHash);
else console.log("  pending  optional real-money canary (set MAINNET_CANARY_TX_HASH and its expected sender/recipient/amount)");

console.log("\nPayment mainnet preflight passed.");

/**
 * Direct physical payments stay off unless TVINBIO_PHYSICAL_CHECKOUT is set.
 * "canary" opens them to one owner wallet so a real order can be placed;
 * "enabled" opens them to everyone and requires proof that such an order went
 * through the production payment provider with a readable delivery.
 */
async function checkPhysicalCheckout() {
  const setting = process.env.TVINBIO_PHYSICAL_CHECKOUT;
  if (setting === undefined || setting === "" || setting === "disabled") {
    ok("physical Store payments are closed (TVINBIO_PHYSICAL_CHECKOUT is off)");
    return;
  }
  if (setting !== "enabled" && setting !== "canary") fail("TVINBIO_PHYSICAL_CHECKOUT must be unset, \"disabled\", \"canary\" or \"enabled\"");
  const keyring = deliveryKeyring();
  if (!keyring) fail("physical checkout is on but TVINBIO_ORDER_DATA_KEYS / TVINBIO_ORDER_DATA_KEY_VERSION are missing or invalid");
  if (setting === "canary") {
    if (!/^0x[a-f0-9]{40}$/.test(process.env.PHYSICAL_CHECKOUT_CANARY_BUYER?.trim().toLowerCase() ?? "")) {
      fail("canary physical checkout needs PHYSICAL_CHECKOUT_CANARY_BUYER set to the owner's wallet");
    }
    ok("physical Store payments open only to the canary buyer wallet");
    return;
  }
  const orderId = process.env.PHYSICAL_CHECKOUT_CANARY_ORDER_ID ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    fail("physical checkout is enabled but PHYSICAL_CHECKOUT_CANARY_ORDER_ID (a real paid physical order) is missing");
  }
  const [order] = await supabaseSelect("orders", `id=eq.${orderId}&select=id,product_id,tx_hash,fulfillment_status`);
  if (!order?.tx_hash || !order.fulfillment_status) fail("physical canary order is missing, unpaid, or not a physical order");
  const [product] = await supabaseSelect("products", `id=eq.${encodeURIComponent(order.product_id)}&select=fulfillment_kind`);
  if (product?.fulfillment_kind !== "physical") fail("physical canary order is not for a physical product");
  const [envelope] = await supabaseSelect("order_delivery_envelopes", `order_id=eq.${orderId}&deleted_at=is.null&select=envelope`);
  const delivery = envelope && decryptDelivery(envelope.envelope, keyring);
  if (!delivery || !["name", "address", "city", "country", "phone"].every((field) => typeof delivery[field] === "string" && delivery[field].trim())) {
    fail("physical canary delivery is missing or cannot be decrypted with the configured keyring");
  }
  const receipt = await rpc("eth_getTransactionReceipt", [order.tx_hash]);
  if (!receipt || receipt.status !== "0x1") fail("physical canary payment is missing or failed on Base");
  ok("physical Store checkout enabled with a decryptable real-money canary order");
}

function deliveryKeyring() {
  const current = process.env.TVINBIO_ORDER_DATA_KEY_VERSION;
  try {
    const keys = JSON.parse(process.env.TVINBIO_ORDER_DATA_KEYS ?? "");
    const key = typeof current === "string" && current ? Buffer.from(String(keys?.[current] ?? ""), "base64") : null;
    return key && key.length === 32 ? keys : null;
  } catch { return null; }
}

function decryptDelivery(envelope, keys) {
  try {
    const key = Buffer.from(String(keys[envelope.keyVersion] ?? ""), "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8"));
  } catch { return null; }
}

async function supabaseSelect(table, query) {
  const response = await fetch(`${supabaseUrl}/rest/v1/${table}?${query}`, {
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, accept: "application/json" },
  });
  if (!response.ok) fail(`Supabase read of ${table} failed (${response.status})`);
  return response.json();
}

async function verifyCanary(txHash) {
  const sender = process.env.MAINNET_CANARY_SENDER?.toLowerCase();
  const recipient = process.env.MAINNET_CANARY_RECIPIENT?.toLowerCase();
  const amount = Number(process.env.MAINNET_CANARY_AMOUNT_USDC);
  if (!/^0x[a-f0-9]{64}$/.test(txHash) || !/^0x[a-f0-9]{40}$/.test(sender ?? "") || !/^0x[a-f0-9]{40}$/.test(recipient ?? "")) fail("canary transaction expectations are incomplete");
  if (!Number.isFinite(amount) || amount <= 0 || amount !== Number(amount.toFixed(6))) fail("canary amount must be positive USDC with at most 6 decimals");
  const receipt = await rpc("eth_getTransactionReceipt", [txHash]);
  if (!receipt || receipt.status !== "0x1") fail("canary transaction is missing or failed");
  const currentBlock = BigInt(await rpc("eth_blockNumber", []));
  const confirmations = currentBlock - BigInt(receipt.blockNumber) + 1n;
  if (confirmations < BigInt(PAYMENT_CONFIRMATIONS)) fail(`canary has ${confirmations} confirmations, expected ${PAYMENT_CONFIRMATIONS}`);
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const senderTopic = addressTopic(sender);
  const recipientTopic = addressTopic(recipient);
  const units = BigInt(Math.round(amount * 1_000_000));
  const matched = receipt.logs.some((log) => log.address?.toLowerCase() === usdc
    && log.topics?.[0]?.toLowerCase() === transferTopic
    && log.topics?.[1]?.toLowerCase() === senderTopic
    && log.topics?.[2]?.toLowerCase() === recipientTopic
    && BigInt(log.data) === units);
  if (!matched) fail("canary receipt does not contain the exact expected USDC transfer");
  ok(`real-money canary receipt (${confirmations} confirmations)`);
}

async function rpc(method, params) {
  const response = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!response.ok) fail(`RPC ${method} failed (${response.status})`);
  const json = await response.json();
  if (json.error) fail(`RPC ${method} failed: ${json.error.message}`);
  return json.result;
}

async function supabaseRpc(procedure, args) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${procedure}`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) fail(`Supabase RPC ${procedure} failed (${response.status})`);
  return response.json();
}

async function loadLocalEnv() {
  for (const relative of ["../.env.local", "../../.env.local", "../../../.env.local"]) {
    try {
      const raw = await readFile(new URL(relative, import.meta.url), "utf8");
      for (const line of raw.split("\n")) {
        const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (!match || process.env[match[1]]) continue;
        process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
      }
    } catch { /* try the next repo/worktree location */ }
  }
}

function addressTopic(address) { return `0x${address.replace(/^0x/, "").padStart(64, "0")}`; }
function positiveInteger(value, fallback) { const number = Number(value); return Number.isSafeInteger(number) && number > 0 ? number : fallback; }
function ok(message) { console.log(`  ok       ${message}`); }
function fail(message) { console.error(`\nPayment mainnet preflight failed: ${message}`); process.exit(1); }
