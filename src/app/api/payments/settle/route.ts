import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/db/client";
import { verifyUsdcTransfer } from "@/lib/payments/verify";
import { MOCK_MODE } from "@/lib/config";
import { normalizeAddress, isEvmAddress, matchesAny } from "@/lib/access";
import { requirePrivyUser, PrivyAuthError } from "@/lib/auth/server";
import { resolveOwner } from "@/lib/auth/owner";
import { asRecord, isViewMode } from "@/lib/input-normalizers";
import { matchesPendingCheckoutForCleanup } from "@/lib/commerce-routes";
import type { MoneyMoment, NotificationType, ViewMode } from "@/lib/types";
import { settleMockCommercePayment } from "@/lib/commerce-mock";
import type { CommerceSettlementOutcome } from "@/lib/commerce";

interface SettlePaymentBody {
  moment?: unknown;
  txHash?: unknown;
  payer?: unknown;
  recipient?: unknown;
  amountUsd?: unknown;
  resource?: unknown;
  product?: unknown;
  checkoutSessionId?: unknown;
  message?: unknown;
  sender?: unknown;
}

interface SettleResourceBody {
  kind?: unknown;
  playbackId?: unknown;
  viewMode?: unknown;
}

interface SettleProductBody {
  id?: unknown;
  name?: unknown;
  imageColor?: unknown;
}

/**
 * The single trust gate for every money moment. The client sends USDC (Privy
 * signs), then POSTs the txHash here. We verify the transfer on-chain, then —
 * and only then — write the DB state that grants access / records the order.
 *
 * Body: { moment, txHash, payer, recipient, amountUsd,
 *         resource?: { kind:'stream'|'video', playbackId, viewMode },
 *         product?: { id, name, imageColor },
 *         message?, sender? }
 */
