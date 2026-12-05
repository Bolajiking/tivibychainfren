"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { getPaymentQuote, sendUsdcPayment, settlePayment } from "@/lib/payments";
import { validateCommerceCheckout } from "@/lib/commerce-payment";
import { refreshBalance } from "@/lib/payments/refresh";
import { useSession, type WalletTxKind } from "@/lib/store/session";
import type { MoneyMoment, PaymentPhase } from "@/lib/types";
import {
  classifyCommercePaymentResult,
  completeTerminalPaymentProjection,
  createClientPaymentOperationId,
  clearPendingPayment,
  clearPendingPaymentAction,
  loadPendingPayment,
  loadPendingPaymentAction,
  hasProjectedTransaction,
  savePendingPaymentAction,
  samePendingSettlement,
  settleWithBestEffortRecovery,
  samePendingPaymentAction,
  type PendingPaymentAction,
  type PendingSettlement,
} from "@/lib/payment-recovery";
import type { CommerceSettlementOutcome } from "@/lib/commerce";
import { createPaymentInFlightMutex } from "@/lib/payment-single-flight";

interface RunArgs {
  moment: MoneyMoment;
  amountUsd: number;
  recipient?: string;
  planId?: string;
  offerRevision?: number;
  /** local access keys to mark unlocked after server settlement (unlock/subscribe) */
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
  const [isBusy, setIsBusy] = useState(false);
  const [pendingSettlement, setPendingSettlement] = useState<PendingSettlement | null>(null);
  const inFlight = useRef(createPaymentInFlightMutex());
  const { user, spend, markUnlocked, addTransaction } = useSession();

  useEffect(() => {
    if (user?.walletAddress) setPendingSettlement(loadPendingPayment(user.walletAddress));
  }, [user?.walletAddress]);

  const reset = useCallback(() => {
    setPhase("idle");
    setError(null);
    setErrorCode(null);
  }, []);

  const rejectInvalidSettlement = useCallback((settlement: PendingSettlement) => {
    clearPendingPayment(settlement.txHash);
    clearPendingPaymentAction(settlement.paymentIntentId);
    setPendingSettlement(null);
  }, []);

  const finishLocalPayment = useCallback((args: PendingSettlement, productName?: string, recipientName?: string) => {
    if (!hasProjectedTransaction(args.txHash, useSession.getState().transactions)) {
      spend(args.amountUsd);
      if (args.moment !== "fund") {
        addTransaction({
          kind: args.moment as WalletTxKind,
          label: txLabel(args.moment, productName, recipientName),
          sub: recipientName ?? "TVinBio",
          amountUsd: -args.amountUsd,
          txHash: args.txHash,
        });
      }
    }
    void refreshBalance();
  }, [spend, addTransaction]);

  const grantLocalAccess = useCallback((unlockKeys: string[]) => {
    unlockKeys.forEach(markUnlocked);
  }, [markUnlocked]);

  const projectTerminalPayment = useCallback((
    settlement: PendingSettlement,
    settled: Parameters<typeof completeTerminalPaymentProjection>[0]["result"],
    fallbackUnlockKeys: string[] = [],
    fallbackRecipientName?: string,
  ) => {
    completeTerminalPaymentProjection({
      settlement,
      result: settled,
      unlockKeys: settlement.unlockKeys ?? fallbackUnlockKeys,
      hasProjectedLedger: () => hasProjectedTransaction(
        settlement.txHash, useSession.getState().transactions,
      ),
      projectLedger: () => finishLocalPayment(
        settlement, settlement.product?.name, settlement.recipientName ?? fallbackRecipientName,
      ),
      grantAccess: grantLocalAccess,
      clearSettlement: clearPendingPayment,
      clearAction: clearPendingPaymentAction,
    });
  }, [finishLocalPayment, grantLocalAccess]);

