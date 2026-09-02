import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const recovery = await loadTsModule(new URL("../src/lib/payment-recovery.ts", import.meta.url));
const settlement = await loadTsModule(new URL("../src/lib/payment-settlement.ts", import.meta.url));
const commerceMock = await loadTsModule(new URL("../src/lib/commerce-mock.ts", import.meta.url));

test("one payment hook admits only one same-tab submission until terminal handling releases it", async () => {
  let singleFlight;
  try {
    singleFlight = await loadTsModule(new URL("../src/lib/payment-single-flight.ts", import.meta.url));
  } catch {
    assert.fail("payment hook needs a synchronous in-flight mutex");
  }
  const mutex = singleFlight.createPaymentInFlightMutex();
  let sends = 0;
  let releaseFirst;
  const firstDone = new Promise((resolve) => { releaseFirst = resolve; });
  async function submit() {
    if (!mutex.tryAcquire()) return false;
    try {
      sends += 1;
      await firstDone;
      return true;
    } finally {
      mutex.release();
    }
  }

  const first = submit();
  const doubleClick = await submit();
  assert.equal(doubleClick, false);
  assert.equal(sends, 1, "a same-hook double click must create only one send");
  releaseFirst();
  assert.equal(await first, true);
  const later = submit();
  releaseFirst();
  assert.equal(await later, true, "a later intentional repeat remains possible after release");
  assert.equal(sends, 2);

  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const acquire = flow.indexOf("tryAcquire()");
  const quote = flow.indexOf("await getPaymentQuote({");
  const send = flow.indexOf("await sendUsdcPayment({");
  const release = flow.indexOf(".release()", send);
  assert.ok(acquire >= 0 && quote > acquire && send > quote && release > send);
  assert.match(flow, /finally\s*\{[\s\S]*\.release\(\)/);
  assert.match(flow, /return\s*\{[\s\S]*isBusy/);
});

test("payment controls consume isBusy and disable every send or retry action while active", async () => {
  for (const file of ["TipSheet.tsx", "UnlockGate.tsx", "PurchaseSheet.tsx"]) {
    const source = await readFile(new URL(`../src/components/money/${file}`, import.meta.url), "utf8");
    assert.match(source, /usePaymentFlow\(\)[\s\S]*isBusy/);
    assert.match(source, /disabled=\{[^}]*isBusy/);
  }
});

test("throwing browser storage never prevents immediate server settlement", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      setItem() { throw new DOMException("blocked", "SecurityError"); },
      getItem() { throw new DOMException("blocked", "SecurityError"); },
      removeItem() { throw new DOMException("full", "QuotaExceededError"); },
    },
  };
  const pending = {
    moment: "unlock", paymentIntentId: "intent-one", txHash: `0x${"ab".repeat(32)}`,
    payer: "0x1111111111111111111111111111111111111111",
    recipient: "0x2222222222222222222222222222222222222222", amountUsd: 2,
  };
  let settlements = 0;
  try {
    assert.equal(recovery.savePendingPaymentAction({ ...pending, txHash: undefined }), false);
    assert.equal(recovery.savePendingPayment(pending), false);
    assert.equal(typeof recovery.settleWithBestEffortRecovery, "function");
    const result = await recovery.settleWithBestEffortRecovery(pending, async () => {
      settlements += 1;
      return { ok: true, outcome: "settled" };
    });
    assert.deepEqual(result, { persisted: false, settlement: { ok: true, outcome: "settled" } });
    assert.equal(settlements, 1, "settlement must run even when local persistence throws");
    let persistenceStatus = true;
    await assert.rejects(
      recovery.settleWithBestEffortRecovery(pending, async () => {
        settlements += 1;
        throw new Error("settle_unreachable");
      }, (persisted) => { persistenceStatus = persisted; }),
      /settle_unreachable/,
    );
    assert.equal(persistenceStatus, false,
      "the flow must know recovery is unavailable even when settlement throws");
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }

  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  assert.match(flow, /payment_recovery_unavailable/,
    "the UI must warn only when an unpersisted real transfer also fails settlement");
  const afterTransfer = flow.indexOf("transferSent = true");
  const settlementCall = flow.indexOf("await settleWithBestEffortRecovery(", afterTransfer);
  const localLedgerUpdate = flow.indexOf("projectTerminalPayment(settlement, settled", afterTransfer);
  assert.ok(afterTransfer >= 0 && settlementCall > afterTransfer,
    "the full payment flow must attempt settlement after a real transfer");
  assert.ok(localLedgerUpdate > settlementCall,
    "persisted local balance/history updates must happen only after server settlement");
  assert.equal(typeof recovery.runBestEffortLocalEffects, "function");
  const effects = [];
  recovery.runBestEffortLocalEffects([
    () => { effects.push("ledger"); throw new DOMException("full", "QuotaExceededError"); },
    () => { effects.push("access"); },
  ]);
  assert.deepEqual(effects, ["ledger", "access"],
    "one failed local persistence update must not block the remaining post-settlement UI updates");
});