export async function POST(req: Request) {
  let body: SettlePaymentBody;
  try { body = settlePaymentBody(await req.json()); } catch { return bad("invalid_json"); }

  const moment = body.moment;
  const txHash = String(body.txHash ?? "");
  const payer = normalizeAddress(String(body.payer ?? ""));
  const recipient = normalizeAddress(String(body.recipient ?? ""));
  const amountUsd = Number(body.amountUsd ?? 0);
  const resource = settleResourceBody(body.resource);
  const product = settleProductBody(body.product);

  if (!moment) return bad("missing_moment");
  if (!isMoneyMoment(moment)) return bad("unknown_moment");

  // Buys use a separate trust boundary. The browser identifies only the
  // product and optional checkout session; price, destination, and revision
  // are read from the server row immediately before transfer verification.
  if (moment === "buy") return settleBuy(req, body, txHash, product);

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });

  // `fund` is an on-ramp top-up: no recipient/access write, nothing to verify.
  if (moment === "fund") return NextResponse.json({ ok: true });

  if (!isEvmAddress(payer)) return bad("bad_payer");
  if (!isEvmAddress(recipient)) return bad("bad_recipient");
  if (!Number.isFinite(amountUsd) || !(amountUsd > 0)) return bad("bad_amount");
  if (moment === "unlock" && !isSettleResource(resource)) return bad("bad_resource");
  if (moment === "tip" && hasResourcePayload(body.resource) && !isSettleResource(resource)) return bad("bad_resource");

  // This legacy money-moment path requires a configured backend and on-chain
  // proof. Commerce buys above have their own server-derived settlement path.
  if (!MOCK_MODE) {
    // 1. Authenticate the caller and bind the claimed payer to a wallet they
    //    actually control. Without this, anyone could claim access for any wallet.
    let user;
    try {
      user = await requirePrivyUser(req);
    } catch (e) {
      const status = e instanceof PrivyAuthError ? e.status : 401;
      return NextResponse.json({ ok: false, error: "unauthorized" }, { status });
    }
    if (!matchesAny(user.walletAddresses, payer)) return bad("payer_not_owned", 403);

    // 2. Verify the transfer on-chain, binding sender → payer so a payment made
    //    by another wallet can't be claimed here.
    const ok = await verifyUsdcTransfer({
      txHash, expectedSender: payer, expectedRecipient: recipient, expectedAmountUsd: amountUsd,
    });
    if (!ok) return NextResponse.json({ ok: false, error: "tx_unverified" }, { status: 402 });

    // 3. Claim the tx_hash before any write. A replay of the same transaction
    //    hits the primary-key violation and is rejected — no double access/order.
    const claim = await db.from("settled_payments").insert({
      tx_hash: txHash, moment, payer, recipient, amount: amountUsd,
      resource_id: resourceId(resource, product),
    });
    if (claim.error) {
      if (claim.error.code === "23505") {
        return NextResponse.json({ ok: false, error: "tx_already_settled" }, { status: 409 });
      }
      return NextResponse.json({ ok: false, error: "claim_failed" }, { status: 500 });
    }
  }

  try {
    switch (moment) {
      case "unlock": {
        if (!isSettleResource(resource)) return bad("bad_resource");
        const viewMode: ViewMode = isViewMode(resource.viewMode) ? resource.viewMode : "one-time";
        assertDbResult(
          await db.rpc("append_paid_user", {
            p_kind: resource.kind === "video" ? "video" : "stream",
            p_id: resource.playbackId,
            p_wallet: payer,
          }),
          "append_paid_user_failed",
        );
        assertDbResult(
          await db.from("subscriptions").insert({
            creator_id: recipient, subscriber_address: payer, view_mode: viewMode,
            amount: amountUsd, tx_hash: txHash,
            expires_at: viewMode === "monthly" ? thirtyDays() : null,
          }),
          "subscription_write_failed",
        );
        await notify(db, recipient, "payment", "Content unlocked", `${short(payer)} unlocked your content`, payer, txHash, amountUsd);
        break;
      }
      case "subscribe": {
        const viewMode: ViewMode = isViewMode(resource.viewMode) ? resource.viewMode : "monthly";
        const existing = await db
          .from("subscriptions")
          .select("id")
          .eq("creator_id", recipient)
          .eq("subscriber_address", payer)
          .eq("view_mode", "monthly")
          .limit(1)
          .maybeSingle();
        assertDbResult(
          await db.from("subscriptions").insert({
            creator_id: recipient, subscriber_address: payer, view_mode: viewMode,
            amount: amountUsd, tx_hash: txHash,
            expires_at: viewMode === "monthly" ? thirtyDays() : null,
          }),
          "subscription_write_failed",
        );
        if (!existing.data && viewMode === "monthly") {
          assertDbResult(
            await db.rpc("increment_subscriber_count", { p_creator_id: recipient }),
            "subscriber_count_update_failed",
          );
        }
        await notify(db, recipient, "subscription", "New subscriber", `${short(payer)} subscribed`, payer, txHash, amountUsd);
        break;
      }
      case "tip": {
        await notify(db, recipient, "donation", "New tip", `${short(payer)} tipped $${amountUsd}`, payer, txHash, amountUsd);
        if (isSettleResource(resource)) {
          assertDbResult(
            await db.from("chats").insert({
              stream_id: resource.playbackId,
              sender: String(body.sender ?? short(payer)),
              wallet_address: payer,
              message: String(body.message ?? `tipped $${amountUsd}`),
              kind: "donation", amount: amountUsd, name_color: "#9fd3ff",
            }),
            "chat_write_failed",
          );
        }
        break;
      }
      default:
        return bad("unknown_moment");
    }
  } catch (e) {
    console.error("[payments/settle] write failed:", e);
    // Writes failed after the tx was claimed. Release the claim so the real
    // payment can be retried (re-verify + re-claim are both idempotent-safe).
    if (!MOCK_MODE) {
      const rollback = await db.from("settled_payments").delete().eq("tx_hash", txHash);
      if (rollback.error) console.error("[payments/settle] claim rollback failed:", rollback.error);
    }
    return NextResponse.json({ ok: false, error: "write_failed" }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}

function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }

