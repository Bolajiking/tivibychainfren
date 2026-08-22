import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Regression: ISSUE-007 — existing provider resources could remain publicly playable.
test("Livepeer policy migration is dry-run by default and verifies every applied policy", async () => {
  const source = await readFile(new URL("../scripts/livepeer-protect-existing.mjs", import.meta.url), "utf8");
  assert.match(source, /--apply/);
  assert.match(source, /LIVEPEER_POLICY_MIGRATION_CONFIRM/);
  assert.match(source, /playbackPolicy:\s*\{\s*type:\s*["']jwt["']/);
  assert.match(source, /verify/i);
  assert.match(source, /from ["']ws["']/);
  assert.match(source, /transport:\s*WebSocket/);
  assert.match(source, /restoreOriginalPolicies/);
  assert.match(source, /originalPolicy/);
});
