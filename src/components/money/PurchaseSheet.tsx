"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { Tile } from "@/components/ui/Media";
import { PaymentProgress } from "./PaymentProgress";
import { PaymentMethodPicker } from "./PaymentMethodPicker";
import { PaymentReceipt } from "./PaymentReceipt";
import { PaymentFailure } from "./PaymentFailure";
import { FundSheet } from "./FundSheet";
import { usePaymentFlow } from "@/lib/usePaymentFlow";
import { useAuthIntent } from "@/lib/auth/useAuthIntent";
import { useSession } from "@/lib/store/session";
import { canFeatureProduct } from "@/lib/product-availability";
import { approxLocal } from "@/lib/fx";
import { getAccessToken } from "@/lib/auth/privy-bridge";
import { MOCK_MODE } from "@/lib/config";
import { purchaseReceiptDetail, purchaseReceiptTitle, resolvedFulfillmentKind } from "@/lib/commerce-ui";
import { loadPendingPayment, loadPendingPaymentAction } from "@/lib/payment-recovery";
import type { Product } from "@/lib/types";

/**
 * F2 sibling — same trust anatomy as the tip sheet: 0%-cut line, receipt
 * numerals, method picker, visible progress, no-dead-end failure. A fan should
 * not be able to tell which money surface they're on by how it treats them.
 */