async function settleBuy(req: Request, body: SettlePaymentBody, txHash: string, product: SettleProductBody) {
  if (!isSettleProduct(product)) return bad("bad_product");
  const checkoutSessionId = optionalString(body.checkoutSessionId);

  let owner;
  try {
    // resolveOwner accepts the established mock wallet header/body shape while
    // preserving Privy ownership checks in configured environments.
    owner = await resolveOwner(req, body);
  } catch (error) {
    const status = error instanceof PrivyAuthError ? error.status : 401;
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status });
  }
  const payer = normalizeAddress(owner.walletAddress);
  const claimedPayer = optionalString(body.payer);
  if (claimedPayer && !matchesAny(owner.walletAddresses, claimedPayer)) return bad("payer_not_owned", 403);
  if (!isEvmAddress(payer)) return bad("bad_payer");

  if (MOCK_MODE) {
    const mockProduct = (await import("@/lib/mock/seed")).products.find((candidate) => candidate.id === product.id);
    const result = settleMockCommercePayment({ txHash, payer, productId: product.id, checkoutSessionId, ...(mockProduct ? { mockOffer: {
      sellerAddress: mockProduct.creatorId, name: mockProduct.name, amount: mockProduct.price,
      fulfillmentKind: mockProduct.fulfillmentKind ?? (mockProduct.productType === "physical" || mockProduct.productType === "merch" ? "physical" : "digital"), imageColor: mockProduct.imageColor,
    } } : {}) });
    return commerceResponse(result, txHash);
  }

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });

  // This select is intentionally server-side and contains the immutable offer
  // facts used for both chain verification and the locked settlement RPC.
  const offer = await db.from("products")
    .select("id,offer_revision,price_usdc_units,creator_destination")
    .eq("id", product.id)
    .maybeSingle();
  if (offer.error || !offer.data) return commerceResponse({ outcome: "price_or_product_changed" }, txHash);
  const destination = normalizeAddress(String(offer.data.creator_destination ?? ""));
  const revision = Number(offer.data.offer_revision);
  const units = Number(offer.data.price_usdc_units);
  if (!isEvmAddress(destination) || !Number.isSafeInteger(revision) || !Number.isSafeInteger(units) || units < 0) {
    return commerceResponse({ outcome: "price_or_product_changed" }, txHash);
  }

  const verified = await verifyUsdcTransfer({
    txHash,
    expectedSender: payer,
    expectedRecipient: destination,
    expectedAmountUsd: units / 1_000_000,
  });
  if (!verified) {
    await deletePendingDeliveryForBuyer(db, product.id, payer, checkoutSessionId);
    return NextResponse.json({ ok: false, error: "tx_unverified" }, { status: 402 });
  }

  const rpc = await db.rpc("settle_commerce_payment", {
    p_tx_hash: txHash,
    p_payer: payer,
    p_product_id: product.id,
    p_expected_offer_revision: revision,
    p_expected_creator_destination: destination,
    p_expected_price_usdc_units: units,
    p_checkout_session_id: checkoutSessionId ?? null,
  });
  if (rpc.error) return NextResponse.json({ ok: false, error: "settle_failed" }, { status: 500 });
  return commerceResponse(readCommerceRpcResult(rpc.data, txHash));
}

function commerceResponse(result: { outcome: CommerceSettlementOutcome; orderId?: string; receiptRef?: string }, fallbackReceiptRef?: string) {
  const ok = result.outcome === "settled";
  return NextResponse.json({
    ok,
    outcome: result.outcome,
    ...(result.orderId ? { orderId: result.orderId } : {}),
    ...(result.receiptRef || fallbackReceiptRef ? { receiptRef: result.receiptRef ?? fallbackReceiptRef } : {}),
    ...(!ok ? { error: result.outcome } : {}),
  }, { status: ok ? 200 : 409 });
}

