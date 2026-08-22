#!/usr/bin/env node
/** Audit or migrate every mapped TiVi stream/replay to Livepeer JWT playback. */
import { createClient } from "@supabase/supabase-js";

const apply = process.argv.includes("--apply");
const apiKey = process.env.LIVEPEER_API_KEY;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!apiKey || !supabaseUrl || !serviceKey) throw new Error("LIVEPEER_API_KEY, NEXT_PUBLIC_SUPABASE_URL, and SUPABASE_SERVICE_ROLE_KEY are required");
if (apply && process.env.LIVEPEER_POLICY_MIGRATION_CONFIRM !== "protect-existing") {
  throw new Error("Refusing provider changes. Set LIVEPEER_POLICY_MIGRATION_CONFIRM=protect-existing with --apply.");
}

const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
const [streams, videos] = await Promise.all([
  db.from("streams").select("playback_id,livepeer_id").not("livepeer_id", "is", null),
  db.from("videos").select("playback_id,livepeer_id").not("livepeer_id", "is", null),
]);
if (streams.error) throw streams.error;
if (videos.error) throw videos.error;
const resources = [
  ...(streams.data ?? []).map((row) => ({ kind: "stream", tiviId: String(row.playback_id), providerId: String(row.livepeer_id) })),
  ...(videos.data ?? []).map((row) => ({ kind: "asset", tiviId: String(row.playback_id), providerId: String(row.livepeer_id) })),
];

let protectedCount = 0;
for (const resource of resources) {
  const current = await providerRequest(resource.kind, resource.providerId, "GET");
  if (current?.playbackPolicy?.type !== "jwt") {
    console.log(`${apply ? "protect" : "would protect"}: ${resource.kind} ${resource.tiviId}`);
    if (apply) await providerRequest(resource.kind, resource.providerId, "PATCH", { playbackPolicy: { type: "jwt" } });
  }
  if (apply) {
    const verified = await providerRequest(resource.kind, resource.providerId, "GET");
    if (verified?.playbackPolicy?.type !== "jwt") throw new Error(`verify failed for ${resource.kind} ${resource.tiviId}`);
  }
  protectedCount += 1;
}
console.log(`${apply ? "Verified" : "Audited"} ${protectedCount} mapped Livepeer resources${apply ? " with JWT playback" : "; no provider changes made"}.`);

async function providerRequest(kind, id, method, body) {
  const response = await fetch(`https://livepeer.studio/api/${kind}/${encodeURIComponent(id)}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Livepeer ${method} ${kind} failed (${response.status})`);
  return value;
}
