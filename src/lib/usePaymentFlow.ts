"use client";

import { useState, useCallback } from "react";
import { getCommerceQuote, sendUsdcPayment, settlePayment } from "@/lib/payments";
import { validateCommerceCheckout } from "@/lib/commerce-payment";
import { refreshBalance } from "@/lib/payments/refresh";
import { useSession, type WalletTxKind } from "@/lib/store/session";
import type { MoneyMoment, PaymentPhase } from "@/lib/types";
import { classifyCommercePaymentResult, type PendingSettlement } from "@/lib/payment-recovery";
import type { CommerceSettlementOutcome } from "@/lib/commerce";

interface RunArgs {
  moment: MoneyMoment;
  amountUsd: number;
  recipient?: string;
  /** local access keys to mark unlocked optimistically (unlock/subscribe) */
  unlockKeys?: string[];
  /** gated resource being unlocked/tipped (drives server-side DB writes) */
  resource?: { kind: "stream" | "video"; playbackId: string; viewMode?: string };
  /** product being bought */
  product?: { id: string; name: string; imageColor?: string; fulfillmentKind?: string; productType?: string };
  /** server-issued checkout session; only used for physical settlement */
  checkoutSessionId?: string;
  /** optional tip message + display handle */
  message?: string;
  sender?: string;
  /** display name of who's being paid (creator), for the wallet ledger */
  recipientName?: string;
}

export type PaymentRunResult = {
  txHash: string;
  receiptRef?: string;
  outcome: "settled" | Exclude<CommerceSettlementOutcome, "settled">;
};

/** Shared payment flow: send the transfer, settle it server-side, then update local state. */
export function usePaymentFlow() {
  const [phase, setPhase] = useState<PaymentPhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [pendingSettlement, setPendingSettlement] = useState<PendingSettlement | null>(null);
  const { user, spend, markUnlocked, addTransaction } = useSession();

  const reset = useCallback(() => {
    setPhase("idle");
    setError(null);
    setErrorCode(null);
    setPendingSettlement(null);
  }, []);

  const finishLocalPayment = useCallback((args: PendingSettlement, unlockKeys: string[], productName?: string, recipientName?: string) => {
    spend(args.amountUsd);
    unlockKeys.forEach(markUnlocked);
    if (args.moment !== "fund") {
      addTransaction({
        kind: args.moment as WalletTxKind,
        label: txLabel(args.moment, productName, recipientName),
        sub: recipientName ?? "TVinBio",
        amountUsd: -args.amountUsd,
        txHash: args.txHash,
      });
    }
    void refreshBalance();
  }, [spend, markUnlocked, addTransaction]);

  const run = useCallback(
    async ({ moment, amountUsd, recipient, unlockKeys = [], resource, product, checkoutSessionId, message, sender, recipientName }: RunArgs): Promise<PaymentRunResult | null> => {
      setError(null);
      setErrorCode(null);
      const activeUser = useSession.getState().user ?? user;
      if (!activeUser) {
        setError("Please sign in to continue.");
        return null;
      }
      if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
        setError("Enter a valid amount.");
        return null;
      }
      if (moment !== "fund" && activeUser.balanceUsd < amountUsd) {
        setError("insufficient_balance");
        return null;
      }

      try {
        let paymentRecipient = recipient;
        let paymentAmount = amountUsd;
        if (moment === "buy") {
          if (!product) throw new Error("bad_product");
          const quote = await getCommerceQuote(product.id, activeUser.walletAddress, checkoutSessionId);
          if (!quote.ok) throw new Error(quote.error);
          // Only the quote's server-derived fulfilment kind can decide whether
          // payment is allowed. Product fields in the browser are display-only.
          const checkoutError = validateCommerceCheckout(quote, checkoutSessionId);
          if (checkoutError) throw new Error(checkoutError);
          if (activeUser.balanceUsd < quote.amountUsd) throw new Error("insufficient_balance");
          paymentRecipient = quote.destination;
          paymentAmount = quote.amountUsd;
        }
        if (!paymentRecipient) throw new Error("bad_recipient");
        setPhase("preparing");
        const txHash = await sendUsdcPayment({
          payerAddress: activeUser.walletAddress,
          recipientAddress: paymentRecipient,
          amountUsd: paymentAmount,
        });

        setPhase("confirming");
        // Server verifies the transfer on-chain, then writes the DB state that
        // grants access / records the order. Mock mode short-circuits to true.
        const settlement: PendingSettlement = {
          moment, txHash, payer: activeUser.walletAddress, recipient: paymentRecipient, amountUsd: paymentAmount,
          resource, product, checkoutSessionId, message, sender,
        };
        // From this point onward the transfer is real. Preserve it before any
        // fallible settlement request so retries can never send USDC again.
        setPendingSettlement(settlement);
        finishLocalPayment(settlement, unlockKeys, product?.name, recipientName);
        const settled = await settlePayment(settlement);
        const classification = classifyCommercePaymentResult(settled);
        if (classification.kind === "retryable") throw new Error(classification.error);

        setPhase("success");
        setPendingSettlement(null);
        return { txHash, receiptRef: settled.receiptRef, outcome: classification.kind === "settled" ? "settled" : classification.outcome };
      } catch (e) {
        setPhase("error");
        const code = e instanceof Error ? e.message : "unknown";
        setErrorCode(code);
        setError(paymentErrorMessage(code));
        return null;
      }
    },
    [user, finishLocalPayment],
  );

  const retrySettlement = useCallback(async (checkoutSessionId?: string): Promise<PaymentRunResult | null> => {
    if (!pendingSettlement) return null;
    setError(null);
    setErrorCode(null);
    setPhase("confirming");
    const attempt = { ...pendingSettlement, ...(checkoutSessionId ? { checkoutSessionId } : {}) };
    try {
      const settled = await settlePayment(attempt);
      const classification = classifyCommercePaymentResult(settled);
      if (classification.kind === "retryable") throw new Error(classification.error);
      setPendingSettlement(null);
      setPhase("success");
      return { txHash: attempt.txHash, receiptRef: settled.receiptRef, outcome: classification.kind === "settled" ? "settled" : classification.outcome };
    } catch (cause) {
      setPhase("error");
      const code = cause instanceof Error ? cause.message : "unknown";
      setErrorCode(code);
      setError(paymentErrorMessage(code));
      return null;
    }
  }, [pendingSettlement]);

  return { phase, error, errorCode, run, retrySettlement, hasPendingSettlement: pendingSettlement !== null, reset };
}

