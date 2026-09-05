import { NextResponse } from "next/server";
import { authError, resolveOwner } from "@/lib/auth/owner";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import { uploadDigitalProduct } from "@/lib/storage";

export const runtime = "nodejs";

export async function POST(req: Request) {
  let owner;
  try { owner = await resolveOwner(req); } catch (error) { return authError(error); }
  let form: FormData;
  try { form = await req.formData(); } catch { return bad("invalid_form"); }
  const file = form.get("file");
  if (!(file instanceof File)) return bad("missing_file");
  const db = supabaseAdmin();
  if (!db) {
    if (!MOCK_MODE) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
    return NextResponse.json({ ok: true, path: `digital-products/${owner.walletAddress}/mock-upload.pdf` });
  }
  const result = await uploadDigitalProduct(db, owner.walletAddress, file);
  if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, path: result.path });
}

function bad(error: string) { return NextResponse.json({ ok: false, error }, { status: 400 }); }
