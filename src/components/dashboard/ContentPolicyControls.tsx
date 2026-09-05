"use client";

import type { ContentPolicyChoice } from "@/lib/content-policies";
import type { ContentAccessPolicy } from "@/lib/types";

const OPTIONS: { id: ContentPolicyChoice; label: string; detail: string }[] = [
  { id: "inherited", label: "Channel default", detail: "Snapshot your channel's current access setting" },
  { id: "public", label: "Public", detail: "Anyone can watch" },
  { id: "members_only", label: "Members only", detail: "Active channel access required" },
  { id: "one_time_only", label: "One-time purchase", detail: "This item is sold separately" },
  { id: "members_or_one_time", label: "Members or one-time purchase", detail: "Member benefit or separate purchase" },
];

export function ContentPolicyControls({
  choice,
  onChoice,
  inheritedPolicy,
  amount,
  onAmount,
  livestream = false,
  includesReplay = true,
  onIncludesReplay,
}: {
  choice: ContentPolicyChoice;
  onChoice: (choice: ContentPolicyChoice) => void;
  inheritedPolicy: ContentAccessPolicy;
  amount: string;
  onAmount: (amount: string) => void;
  livestream?: boolean;
  includesReplay?: boolean;
  onIncludesReplay?: (included: boolean) => void;
}) {
  const effective = choice === "inherited" ? inheritedPolicy : choice;
  const sellsAccess = effective === "one_time_only" || effective === "members_or_one_time";
  return (
    <div className="flex flex-col gap-2">
      <div className="grid gap-1.5 sm:grid-cols-2">
        {OPTIONS.map((option, index) => (
          <button
            key={option.id}
            type="button"
            onClick={() => onChoice(option.id)}
            className={`rounded-xl border px-3 py-2.5 text-left transition ${choice === option.id ? "border-beam bg-beam/10" : "border-white/10 bg-white/[0.03] hover:border-white/20"} ${index === 0 ? "sm:col-span-2" : ""}`}
          >
            <span className="block text-[11.5px] font-semibold text-white">{option.label}{option.id === "inherited" ? ` · ${policyLabel(inheritedPolicy)}` : ""}</span>
            <span className="mt-0.5 block text-[9.5px] text-faint">{option.detail}</span>
          </button>
        ))}
      </div>
      {sellsAccess && (
        <label className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3">
          <span className="text-muted">$</span>
          <input aria-label="One-time price in USDC" value={amount} onChange={(event) => onAmount(event.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" className="h-11 flex-1 bg-transparent text-[13px] outline-none" placeholder="0" />
          <span className="text-[10px] text-faint">USDC · once</span>
        </label>
      )}
      {livestream && sellsAccess && (
        <label className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-3">
          <span><span className="block text-[12px] font-semibold">Replay included</span><span className="mt-0.5 block text-[10px] text-faint">Ticket buyers keep access to the event&apos;s current canonical replay</span></span>
          <input type="checkbox" checked={includesReplay} onChange={(event) => onIncludesReplay?.(event.target.checked)} className="size-4 accent-[var(--beam)]" />
        </label>
      )}
    </div>
  );
}

export function contentPolicyRequest(
  choice: ContentPolicyChoice,
  inheritedPolicy: ContentAccessPolicy,
  amount: string,
  includesReplay?: boolean,
) {
  const effective = choice === "inherited" ? inheritedPolicy : choice;
  const request: { policy: ContentPolicyChoice; amountUsdcUnits?: string; includesReplay?: boolean } = { policy: choice };
  if (effective === "one_time_only" || effective === "members_or_one_time") {
    const units = dollarsToUsdcUnits(amount);
    if (!units) return null;
    request.amountUsdcUnits = units;
  }
  if (includesReplay !== undefined) request.includesReplay = includesReplay;
  return request;
}

function dollarsToUsdcUnits(value: string): string | null {
  const match = value.trim().match(/^(\d+)(?:\.(\d{0,6}))?$/);
  if (!match) return null;
  const units = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  return units > 0n ? units.toString() : null;
}

export function usdcUnitsToDollars(value: string | null | undefined): string {
  if (!value || !/^\d+$/.test(value)) return "0";
  const units = BigInt(value);
  const fraction = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${units / 1_000_000n}.${fraction}` : (units / 1_000_000n).toString();
}

function policyLabel(policy: ContentAccessPolicy) {
  return policy === "members_only" ? "Members only" : "Public";
}
