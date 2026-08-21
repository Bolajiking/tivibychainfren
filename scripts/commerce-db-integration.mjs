#!/usr/bin/env node
/**
 * Skip-safe commerce schema harness.
 *
 * This repository has no disposable Postgres provisioner. The accompanying
 * node:test suite checks structural invariants without touching a database.
 * For transaction integration testing, set COMMERCE_TEST_DATABASE_URL to an
 * isolated throwaway Postgres/Supabase database, apply migrations 0001–0020,
 * then run a dedicated SQL transaction test runner in that environment.
 * This script intentionally does not connect to any database or infer a URL.
 */
import { readFile } from "node:fs/promises";

const migrationUrl = new URL("../supabase/migrations/0020_unified_commerce.sql", import.meta.url);
const sql = await readFile(migrationUrl, "utf8");
const invariants = [
  "settle_commerce_payment",
  "price_or_product_changed",
  "order_delivery_envelopes",
  "cleanup_unified_commerce_data",
];
for (const invariant of invariants) {
  if (!sql.includes(invariant)) throw new Error(`missing commerce SQL invariant: ${invariant}`);
}
console.log("Commerce SQL static invariants passed.");
if (process.env.COMMERCE_TEST_DATABASE_URL) {
  console.log("COMMERCE_TEST_DATABASE_URL is set, but this repository has no configured disposable-DB runner; no database connection was made.");
} else {
  console.log("Database transaction integration skipped: set up an isolated ephemeral DB as documented in this file.");
}
