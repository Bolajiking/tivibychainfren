"use client";

import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useSession } from "@/lib/store/session";
import { settlePayment } from "@/lib/payments";
import { classifyCommercePaymentResult, clearPendingPayment, loadPendingPayment, retryPendingSettlement } from "@/lib/payment-recovery";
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
        clearPendingPayment(pending.txHash);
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
