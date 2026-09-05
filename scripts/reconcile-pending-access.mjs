#!/usr/bin/env node

const origin = (process.env.TIVI_APP_ORIGIN ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const secret = process.env.CRON_SECRET ?? "";
if (!secret) throw new Error("CRON_SECRET is required");
const response = await fetch(`${origin}/api/internal/payments/reconcile`, {
  headers: { authorization: `Bearer ${secret}` },
});
const result = await response.json().catch(() => null);
if (!response.ok || result?.ok !== true) throw new Error(result?.error ?? `reconcile_failed_${response.status}`);
console.log(JSON.stringify(result));
