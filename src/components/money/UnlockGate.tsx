"use client";

import { useMemo, useState } from "react";
import { Lock } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { PaymentProgress, SuccessBurst } from "./PaymentProgress";
import { PaymentMethodPicker } from "./PaymentMethodPicker";
import { PaymentFailure } from "./PaymentFailure";
import { FundSheet } from "./FundSheet";
import { usePaymentFlow } from "@/lib/usePaymentFlow";
import { useAuthIntent } from "@/lib/auth/useAuthIntent";
import { requestBoundedRecurringPermission } from "@/lib/base-spend-permissions-client";
import { createRecurringAgreement, requestChannelTransition } from "@/lib/recurring-access-client";
import { cn } from "@/lib/cn";
import type { ConfiguredAccessChoice } from "@/lib/access-ui";

export function UnlockGate({ open, onOpenChange, creatorName, creatorUsername, recipient, contextLabel,
  choices, recurringSpender, resource, accessPending, onUnlocked }: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  creatorName: string;
  creatorUsername: string;
  recipient: string;
  contextLabel: string;
  choices: ConfiguredAccessChoice[];
  recurringSpender?: string | null;
  resource?: { kind: "stream" | "video"; playbackId: string };
  accessPending?: boolean;
  onUnlocked?: (choice: ConfiguredAccessChoice) => void;
}) {
  // Legacy paid access is presented as a 30-day channel pass: one payment that
  // does not renew automatically.
  const [step, setStep] = useState<"gate" | "checkout">("gate");
  const [selectedKey, setSelectedKey] = useState(choices[0]?.key ?? "");
  const [fundOpen, setFundOpen] = useState(false);
  const [recoveryReceipt, setRecoveryReceipt] = useState<string | null>(null);
  const [recurringError, setRecurringError] = useState<string | null>(null);
  const [recurringBusy, setRecurringBusy] = useState(false);
  const [recurringReady, setRecurringReady] = useState(false);
  const { phase, isBusy, run, reset, error } = usePaymentFlow();
  const { user, requireAuth } = useAuthIntent("viewer");

  const choice = useMemo(() => choices.find((item) => item.key === selectedKey) ?? choices[0], [choices, selectedKey]);
  const insufficient = choice ? (user?.balanceUsd ?? 0) < choice.amountUsd || error === "insufficient_balance" : false;

  async function pay() {
    if (!choice || !requireAuth({ role: "viewer", reason: "unlock", subject: creatorName })) return;
    setRecurringError(null);
    if (choice.billingKind === "recurring") {
      if (!user || !choice.planId || !choice.interval || !recurringSpender) {
        setRecurringError("Recurring access is temporarily unavailable. Choose another option.");
        return;
      }
      setRecurringBusy(true);
      try {
        const transition = await requestChannelTransition({ creatorUsername, planId: choice.planId, revision: choice.offerRevision });
        const permission = await requestBoundedRecurringPermission({
          payerAddress: user.walletAddresses.find((address) => address !== user.walletAddress) ?? user.walletAddress,
          spenderAddress: recurringSpender,
          amountUsdcUnits: BigInt(Math.round(choice.amountUsd * 1_000_000)),
          interval: choice.interval,
          startsAt: transition.startsAt,
        });
        await createRecurringAgreement({ creatorUsername, planId: choice.planId, revision: choice.offerRevision,
          subscriptionId: permission.subscriptionId, payerAddress: permission.payerAddress });
        setRecurringReady(true);
        onUnlocked?.(choice);
      } catch (cause) {
        setRecurringError(recurringMessage(cause));
      } finally { setRecurringBusy(false); }
      return;
    }
    const tx = await run({
      moment: choice.kind === "channel" ? "subscribe" : "unlock",
      amountUsd: choice.amountUsd, recipient, planId: choice.planId, offerRevision: choice.offerRevision,
      resource: choice.kind === "content" ? resource : undefined, recipientName: creatorName,
    });
    if (tx?.outcome === "settled") onUnlocked?.(choice);
    else if (tx) setRecoveryReceipt(tx.receiptRef ?? tx.txHash);
  }

  function close(value: boolean) {
    if (!value) { setStep("gate"); setRecoveryReceipt(null); setRecurringError(null); setRecurringReady(false); reset(); }
    onOpenChange(value);
  }

  return <>
    <Sheet open={open} onOpenChange={close} title="Choose access">
      {accessPending ? (
        <StatusPanel title="Payment confirmed" detail="We’re finishing your access automatically. Do not pay again." onClose={() => close(false)} />
      ) : recurringReady ? (
        <StatusPanel title="Recurring access approved" detail="Your bounded Base Account permission is active. Access starts after the first confirmed payment; you do not need to approve it again." onClose={() => close(false)} />
      ) : phase === "preparing" || phase === "confirming" ? (
        <PaymentProgress phase={phase} amountUsd={choice?.amountUsd ?? 0} label="access" />
      ) : phase === "success" && recoveryReceipt ? (
        <StatusPanel title="Payment received" detail="Access could not be granted automatically. Your receipt is saved for recovery or refund review." receipt={recoveryReceipt} onClose={() => close(false)} />
      ) : phase === "success" ? (
        <div className="pb-2"><SuccessBurst title="Access active" subtitle={`You can now watch ${creatorName}`} tone="green" /><Button size="lg" className="w-full" onClick={() => close(false)}>Watch now</Button></div>
      ) : choices.length === 0 ? (
        <StatusPanel title="No access option available" detail="The creator has not published a purchase option for this content." onClose={() => close(false)} />
      ) : step === "gate" ? <>
        <div className="font-display text-[20px] font-semibold">Choose access</div>
        <div className="mt-1 text-[12px] text-muted">goes directly to {creatorName} · <span className="receipt">0%</span> platform cut</div>
        <div className="mt-0.5 text-[11.5px] text-faint">{contextLabel}</div>
        <div className="mt-4 space-y-2.5">{choices.map((item) => (
          <button key={item.key} onClick={() => setSelectedKey(item.key)} aria-pressed={choice?.key === item.key}
            className={cn("flex w-full items-center justify-between rounded-[18px] p-3.5 text-left transition-colors", choice?.key === item.key ? "border-2 border-beam bg-beam/[0.08]" : "border border-white/12 hover:border-white/25")}
          >
            <span className="min-w-0 pr-3"><span className="block text-[13.5px] font-semibold text-ink-soft">{item.label}</span><span className="mt-0.5 block text-[11.5px] text-muted">{item.renewalLabel}</span></span>
            <span className="receipt shrink-0 text-[19px] text-ink-soft">${item.amountUsd.toFixed(2)}</span>
          </button>
        ))}</div>
        <Button size="lg" className="mt-3.5 w-full" onClick={() => setStep("checkout")}>Continue</Button>
        <div className="mt-3 flex items-center justify-center gap-1.5 text-[11px] text-faint"><Lock className="size-3" /> {choice?.renewalLabel}</div>
      </> : <>
        <div className="font-display text-[20px] font-semibold">{choice?.label}</div>
        <div className="mt-1 text-[12px] text-muted">{choice?.renewalLabel}</div>
        <div className="mt-3.5 flex items-center justify-between border-y border-white/[0.07] py-3.5"><span className="text-[12.5px] text-muted">{choice?.billingKind === "recurring" ? "Per billing period" : "Total"}</span><span className="receipt text-[21px] text-ink-soft">${choice?.amountUsd.toFixed(2)} USDC</span></div>
        {choice?.billingKind === "recurring" ? <p className="mt-3 rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[11.5px] leading-relaxed text-muted">A Base Account permission will ask you to approve the exact amount and billing interval. Tivi cannot charge beyond those terms.</p> : <PaymentMethodPicker className="mt-3.5" balance={user?.balanceUsd ?? 0} />}
        {insufficient && choice?.billingKind !== "recurring" ? <Button size="lg" className="mt-3.5 w-full" onClick={() => setFundOpen(true)}>Add money & continue</Button> : <Button size="lg" className="mt-3.5 w-full" onClick={pay} disabled={isBusy || recurringBusy}>{recurringBusy ? "Opening Base Account…" : choice?.billingKind === "recurring" ? "Approve recurring access" : "Pay & unlock"}</Button>}
        {(error || recurringError) && <PaymentFailure className="mt-3" detail={recurringError ?? error ?? undefined} onRetry={pay} retryDisabled={isBusy || recurringBusy} />}
      </>}
    </Sheet>
    <FundSheet open={fundOpen} onOpenChange={setFundOpen} needFor={choice?.amountUsd ?? 0} actionLabel="continue" onFunded={() => { reset(); void pay(); }} />
  </>;
}

function StatusPanel({ title, detail, receipt, onClose }: { title: string; detail: string; receipt?: string; onClose: () => void }) {
  return <div className="pb-2"><div className="font-display text-[20px] font-semibold">{title}</div><p className="mt-2 text-[13px] text-muted">{detail}</p>{receipt && <div className="receipt mt-3 break-all rounded-xl bg-white/[0.05] p-3 text-[11px] text-faint">{receipt}</div>}<Button size="lg" className="mt-4 w-full" onClick={onClose}>Close</Button></div>;
}

function recurringMessage(cause: unknown) {
  const code = cause instanceof Error ? cause.message : "";
  if (code === "authorization_too_early") return "This recurring plan starts too far in the future to approve yet.";
  if (code === "permission_not_active") return "The Base Account permission was not active. No membership was created.";
  if (code === "unauthorized") return "Sign in again to approve recurring access.";
  return "Recurring access was not approved. No recurring charge was created.";
}
