#!/usr/bin/env node
/**
 * Pilot check: many buyers settle confirmed payments for a limited physical
 * product at the same moment, and the transactional inventory guard must let
 * exactly `inventory` of them through.
 *
 * It creates a throwaway database next to COMMERCE_TEST_DATABASE_URL, applies
 * every migration, releases all buyers together from a lock barrier so their
 * settlements truly overlap, checks the result, and drops the throwaway
 * database. Needs `psql` on PATH and CREATEDB rights on a disposable server.
 *
 *   COMMERCE_TEST_DATABASE_URL=postgresql://.../tivi_test \
 *   COMMERCE_STRESS_CONFIRM=create-scratch-database \
 *   npm run test:oversale-stress -- --inventory 5 --buyers 40
 */
import { readFile, readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  BARRIER_LOCK_KEY,
  STATE_SQL,
  assertDisposableDatabaseName,
  evaluateOversale,
  oversaleFixtureSql,
  scratchDatabaseName,
  workerSql,
} from "./commerce-oversale-stress-helpers.mjs";

const { values } = parseArgs({
  options: {
    inventory: { type: "string", default: "5" },
    buyers: { type: "string", default: "40" },
  },
});
const inventory = Number(values.inventory);
const buyers = Number(values.buyers);

const baseUrl = process.env.COMMERCE_TEST_DATABASE_URL;
if (!baseUrl) {
  console.log("Oversale stress skipped: set COMMERCE_TEST_DATABASE_URL to an isolated test database server.");
  process.exit(0);
}
if (process.env.COMMERCE_STRESS_CONFIRM !== "create-scratch-database") {
  throw new Error("Refusing database access. Set COMMERCE_STRESS_CONFIRM=create-scratch-database for a disposable test server.");
}
const adminUrl = new URL(baseUrl);
const baseName = adminUrl.pathname.replace(/^\//, "");
assertDisposableDatabaseName(baseName);
const scratchName = scratchDatabaseName(baseName, `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`);
const scratchUrl = new URL(baseUrl);
scratchUrl.pathname = `/${scratchName}`;

await psql(adminUrl, `create database ${scratchName};`);
let exitCode = 1;
try {
  await psql(scratchUrl, await migrationsSql());
  await psql(scratchUrl, oversaleFixtureSql({ inventory, buyers }));
  console.log(`Fixture ready: ${inventory} in stock, ${buyers} buyers with confirmed payments.`);

  const gate = holdBarrier(scratchUrl);
  await gate.held;
  const workers = Array.from({ length: buyers }, (_, offset) => psql(scratchUrl, workerSql(offset + 1)));
  await waitForWaiters(scratchUrl, buyers);
  const startedAt = Date.now();
  gate.release();
  const outputs = await Promise.all(workers);
  await gate.closed;
  const outcomes = outputs.map((output) => output.split("\n").map((line) => line.trim()).filter(Boolean).find((line) => /^[a-z_]+$/.test(line) && line !== "t") ?? "no_result");
  const state = JSON.parse((await psql(scratchUrl, STATE_SQL)).trim());
  const result = evaluateOversale({ inventory, buyers, outcomes, state });
  console.log(JSON.stringify({ inventory, buyers, elapsedMs: Date.now() - startedAt, outcomes: result.counts, state, noOversale: result.noOversale, sellsThrough: result.sellsThrough, passed: result.passed }));
  console.log(`${result.noOversale ? "PASS" : "FAIL"}  no oversale: never more orders than stock`);
  console.log(`${result.sellsThrough ? "PASS" : "FAIL"}  sells through: every unit in stock goes to a paying buyer`);
  if (result.passed) {
    console.log("Oversale stress passed: the inventory guard admitted exactly the stock on hand.");
    exitCode = 0;
  } else {
    console.error(`Oversale stress failed:\n- ${result.failures.join("\n- ")}`);
  }
} finally {
  await psql(adminUrl, `drop database if exists ${scratchName} with (force);`).catch((error) => {
    console.error(`Could not drop scratch database ${scratchName}: ${error.message}`);
  });
}
process.exit(exitCode);

async function migrationsSql() {
  const dir = new URL("../supabase/migrations/", import.meta.url);
  // 0009 needs Supabase's platform-owned storage schema and is unrelated to commerce.
  const files = (await readdir(dir)).filter((name) => /^\d{4}_.+\.sql$/.test(name) && name !== "0009_channel_art_bucket.sql").sort();
  const bodies = await Promise.all(files.map((name) => readFile(new URL(name, dir), "utf8")));
  return `
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $roles$;
DO $publication$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN CREATE PUBLICATION supabase_realtime; END IF;
END $publication$;
BEGIN;
${bodies.join("\n")}
COMMIT;
`;
}

/** One session holds the exclusive barrier lock until every worker is queued behind it. */
function holdBarrier(url) {
  const child = spawn("psql", [String(url), "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--quiet", "--tuples-only"], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let resolveHeld;
  const held = new Promise((resolve) => { resolveHeld = resolve; });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("barrier-held")) resolveHeld();
  });
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`barrier session exited ${code}`))));
  });
  child.stdin.write(`select pg_advisory_lock(${BARRIER_LOCK_KEY});\nselect 'barrier-held';\n`);
  return {
    held,
    closed,
    release() {
      child.stdin.end(`select pg_advisory_unlock(${BARRIER_LOCK_KEY});\n`);
    },
  };
}

async function waitForWaiters(url, expected) {
  const sql = `select count(*) from pg_locks where locktype = 'advisory' and not granted and objid = ${BARRIER_LOCK_KEY};`;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const waiting = Number((await psql(url, sql)).trim());
    if (waiting >= expected) return;
    await delay(100);
  }
  throw new Error(`only some buyers reached the barrier; expected ${expected}`);
}

function psql(url, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", [String(url), "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--quiet", "--tuples-only", "--no-align"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.split("\n").filter((line) => /ERROR|FATAL/.test(line)).join("\n") || `psql exited ${code}`));
    });
    child.stdin.end(input);
  });
}