test("mock intent schema binds payer and gives two digital buyers distinct transfers and orders", async () => {
  const buyerA = "0x1111111111111111111111111111111111111111";
  const buyerB = "0x3333333333333333333333333333333333333333";
  const idA = settlement.mockPaymentIntentId("buy", buyerA.toUpperCase(), "digital-product");
  const idB = settlement.mockPaymentIntentId("buy", buyerB, "digital-product");
  assert.deepEqual(settlement.parseMockPaymentIntentId(idA), {
    moment: "buy", payer: buyerA, subject: "digital-product",
  });
  assert.notEqual(idA, idB);
  const hashA = await settlement.mockTransferHash(idA);
  const hashB = await settlement.mockTransferHash(idB);
  assert.notEqual(hashA, hashB);

  commerceMock.resetMockCommerceForTests();
  const offer = { sellerAddress: "0x2222222222222222222222222222222222222222", name: "Download", amount: 5, fulfillmentKind: "digital", imageColor: "#111111" };
  const resultA = commerceMock.settleMockCommercePayment({ txHash: hashA, payer: buyerA, productId: "digital-product", mockOffer: offer });
  const resultB = commerceMock.settleMockCommercePayment({ txHash: hashB, payer: buyerB, productId: "digital-product", mockOffer: offer });
  assert.equal(resultA.outcome, "settled");
  assert.equal(resultB.outcome, "settled");
  assert.notEqual(resultA.orderId, resultB.orderId);
  assert.equal(commerceMock.listMockOrders([buyerA]).length, 1);
  assert.equal(commerceMock.listMockOrders([buyerB]).length, 1);

  const route = await readFile(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), "utf8");
  assert.match(route, /parsed\.payer\s*!==\s*payer[\s\S]*intent_not_owned/,
    "mock settlement must reject cross-payer use before an idempotency lookup");
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  assert.match(quote, /reserveMockCommercePaymentIntent\(\{[\s\S]*payer:\s*walletAddress/);
});

test("non-repeatable buy and subscription quotes reserve one active server intent", async () => {
  const migration = await readFile(new URL("../supabase/migrations/0026_payment_quote_integrity.sql", import.meta.url), "utf8").catch(() => "");
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  assert.match(migration, /create or replace function reserve_nonrepeatable_commerce_intent/i);
  assert.match(migration, /from products[\s\S]*for update/i);
  assert.match(migration, /moment\s*=\s*'buy'[\s\S]*settled_at is null[\s\S]*expires_at > now\(\)/i);
  assert.match(migration, /create or replace function reserve_subscription_intent/i);
  assert.match(migration, /from creators[\s\S]*for update/i);
  assert.match(migration, /moment\s*=\s*'subscribe'[\s\S]*settled_at is null[\s\S]*expires_at > now\(\)/i);
  assert.match(migration, /revoke all on function reserve_nonrepeatable_commerce_intent[\s\S]*from public, anon, authenticated/i);
  assert.match(migration, /revoke all on function reserve_subscription_intent[\s\S]*from public, anon, authenticated/i);
  assert.match(quote, /reserve_nonrepeatable_commerce_intent/);
  assert.match(quote, /reserve_subscription_intent/);
});

test("production physical quotes are unconditionally unavailable and preflight rejects an escape hatch", async () => {
  const quote = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(quote, /ENABLE_MAINNET_PHYSICAL_COMMERCE/);
  assert.match(quote, /if\s*\(fulfillmentKind\s*===\s*"physical"\)\s*\{?\s*return bad\("physical_payments_unavailable"\)/);
  const preflight = await readFile(new URL("../scripts/payment-mainnet-preflight.mjs", import.meta.url), "utf8");
  assert.match(preflight, /physical_payments_unavailable/);
  assert.match(preflight, /ENABLE_MAINNET_PHYSICAL_COMMERCE/,
    "preflight must explicitly reject the retired escape-hatch name if configured or reintroduced");
});
