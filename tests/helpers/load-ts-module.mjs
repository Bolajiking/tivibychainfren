import { access, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cache = new Map();

/**
 * Compile a TypeScript source module for node:test. `stubs` maps an import
 * specifier (for example "@/lib/payments/verify" or "next/server") to plain
 * JavaScript source that replaces that module everywhere in the graph, so a
 * route can be exercised with its network, database and auth seams faked.
 */
export async function loadTsModule(path, { stubs } = {}) {
  const filename = typeof path === "string" ? path : fileURLToPath(path);
  const context = stubs ? { cache: new Map(), stubs } : { cache, stubs: null };
  return import(await compileToDataUrl(resolve(filename), context));
}

async function compileToDataUrl(filename, context) {
  const cached = context.cache.get(filename);
  if (cached) return cached;

  const pending = compile(filename, context);
  context.cache.set(filename, pending);
  return pending;
}

async function compile(filename, context) {
  const source = await readFile(filename, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove,
    },
    fileName: filename,
  });

  const imports = [...outputText.matchAll(/(\bfrom\s+["'])([^"']+)(["'])|(\bimport\s+["'])([^"']+)(["'])/g)];
  let rewritten = outputText;
  for (const match of imports.reverse()) {
    const specifier = match[2] ?? match[5];
    const stub = context.stubs?.[specifier];
    let dependencyUrl;
    if (typeof stub === "string") {
      dependencyUrl = `data:text/javascript;base64,${Buffer.from(stub).toString("base64")}`;
    } else {
      const resolved = await resolveLocalSpecifier(specifier, filename);
      if (!resolved) continue;
      dependencyUrl = await compileToDataUrl(resolved, context);
    }
    const start = match.index + (match[1]?.length ?? match[4].length);
    const end = start + specifier.length;
    rewritten = `${rewritten.slice(0, start)}${dependencyUrl}${rewritten.slice(end)}`;
  }

  return `data:text/javascript;base64,${Buffer.from(rewritten).toString("base64")}`;
}

async function resolveLocalSpecifier(specifier, fromFile) {
  // The protected-playback token unit test exercises Livepeer's installed
  // browser-safe signing implementation. Resolve this one self-contained ESM
  // entry explicitly because data: URL modules have no package base URL.
  if (specifier === "@livepeer/core/crypto") {
    return resolve(projectRoot, "node_modules/@livepeer/core/dist/crypto/index.js");
  }
  if (specifier.startsWith("@/")) {
    return firstExisting(resolve(projectRoot, "src", specifier.slice(2)));
  }
  if (specifier.startsWith(".")) {
    return firstExisting(resolve(dirname(fromFile), specifier));
  }
  return null;
}

async function firstExisting(base) {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next extension.
    }
  }
  return null;
}
