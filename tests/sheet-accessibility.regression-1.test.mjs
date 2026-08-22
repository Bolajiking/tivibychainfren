import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Regression: ISSUE-008 — opening product sheets emitted a missing Dialog.Description warning.
test("shared sheet always provides an accessible dialog description", async () => {
  const source = await readFile(new URL("../src/components/ui/Sheet.tsx", import.meta.url), "utf8");
  assert.match(source, /Dialog\.Description/);
});