export function PurchaseSheet({
  product,
  open,
  onOpenChange,
  creatorName,
  onFollow,
}: {
  product: Product | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  creatorName?: string;
  /** Post-purchase capture (F3). Omitted when the fan already follows. */
  onFollow?: () => void;
}) {
  const { phase, isBusy, run, retrySettlement, hasPendingSettlement, reset, error } = usePaymentFlow();
  const { user, requireAuth } = useAuthIntent("viewer");
  const [fundOpen, setFundOpen] = useState(false);
  const [receipt, setReceipt] = useState<{ ref: string; outcome: string } | null>(null);
  // Kept only while this sheet is open. Delivery PII is never put in the
  // session store, receipt, toast, or URL.
  const [delivery, setDelivery] = useState({ name: "", address: "", city: "", postalCode: "", country: "", phone: "" });
  const [creatingCheckout, setCreatingCheckout] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  const insufficient = error === "insufficient_balance";
  const soldOut = product ? !canFeatureProduct(product) : true;
  const unavailable = soldOut;
  const seller = creatorName ?? "the creator";

  if (!product) return null;
  const fulfillmentKind = resolvedFulfillmentKind(product);

  async function buy() {
    if (!requireAuth({ role: "viewer", reason: "buy", subject: creatorName })) return;
    if (unavailable) return;
    // Auth may have just completed; read the store rather than the render's
    // stale hook value (especially important in mock/no-Privy mode).
    const activeUser = useSession.getState().user;
    if (!activeUser) {
      setCheckoutError("Your sign-in is still finishing. Please try again.");
      return;
    }
    setCheckoutError(null);
    let checkoutSessionId: string | undefined;
    if (fulfillmentKind === "physical") {
      const pending = loadPendingPayment(activeUser.walletAddress) ?? loadPendingPaymentAction(activeUser.walletAddress);
      if (pending?.moment === "buy" && pending.product?.id === product!.id && pending.checkoutSessionId) {
        checkoutSessionId = pending.checkoutSessionId;
      } else if (!pending) {
        if (!delivery.name.trim() || !delivery.address.trim() || !delivery.city.trim() || !delivery.country.trim() || !delivery.phone.trim()) {
          setCheckoutError("Add your delivery details and a phone number before paying for this physical item.");
          return;
        }
        setCreatingCheckout(true);
        try {
          checkoutSessionId = await createCheckout(product!.id, activeUser.walletAddress, delivery);
        } catch (cause) {
          setCheckoutError(cause instanceof Error ? checkoutErrorMessage(cause.message) : "We couldn't save your delivery details. Try again.");
          return;
        } finally {
          setCreatingCheckout(false);
        }
      }
    }
    const tx = await run({
      moment: "buy",
      amountUsd: product!.price,
      recipient: product!.creatorId,
      product: { id: product!.id, name: product!.name, imageColor: product!.imageColor, fulfillmentKind: product!.fulfillmentKind, productType: product!.productType },
      checkoutSessionId,
    });
    if (tx) {
      setReceipt({ ref: tx.receiptRef ? referenceFrom(tx.receiptRef) : referenceFrom(tx.txHash), outcome: tx.outcome });
      reset();
    }
  }

  async function retryPaidSettlement() {
    const tx = await retrySettlement();
    if (tx) {
      setReceipt({ ref: tx.receiptRef ? referenceFrom(tx.receiptRef) : referenceFrom(tx.txHash), outcome: tx.outcome });
      reset();
    }
  }

  function close(next: boolean) {
    if (!next) {
      reset();
      setReceipt(null);
      setDelivery({ name: "", address: "", city: "", postalCode: "", country: "", phone: "" });
    }
    onOpenChange(next);
  }

  return (
    <>
      <Sheet open={open} onOpenChange={close} title={`Buy ${product.name}`}>
        {phase === "preparing" || phase === "confirming" ? (
          <PaymentProgress phase={phase} amountUsd={product.price} label="order" />
        ) : receipt ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2.5">
              <span className="grid size-[26px] place-items-center rounded-full border border-earn/40 bg-earn/[0.15]">
                <Check className="size-3.5 text-earn" />
              </span>
              <span className="text-[15px] font-semibold text-ink-soft">{receipt.outcome === "settled" ? purchaseReceiptTitle(fulfillmentKind) : "Payment received — we're resolving your order"}</span>
            </div>
            <PaymentReceipt
              lines={[
                { label: "item", value: product.name },
                { label: "paid", value: `$${product.price.toFixed(2)}` },
                { label: "to", value: `${seller} · 100%` },
                { label: "platform", value: "$0.00 · 0%" },
                { label: "ref", value: receipt.ref },
              ]}
            />
            <p className="text-[12px] leading-relaxed text-muted">{receipt.outcome === "settled" ? purchaseReceiptDetail(fulfillmentKind) : "Your USDC transfer is confirmed. Keep this reference—support can trace it, and you should not pay again."}</p>
            {receipt.outcome === "settled" && fulfillmentKind === "digital" && <p className="mt-2 text-[11px] text-faint">Access this purchase anytime from Wallet → Purchases.</p>}
            {onFollow && (
              <div className="flex items-center gap-3 rounded-[14px] border border-white/[0.08] bg-canvas p-3.5">
                <div className="flex-1 text-[13px] text-ink-dim">Never miss a drop</div>
                <Button
                  size="sm"
                  onClick={() => {
                    onFollow();
                    close(false);
                  }}
                >
                  Follow
                </Button>
              </div>
            )}
            <Button variant="ghost" size="sm" className="self-center" onClick={() => close(false)}>
              Done
            </Button>
          </div>
        ) : (
          <>
            <div className="font-display text-[20px] font-semibold tracking-[-0.01em]">Checkout</div>
            <div className="mt-1 text-[12px] text-muted">
              goes directly to {seller} · <span className="receipt">0%</span> platform cut
            </div>

            <div className="mt-3.5 flex items-center gap-3.5">
              <Tile seed={product.imageColor} src={product.imageUrl} size={60} radius={13} />
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-medium text-ink-soft">{product.name}</div>
                <div className="receipt mt-1 text-[19px] text-ink-soft">${product.price.toFixed(2)}</div>
                <div className="receipt mt-0.5 text-[11px] text-faint">{approxLocal(product.price)}</div>
              </div>
            </div>

            {!unavailable && fulfillmentKind === "physical" && (
              <div className="mt-4 rounded-[14px] border border-white/[0.08] bg-canvas p-3">
                <div className="text-[12px] font-semibold text-ink-dim">Delivery details</div>
                <p className="mt-1 text-[10.5px] leading-relaxed text-faint">Used only to arrange this order and sent securely after you continue.</p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <input value={delivery.name} onChange={(e) => setDelivery((current) => ({ ...current, name: e.target.value }))} placeholder="Full name" autoComplete="name" className="h-10 rounded-[10px] border border-white/12 bg-white/[0.05] px-3 text-[12px] text-white placeholder:text-faint focus:border-beam focus:outline-none col-span-2" />
                  <input value={delivery.address} onChange={(e) => setDelivery((current) => ({ ...current, address: e.target.value }))} placeholder="Street address" autoComplete="street-address" className="h-10 rounded-[10px] border border-white/12 bg-white/[0.05] px-3 text-[12px] text-white placeholder:text-faint focus:border-beam focus:outline-none col-span-2" />
                  <input value={delivery.city} onChange={(e) => setDelivery((current) => ({ ...current, city: e.target.value }))} placeholder="City" autoComplete="address-level2" className="h-10 rounded-[10px] border border-white/12 bg-white/[0.05] px-3 text-[12px] text-white placeholder:text-faint focus:border-beam focus:outline-none" />
                  <input value={delivery.postalCode} onChange={(e) => setDelivery((current) => ({ ...current, postalCode: e.target.value }))} placeholder="Postal code (optional)" autoComplete="postal-code" className="h-10 rounded-[10px] border border-white/12 bg-white/[0.05] px-3 text-[12px] text-white placeholder:text-faint focus:border-beam focus:outline-none" />
                  <input value={delivery.country} onChange={(e) => setDelivery((current) => ({ ...current, country: e.target.value }))} placeholder="Country" autoComplete="country-name" className="h-10 rounded-[10px] border border-white/12 bg-white/[0.05] px-3 text-[12px] text-white placeholder:text-faint focus:border-beam focus:outline-none" />
                  <input value={delivery.phone} onChange={(e) => setDelivery((current) => ({ ...current, phone: e.target.value }))} placeholder="Phone for the courier" type="tel" inputMode="tel" autoComplete="tel" className="h-10 rounded-[10px] border border-white/12 bg-white/[0.05] px-3 text-[12px] text-white placeholder:text-faint focus:border-beam focus:outline-none" />
                </div>
              </div>
            )}

            {unavailable ? (
              <>
                <div className="mt-4 rounded-[14px] border border-white/10 bg-white/[0.04] p-3.5 text-[12px] leading-relaxed text-muted">
                  This one's sold out. Follow the channel and you'll hear when it's restocked.
                </div>
                <Button size="lg" className="mt-3.5 w-full" disabled>
                  Sold out
                </Button>
              </>
            ) : (
              <>
                <PaymentMethodPicker className="mt-3.5" balance={user?.balanceUsd ?? 0} />
                {insufficient ? (
                  <Button size="lg" className="mt-3.5 w-full" onClick={() => setFundOpen(true)}>
                    Add money & buy
                  </Button>
                ) : (
                  <Button size="lg" className="mt-3.5 w-full" onClick={buy} disabled={creatingCheckout || isBusy}>
                    {creatingCheckout ? "Saving delivery…" : <>Buy now ·&nbsp;<span className="receipt">${product.price.toFixed(2)} USDC</span></>}
                  </Button>
                )}
                {(error && !insufficient) || checkoutError ? <PaymentFailure className="mt-3" detail={checkoutError ?? error ?? undefined} onRetry={hasPendingSettlement ? retryPaidSettlement : buy} retryDisabled={isBusy} /> : null}
              </>
            )}
          </>
        )}
      </Sheet>
      <FundSheet
        open={fundOpen}
        onOpenChange={setFundOpen}
        needFor={product.price}
        actionLabel="buy"
        onFunded={() => {
          reset();
          void buy();
        }}
      />
    </>
  );
}

