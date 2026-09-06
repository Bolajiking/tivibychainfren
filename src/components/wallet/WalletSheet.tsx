"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { toast } from "sonner";
import { isAddress } from "viem";
import {
  ChevronLeft, X, Copy, Check, RefreshCw, Loader2, ArrowDownLeft, ArrowUpRight,
  HandCoins, Lock, UserPlus, ShoppingBag, Wallet,
} from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import { VisuallyHidden } from "@radix-ui/react-visually-hidden";
import { useSession, type WalletTx } from "@/lib/store/session";
import { PersonaSwitch } from "@/components/nav/PersonaSwitch";
import { fundWallet, withdrawToAddress, cashOut } from "@/lib/payments/wallet-actions";
import { refreshBalance } from "@/lib/payments/refresh";
import { paymentCapabilities } from "@/lib/payments/capabilities";
import { getUsdcBalance } from "@/lib/payments/balance";
import { getAccessToken } from "@/lib/auth/privy-bridge";
import { groupPurchases, type PurchaseItem } from "@/lib/access-ui";

const PRESETS = [10, 20, 50];
const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

export function WalletSheet() {
  const user = useSession((s) => s.user);
  const wallet = useSession((s) => s.wallet);
  const transactions = useSession((s) => s.transactions);
  const closeWallet = useSession((s) => s.closeWallet);
  const setWalletView = useSession((s) => s.setWalletView);

  const [addAmount, setAddAmount] = useState(20);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [cashAmount, setCashAmount] = useState("");
  const [destination, setDestination] = useState("");
  const [baseAccountBalance, setBaseAccountBalance] = useState<number | null>(null);
  const [showPurchases, setShowPurchases] = useState(false);
  const [purchases, setPurchases] = useState<PurchaseItem[]>([]);
  const [purchasesState, setPurchasesState] = useState<"idle" | "loading" | "ready" | "error">("idle");

  const open = wallet !== "idle";
  const walletAddress = user?.walletAddress;
  const baseAccountAddress = user?.walletAddresses.find((address) => address.toLowerCase() !== walletAddress?.toLowerCase()) ?? null;

  // Close the sheet after in-sheet navigation, such as switching personas.
  const pathname = usePathname();
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (pathname !== lastPath.current) {
      lastPath.current = pathname;
      closeWallet();
    }
  }, [pathname, closeWallet]);

  // Pull the live on-chain balance whenever the wallet opens (no-op in mock).
  useEffect(() => {
    if (open && walletAddress) {
      void refreshBalance();
      if (baseAccountAddress) void getUsdcBalance(baseAccountAddress).then(setBaseAccountBalance).catch(() => undefined);
    }
  }, [open, walletAddress, baseAccountAddress]);

  // Keep the balance fresh when the user returns to the tab (e.g. after an
  // onramp/offramp handoff completes in another window).
  useEffect(() => {
    if (!walletAddress) return;
    const onFocus = () => void refreshBalance();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [walletAddress]);

  const caps = paymentCapabilities();

  const balance = user?.balanceUsd ?? 0;
  const withdrawAmount = Number(cashAmount || balance);
  const canAddMoney = caps.onramp !== "none";
  const canWithdraw =
    balance > 0 &&
    Number.isFinite(withdrawAmount) &&
    withdrawAmount > 0 &&
    withdrawAmount <= balance + 1e-9 &&
    (caps.offramp === "fiat" || isAddress(destination.trim()));
  const [whole, cents] = balance.toFixed(2).split(".");

  const { inflow, outflow } = useMemo(() => {
    const since = Date.now() - THIRTY_DAYS;
    let i = 0;
    let o = 0;
    for (const t of transactions) {
      if (new Date(t.createdAt).getTime() < since) continue;
      if (t.amountUsd > 0) i += t.amountUsd;
      else o += Math.abs(t.amountUsd);
    }
    return { inflow: i, outflow: o };
  }, [transactions]);

  async function onRefresh() {
    setRefreshing(true);
    await Promise.all([refreshBalance(), baseAccountAddress ? getUsdcBalance(baseAccountAddress).then(setBaseAccountBalance).catch(() => undefined) : Promise.resolve()]);
    setTimeout(() => setRefreshing(false), 500);
  }

  async function togglePurchases() {
    const next = !showPurchases;
    setShowPurchases(next);
    if (!next || purchasesState === "ready") return;
    setPurchasesState("loading");
    const token = await getAccessToken();
    if (!token) { setPurchasesState("error"); return; }
    try {
      const response = await fetch("/api/purchases", { cache: "no-store", headers: { authorization: `Bearer ${token}` } });
      const result = await response.json() as { ok?: boolean; items?: PurchaseItem[] };
      if (!response.ok || !result.ok || !Array.isArray(result.items)) throw new Error("purchases_unavailable");
      setPurchases(result.items);
      setPurchasesState("ready");
    } catch { setPurchasesState("error"); }
  }

  async function accessDigital(orderId: string) {
    const token = await getAccessToken();
    if (!token) return toast.error("Sign in again to access this purchase");
    const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/digital`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
    const result = await response.json().catch(() => null) as { ok?: boolean; url?: string } | null;
    if (!response.ok || !result?.url) return toast.error("This digital file is currently unavailable");
    window.location.assign(result.url);
  }

  async function copyAddress() {
    if (!user) return;
    try {
      await navigator.clipboard.writeText(user.walletAddress);
      setCopied(true);
      toast.success("Address copied");
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error("Couldn't copy");
    }
  }

  async function onAdd() {
    if (busy) return;
    setBusy(true);
    const res = await fundWallet(addAmount);
    setBusy(false);
    if (res.ok) {
      toast.success(`Added $${formatAmt(res.amountUsd)}`);
      setWalletView("home");
    } else if (res.cancelled) {
      toast("Funding cancelled");
    } else {
      toast.error(res.error ?? "Couldn't add money");
    }
  }

  async function onWithdraw() {
    if (busy) return;
    const amt = withdrawAmount;
    setBusy(true);
    // Fiat offramp when a provider is plugged in (bank), else self-custody withdraw.
    const res = caps.offramp === "fiat" ? await cashOut(amt) : await withdrawToAddress(amt, destination.trim());
    setBusy(false);
    if (res.ok) {
      toast.success(caps.offramp === "fiat" ? `Cashed out $${formatAmt(amt)}` : `Withdrew $${formatAmt(amt)}`);
      setCashAmount("");
      setDestination("");
      setWalletView("home");
    } else if (!res.cancelled) {
      toast.error(res.error ?? "Couldn't cash out");
    }
  }

  const title = wallet === "add" ? "Add money" : wallet === "cashout" ? "Cash out" : "Wallet";

  return (
    <Dialog.Root open={open} onOpenChange={(v) => !v && closeWallet()}>
      <Dialog.Portal>
        {/* Semi-transparent dim — the page stays visible behind the wallet. */}
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/45 data-[state=open]:animate-[tvFadeIn_.22s_ease] data-[state=closed]:animate-[tvFadeOut_.2s_ease]" />
        <Dialog.Content className="fixed inset-x-0 bottom-0 z-50 mx-auto max-w-[480px] rounded-t-[24px] border border-white/12 bg-elevated p-4 pb-[max(20px,env(safe-area-inset-bottom))] text-white will-change-transform focus:outline-none data-[state=open]:animate-[tvSheet_.34s_cubic-bezier(.22,1,.36,1)] data-[state=closed]:animate-[tvSheetOut_.24s_cubic-bezier(.4,0,1,1)] md:inset-y-0 md:left-auto md:right-0 md:bottom-0 md:mx-0 md:flex md:h-full md:w-[404px] md:max-w-none md:flex-col md:rounded-none md:border-y-0 md:border-r-0 md:border-l md:border-white/12 md:bg-[#0c0c0f]/70 md:p-6 md:backdrop-blur-[30px] md:backdrop-saturate-150 md:data-[state=open]:animate-[tvSlideInRight_.32s_cubic-bezier(.22,1,.36,1)] md:data-[state=closed]:animate-[tvSlideOutRight_.26s_cubic-bezier(.4,0,1,1)]">
          <Dialog.Title asChild><VisuallyHidden>{title}</VisuallyHidden></Dialog.Title>

          <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-white/25 md:hidden" />
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              {wallet !== "home" && (
                <button onClick={() => setWalletView("home")} aria-label="Back" className="flex size-7 items-center justify-center rounded-full bg-white/[0.06] text-muted hover:text-white">
                  <ChevronLeft className="size-4" />
                </button>
              )}
              <span className="font-display text-[18px] font-semibold">{title === "Wallet" ? "Balance" : title}</span>
            </div>
            <button onClick={closeWallet} aria-label="Close" className="flex size-[30px] items-center justify-center rounded-full border border-white/12 bg-white/[0.06] text-muted hover:text-white">
              <X className="size-[14px]" />
            </button>
          </div>

          {!user ? (
            <div className="py-8 text-center text-[13px] text-muted">Sign in to open your balance.</div>
          ) : wallet === "add" ? (
            <div>
              <p className="text-[12.5px] text-muted">Top up with Apple Pay, card or a transfer. Funds land as USDC on Base.</p>
              <div className="mt-4 grid grid-cols-3 gap-2.5">
                {PRESETS.map((p) => (
                  <button
                    key={p}
                    onClick={() => setAddAmount(p)}
                    className={`h-[54px] receipt rounded-[14px] text-[15px] tap transition-colors ${addAmount === p ? "border-2 border-beam bg-beam/[0.08] text-white" : "border border-white/12 bg-white/[0.04] text-ink-dim hover:text-white"}`}
                  >
                    ${p}
                  </button>
                ))}
              </div>
              <label className="mt-2.5 flex items-center gap-2 rounded-[14px] border border-white/12 bg-white/[0.04] px-4">
                <span className="text-muted">$</span>
                <input
                  inputMode="decimal"
                  value={String(addAmount)}
                  onChange={(e) => setAddAmount(Math.max(0, Number(e.target.value.replace(/[^\d.]/g, "")) || 0))}
                  className="h-[46px] flex-1 bg-transparent text-[15px] font-semibold text-white focus:outline-none"
                  aria-label="Custom amount"
                />
                <span className="text-[11px] text-faint">USD</span>
              </label>
              <button onClick={onAdd} disabled={busy || addAmount <= 0 || !canAddMoney} className="mt-3.5 flex h-[50px] w-full items-center justify-center gap-2 rounded-[14px] bg-white text-[14px] font-bold text-[#080808] transition-colors tap hover:bg-white/90 disabled:opacity-50">
                {busy ? <Loader2 className="size-[18px] animate-spin" /> : `Add $${addAmount}`}
              </button>
              <div className="mt-2.5 text-center text-[11px] text-faint">
                {caps.onramp === "provider" ? "Apple Pay, card or transfer · no fees to add" : caps.mock ? "Demo mode · top-up is simulated" : "Funding isn't available yet"}
              </div>
            </div>
          ) : wallet === "cashout" ? (
            <div>
              <p className="text-[12.5px] text-muted">
                {caps.offramp === "fiat" ? "Move money to your bank — usually instant, up to 30 min." : "Send USDC to any wallet. Usually confirms in seconds on Base."}
              </p>
              <label className="mt-4 block">
                <span className="text-[10px] uppercase tracking-[0.08em] text-faint">Amount · max ${formatAmt(balance)}</span>
                <div className="mt-1 flex items-center gap-2 rounded-[14px] border border-white/12 bg-white/[0.04] px-4">
                  <span className="text-muted">$</span>
                  <input
                    inputMode="decimal"
                    value={cashAmount}
                    placeholder={formatAmt(balance)}
                    onChange={(e) => setCashAmount(e.target.value.replace(/[^\d.]/g, ""))}
                    className="h-[50px] flex-1 bg-transparent receipt text-[20px] text-white placeholder:text-[#55555c] focus:outline-none"
                  />
                  <button onClick={() => setCashAmount(balance.toFixed(2))} className="text-[11px] font-semibold text-beam-soft">MAX</button>
                </div>
              </label>
              {caps.offramp === "fiat" ? (
                <div className="mt-3 flex items-center justify-between rounded-[14px] border border-white/10 bg-white/[0.04] px-4 py-3 text-[12.5px]">
                  <span className="text-ink-dim">Linked bank account</span>
                  <span className="text-faint">Change</span>
                </div>
              ) : (
                <label className="mt-3 block">
                  <span className="text-[10px] uppercase tracking-[0.08em] text-faint">Destination wallet</span>
                  <input
                    value={destination}
                    placeholder="0x…"
                    onChange={(e) => setDestination(e.target.value)}
                    className="mt-1 h-[46px] w-full rounded-[14px] border border-white/12 bg-white/[0.04] px-4 font-mono text-[12.5px] text-white placeholder:text-faint focus:border-beam/60 focus:outline-none"
                  />
                </label>
              )}
              <button onClick={onWithdraw} disabled={busy || !canWithdraw} className="mt-3.5 flex h-[50px] w-full items-center justify-center gap-2 rounded-[14px] bg-white text-[14px] font-bold text-[#080808] transition-colors tap hover:bg-white/90 disabled:opacity-50">
                {busy ? <Loader2 className="size-[18px] animate-spin" /> : caps.offramp === "fiat" ? "Cash out" : "Withdraw"}
              </button>
              <div className="mt-2 text-center text-[11px] text-faint">
                {caps.offramp === "fiat" ? "No fee on standard transfers" : destination.trim() ? "Double-check the address — on-chain sends can't be reversed" : "Enter the destination wallet to continue"}
              </div>
            </div>
          ) : (
            <div>
              <div className="receipt text-[52px] leading-none text-ink-soft">
                ${whole}
                <span className="text-[28px] text-[#55555c]">.{cents}</span>
                <button onClick={onRefresh} aria-label="Refresh balance" className="ml-3 inline-flex size-7 -translate-y-2 items-center justify-center rounded-full bg-white/[0.06] text-muted align-middle hover:text-white">
                  <RefreshCw className={`size-[14px] ${refreshing ? "animate-spin" : ""}`} />
                </button>
              </div>

              {/* Provisioned wallet address — the user's USDC-on-Base account. */}
              <button onClick={copyAddress} className="mt-3 flex w-full items-center gap-3 rounded-[13px] border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left transition-colors tap hover:border-white/[0.16]">
                <span className="flex size-8 items-center justify-center rounded-full bg-beam/[0.16] text-beam-soft"><Wallet className="size-[16px]" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[11px] font-semibold text-ink-dim">Embedded wallet · USDC on Base</span>
                  <span className="block truncate font-mono text-[11px] text-faint">{user.walletAddress}</span>
                </span>
                {copied ? <Check className="size-4 shrink-0 text-earn" /> : <Copy className="size-4 shrink-0 text-faint" />}
              </button>

              <div className="mt-2 flex items-center justify-between rounded-[13px] border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5">
                <span><span className="block text-[11px] font-semibold text-ink-dim">Base Account</span><span className="block font-mono text-[10.5px] text-faint">{baseAccountAddress ? `${baseAccountAddress.slice(0, 8)}…${baseAccountAddress.slice(-6)}` : "Not linked"}</span></span>
                <span className="receipt text-[13px] text-ink-dim">{baseAccountAddress ? baseAccountBalance === null ? "Checking…" : `$${formatAmt(baseAccountBalance)} USDC` : "—"}</span>
              </div>

              <div className="mt-4 flex gap-7 border-b border-white/[0.07] pb-4">
                <div>
                  <div className="text-[10px] uppercase tracking-[0.06em] text-faint">In · 30d</div>
                  <div className="receipt mt-1 text-[17px] text-earn">+${formatAmt(inflow)}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-[0.06em] text-faint">Out · 30d</div>
                  <div className="receipt mt-1 text-[17px] text-[#cfcfd4]">−${formatAmt(outflow)}</div>
                </div>
              </div>

              <div className="mt-4 grid grid-cols-2 gap-2.5">
                <button onClick={() => setWalletView("add")} className="flex h-[46px] items-center justify-center rounded-[13px] bg-white text-[13px] font-bold text-[#080808] transition-colors tap hover:bg-white/90">Add money</button>
                <button onClick={() => setWalletView("cashout")} className="flex h-[46px] items-center justify-center rounded-[13px] border border-white/[0.16] text-[13px] font-semibold text-white transition-colors tap hover:bg-white/[0.05]">Cash out</button>
              </div>

              <button onClick={togglePurchases} className="mt-4 flex w-full items-center justify-between rounded-[13px] border border-white/[0.10] bg-white/[0.035] px-3.5 py-3 text-left">
                <span><span className="block text-[12.5px] font-semibold text-ink-soft">Purchases</span><span className="mt-0.5 block text-[10.5px] text-faint">Channel, content, digital and physical</span></span>
                <span className="text-[11px] text-beam-soft">{showPurchases ? "Hide" : "Open"}</span>
              </button>
              {showPurchases && <PurchasesPanel state={purchasesState} items={purchases} onDigital={accessDigital} />}

              <div className="mt-6 text-[10px] font-semibold uppercase tracking-[0.12em] text-faint">Recent</div>
              <div className="stagger mt-3 flex max-h-[200px] flex-col gap-3.5 overflow-y-auto md:max-h-[280px]">
                {transactions.length ? (
                  transactions.map((t) => <LedgerRow key={t.id} tx={t} />)
                ) : (
                  <div className="rounded-[12px] border border-dashed border-white/10 py-7 text-center">
                    <div className="text-[12.5px] font-semibold text-ink-dim">No activity yet</div>
                    <div className="mt-0.5 text-[11px] text-faint">Tips, unlocks, purchases and top-ups show up here.</div>
                  </div>
                )}
              </div>

              <div className="mt-5 border-t border-white/[0.06] pt-4">
                <PersonaSwitch variant="full" />
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function LedgerRow({ tx }: { tx: WalletTx }) {
  const inbound = tx.amountUsd > 0;
  return (
    <div className="flex items-center gap-3">
      <span className={`flex size-8 shrink-0 items-center justify-center rounded-full ${toneFor(tx.kind)}`}>{iconFor(tx.kind)}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium text-ink-soft">{tx.label}</div>
        <div className="mt-0.5 truncate text-[10.5px] text-faint">{relativeTime(tx.createdAt)} · {tx.sub}</div>
      </div>
      <div className={`receipt text-[14px] ${inbound ? "text-earn" : "text-[#cfcfd4]"}`}>
        {inbound ? "+" : "−"}${formatAmt(Math.abs(tx.amountUsd))}
      </div>
    </div>
  );
}

function PurchasesPanel({ state, items, onDigital }: { state: "idle" | "loading" | "ready" | "error"; items: PurchaseItem[]; onDigital: (orderId: string) => void }) {
  if (state === "idle" || state === "loading") return <div className="mt-3 rounded-xl border border-white/8 p-4 text-center text-[11px] text-faint">Loading purchases…</div>;
  if (state === "error") return <div className="mt-3 rounded-xl border border-white/8 p-4 text-center text-[11px] text-faint">Purchases are temporarily unavailable.</div>;
  if (!items.length) return <div className="mt-3 rounded-xl border border-dashed border-white/10 p-4 text-center text-[11px] text-faint">No purchases yet.</div>;
  const groups = groupPurchases(items);
  return <div className="mt-3 max-h-[280px] space-y-4 overflow-y-auto rounded-[13px] border border-white/[0.08] bg-black/15 p-3">
    {(["channel", "content", "digital", "physical"] as const).map((kind) => groups[kind].length ? <section key={kind}>
      <div className="mb-2 text-[9.5px] font-semibold uppercase tracking-[0.1em] text-faint">{purchaseGroupLabel(kind)}</div>
      <div className="space-y-2">{groups[kind].map((item) => <div key={item.id} className="rounded-[11px] bg-white/[0.04] p-2.5">
        <div className="flex items-center justify-between gap-2"><span className="truncate text-[11.5px] font-medium text-ink-dim">{purchaseTitle(item)}</span><span className="shrink-0 text-[9.5px] font-semibold uppercase text-beam-soft">{purchaseState(item.state)}</span></div>
        <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-faint"><span>{purchaseDetail(item)}</span>{kind === "digital" && item.state === "available" && typeof item.orderId === "string" ? <button onClick={() => onDigital(item.orderId as string)} className="font-semibold text-beam-soft">Access</button> : kind === "content" && typeof item.creatorUsername === "string" && typeof item.resourceId === "string" ? <a href={`/${item.creatorUsername}/${item.resourceKind === "livestream" ? "live" : `video/${item.resourceId}`}`} className="font-semibold text-beam-soft">Watch</a> : null}</div>
      </div>)}</div>
    </section> : null)}
  </div>;
}

function purchaseGroupLabel(kind: PurchaseItem["kind"]) {
  return kind === "channel" ? "Channel access" : kind === "content" ? "Videos & livestreams" : kind === "digital" ? "Digital items" : "Physical orders";
}
function purchaseTitle(item: PurchaseItem) {
  if (typeof item.name === "string") return item.name;
  if (item.kind === "channel") return typeof item.creatorName === "string" ? item.creatorName : "Channel access";
  if (item.kind === "content") return item.resourceKind === "livestream" ? "Livestream access" : "Replay access";
  return "Purchase";
}
function purchaseState(state: string) {
  return state === "access_pending" ? "Access pending" : state === "available" ? "Ready" : state.replaceAll("_", " ");
}
function purchaseDetail(item: PurchaseItem) {
  if (item.state === "access_pending") return "Payment confirmed · do not pay again";
  if (item.state === "grace") return "Grace period · access remains active";
  if (item.state === "expired") return "Access expired";
  if (item.state === "cancelled") return "Cancelled";
  if (item.kind === "physical") return item.state === "delivered" ? "Delivered" : `Delivery · ${purchaseState(item.state)}`;
  return item.kind === "digital" ? "Private delivery" : "Purchased access";
}

function iconFor(kind: WalletTx["kind"]) {
  const cls = "size-[15px]";
  switch (kind) {
    case "fund": return <ArrowDownLeft className={cls} />;
    case "cashout": return <ArrowUpRight className={cls} />;
    case "tip": return <HandCoins className={cls} />;
    case "unlock": return <Lock className={cls} />;
    case "subscribe": return <UserPlus className={cls} />;
    case "buy": return <ShoppingBag className={cls} />;
  }
}

function toneFor(kind: WalletTx["kind"]) {
  if (kind === "fund") return "bg-earn/[0.16] text-earn";
  if (kind === "subscribe") return "bg-earn/[0.16] text-earn";
  if (kind === "tip") return "bg-beam/[0.16] text-beam-soft";
  return "bg-white/[0.07] text-muted";
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function formatAmt(n: number): string {
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
