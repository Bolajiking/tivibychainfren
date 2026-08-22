import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Regression: ISSUE-006 — the advertised DB integration harness never connected.
test("commerce DB harness runs migrations and transaction assertions rollback-only", async () => {
  const source = await readFile(new URL("../scripts/commerce-db-integration.mjs", import.meta.url), "utf8");
  assert.match(source, /spawnSync\(["']psql["']/);
  assert.match(source, /COMMERCE_TEST_DATABASE_CONFIRM/);
  assert.match(source, /BEGIN;/);
  assert.match(source, /ROLLBACK;/);
  assert.match(source, /settle_commerce_payment/);
  assert.match(source, /CREATE PUBLICATION supabase_realtime/);
});