function checkoutErrorMessage(code: string): string {
  if (code === "unauthorized") return "Sign in again to save your delivery details.";
  if (code === "bad_checkout" || code === "bad_delivery") return "Check your delivery details and try again.";
  if (code === "bad_product") return "This item is no longer available.";
  if (code === "physical_payments_unavailable") return "Physical checkout isn't open yet. Digital purchases still work.";
  if (code === "sold_out") return "The last one is being held for another buyer. Try again in a few minutes.";
  return "We couldn't save your delivery details. Try again.";
}

function referenceFrom(tx: string): string {
  const tail = tx.replace(/[^0-9a-zA-Z]/g, "").slice(-5).toUpperCase();
  return `#TB-${tail || "00000"}`;
}

async function createCheckout(productId: string, walletAddress: string, delivery: Record<string, string>): Promise<string> {
  const token = await getAccessToken();
  const response = await fetch("/api/checkout", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(MOCK_MODE ? { "x-tvinbio-wallet": walletAddress.toLowerCase() } : {}),
    },
    body: JSON.stringify({ productId, delivery, ...(MOCK_MODE ? { walletAddress } : {}) }),
  });
  const value = await response.json().catch(() => null) as { ok?: boolean; checkoutSessionId?: string; error?: string } | null;
  if (!response.ok || !value?.ok || !value.checkoutSessionId) throw new Error(value?.error ?? "checkout_failed");
  return value.checkoutSessionId;
}
