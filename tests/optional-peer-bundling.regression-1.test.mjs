import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Regression: optional Privy peers must not produce noisy or incompatible builds.
test("Next excludes only unused Privy peers and the known upstream Viem warning", async () => {
  const source = await readFile(new URL("../next.config.mjs", import.meta.url), "utf8");

  assert.match(source, /@farcaster\/mini-app-solana/);
  assert.match(source, /ONRAMP_PROVIDER/);
  assert.match(source, /@stripe\/crypto/);
  assert.match(source, /virtualMasterPool/);
  assert.match(source, /Critical dependency/);
});