  const run = useCallback(
    async ({ moment, amountUsd, recipient, planId, offerRevision, unlockKeys = [], resource, product, checkoutSessionId, message, sender, recipientName }: RunArgs): Promise<PaymentRunResult | null> => {
      if (!inFlight.current.tryAcquire()) return null;
      setIsBusy(true);
      try {
        setError(null);
        setErrorCode(null);
        const activeUser = useSession.getState().user ?? user;
        if (!activeUser) {
          setError("Please sign in to continue.");
          return null;
        }
        const existing = pendingSettlement ?? loadPendingPayment(activeUser.walletAddress);
        if (existing) {
          setPendingSettlement(existing);
          if (!samePendingSettlement(existing, { moment, amountUsd, recipient, planId, offerRevision, resource, product, checkoutSessionId })) {
            setPhase("error");
            setErrorCode("payment_pending");
            setError(paymentErrorMessage("payment_pending"));
            return null;
          }
          setPhase("confirming");
          try {
            const settled = await settlePayment(existing);
            const classification = classifyCommercePaymentResult(settled);
            if (classification.kind === "retryable") throw new Error(classification.error);
            if (classification.kind === "rejected") {
              rejectInvalidSettlement(existing);
              throw new Error(classification.error);
            }
            projectTerminalPayment(existing, settled, unlockKeys, recipientName);
            setPendingSettlement(null);
            setPhase("success");
            return {
              txHash: existing.txHash,
              receiptRef: settled.receiptRef,
              outcome: classification.kind === "settled" ? "settled" : classification.outcome,
            };
          } catch (cause) {
            const code = cause instanceof Error ? cause.message : "unknown";
            setPhase("error");
            setErrorCode(code);
            setError(paymentErrorMessage(code));
            return null;
          }
        }
        let recoveryPersisted = true;
        let transferSent = false;
        try {
          const existingAction = loadPendingPaymentAction(activeUser.walletAddress);
          let paymentAction: PendingPaymentAction;
          let actionPersisted = existingAction !== null;
          if (existingAction) {
            if (!samePendingPaymentAction(existingAction, { moment, amountUsd, recipient, planId, offerRevision, resource, product, checkoutSessionId })) {
              throw new Error("payment_pending");
            }
            paymentAction = existingAction;
          } else {
            if (!Number.isFinite(amountUsd) || amountUsd <= 0) throw new Error("bad_amount");
            if (moment !== "fund" && activeUser.balanceUsd < amountUsd) throw new Error("insufficient_balance");
            if (moment === "buy" && !product) throw new Error("bad_product");
            const clientOperationId = createClientPaymentOperationId();
            const quote = await getPaymentQuote({
              moment: moment as Exclude<MoneyMoment, "fund">,
              clientOperationId,
              walletAddress: activeUser.walletAddress,
              amountUsd,
              creatorId: recipient,
              planId,
              resource,
              productId: product?.id,
              checkoutSessionId,
              message,
              sender,
            });
            if (!quote.ok) throw new Error(quote.error);
            const paymentRecipient = quote.destination;
            const paymentAmount = quote.amountUsd;
            // Never silently charge a server price that differs from the amount the
            // viewer just approved on the checkout surface.
            if (paymentAmount !== amountUsd) throw new Error("price_or_product_changed");
            if (offerRevision !== undefined && quote.offerRevision !== offerRevision) throw new Error("price_or_product_changed");
            if (moment === "buy") {
              // Only the quote's server-derived fulfilment kind can decide whether
              // payment is allowed. Product fields in the browser are display-only.
              const checkoutError = validateCommerceCheckout(quote, checkoutSessionId);
              if (checkoutError) throw new Error(checkoutError);
            }
            if (activeUser.balanceUsd < paymentAmount) throw new Error("insufficient_balance");
            paymentAction = {
              moment,
              clientOperationId,
              paymentIntentId: quote.paymentIntentId,
              payer: activeUser.walletAddress,
              recipient: paymentRecipient,
              amountUsd: paymentAmount,
              planId,
              offerRevision: quote.offerRevision,
              resource,
              product,
              checkoutSessionId,
              message,
              sender,
              unlockKeys,
              recipientName,
            };
          }
          if (!actionPersisted) {
            actionPersisted = savePendingPaymentAction(paymentAction);
          }
          if (!actionPersisted) throw new Error("payment_identity_unavailable");
          setPhase("preparing");
          const txHash = await sendUsdcPayment({
            payerAddress: paymentAction.payer,
            recipientAddress: paymentAction.recipient,
            amountUsd: paymentAction.amountUsd,
            paymentIntentId: paymentAction.paymentIntentId,
            clientOperationId: paymentAction.clientOperationId,
          });
          transferSent = true;

          setPhase("confirming");
          // Server verifies the transfer on-chain, then writes the DB state that
          // grants access / records the order. Mock mode short-circuits to true.
          const settlement: PendingSettlement = { ...paymentAction, txHash };
          // From this point onward the transfer is real. Preserve it before any
          // fallible settlement request so retries can never send USDC again.
          setPendingSettlement(settlement);
          const confirmation = await settleWithBestEffortRecovery(
            settlement,
            settlePayment,
            (persisted) => { recoveryPersisted = persisted || actionPersisted; },
          );
          const settled = confirmation.settlement;
          const classification = classifyCommercePaymentResult(settled);
          if (classification.kind === "retryable") throw new Error(classification.error);
          if (classification.kind === "rejected") {
            rejectInvalidSettlement(settlement);
            throw new Error(classification.error);
          }
          projectTerminalPayment(settlement, settled, unlockKeys, recipientName);

          setPhase("success");
          setPendingSettlement(null);
          return { txHash, receiptRef: settled.receiptRef, outcome: classification.kind === "settled" ? "settled" : classification.outcome };
        } catch (e) {
          setPhase("error");
          const failureCode = e instanceof Error ? e.message : "unknown";
          if (!transferSent && (failureCode === "intent_superseded" || failureCode === "intent_expired"
            || failureCode === "operation_mismatch")) {
            const safeUnsentAction = loadPendingPaymentAction(activeUser.walletAddress);
            if (safeUnsentAction) clearPendingPaymentAction(safeUnsentAction.paymentIntentId);
          }
          const code = transferSent && !recoveryPersisted
            ? "payment_recovery_unavailable"
            : failureCode;
          setErrorCode(code);
          setError(paymentErrorMessage(code));
          return null;
        }
      } finally {
        inFlight.current.release();
        setIsBusy(false);
      }
    },
    [user, pendingSettlement, projectTerminalPayment, rejectInvalidSettlement],
  );

