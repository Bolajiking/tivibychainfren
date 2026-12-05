import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("divergence table is service-role only and stores no viewer wallet", async () => {
  const migration = await read("supabase/migrations/0037_access_comparison_divergences.sql");
  assert.match(migration, /alter table access_comparison_divergences enable row level security/);
  assert.match(migration, /revoke all on access_comparison_divergences from public, anon, authenticated/);
  assert.match(migration, /revoke all on function record_access_comparison_divergence[\s\S]*from public, anon, authenticated/);
  assert.doesNotMatch(migration, /(viewer|member|buyer|wallet)_address/);
  assert.match(migration, /on conflict on constraint access_comparison_divergences_identity do update/);
});

test("divergences are recorded only while the rollout is in compare", async () => {
  const migration = await read("supabase/migrations/0037_access_comparison_divergences.sql");
  assert.match(migration, /if v_phase is distinct from 'compare' then\s+return false;/);
  for (const path of [
    "src/app/api/livepeer/playback/[playbackId]/route.ts",
    "src/app/api/content/[kind]/[resourceId]/policy/route.ts",
  ]) {
    const route = await read(path);
    assert.match(
      route,
      /phase === "compare" && legacyAllowed !== newDecision\.allowed\) \{[\s\S]*?recordAccessComparisonDivergence\(/,
      `${path} must record compare-phase divergences`,
    );
  }
});

test("divergence recording cannot change the served decision", async () => {
  const repository = await read("src/lib/access-repository.ts");
  const body = repository.slice(repository.indexOf("export async function recordAccessComparisonDivergence"));
  assert.match(body, /Promise<void>/);
  assert.match(body, /try \{[\s\S]*\} catch \{/);
  assert.doesNotMatch(body, /throw /);
});

test("main pushes run the access-integration release gate", async () => {
  const ci = await read(".github/workflows/ci.yml");
  assert.match(ci, /uses: \.\/\.github\/workflows\/access-integration\.yml/);
  assert.match(ci, /secrets: inherit/);
});
