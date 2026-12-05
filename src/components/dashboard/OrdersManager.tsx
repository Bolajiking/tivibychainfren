"use client";

import { useState } from "react";
import { Loader2, PackageCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { getAccessToken } from "@/lib/auth/privy-bridge";
import { MOCK_MODE } from "@/lib/config";
import type { CreatorOrder, PhysicalFulfilmentStatus } from "@/lib/types";

type Delivery = { name?: string; address?: string; city?: string; postalCode?: string; country?: string; phone?: string };
type OrderDetail = CreatorOrder & { delivery?: Delivery };

export function OrdersManager({ orders: initial, creatorId }: { orders: CreatorOrder[]; creatorId: string }) {
  const [orders, setOrders] = useState(initial);
  const [selected, setSelected] = useState<OrderDetail | null>(null);
  const [loading, setLoading] = useState<string | null>(null);

  async function openOrder(order: CreatorOrder) {
    setLoading(order.id);
    try {
      const response = await orderRequest(`/api/orders/${encodeURIComponent(order.id)}`, "GET", undefined, creatorId);
      setSelected({ ...(response.order as CreatorOrder), delivery: response.delivery as Delivery | undefined });
    } catch (error) { toast.error(orderError(error)); }
    finally { setLoading(null); }
  }

  async function updateFulfillment(fulfillmentStatus: PhysicalFulfilmentStatus) {
    if (!selected) return;
    setLoading(selected.id);
    try {
      const response = await orderRequest(`/api/orders/${encodeURIComponent(selected.id)}`, "PATCH", { fulfillmentStatus }, creatorId);
      const updated = response.order as CreatorOrder;
      setOrders((current) => current.map((order) => order.id === updated.id ? { ...order, ...updated } : order));
      setSelected((current) => current ? { ...current, ...updated } : current);
      toast.success(`Order marked ${fulfillmentStatus}`);
    } catch (error) { toast.error(orderError(error)); }
    finally { setLoading(null); }
  }

  if (!orders.length) return (
    <div className="flex min-h-[52vh] flex-col items-center justify-center rounded-2xl border border-dashed border-white/10 px-6 py-14 text-center">
      <PackageCheck className="size-8 text-beam-soft" />
      <div className="mt-3 text-sm font-semibold text-ink-dim">No orders yet</div>
      <p className="mt-1 max-w-[310px] text-[12px] leading-relaxed text-faint">New purchases will appear here. Delivery details are decrypted only when you open a physical order.</p>
    </div>
  );

  return <>
    <div className="flex flex-col gap-2.5">
      {orders.map((order) => (
        <button key={order.id} onClick={() => void openOrder(order)} className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-raised p-3 text-left hover:border-white/15">
          <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-earn/[0.12] text-earn">{loading === order.id ? <Loader2 className="size-4 animate-spin" /> : <PackageCheck className="size-4" />}</div>
          <div className="min-w-0 flex-1"><div className="truncate text-[13px] font-semibold">{order.productSnapshot.name}</div><div className="mt-1 text-[11px] text-faint">{new Date(order.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</div></div>
          <div className="text-right"><div className="receipt text-[13px] font-semibold text-earn">+${order.amount.toFixed(2)} USDC</div><div className="mt-1 text-[10px] font-semibold uppercase tracking-wide text-muted">{order.fulfillmentStatus ?? order.status}</div></div>
        </button>
      ))}
    </div>
    <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelected(null); }} title="Order details">
      {selected && <div className="flex flex-col gap-4">
        <div><div className="font-display text-[19px] font-semibold">{selected.productSnapshot.name}</div><div className="receipt mt-1 text-earn">${selected.amount.toFixed(2)} USDC</div><div className="mt-1 break-all text-[10px] text-faint">Payment {selected.txHash}</div></div>
        {selected.delivery && <div className="rounded-[14px] border border-white/10 bg-canvas p-3 text-[12px] leading-relaxed text-ink-dim"><div className="mb-1 font-semibold text-white">Delivery</div><div>{selected.delivery.name}</div><div>{selected.delivery.address}</div><div>{[selected.delivery.city, selected.delivery.postalCode].filter(Boolean).join(" ")}</div><div>{selected.delivery.country}</div>{selected.delivery.phone && <div>{selected.delivery.phone}</div>}</div>}
        {selected.fulfillmentStatus && <div><div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-faint">Fulfilment · {selected.fulfillmentStatus}</div><div className="flex flex-wrap gap-2">{nextStatuses(selected.fulfillmentStatus).map((status) => <Button key={status} size="sm" variant="ghost" disabled={loading === selected.id} onClick={() => void updateFulfillment(status)}>{status}</Button>)}</div></div>}
      </div>}
    </Sheet>
  </>;
}

function nextStatuses(status: PhysicalFulfilmentStatus): PhysicalFulfilmentStatus[] {
  if (status === "pending") return ["processing", "cancelled"];
  if (status === "processing") return ["shipped", "cancelled"];
  if (status === "shipped") return ["delivered", "returned"];
  if (status === "delivered") return ["returned"];
  return [];
}

async function orderRequest(path: string, method: "GET" | "PATCH", body: unknown, walletAddress: string): Promise<Record<string, unknown>> {
  const token = await getAccessToken();
  const response = await fetch(path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(MOCK_MODE ? { "x-tvinbio-wallet": walletAddress.toLowerCase() } : {}) }, ...(body ? { body: JSON.stringify({ ...(body as object), ...(MOCK_MODE ? { walletAddress } : {}) }) } : {}) });
  const value = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || value?.ok !== true) throw new Error(typeof value?.error === "string" ? value.error : "orders_failed");
  return value;
}

function orderError(error: unknown) {
  if (error instanceof Error && error.message === "fulfillment_state_changed") return "This order changed elsewhere. Reopen it to continue.";
  if (error instanceof Error && error.message === "delivery_unavailable") return "Delivery details could not be decrypted. Contact support before shipping.";
  return "We couldn't load or update this order.";
}
