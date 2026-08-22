import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { supabaseAdmin } from "@/lib/db/client";
import { products } from "@/lib/mock/seed";
import { normalizeAddress, isEvmAddress } from "@/lib/access";
import { asRecord } from "@/lib/input-normalizers";

/** A payment-only quote; destinations are never added to public product data. */
export async function POST(req: Request) {
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  void owner; // Authentication prevents this route from becoming a public offer feed.
  const productId = String(asRecord(body).productId ?? "").trim();
  if (!productId) return bad("bad_product");

  if (MOCK_MODE) {
    const product = products.find((item) => item.id === productId);
    if (!product) return bad("bad_product");
    return quote({
      destination: product.creatorId,
      amountUsd: product.price,
      fulfillmentKind: product.productType === "merch" || product.productType === "physical" ? "physical" : "digital",
      offerRevision: 1,
    });
  }
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const result = await db.from("products").select("creator_destination,price_usdc_units,fulfillment_kind,offer_revision,status").eq("id", productId).maybeSingle();
  if (result.error || !result.data || result.data.status !== "active") return bad("bad_product");
  const destination = normalizeAddress(String(result.data.creator_destination ?? ""));
  const units = Number(result.data.price_usdc_units);
  const revision = Number(result.data.offer_revision);
  if (!isEvmAddress(destination) || !Number.isSafeInteger(units) || units < 0 || !Number.isSafeInteger(revision)) return bad("bad_product");
  return quote({ destination, amountUsd: units / 1_000_000, fulfillmentKind: String(result.data.fulfillment_kind), offerRevision: revision });
}

function quote(value: { destination: string; amountUsd: number; fulfillmentKind: string; offerRevision: number }) {
  return NextResponse.json({ ok: true, ...value });
}
function bad(error: string) { return NextResponse.json({ ok: false, error }, { status: 400 }); }
