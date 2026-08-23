#!/usr/bin/env node
/** Audit or protect gated TiVi streams/replays while preserving free media. */
import { createClient } from "@supabase/supabase-js";
import WebSocket from "ws";

const apply = process.argv.includes("--apply");
const apiKey = process.env.LIVEPEER_API_KEY;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!apiKey || !supabaseUrl || !serviceKey) throw new Error("LIVEPEER_API_KEY, NEXT_PUBLIC_SUPABASE_URL, and SUPABASE_SERVICE_ROLE_KEY are required");
if (apply && process.env.LIVEPEER_POLICY_MIGRATION_CONFIRM !== "protect-existing") {
  throw new Error("Refusing provider changes. Set LIVEPEER_POLICY_MIGRATION_CONFIRM=protect-existing with --apply.");
}

const db = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false },
  realtime: { transport: WebSocket },
});
const [streams, videos] = await Promise.all([
  db.from("streams").select("playback_id,livepeer_id,view_mode").not("livepeer_id", "is", null),
  db.from("videos").select("playback_id,livepeer_id,view_mode").not("livepeer_id", "is", null),
]);
if (streams.error) throw streams.error;
if (videos.error) throw videos.error;
const resources = [
  ...(streams.data ?? []).map((row) => ({ kind: "stream", tiviId: String(row.playback_id), providerId: String(row.livepeer_id), viewMode: String(row.view_mode) })),
  ...(videos.data ?? []).map((row) => ({ kind: "asset", tiviId: String(row.playback_id), providerId: String(row.livepeer_id), viewMode: String(row.view_mode) })),
];

const audited = [];
for (const resource of resources) {
  const current = await providerRequest(resource.kind, resource.providerId, "GET");
  audited.push({ ...resource, originalPolicy: current?.playbackPolicy ?? { type: "public" } });
  if (resource.viewMode === "free") {
    console.log(`preserve free: ${resource.kind} ${resource.tiviId} (${current?.playbackPolicy?.type ?? "public"})`);
  } else if (current?.playbackPolicy?.type !== "jwt") {
    console.log(`${apply ? "protect" : "would protect"}: ${resource.kind} ${resource.tiviId} (${resource.viewMode})`);
  }
}

const targets = audited.filter((resource) => resource.viewMode !== "free");
const changed = targets.filter((resource) => resource.originalPolicy?.type !== "jwt");
if (apply) {
  const applied = [];
  try {
    for (const resource of changed) {
      await providerRequest(resource.kind, resource.providerId, "PATCH", { playbackPolicy: { type: "jwt" } });
      applied.push(resource);
    }
    for (const resource of targets) {
      const verified = await providerRequest(resource.kind, resource.providerId, "GET");
      if (verified?.playbackPolicy?.type !== "jwt") throw new Error(`verify failed for ${resource.kind} ${resource.tiviId}`);
    }
  } catch (error) {
    await restoreOriginalPolicies(applied);
    throw error;
  }
}
console.log(`${apply ? "Verified" : "Audited"} ${audited.length} mapped Livepeer resources (${targets.length} gated, ${audited.length - targets.length} free)${apply ? "" : "; no provider changes made"}.`);

async function restoreOriginalPolicies(applied) {
  const failures = [];
  for (const resource of [...applied].reverse()) {
    try {
      await providerRequest(resource.kind, resource.providerId, "PATCH", { playbackPolicy: resource.originalPolicy });
    } catch {
      failures.push(`${resource.kind} ${resource.tiviId}`);
    }
  }
  if (failures.length) throw new Error(`policy migration failed and rollback also failed for: ${failures.join(", ")}`);
}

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
