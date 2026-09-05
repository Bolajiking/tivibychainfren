"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { HandCoins, Wallet, ShoppingBag, UserPlus, Loader2, ArrowUpRight, Archive, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { DashboardShell, DashboardEmpty, Panel, StatTile, useCreatorProfile, PageSkeleton } from "@/components/dashboard/DashboardScaffold";
import { getAccessToken } from "@/lib/auth/privy-bridge";
import type { PublicChannelPlan } from "@/lib/channel-plans";
import { useSession } from "@/lib/store/session";
import type { CreatorNotification, CreatorOrder } from "@/lib/types";

function shortenAddress(a?: string) {
  return a && a.length > 10 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a ?? "—";
}

const money = (n: number) => `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

export function MonetizationDashboard() {
  const user = useSession((s) => s.user);
  const { creator, payload, loading } = useCreatorProfile();

  const totals = useMemo(() => {
    const notifications = payload?.notifications ?? [];
    const orders = payload?.orders ?? [];
    const tips = notifications.filter((n) => n.type === "donation").reduce((s, n) => s + (n.amount ?? 0), 0);
    const subs = notifications.filter((n) => n.type === "subscription").reduce((s, n) => s + (n.amount ?? 0), 0);
    const sales = orders.filter((o) => o.status === "completed").reduce((s, o) => s + o.amount, 0);
    return { tips, subs, sales, total: tips + subs + sales };
  }, [payload?.notifications, payload?.orders]);

  const [plans, setPlans] = useState<PublicChannelPlan[]>([]);
  const [planKind, setPlanKind] = useState<"free" | "permanent" | "fixed" | "monthly" | "annual" | null>(null);
  const [planName, setPlanName] = useState("Channel access");
  const [planDescription, setPlanDescription] = useState("");
  const [planPrice, setPlanPrice] = useState("9");
  const [durationDays, setDurationDays] = useState("30");
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [recurringCheckoutAvailable, setRecurringCheckoutAvailable] = useState(false);
  const [plansLoadState, setPlansLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [freeConfirmation, setFreeConfirmation] = useState(false);
  const [saving, setSaving] = useState(false);
  const [payoutRecipient, setPayoutRecipient] = useState(user?.walletAddress ?? "");
  const planLoadRevision = useRef(0);
  const planOwnerKey = creator && user ? `${creator.username}:${user.walletAddress.toLowerCase()}` : "";
  const activePlanOwnerKey = useRef(planOwnerKey);
  activePlanOwnerKey.current = planOwnerKey;

  useEffect(() => {
    if (!creator || !user) return;
    const revision = ++planLoadRevision.current;
    setPlansLoadState("loading");
    setPlans([]);
    setPlanKind(null);
    setEditingPlanId(null);
    setFreeConfirmation(false);
    setSaving(false);
    setPayoutRecipient(user.walletAddress);
    void loadPlans(creator.username, user.walletAddress).then((result) => {
      if (planLoadRevision.current !== revision) return;
      if (!result) { setPlansLoadState("error"); return; }
      setPlans(result.plans);
      setRecurringCheckoutAvailable(result.recurringCheckoutAvailable);
      setPayoutRecipient(result.payoutRecipient);
      setPlanKind(result.plans.some((plan) => plan.status === "active") ? null : "free");
      setPlansLoadState("ready");
    });
    return () => { planLoadRevision.current += 1; };
  }, [creator, user]);

  if (loading) return <DashboardShell title="Monetization" active="money" creator={creator}><PageSkeleton /></DashboardShell>;
  if (!user || !creator) {
    return (
      <DashboardShell title="Monetization" active="money" creator={creator}>
        <DashboardEmpty icon={<HandCoins className="size-5" />} title="Set up your channel first" body="Memberships, tips and sales all settle to your channel — set up your profile to start earning." />
      </DashboardShell>
    );
  }

  async function savePlan() {
    if (!user || !creator || !planKind || plansLoadState !== "ready") return;
    if (planKind === "free" && plans.some((plan) => plan.status === "active") && !freeConfirmation) {
      setFreeConfirmation(true);
      return;
    }
    const mutationRevision = ++planLoadRevision.current;
    const mutationOwnerKey = activePlanOwnerKey.current;
    const username = creator.username;
    const walletAddress = user.walletAddress;
    const isCurrentMutation = () => planLoadRevision.current === mutationRevision && activePlanOwnerKey.current === mutationOwnerKey;
    setSaving(true);
    try {
      if (planKind === "free") {
        await makeChannelFree(username, walletAddress);
      } else {
        const amountUsdcUnits = dollarsToUsdcUnits(planPrice);
        if (!amountUsdcUnits) throw new Error("invalid_price");
        const body = {
          name: planName,
          description: planDescription,
          billingKind: planKind === "monthly" || planKind === "annual" ? "recurring" : "one_time",
          durationKind: planKind === "permanent" ? "permanent" : planKind === "fixed" ? "fixed" : undefined,
          durationDays: planKind === "fixed" ? Number(durationDays) : undefined,
          interval: planKind === "monthly" || planKind === "annual" ? planKind : undefined,
          amountUsdcUnits,
        };
        await writePlan(username, editingPlanId, body, walletAddress);
      }
      if (!isCurrentMutation()) return;
      const result = await loadPlans(username, walletAddress);
      if (!isCurrentMutation()) return;
      if (result) { setPlans(result.plans); setPlansLoadState("ready"); }
      else setPlansLoadState("error");
      setEditingPlanId(null);
      setFreeConfirmation(false);
      if (result) toast.success(planKind === "free" ? "Channel access is now free" : editingPlanId ? "New plan revision published" : "Access plan published");
    } catch (error) {
      if (isCurrentMutation()) toast.error(error instanceof Error && error.message === "invalid_price" ? "Enter a valid USDC price" : "Couldn't save access plans");
    } finally {
      if (isCurrentMutation()) setSaving(false);
    }
  }

  async function archive(planId: string) {
    if (!user || !creator) return;
    const mutationRevision = ++planLoadRevision.current;
    const mutationOwnerKey = activePlanOwnerKey.current;
    const username = creator.username;
    const walletAddress = user.walletAddress;
    const isCurrentMutation = () => planLoadRevision.current === mutationRevision && activePlanOwnerKey.current === mutationOwnerKey;
    setSaving(true);
    try {
      await archivePlan(username, planId, walletAddress);
      if (!isCurrentMutation()) return;
      const result = await loadPlans(username, walletAddress);
      if (!isCurrentMutation()) return;
      if (result) { setPlans(result.plans); setPlansLoadState("ready"); }
      else setPlansLoadState("error");
      if (result) toast.success("Plan archived for new purchases");
    } catch { if (isCurrentMutation()) toast.error("Couldn't archive this plan"); }
    finally { if (isCurrentMutation()) setSaving(false); }
  }

  function revise(plan: PublicChannelPlan) {
    setEditingPlanId(plan.planId);
    setPlanName(plan.name);
    setPlanDescription(plan.description ?? "");
    setPlanPrice(usdcUnitsToDollars(plan.amountUsdcUnits));
    setDurationDays(String(plan.durationDays ?? 30));
    setPlanKind(plan.billingKind === "recurring" ? plan.interval ?? "monthly" : plan.durationKind === "fixed" ? "fixed" : "permanent");
    setFreeConfirmation(false);
  }

  async function savePayoutRecipient() {
    if (!user || !creator || plansLoadState !== "ready") return;
    const mutationRevision = ++planLoadRevision.current;
    const mutationOwnerKey = activePlanOwnerKey.current;
    const username = creator.username;
    const walletAddress = user.walletAddress;
    const nextPayoutRecipient = payoutRecipient;
    const isCurrentMutation = () => planLoadRevision.current === mutationRevision && activePlanOwnerKey.current === mutationOwnerKey;
    setSaving(true);
    try {
      await updatePayoutRecipient(username, nextPayoutRecipient, walletAddress);
      if (!isCurrentMutation()) return;
      const result = await loadPlans(username, walletAddress);
      if (!isCurrentMutation()) return;
      if (!result) throw new Error("payout_reload_failed");
      setPlans(result.plans);
      setPayoutRecipient(result.payoutRecipient);
      toast.success(result.plans.some((plan) => plan.revision > 1) ? "Payout wallet updated with new plan revisions" : "Payout wallet updated");
    } catch { if (isCurrentMutation()) toast.error("Couldn't update payout wallet"); }
    finally { if (isCurrentMutation()) setSaving(false); }
  }

  const ledger = buildLedger(payload?.notifications ?? [], payload?.orders ?? []);

  return (
    <DashboardShell title="Monetization" active="money" creator={creator}>
      <div className="mb-5">
        <h1 className="font-display text-[22px] font-semibold tracking-[-0.02em]">Monetization</h1>
        <p className="mt-1 text-[12.5px] text-muted">Your earnings, pricing and payouts — paid in USDC on Base.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="Total earned" value={money(totals.total)} />
        <StatTile label="Memberships" value={money(totals.subs)} />
        <StatTile label="Tips" value={money(totals.tips)} />
        <StatTile label="Store sales" value={money(totals.sales)} />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.3fr]">
        <div className="flex flex-col gap-4">
          <Panel title="Channel access plans">
            <p className="text-[11.5px] text-muted">You decide whether the channel is free, one-time access, or a membership.</p>
            {plansLoadState === "loading" && <div className="mt-3 rounded-xl bg-white/[0.04] p-3 text-[11px] text-muted">Loading your current access setup…</div>}
            {plansLoadState === "error" && <div className="mt-3 rounded-xl border border-red-400/20 bg-red-400/8 p-3 text-[11px] text-red-200">Your current access setup could not be loaded. No changes are available until it reconnects.</div>}
            {plansLoadState === "ready" && <div className="mt-3 rounded-xl bg-white/[0.04] p-3 text-[11px] text-muted">{plans.some((plan) => plan.status === "active") ? `${plans.filter((plan) => plan.status === "active").length} paid plan${plans.filter((plan) => plan.status === "active").length === 1 ? "" : "s"} currently active` : "This channel is currently free"}</div>}
            <div className="mt-3 grid gap-2">
              {([
                ["free", "Keep channel free"],
                ["permanent", "One-time permanent"],
                ["fixed", "One-time fixed duration"],
                ["monthly", "Monthly"],
                ["annual", "Annual"],
              ] as const).map(([value, label]) => {
                const unavailable = (value === "monthly" || value === "annual") && !recurringCheckoutAvailable;
                return (
                  <button key={value} type="button" disabled={unavailable || plansLoadState !== "ready"} onClick={() => { setPlanKind(value); setEditingPlanId(null); setFreeConfirmation(false); }}
                    className={`rounded-xl border px-3 py-2.5 text-left text-[12px] ${planKind === value ? "border-beam bg-beam/10 text-white" : "border-white/10 text-muted"} disabled:cursor-not-allowed disabled:opacity-45`}>
                    <span className="font-semibold">{label}</span>
                    {unavailable && <span className="ml-2 text-[10px] text-faint">Automatic renewal isn&apos;t available yet</span>}
                  </button>
                );
              })}
            </div>
            {planKind && planKind !== "free" && (
              <div className="mt-3 grid gap-2">
                <input aria-label="Plan name" value={planName} onChange={(event) => setPlanName(event.target.value)} placeholder="Plan name" className="h-11 rounded-xl border border-white/10 bg-white/[0.04] px-3 text-[12px] outline-none focus:border-beam" />
                <textarea aria-label="Plan description" value={planDescription} onChange={(event) => setPlanDescription(event.target.value)} placeholder="What members receive" className="min-h-20 rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[12px] outline-none focus:border-beam" />
                <div className="flex items-center rounded-xl border border-white/10 bg-white/[0.04] px-3"><span className="text-muted">$</span><input aria-label="Price in USDC" value={planPrice} onChange={(event) => setPlanPrice(event.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" className="h-11 flex-1 bg-transparent px-2 text-[13px] outline-none" /><span className="text-[10px] text-faint">USDC</span></div>
                {planKind === "fixed" && <input aria-label="Access duration in days" value={durationDays} onChange={(event) => setDurationDays(event.target.value.replace(/\D/g, ""))} inputMode="numeric" placeholder="Days" className="h-11 rounded-xl border border-white/10 bg-white/[0.04] px-3 text-[12px] outline-none focus:border-beam" />}
              </div>
            )}
            {freeConfirmation && <div className="mt-3 rounded-xl border border-amber-300/20 bg-amber-300/8 p-3 text-[11px] text-amber-100">This stops every active channel plan from accepting new purchases. Existing paid access remains intact.</div>}
            <Button onClick={savePlan} disabled={saving || plansLoadState !== "ready" || !planKind || (planKind === "free" && !plans.some((plan) => plan.status === "active"))} className="mt-3 w-full">
              {saving ? <Loader2 className="size-[18px] animate-spin" /> : editingPlanId ? "Publish new revision" : planKind === "free" ? freeConfirmation ? "Confirm free access" : "Review switch to free" : "Publish plan"}
            </Button>
            {plansLoadState === "ready" && plans.length > 0 && <div className="mt-4 border-t border-white/8 pt-3"><div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-faint">Plan history</div>{plans.map((plan) => <div key={`${plan.planId}:${plan.revision}`} className="mb-2 flex items-center gap-2 rounded-xl bg-white/[0.035] p-2.5"><div className="min-w-0 flex-1"><div className="truncate text-[11.5px] font-semibold">{plan.name} · v{plan.revision}</div><div className="text-[10px] text-faint">{plan.status} · ${usdcUnitsToDollars(plan.amountUsdcUnits)} USDC</div></div>{plan.status === "active" && <><button disabled={saving || plansLoadState !== "ready"} aria-label={`Revise ${plan.name}`} onClick={() => revise(plan)} className="rounded-lg p-2 text-muted hover:bg-white/8 hover:text-white disabled:opacity-40"><RotateCcw className="size-3.5" /></button><button disabled={saving || plansLoadState !== "ready"} aria-label={`Archive ${plan.name}`} onClick={() => archive(plan.planId)} className="rounded-lg p-2 text-muted hover:bg-white/8 hover:text-white disabled:opacity-40"><Archive className="size-3.5" /></button></>}</div>)}</div>}
          </Panel>

          {/* payout */}
          <Panel title="Payout destination">
            <div className="flex items-center gap-3 rounded-[12px] border border-white/10 bg-white/[0.03] px-3.5 py-3">
              <span className="flex size-9 items-center justify-center rounded-full bg-beam/[0.16] text-beam-soft"><Wallet className="size-[18px]" /></span>
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold">USDC · Base</div>
                <div className="truncate font-mono text-[11px] text-faint">{shortenAddress(payoutRecipient)}</div>
              </div>
            </div>
            {user.walletAddresses.length > 1 && <select aria-label="Payout wallet" value={payoutRecipient} onChange={(event) => setPayoutRecipient(event.target.value)} disabled={saving || plansLoadState !== "ready"} className="mt-2.5 h-10 w-full rounded-xl border border-white/10 bg-surface-2 px-3 font-mono text-[11px]"><option value={user.walletAddress}>{shortenAddress(user.walletAddress)} · channel wallet</option>{user.walletAddresses.filter((address) => address.toLowerCase() !== user.walletAddress.toLowerCase()).map((address) => <option key={address} value={address.toLowerCase()}>{shortenAddress(address)}</option>)}</select>}
            {user.walletAddresses.length > 1 && <Button onClick={savePayoutRecipient} disabled={saving || plansLoadState !== "ready"} className="mt-2.5 w-full">Save payout wallet</Button>}
            <p className="mt-2.5 text-[10.5px] leading-relaxed text-faint">Earnings settle straight to this verified wallet. Changing it publishes new revisions for future purchases; existing member terms keep their accepted destination.</p>
          </Panel>
        </div>

        {/* transactions */}
        <Panel title="Recent transactions">
          {ledger.length ? (
            <div className="flex flex-col">
              {ledger.map((row) => (
                <div key={row.id} className="flex items-center gap-3 border-b border-white/[0.05] py-2.5 last:border-0">
                  <span className={`flex size-7 items-center justify-center rounded-full ${row.tone}`}>{row.icon}</span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-medium text-ink-soft">{row.label}</div>
                    <div className="mt-0.5 text-[10px] text-faint">{row.sub}</div>
                  </div>
                  <div className="font-display text-[13px] font-semibold text-earn">+{money(row.amount)}</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-1.5 py-10 text-center">
              <ArrowUpRight className="size-6 text-ghost" />
              <div className="text-[12.5px] font-semibold text-ink-dim">No earnings yet</div>
              <div className="text-[10.5px] text-faint">Memberships, tips and orders will show up here.</div>
            </div>
          )}
        </Panel>
      </div>
    </DashboardShell>
  );
}

type LedgerRow = { id: string; label: string; sub: string; amount: number; icon: React.ReactNode; tone: string };

function buildLedger(notifications: CreatorNotification[], orders: CreatorOrder[]): LedgerRow[] {
  const fromNotifs: LedgerRow[] = notifications
    .filter((n) => typeof n.amount === "number" && n.amount! > 0)
    .map((n) => ({
      id: n.id,
      label: n.title || labelForType(n.type),
      sub: new Date(n.createdAt).toLocaleDateString(),
      amount: n.amount ?? 0,
      icon: n.type === "donation" ? <HandCoins className="size-3.5" /> : n.type === "subscription" ? <UserPlus className="size-3.5" /> : <ShoppingBag className="size-3.5" />,
      tone: n.type === "donation" ? "bg-beam/[0.16] text-beam-soft" : n.type === "subscription" ? "bg-earn/[0.16] text-earn" : "bg-white/[0.08] text-muted",
    }));
  const fromOrders: LedgerRow[] = orders
    .filter((o) => o.status === "completed")
    .map((o) => ({
      id: o.id,
      label: o.productSnapshot.name,
      sub: new Date(o.createdAt).toLocaleDateString(),
      amount: o.amount,
      icon: <ShoppingBag className="size-3.5" />,
      tone: "bg-white/[0.08] text-muted",
    }));
  return [...fromNotifs, ...fromOrders]
    .sort((a, b) => (a.sub < b.sub ? 1 : -1))
    .slice(0, 12);
}

function labelForType(t: string) {
  if (t === "donation") return "Tip received";
  if (t === "subscription") return "New member";
  if (t === "order") return "Store sale";
  return "Payment";
}

function dollarsToUsdcUnits(value: string): string | null {
  const match = value.trim().match(/^(\d+)(?:\.(\d{0,6}))?$/);
  if (!match) return null;
  const units = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  return units > 0n ? units.toString() : null;
}

function usdcUnitsToDollars(value: string): string {
  const units = BigInt(value);
  const whole = units / 1_000_000n;
  const fraction = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

async function planHeaders(walletAddress: string, json = false) {
  const headers = new Headers();
  const token = await getAccessToken();
  if (token) headers.set("authorization", `Bearer ${token}`);
  headers.set("x-tvinbio-wallet", walletAddress.toLowerCase());
  if (json) headers.set("content-type", "application/json");
  return headers;
}

async function loadPlans(username: string, walletAddress: string): Promise<{ plans: PublicChannelPlan[]; recurringCheckoutAvailable: boolean; payoutRecipient: string } | null> {
  const response = await fetch(`/api/channels/${encodeURIComponent(username)}/plans?includeHistory=true`, {
    headers: await planHeaders(walletAddress), cache: "no-store",
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true || !Array.isArray(data.plans)) return null;
  return { plans: data.plans, recurringCheckoutAvailable: data.recurringCheckoutAvailable === true, payoutRecipient: String(data.payoutRecipient ?? walletAddress).toLowerCase() };
}

async function writePlan(username: string, planId: string | null, body: object, walletAddress: string) {
  const suffix = planId ? `/${encodeURIComponent(planId)}` : "";
  const response = await fetch(`/api/channels/${encodeURIComponent(username)}/plans${suffix}`, {
    method: planId ? "PATCH" : "POST",
    headers: await planHeaders(walletAddress, true),
    body: JSON.stringify({ ...body, walletAddress }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? "plan_write_failed");
}

async function archivePlan(username: string, planId: string, walletAddress: string) {
  const response = await fetch(`/api/channels/${encodeURIComponent(username)}/plans/${encodeURIComponent(planId)}`, {
    method: "PATCH",
    headers: await planHeaders(walletAddress, true),
    body: JSON.stringify({ action: "archive", walletAddress }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? "plan_archive_failed");
}

async function makeChannelFree(username: string, walletAddress: string) {
  const response = await fetch(`/api/channels/${encodeURIComponent(username)}/plans`, {
    method: "DELETE",
    headers: await planHeaders(walletAddress),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? "plan_archive_failed");
}

async function updatePayoutRecipient(username: string, payoutRecipient: string, walletAddress: string) {
  const response = await fetch(`/api/channels/${encodeURIComponent(username)}/plans`, {
    method: "PUT",
    headers: await planHeaders(walletAddress, true),
    body: JSON.stringify({ payoutRecipient, walletAddress }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? "payout_update_failed");
}