function readCommerceRpcResult(value: unknown, receiptRef: string): { outcome: CommerceSettlementOutcome; orderId?: string; receiptRef?: string } {
  const record = Array.isArray(value) ? value[0] : value;
  const candidate = asRecord(record).outcome;
  const outcome = isCommerceOutcome(candidate) ? candidate : "price_or_product_changed";
  const orderId = optionalString(asRecord(record).order_id);
  return outcome === "settled" ? { outcome, ...(orderId ? { orderId } : {}), receiptRef } : { outcome };
}

function isCommerceOutcome(value: unknown): value is CommerceSettlementOutcome {
  return value === "settled" || value === "duplicate_purchase" || value === "oversold"
    || value === "checkout_expired" || value === "delivery_required" || value === "price_or_product_changed";
}

async function deletePendingDeliveryForBuyer(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  productId: string,
  payer: string,
  checkoutSessionId?: string,
) {
  if (!checkoutSessionId) return;
  const session = await db.from("commerce_checkout_sessions").select("id,product_id,buyer_address,consumed_at")
    .eq("id", checkoutSessionId).eq("product_id", productId).eq("buyer_address", payer).is("consumed_at", null).maybeSingle();
  if (!session.data || !matchesPendingCheckoutForCleanup({
    id: String(session.data.id), productId: String(session.data.product_id), buyerAddress: String(session.data.buyer_address), consumedAt: session.data.consumed_at,
  }, { id: checkoutSessionId, productId, buyerAddress: payer })) return;
  // The foreign-key cascade removes only the envelope tied to this exact
  // unconsumed session; it cannot touch another buyer's delivery data.
  const deleted = await db.from("commerce_checkout_sessions").delete().eq("id", session.data.id)
    .eq("product_id", productId).eq("buyer_address", payer).is("consumed_at", null);
  if (deleted.error) console.error("[payments/settle] pending delivery cleanup failed:", deleted.error);
}

function thirtyDays() { return new Date(Date.now() + 30 * 864e5).toISOString(); }
function short(a: string) { return `${a.slice(0, 6)}…${a.slice(-4)}`; }
function isMoneyMoment(value: unknown): value is MoneyMoment {
  return value === "unlock" || value === "subscribe" || value === "tip" || value === "buy" || value === "fund";
}
function assertDbResult(result: { error: unknown }, message: string) {
  if (result.error) throw new Error(message);
}

function settlePaymentBody(value: unknown): SettlePaymentBody {
  return asRecord(value);
}

function settleResourceBody(value: unknown): SettleResourceBody {
  return asRecord(value);
}

function settleProductBody(value: unknown): SettleProductBody {
  return asRecord(value);
}

function hasResourcePayload(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSettleResource(value: SettleResourceBody): value is { kind: "stream" | "video"; playbackId: string; viewMode?: unknown } {
  return (value.kind === "stream" || value.kind === "video") && isNonEmptyString(value.playbackId);
}

function isSettleProduct(value: SettleProductBody): value is SettleProductBody & { id: string } {
  return isNonEmptyString(value.id);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function resourceId(resource: SettleResourceBody, product: SettleProductBody): string | null {
  if (isNonEmptyString(resource.playbackId)) return resource.playbackId;
  if (isNonEmptyString(product.id)) return product.id;
  return null;
}

async function notify(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  creatorId: string, type: NotificationType, title: string, message: string,
  wallet: string, txHash: string, amount?: number,
) {
  assertDbResult(
    await db.from("notifications").insert({
      creator_id: creatorId, type, title, message,
      wallet_address: wallet, tx_hash: txHash, amount: amount ?? null,
    }),
    "notification_write_failed",
  );
}