  const retrySettlement = useCallback(async (): Promise<PaymentRunResult | null> => {
    if (!pendingSettlement) return null;
    if (!inFlight.current.tryAcquire()) return null;
    setIsBusy(true);
    setError(null);
    setErrorCode(null);
    setPhase("confirming");
    const attempt = pendingSettlement;
    try {
      const settled = await settlePayment(attempt);
      const classification = classifyCommercePaymentResult(settled);
      if (classification.kind === "retryable") throw new Error(classification.error);
      if (classification.kind === "rejected") {
        rejectInvalidSettlement(attempt);
        throw new Error(classification.error);
      }
      projectTerminalPayment(attempt, settled);
      setPendingSettlement(null);
      setPhase("success");
      return { txHash: attempt.txHash, receiptRef: settled.receiptRef, outcome: classification.kind === "settled" ? "settled" : classification.outcome };
    } catch (cause) {
      setPhase("error");
      const code = cause instanceof Error ? cause.message : "unknown";
      setErrorCode(code);
      setError(paymentErrorMessage(code));
      return null;
    } finally {
      inFlight.current.release();
      setIsBusy(false);
    }
  }, [pendingSettlement, projectTerminalPayment, rejectInvalidSettlement]);

  return { phase, error, errorCode, isBusy, run, retrySettlement, hasPendingSettlement: pendingSettlement !== null, reset };
}

function paymentErrorMessage(code: string): string {
  switch (code) {
    case "bad_amount":
      return "Enter a valid amount.";
    case "payment_identity_unavailable":
      return "This browser could not safely save the payment operation. No payment was sent. Free storage or use a normal browser window, then retry.";
    case "bad_payer":
      return "Your wallet address looks invalid. Reconnect and try again.";
    case "bad_recipient":
      return "This creator wallet looks invalid. Try again from the channel page.";
    case "wallet_send_unavailable":
      return "Your wallet is still connecting. Reopen the wallet or refresh, then try again.";
    case "wallet_authorization_failed":
      return "Your wallet could not authorize this payment. Sign in again, then retry.";
    case "wallet_policy_rejected":
      return "This payment was blocked by the wallet's transaction policy.";
    case "transfer_timeout":
      return "The payment is still processing. Wait a moment, then try again.";
    case "transfer_rejected":
    case "transfer_unavailable":
      return "The payment could not be submitted. Try again in a moment.";
    case "unauthorized":
      return "Sign in again to confirm this payment.";
    case "payer_not_owned":
      return "This payment must come from your signed-in wallet.";
    case "tx_unverified":
      return "That transaction did not contain the expected payment. Start the purchase again; this transaction will not be retried.";
    case "tx_verification_unavailable":
      return "Your payment is still safe. Chain verification is temporarily unavailable—wait a moment and try again without paying twice.";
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
    case "physical_payments_unavailable":
      return "Physical checkout is temporarily unavailable. Digital purchases still work.";
    case "duplicate_purchase":
      return "You already purchased this item.";
    case "oversold":
      return "This item just sold out.";
    case "sold_out":
      return "The last one is being held for another buyer. Try again in a few minutes.";
    case "checkout_expired":
      return "Your checkout expired. Start again to reserve a new checkout.";
    case "delivery_required":
      return "Add delivery details before completing this purchase.";
    case "price_or_product_changed":
      return "This offer changed. Refresh and try again.";
    case "offer_changed_pending":
      return "This offer changed while a previous payment is still recoverable. Wait for confirmation before paying again.";
    case "plan_selection_required":
      return "Choose the channel pass you want before continuing.";
    case "operation_conflict":
      return "This payment operation belongs to a different checkout. No payment was sent; start again from the item you want.";
    case "intent_superseded":
      return "This unsent payment attempt was safely replaced. No payment was sent; retry to start a fresh checkout.";
    case "duplicate_payment_recovery_required":
      return "Payment received, but access was already active. Keep your receipt while support resolves the duplicate payment.";
    case "payment_recovery_required":
      return "Payment received. The offer changed before confirmation, so your receipt is queued for a refund or manual resolution.";
    case "subscription_required":
      return "Become a member of this channel before buying this drop.";
    case "server_unconfigured":
      return "Payments are not configured for this environment.";
    case "write_failed":
    case "settle_failed":
      return "Payment sent, but access could not be recorded. Try again in a moment.";
    case "payment_pending":
      return "A previous payment is still confirming. We’ll finish it before starting another.";
    case "grant_pending":
      return "Payment confirmed. We’re finishing your access automatically—do not pay again.";
    case "payment_arrived_after_expiry":
      return "Payment arrived after the quote expired. Your receipt is recorded for support; do not pay again.";
    case "payment_recovery_unavailable":
      return "Payment was sent, but this browser could not save recovery details and confirmation also failed. Do not pay again—keep this screen open and contact support.";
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
    case "subscribe": return name ? `Membership with ${name}` : "Membership";
    case "unlock": return "Unlocked content";
    default: return "Payment";
  }
}
