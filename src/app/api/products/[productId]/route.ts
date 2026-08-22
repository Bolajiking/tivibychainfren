import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { supabaseAdmin } from "@/lib/db/client";
import { PUBLIC_PRODUCT_COLUMNS, rowToProduct } from "@/lib/db/map";
import { parseCreatorProductEditInput } from "@/lib/creator-products";

export async function PATCH(req: Request, { params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return bad("invalid_json");
  }

  let owner;
  try {
    owner = await resolveOwner(req, body);
  } catch (error) {
    return authError(error);
  }

  const parsed = parseCreatorProductEditInput(body);
  if (!parsed.ok) return bad(parsed.error);

  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
    return NextResponse.json({ ok: true, product: { id: productId, creatorId: owner.walletAddress, ...parsed.value } });
  }

  const { resource: resourceIntent, ...update } = parsed.value;
  const privateResource = resourceIntent
    ? await resolveOwnedResource(db, owner.walletAddress, resourceIntent)
    : null;
  if (resourceIntent && !privateResource) {
    return NextResponse.json({ ok: false, error: "resource_not_found" }, { status: 404 });
  }

  const productQuery = db.from("products");
  const result = Object.keys(update).length
    ? await productQuery.update(update).eq("id", productId).eq("creator_id", owner.walletAddress).select(PUBLIC_PRODUCT_COLUMNS).maybeSingle()
    : await productQuery.select(PUBLIC_PRODUCT_COLUMNS).eq("id", productId).eq("creator_id", owner.walletAddress).maybeSingle();
  const { data, error } = result;

  if (error) return NextResponse.json({ ok: false, error: "product_update_failed" }, { status: 500 });
  if (!data) return NextResponse.json({ ok: false, error: "product_not_found" }, { status: 404 });

  if (privateResource) {
    const { error: resourceError } = await db.from("product_private_resources")
      .upsert({ product_id: data.id, ...privateResource });
    if (resourceError) return NextResponse.json({ ok: false, error: "product_resource_write_failed" }, { status: 500 });
  }

  return NextResponse.json({ ok: true, product: rowToProduct(data) });
}

async function resolveOwnedResource(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  creatorId: string,
  resource: { kind: "stream" | "video"; playbackId: string },
): Promise<{ resource_kind: "live" | "download"; resource_reference: string } | null> {
  const table = resource.kind === "stream" ? "streams" : "videos";
  const { data } = await db.from(table).select("playback_id").eq("playback_id", resource.playbackId).eq("creator_id", creatorId).maybeSingle();
  if (!data?.playback_id) return null;
  return { resource_kind: resource.kind === "stream" ? "live" : "download", resource_reference: data.playback_id };
}

function bad(error: string) {
  return NextResponse.json({ ok: false, error }, { status: 400 });
}