function paymentErrorMessage(code: string): string {
  switch (code) {
    case "bad_amount":
      return "Enter a valid amount.";
    case "bad_payer":
      return "Your wallet address looks invalid. Reconnect and try again.";
    case "bad_recipient":
      return "This creator wallet looks invalid. Try again from the channel page.";
    case "wallet_send_unavailable":
      return "Your wallet is still connecting. Reopen the wallet or refresh, then try again.";
    case "unauthorized":
      return "Sign in again to confirm this payment.";
    case "payer_not_owned":
      return "This payment must come from your signed-in wallet.";
    case "tx_unverified":
      return "We couldn't verify the transfer yet. Wait a moment and try again.";
    case "tx_already_settled":
      return "That payment was already confirmed.";
    case "bad_resource":
      return "This content is missing payment details. Refresh and try again.";
    case "bad_product":
      return "This product is missing checkout details. Refresh and try again.";
    case "checkout_required":
      return "Add delivery details before paying for this physical item.";
    case "product_unavailable":
      return "This item is no longer available.";
    case "duplicate_purchase":
      return "You already purchased this item.";
    case "oversold":
      return "This item just sold out.";
    case "checkout_expired":
      return "Your checkout expired. Start again to reserve a new checkout.";
    case "delivery_required":
      return "Add delivery details before completing this purchase.";
    case "price_or_product_changed":
      return "This offer changed. Refresh and try again.";
    case "subscription_required":
      return "Subscribe to this channel before buying this drop.";
    case "server_unconfigured":
      return "Payments are not configured for this environment.";
    case "write_failed":
    case "settle_failed":
      return "Payment sent, but access could not be recorded. Try again in a moment.";
    case "settle_unreachable":
      return "Payment confirmation is unreachable. Check your connection and try again.";
    default:
      return code || "Something went wrong. Try again.";
  }
}

function txLabel(moment: MoneyMoment, productName?: string, name?: string): string {
  switch (moment) {
    case "buy": return productName ?? "Purchase";
    case "tip": return name ? `Tip to ${name}` : "Tip sent";
    case "subscribe": return name ? `Subscribed to ${name}` : "Subscription";
    case "unlock": return "Unlocked content";
    default: return "Payment";
  }
}
