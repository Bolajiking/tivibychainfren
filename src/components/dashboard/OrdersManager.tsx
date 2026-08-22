"use client";

import { PackageCheck } from "lucide-react";
import type { CreatorOrder } from "@/lib/types";

/** Creator-safe order list: it intentionally excludes customer/address details. */
export function OrdersManager({ orders }: { orders: CreatorOrder[] }) {
  if (!orders.length) {
    return (
      <div className="flex min-h-[52vh] flex-col items-center justify-center rounded-2xl border border-dashed border-white/10 px-6 py-14 text-center">
        <PackageCheck className="size-8 text-beam-soft" />
        <div className="mt-3 text-sm font-semibold text-ink-dim">No orders yet</div>
        <p className="mt-1 max-w-[310px] text-[12px] leading-relaxed text-faint">New purchases will appear here. Customer delivery details are kept out of this list.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {orders.map((order) => (
        <article key={order.id} className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-raised p-3">
          <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-earn/[0.12] text-earn"><PackageCheck className="size-4" /></div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold">{order.productSnapshot.name}</div>
            <div className="mt-1 text-[11px] text-faint">{new Date(order.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</div>
          </div>
          <div className="text-right">
            <div className="receipt text-[13px] font-semibold text-earn">+${order.amount.toFixed(2)} USDC</div>
            <div className="mt-1 text-[10px] font-semibold uppercase tracking-wide text-muted">{order.status}</div>
          </div>
        </article>
      ))}
    </div>
  );
}
