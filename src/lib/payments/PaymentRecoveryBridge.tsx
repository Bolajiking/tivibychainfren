"use client";

import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useSession } from "@/lib/store/session";
import { settlePayment } from "@/lib/payments";
import {
  classifyCommercePaymentResult,
  clearPendingPayment,
  clearPendingPaymentAction,
  completeTerminalPaymentProjection,
  hasProjectedTransaction,
  loadPendingPayment,
  retryPendingSettlement,
} from "@/lib/payment-recovery";
import { refreshBalance } from "@/lib/payments/refresh";

/** Resumes post-transfer settlement after refresh without ever sending USDC again. */
export function PaymentRecoveryBridge() {
  const payer = useSession((state) => state.user?.walletAddress);
  const recovering = useRef(false);

  useEffect(() => {
    if (!payer) return;
    let cancelled = false;
    const recover = async () => {
      if (recovering.current || cancelled) return;
      const pending = loadPendingPayment(payer);
      if (!pending) return;
      recovering.current = true;
      try {
        // Confirmation-only retries cover Privy token readiness and temporary
        // network failures. The helper cannot invoke the transfer primitive.
        const result = await retryPendingSettlement(
          pending,
          settlePayment,
          (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
        );
        const classification = classifyCommercePaymentResult(result);
        if (classification.kind === "retryable" || cancelled) return;
        if (classification.kind === "rejected") {
          clearPendingPayment(pending.txHash);
          clearPendingPaymentAction(pending.paymentIntentId);
          toast.error("The saved transaction was not a valid payment and will not be retried.");
          return;
        }
        completeTerminalPaymentProjection({
          settlement: pending,
          result,
          unlockKeys: pending.unlockKeys ?? [],
          hasProjectedLedger: () => hasProjectedTransaction(
            pending.txHash, useSession.getState().transactions,
          ),
          projectLedger: () => {
            const session = useSession.getState();
            session.spend(pending.amountUsd);
            if (pending.moment !== "fund") {
              session.addTransaction({
                kind: pending.moment,
                label: recoveryTransactionLabel(pending.moment, pending.product?.name, pending.recipientName),
                sub: pending.recipientName ?? "TVinBio",
                amountUsd: -pending.amountUsd,
                txHash: pending.txHash,
              });
            }
          },
          grantAccess: (keys) => keys.forEach((key) => useSession.getState().markUnlocked(key)),
          clearSettlement: clearPendingPayment,
          clearAction: clearPendingPaymentAction,
        });
        await refreshBalance();
        toast.success(classification.kind === "settled" ? "Payment confirmed" : "Payment received. Your receipt is saved.");
      } finally {
        recovering.current = false;
      }
    };
    void recover();
    window.addEventListener("online", recover);
    return () => { cancelled = true; window.removeEventListener("online", recover); };
  }, [payer]);

  return null;
}

function recoveryTransactionLabel(moment: "unlock" | "subscribe" | "tip" | "buy" | "fund", productName?: string, recipientName?: string) {
  switch (moment) {
    case "buy": return productName ?? "Purchase";
    case "tip": return recipientName ? `Tip to ${recipientName}` : "Tip sent";
    case "subscribe": return recipientName ? `Membership with ${recipientName}` : "Membership";
    case "unlock": return "Unlocked content";
    default: return "Payment";
  }
}
