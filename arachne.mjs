#!/usr/bin/env node
/**
 * Arachne — weaves a codebase into a web and shows you where the threads are wrong.
 *
 * Named for the Lydian weaver of Greek myth who out-wove Athena and was turned
 * into a spider to weave forever.
 *
 * Deterministic, no LLM. It extracts ONE graph and projects it into several webs:
 *   • data-flow web    — which agent writes / reads which DB table
 *   • call web         — which agent's functions talk to which other agent
 *   • table lifecycle  — writers, readers, cadence/freshness, orphan/starved
 * …then lights up the strands that do not look as they should and weaves a
 * report into docs/handover/.
 *
 * Usage:
 *   npx arachne-web [root ...]            # roots default to config, else auto-detected
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const RAW_ARGV = process.argv.slice(2);
const COMMAND = ["snapshot", "diff"].includes(RAW_ARGV[0]) ? RAW_ARGV[0] : "analyze";
const ARGV = COMMAND === "analyze" ? RAW_ARGV : RAW_ARGV.slice(1);
const FLAGS = new Set(ARGV.filter((a) => a.startsWith("--")));
const consumed = new Set();
function option(name) {
  const eq = ARGV.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3) || null;
  const i = ARGV.indexOf(`--${name}`);
  if (i < 0) return null;
  consumed.add(i + 1);
  return ARGV[i + 1] || null;
}
// Value options accept both `--name=value` and `--name value`.
const AGENT_TARGET = option("agent");
const OUTPUT_PATH = option("output");
const BASELINE_PATH = option("baseline");
const FAIL_ON_ARG = option("fail-on");
const MAX_CALL_SITE_INCREASE_ARG = option("max-call-site-increase");
const POSITIONAL = ARGV.filter((a, i) => !a.startsWith("--") && !consumed.has(i));
const CLI_ROOTS = COMMAND === "diff" ? [] : POSITIONAL;
const MODE = FLAGS.has("--write") ? "write" : FLAGS.has("--check") ? "check" : "report";
const FOCUS = FLAGS.has("--focus");   // data-flow web shows only high-severity strands
const CI = FLAGS.has("--ci");
const SNAPSHOT_SCHEMA_VERSION = 1;
const ARACHNE_VERSION = "0.3.0";

const stableList = (values) => [...new Set(values)].sort((a, b) => String(a).localeCompare(String(b)));
const stableObject = (entries) => Object.fromEntries([...entries].sort((a, b) => a[0].localeCompare(b[0])));
const analysisHash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const snapshotFileName = (snapshot) => {
  const time = snapshot.capturedAt.replace(/[:.]/g, "-");
  const source = snapshot.source?.commit?.slice(0, 12) || snapshot.analysisHash.slice(0, 12);
  return `${time}_${source}.json`;
};
function readSnapshot(file) {
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (value?.kind !== "arachne-architecture-snapshot" || value.schemaVersion !== SNAPSHOT_SCHEMA_VERSION)
    throw new Error(`${file} is not an Arachne architecture snapshot v${SNAPSHOT_SCHEMA_VERSION}`);
  return value;
}
function writeSnapshot(file, snapshot) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2) + "\n");
}
function loadSnapshots(dir) {
  let names;
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")); }
  catch { return []; }
  const snapshots = [];
  for (const name of names) {
    try { snapshots.push(readSnapshot(path.join(dir, name))); }
    catch (e) { console.error(`Skipping history snapshot ${name}: ${e.message}`); }
  }
  return snapshots.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
}
function describeEvent(e) {
  const d = e.delta == null ? "" : ` (${e.delta > 0 ? "+" : ""}${e.delta})`;
  const pair = e.from == null && e.to == null ? "" : `: ${e.from ?? "none"} -> ${e.to ?? "none"}`;
  return `${e.type} ${e.subject}${pair}${d}${e.detail ? ` - ${e.detail}` : ""}`;
}
function diffSnapshots(before, after) {
  const events = [];
  const add = (event) => events.push({ severity: "info", related: [], ...event });
  const bAgents = before.agents || {}, aAgents = after.agents || {};
  const bTables = before.tables || {}, aTables = after.tables || {};
  for (const name of stableList([...Object.keys(bAgents), ...Object.keys(aAgents)])) {
    const b = bAgents[name], a = aAgents[name];
    if (!b) add({ type: "AGENT_ADDED", entity: "agent", subject: name, entityId: name, detail: `agent added in ${a.bucket}` });
    else if (!a) add({ type: "AGENT_REMOVED", entity: "agent", subject: name, entityId: name, severity: "warn", detail: "agent removed" });
    else if ((b.cadence?.human || null) !== (a.cadence?.human || null))
      add({ type: "CADENCE_CHANGED", entity: "agent", subject: name, entityId: name,
        from: b.cadence?.human || null, to: a.cadence?.human || null, detail: "scheduled cadence changed" });
  }
  for (const id of stableList([...Object.keys(bTables), ...Object.keys(aTables)])) {
    const b = bTables[id], a = aTables[id];
    if (!b) {
      add({ type: "TABLE_ADDED", entity: "table", subject: a.name || id, entityId: id,
        to: a.state, severity: a.state === "cross-bucket" ? "high" : a.state === "ok" ? "info" : "warn",
        detail: `table added in ${a.state} state` });
      continue;
    }
    if (!a) {
      add({ type: "TABLE_REMOVED", entity: "table", subject: b.name || id, entityId: id,
        from: b.state, severity: "warn", detail: "table removed" });
      continue;
    }
    if (b.state !== a.state)
      add({ type: "TABLE_STATE_CHANGED", entity: "table", subject: a.name || id, entityId: id,
        from: b.state, to: a.state, severity: a.state === "cross-bucket" ? "high" : a.state === "ok" ? "info" : "warn",
        detail: `table became ${a.state}` });
    for (const field of ["writers", "readers"]) {
      const beforeSet = new Set(b[field] || []), afterSet = new Set(a[field] || []);
      const singular = field === "writers" ? "WRITER" : "READER";
      for (const agent of stableList(afterSet)) if (!beforeSet.has(agent))
        add({ type: `${singular}_ADDED`, entity: "table", subject: a.name || id, entityId: id,
          related: [agent], detail: `${agent} started ${field === "writers" ? "writing" : "reading"} this table` });
      for (const agent of stableList(beforeSet)) if (!afterSet.has(agent))
        add({ type: `${singular}_REMOVED`, entity: "table", subject: a.name || id, entityId: id,
          related: [agent], severity: "warn", detail: `${agent} stopped ${field === "writers" ? "writing" : "reading"} this table` });
    }
  }
  const edgeMap = (snapshot) => new Map((snapshot.edges?.calls || []).map((e) => [`${e.from}\u0000${e.to}`, e]));
  const bCalls = edgeMap(before), aCalls = edgeMap(after);
  for (const key of stableList([...bCalls.keys(), ...aCalls.keys()])) {
    const b = bCalls.get(key), a = aCalls.get(key);
    const [from, to] = key.split("\u0000"), subject = `${from} -> ${to}`;
    if (!b) add({ type: "CALL_EDGE_ADDED", entity: "call-edge", subject, entityId: key,
      related: [from, to], to: a.callSites, detail: `new dependency with ${a.callSites} static call site${a.callSites === 1 ? "" : "s"}` });
    else if (!a) add({ type: "CALL_EDGE_REMOVED", entity: "call-edge", subject, entityId: key,
      related: [from, to], from: b.callSites, detail: "cross-agent dependency removed" });
    else if (b.callSites !== a.callSites) {
      const delta = a.callSites - b.callSites;
      add({ type: "CALL_SITES_CHANGED", entity: "call-edge", subject, entityId: key,
        related: [from, to], from: b.callSites, to: a.callSites, delta,
        severity: delta > 0 ? "warn" : "info", detail: `static coupling ${delta > 0 ? "increased" : "decreased"} by ${Math.abs(delta)} call site${Math.abs(delta) === 1 ? "" : "s"}` });
    }
  }
  const anomalyMap = (snapshot) => new Map((snapshot.anomalies || []).map((a) => [a.id || `${a.type}:${a.subject}`, a]));
  const bAnomalies = anomalyMap(before), aAnomalies = anomalyMap(after);
  for (const id of stableList([...bAnomalies.keys(), ...aAnomalies.keys()])) {
    const b = bAnomalies.get(id), a = aAnomalies.get(id);
    if (!b) add({ type: "ANOMALY_INTRODUCED", entity: "anomaly", subject: a.displaySubject || a.subject,
      entityId: id, severity: a.sev, detail: `${a.type}: ${a.detail}` });
    else if (!a) add({ type: "ANOMALY_RESOLVED", entity: "anomaly", subject: b.displaySubject || b.subject,
      entityId: id, severity: "info", detail: `${b.type} resolved` });
  }
  const rank = { high: 0, warn: 1, info: 2 };
  events.sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3)
    || a.type.localeCompare(b.type) || a.subject.localeCompare(b.subject));
  const countKeys = stableList([...Object.keys(before.counts || {}), ...Object.keys(after.counts || {})]);
  const counts = stableObject(countKeys.map((key) => [key, {
    before: before.counts?.[key] || 0, after: after.counts?.[key] || 0,
    delta: (after.counts?.[key] || 0) - (before.counts?.[key] || 0),
  }]));
  const introduced = events.filter((e) => e.type === "ANOMALY_INTRODUCED");
  const resolved = events.filter((e) => e.type === "ANOMALY_RESOLVED");
  return {
    kind: "arachne-architecture-diff", schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    before: { capturedAt: before.capturedAt, analysisHash: before.analysisHash, source: before.source },
    after: { capturedAt: after.capturedAt, analysisHash: after.analysisHash, source: after.source },
    counts, events,
    summary: {
      changes: events.length,
      introducedAnomalies: introduced.length,
      resolvedAnomalies: resolved.length,
      newHigh: introduced.filter((e) => e.severity === "high").length,
      resolvedHigh: resolved.filter((e) => bAnomalies.get(e.entityId)?.sev === "high").length,
      addedTables: events.filter((e) => e.type === "TABLE_ADDED").length,
      removedTables: events.filter((e) => e.type === "TABLE_REMOVED").length,
      addedAgents: events.filter((e) => e.type === "AGENT_ADDED").length,
      removedAgents: events.filter((e) => e.type === "AGENT_REMOVED").length,
      maxCallSiteIncrease: Math.max(0, ...events.filter((e) => e.type === "CALL_SITES_CHANGED").map((e) => e.delta || 0)),
    },
  };
}
function evaluatePolicies(diff, policies, maxCallSiteIncrease) {
  const failures = [];
  const has = (name) => policies.includes(name);
  for (const event of diff.events) {
    if (has("new-high") && event.type === "ANOMALY_INTRODUCED" && event.severity === "high") failures.push(event);
    else if (has("new-anomaly") && event.type === "ANOMALY_INTRODUCED") failures.push(event);
    else if (has("table-regression") && ((event.type === "TABLE_STATE_CHANGED" && event.to !== "ok")
      || (event.type === "TABLE_ADDED" && event.to !== "ok"))) failures.push(event);
    else if (has("new-orphaned") && ["TABLE_STATE_CHANGED", "TABLE_ADDED"].includes(event.type) && event.to === "orphaned") failures.push(event);
    else if (has("new-starved") && ["TABLE_STATE_CHANGED", "TABLE_ADDED"].includes(event.type) && event.to === "starved") failures.push(event);
    else if (has("call-site-increase") && event.type === "CALL_SITES_CHANGED"
      && event.delta > (maxCallSiteIncrease ?? 0)) failures.push(event);
  }
  return failures;
}
function printDiff(diff) {
  console.log(`Arachne architecture diff: ${diff.before.capturedAt} -> ${diff.after.capturedAt}`);
  const deltas = ["tables", "agents", "functions", "anomalies", "high"]
    .filter((key) => diff.counts[key])
    .map((key) => `${key} ${diff.counts[key].delta >= 0 ? "+" : ""}${diff.counts[key].delta}`);
  console.log(`Counts: ${deltas.join(" | ")}`);
  console.log(`Changes: ${diff.summary.changes} | new high: ${diff.summary.newHigh} | resolved anomalies: ${diff.summary.resolvedAnomalies}`);
  for (const event of diff.events) console.log(`  ${event.severity === "high" ? "!" : event.severity === "warn" ? "~" : "+"} ${describeEvent(event)}`);
}

if (COMMAND === "diff") {
  if (POSITIONAL.length !== 2) {
    console.error("Usage: arachne diff <before.json> <after.json> [--json] [--output <diff.json>] [--ci]");
    process.exit(2);
  }
  try {
    const diff = diffSnapshots(readSnapshot(path.resolve(ROOT, POSITIONAL[0])), readSnapshot(path.resolve(ROOT, POSITIONAL[1])));
    if (OUTPUT_PATH) {
      const out = path.resolve(ROOT, OUTPUT_PATH);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(diff, null, 2) + "\n");
    }
    if (FLAGS.has("--json")) console.log(JSON.stringify(diff, null, 2)); else printDiff(diff);
    if (CI) {
      const policies = stableList((FAIL_ON_ARG || "new-high").split(",").map((x) => x.trim()).filter(Boolean));
      const max = MAX_CALL_SITE_INCREASE_ARG == null ? null : Number(MAX_CALL_SITE_INCREASE_ARG);
      const failures = evaluatePolicies(diff, policies, Number.isFinite(max) ? max : null);
      if (failures.length) {
        console.error(`CI policy failed: ${failures.length} regression${failures.length === 1 ? "" : "s"}.`);
        process.exit(1);
      }
    }
    process.exit(0);
  } catch (e) {
    console.error(`Arachne diff failed: ${e.message}`);
    process.exit(2);
  }
}

// ───────────────────────────── config ─────────────────────────────
// Everything repo-specific lives here. Drop an `arachne.config.json` at the
// project root to retarget Arachne at a different codebase; anything you omit
// falls back to these (GovParti-flavoured) defaults. Note: writePattern must
// capture the table name in its LAST group; readPattern in group 1.
const DEFAULTS = {
  // Roots are auto-detected when none of these exist (see ROOTS below), so the
  // tool works on any repo with no config.
  roots: ["workers", "server"],
  skipDirs: [
    "node_modules", ".git", "dist", "server_dist", "test-results", "coverage", ".expo", "build", "__snapshots__",
    ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "site-packages", ".tox",
    "target", "vendor", "out", ".next", ".nuxt", ".svelte-kit", ".cache", ".idea", ".vscode",
  ],
  codeExt: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".py"],
  schemaHint: "schema",                                  // import path substring => named imports are tables
  // Patterns are language-specific (last capture group = table) so JS keywords
  // and Python imports can't be mistaken for SQL. Table names are canonicalised,
  // so the camelCase Drizzle name and snake_case SQL name land on one node.
  writePatterns: ["db\\s*\\.\\s*(insert|update|delete)\\s*\\(\\s*([A-Za-z_$][\\w$]*)"],   // Drizzle (TS/JS)
  readPatterns: ["\\.from\\s*\\(\\s*([A-Za-z_$][\\w$]*)"],                                 // Drizzle .from(table)
  pyWritePatterns: ["INSERT\\s+INTO\\s+([a-z_][a-z0-9_]*)", "\\bUPDATE\\s+([a-z_][a-z0-9_]*)"], // uppercase SQL only
  pyReadPatterns: ["\\bFROM\\s+([a-z_][a-z0-9_]*)", "\\bJOIN\\s+([a-z_][a-z0-9_]*)"],           // uppercase SQL only
  severedAnchors: [],                                    // retired DBs/strands to flag (opt-in, e.g. ["helium"])
  scheduleFile: "server/scheduler.ts",                   // optional cadence source ({ name, intervalMs })
  outDir: "docs/handover",                               // where the reports are written
  historyDir: "docs/handover/arachne-history",           // versioned JSON snapshots, one per report run
  historyMaxPoints: 90,                                   // runs embedded in HTML history views
  ciFailOn: ["new-high"],                                 // policies used by --ci
  ciMaxCallSiteIncrease: null,                            // threshold used by call-site-increase policy
  buckets: [
    { match: "workers/agents/", name: "agents", agentSeg: 2 },
    { match: "workers/scrapers/", name: "scrapers", agentSeg: 2 },
    { match: "workers/crawlers/", name: "crawlers", agentSeg: 2 },
    { match: "workers/housekeeping/", name: "housekeeping", agentSeg: 2 },
    { match: "workers/verifiers/", name: "verifiers", agentSeg: 2, agentPrefix: "verifiers/" },
    { match: "workers/_shared/", name: "_shared", agentFixed: "_shared" },
    { match: "server/", name: "server(legacy)", agentSeg: 1, agentPrefix: "server/" },
  ],
  annotateBuckets: ["agents", "scrapers", "crawlers", "housekeeping"],
  manifestExclude: [],                                   // agents to drop from the per-agent manifest (exact match or path prefix)
};
const CONFIG = (() => {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(ROOT, "arachne.config.json"), "utf8")) }; }
  catch { return DEFAULTS; }
})();
const SKIP_DIRS = new Set(CONFIG.skipDirs);
const CODE_EXT = new Set(CONFIG.codeExt);
const ROOTS = (() => {
  if (CLI_ROOTS.length) return CLI_ROOTS;                 // explicit positional roots win
  const present = CONFIG.roots.filter((r) => { try { return fs.statSync(path.join(ROOT, r)).isDirectory(); } catch { return false; } });
  if (present.length) return present;                     // configured roots that actually exist
  // none exist here → auto-detect top-level source dirs so the tool works anywhere
  let dirs = [];
  try {
    dirs = fs.readdirSync(ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
      .map((e) => e.name);
  } catch {}
  const auto = dirs.length ? dirs : ["."];
  if (MODE === "report")
    console.error(`No ${CONFIG.roots.join("/")} dir here — auto-detected roots: ${auto.join(", ")}. Set "roots" in arachne.config.json to narrow.`);
  return auto;
})();

// ───────────────────────────── file walk ─────────────────────────────
function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full, out);
    } else if (CODE_EXT.has(path.extname(e.name))) {
      out.push(full);
    }
  }
  return out;
}

// ─────────────────────── bucket / agent identity (config-driven) ───────────────────────
function bucketDefOf(rel) { return CONFIG.buckets.find((b) => rel.startsWith(b.match)) || { name: "other" }; }
function bucketOf(rel) { return bucketDefOf(rel).name; }
function agentOf(rel) {
  const b = bucketDefOf(rel);
  if (b.agentFixed) return b.agentFixed;
  if (b.name === "other") return path.dirname(rel);
  const base = rel.split("/")[b.agentSeg] || b.name;
  return (b.agentPrefix || "") + base;
}
const norm = (s) => s.toLowerCase().replace(/agent$|watcher$/i, "").replace(/[^a-z0-9]/g, "");

// ───────────────────────────── regexes (config-driven where repo-specific) ─────────────────────────────
const reSchemaImport = new RegExp(`import\\s*(?:type\\s*)?\\{([^}]*)\\}\\s*from\\s*['"][^'"]*${CONFIG.schemaHint}[^'"]*['"]`, "g");
const reWrites = CONFIG.writePatterns.map((p) => new RegExp(p, "g"));
const reFroms = CONFIG.readPatterns.map((p) => new RegExp(p, "g"));
const rePyWrites = (CONFIG.pyWritePatterns || []).map((p) => new RegExp(p, "g"));
const rePyFroms = (CONFIG.pyReadPatterns || []).map((p) => new RegExp(p, "g"));
const reFnDecl = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g;
const reFnConst = /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g;
const rePyDef = /def\s+([A-Za-z_]\w*)\s*\(/g;                       // Python functions
const reCall = /([A-Za-z_$][\w$]*)\s*\(/g;
const reHelium = CONFIG.severedAnchors.length ? new RegExp(CONFIG.severedAnchors.join("|"), "i") : null;
// canonical table identity: collapse case + underscores so camelCase (Drizzle)
// and snake_case (SQL) names for the same physical table unify on one node.
const canon = (s) => s.toLowerCase().replace(/_/g, "");
const tableDisplay = new Map();   // canon -> nicest display name seen
function setDisplay(key, raw) {
  const cur = tableDisplay.get(key);
  // prefer a camelCase form (has an uppercase letter) over snake/all-lower
  if (!cur || (/[A-Z]/.test(raw) && !/[A-Z]/.test(cur))) tableDisplay.set(key, raw);
}
const disp = (k) => tableDisplay.get(k) || k;
// loop variables / generics that get captured as a table name but aren't tables
const TABLE_STOP = new Set([
  "table", "tbl", "t", "target", "schema", "tableName", "name", "db", "this",
  "x", "row", "rows", "data", "item", "self", "obj", "entry", "record",
]);
const STUB_HINTS = [
  /return\s*\[\s*\]\s*;?\s*}/, /return\s+null\s*;?\s*}/,
  /not\s*impl/i, /notImpl/, /throw\s+new\s+Error\(\s*['"`][^'"`]*not\s+impl/i,
];
function captureBody(src, fromIdx) {
  const open = src.indexOf("{", fromIdx);
  return open === -1 ? "" : src.slice(open, open + 220);
}

// ───────────────────── cadence registry (from scheduler) ─────────────────────
function humanMs(ms) {
  const m = ms / 60000, h = m / 60, d = h / 24;
  if (d >= 1) return `${+d.toFixed(d < 10 ? 1 : 0)}d`;
  if (h >= 1) return `${+h.toFixed(1)}h`;
  return `${Math.round(m)}min`;
}
function parseCadences() {
  const reg = new Map();   // normalized name -> { name, ms, human }
  const file = path.join(ROOT, CONFIG.scheduleFile);
  let src; try { src = fs.readFileSync(file, "utf8"); } catch { return reg; }
  // { name: "x", intervalMs: 6 * 60 * 60 * 1000, ... }
  for (const m of src.matchAll(/name:\s*["']([^"']+)["'][^}]*?intervalMs:\s*([0-9*\s]+?)\s*,/g)) {
    const name = m[1];
    let ms = 0;
    try { ms = Function(`"use strict";return (${m[2]})`)(); } catch { ms = 0; }
    if (ms > 0) reg.set(norm(name), { name, ms, human: humanMs(ms) });
  }
  // CONDITIONAL_AGENTS: { name|key: "x", ... cadence: "30d" }
  for (const m of src.matchAll(/["'](?:name|key)["']?\s*:\s*["']([^"']+)["'][^}]*?cadence:\s*["']([^"']+)["']/g))
    if (!reg.has(norm(m[1]))) reg.set(norm(m[1]), { name: m[1], ms: 0, human: m[2] });
  return reg;
}
const cadenceReg = parseCadences();
// best-effort fuzzy join: agent folder name -> fastest matching scheduler cadence
function cadenceForAgent(agent) {
  const a = norm(agent.replace(/^server\//, "").replace(/^verifiers\//, ""));
  if (!a) return null;
  let best = null;
  for (const [k, v] of cadenceReg) {
    if (k === a || k.startsWith(a) || a.startsWith(k)) {
      if (!best || (v.ms && (!best.ms || v.ms < best.ms))) best = v;
    }
  }
  return best;
}

// ───────────────────────────── pass 1: collect ─────────────────────────────
const tableWrites = new Map();   // table -> Map(agent -> {bucket, files:Set})
const definedFns = [];           // {name, rel, bucket, agent, stub}
const fnOwner = new Map();        // fn name -> agent (first definer wins)
const readSites = [];            // {token, agent}      (resolved in pass 2)
const callSites = [];            // {name, agent}       (resolved in pass 2)
const heliumHits = [];
const verifierWrites = [];
const schemaTables = new Set();
const bucketInventory = new Map();
const agentFiles = new Map();    // agent -> count

const files = ROOTS.flatMap((r) => walk(path.join(ROOT, r)));

for (const abs of files) {
  const rel = path.relative(ROOT, abs).split(path.sep).join("/");
  const bucket = bucketOf(rel);
  const agent = agentOf(rel);
  if (!bucketInventory.has(bucket)) bucketInventory.set(bucket, new Set());
  bucketInventory.get(bucket).add(agent);
  agentFiles.set(agent, (agentFiles.get(agent) || 0) + 1);

  let src; try { src = fs.readFileSync(abs, "utf8"); } catch { continue; }
  const isPy = rel.endsWith(".py");
  const wPats = isPy ? rePyWrites : reWrites;
  const rPats = isPy ? rePyFroms : reFroms;

  for (const m of src.matchAll(reSchemaImport))
    m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean)
      .forEach((t) => { const k = canon(t); schemaTables.add(k); setDisplay(k, t); });

  for (const re of wPats) for (const m of src.matchAll(re)) {
    const raw = m[m.length - 1];                  // table is the last capture group
    if (!raw || TABLE_STOP.has(raw)) continue;    // skip loop vars like db.insert(table)
    const key = canon(raw);
    schemaTables.add(key); setDisplay(key, raw);
    if (!tableWrites.has(key)) tableWrites.set(key, new Map());
    const byAgent = tableWrites.get(key);
    if (!byAgent.has(agent)) byAgent.set(agent, { bucket, files: new Set() });
    byAgent.get(agent).files.add(rel);
    if (bucket === "verifiers" && !/quarantine|flag/i.test(raw))
      verifierWrites.push({ agent, table: raw, rel });
  }

  for (const re of rPats) for (const m of src.matchAll(re)) readSites.push({ token: canon(m[m.length - 1]), agent });

  for (const re of [reFnDecl, reFnConst, rePyDef]) {
    for (const m of src.matchAll(re)) {
      const stub = STUB_HINTS.some((h) => h.test(captureBody(src, m.index)));
      definedFns.push({ name: m[1], rel, bucket, agent, stub });
      if (!fnOwner.has(m[1])) fnOwner.set(m[1], agent);
    }
  }

  for (const m of src.matchAll(reCall)) callSites.push({ name: m[1], agent });

  if (reHelium) {
    const hit = src.match(reHelium);
    if (hit) heliumHits.push({
      rel, bucket, anchor: hit[0],
      near: /(db|DATABASE_URL|insert|update|delete|pool)/.test(src),
    });
  }
}

// ───────────────────── pass 2: resolve reads + call edges ─────────────────────
const tableReads = new Map();    // table -> Set(agent)
for (const { token, agent } of readSites) {
  if (!schemaTables.has(token)) continue;          // filters Buffer.from, etc.
  if (!tableReads.has(token)) tableReads.set(token, new Set());
  tableReads.get(token).add(agent);
}

const calledNames = new Set(callSites.map((c) => c.name));
const callEdges = new Map();     // "caller→owner" -> weight
for (const { name, agent } of callSites) {
  const owner = fnOwner.get(name);
  if (!owner || owner === agent) continue;          // built-ins & self-calls dropped
  const key = `${agent} ${owner}`;
  callEdges.set(key, (callEdges.get(key) || 0) + 1);
}

// ───────────────────────────── anomalies ─────────────────────────────
const anomalies = [];
const allTables = new Set([...tableWrites.keys(), ...tableReads.keys()]);

for (const table of allTables) {
  const writers = tableWrites.get(table);
  const readers = tableReads.get(table);
  const wAgents = writers ? [...writers.keys()] : [];
  const buckets = new Set(wAgents.map((a) => writers.get(a).bucket));

  if (wAgents.length > 1)
    anomalies.push({ sev: "warn", type: "MULTI_WRITER", subject: table,
      detail: `${wAgents.length} writers: ${wAgents.join(", ")}` });
  if (buckets.size > 1)
    anomalies.push({ sev: "high", type: "MULTI_BUCKET_WRITER", subject: table,
      detail: `written from ${buckets.size} buckets: ${[...buckets].join(", ")}` });
  if (writers && !readers)
    anomalies.push({ sev: "warn", type: "ORPHANED_TABLE", subject: table,
      detail: `written by ${wAgents.join(", ")} but never read — dead data?` });
  if (readers && !writers)
    anomalies.push({ sev: "warn", type: "STARVED_TABLE", subject: table,
      detail: `read by ${[...readers].join(", ")} but never written — always empty/stale?` });
}
for (const v of verifierWrites)
  anomalies.push({ sev: "high", type: "VERIFIER_WRITE", subject: v.table,
    detail: `verifier ${v.agent} writes a non-quarantine table (${v.rel})` });
for (const h of heliumHits)
  anomalies.push({ sev: h.near ? "high" : "info", type: "SEVERED_ANCHOR", subject: h.rel,
    detail: h.near ? `${h.anchor} referenced in a db/connection context` : `lingering ${h.anchor} reference` });
for (const f of definedFns)
  if (f.stub)
    anomalies.push({ sev: "warn", type: "STUB_FUNCTION", subject: f.name,
      detail: `trivial / gutted body in ${f.rel}` });

// low-confidence orphan functions (regex call-tracking is approximate)
const candidates = [];
const seenOrphan = new Set();
for (const f of definedFns) {
  if (f.stub || calledNames.has(f.name) || seenOrphan.has(f.name)) continue;
  seenOrphan.add(f.name);
  candidates.push({ type: "ORPHAN_FUNCTION", subject: f.name, detail: `defined in ${f.rel}, no call seen` });
}

const sevRank = { high: 0, warn: 1, info: 2 };
anomalies.sort((a, b) => sevRank[a.sev] - sevRank[b.sev] || a.type.localeCompare(b.type));

// ───────────────────────────── render ─────────────────────────────
const capturedAtDate = new Date(process.env.ARACHNE_TIMESTAMP || Date.now());
if (Number.isNaN(capturedAtDate.valueOf())) throw new Error("ARACHNE_TIMESTAMP must be a valid date/time");
const capturedAt = capturedAtDate.toISOString();
const stamp = capturedAt.slice(0, 10);
const counts = {
  files: files.length,
  agents: [...agentFiles.keys()].length,
  tables: allTables.size,
  functions: definedFns.length,
  anomalies: anomalies.length,
  high: anomalies.filter((a) => a.sev === "high").length,
  candidates: candidates.length,
  scheduled: cadenceReg.size,
  callEdges: callEdges.size,
};
function stateForTable(table) {
  const writers = tableWrites.get(table);
  const readers = tableReads.get(table);
  const writerNames = writers ? [...writers.keys()] : [];
  const buckets = new Set(writerNames.map((agent) => writers.get(agent).bucket));
  return writerNames.length && !readers?.size ? "orphaned" : !writerNames.length && readers?.size ? "starved"
    : buckets.size > 1 ? "cross-bucket" : writerNames.length > 1 ? "multi-writer" : "ok";
}
function gitValue(args) {
  try { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; }
  catch { return null; }
}
const sourceCommit = process.env.GITHUB_SHA || process.env.CI_COMMIT_SHA || process.env.BUILD_SOURCEVERSION || gitValue(["rev-parse", "HEAD"]);
const sourceBranch = process.env.GITHUB_REF_NAME || process.env.CI_COMMIT_REF_NAME || process.env.BUILD_SOURCEBRANCHNAME
  || gitValue(["branch", "--show-current"]);
const agentBucket = {};
for (const [bucket, set] of bucketInventory) for (const agent of set) agentBucket[agent] = bucket;
const callEdgeList = [...callEdges.entries()].map(([key, callSites]) => {
  const [from, to] = key.split(" ");
  return { from, to, callSites };
}).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
const writeEdgeList = [];
for (const [table, byAgent] of tableWrites) for (const [agent, meta] of byAgent)
  writeEdgeList.push({ agent, table, tableName: disp(table), files: stableList(meta.files) });
writeEdgeList.sort((a, b) => a.agent.localeCompare(b.agent) || a.table.localeCompare(b.table));
const readEdgeList = [];
for (const [table, readers] of tableReads) for (const agent of readers)
  readEdgeList.push({ agent, table, tableName: disp(table) });
readEdgeList.sort((a, b) => a.agent.localeCompare(b.agent) || a.table.localeCompare(b.table));
const functionsByAgent = new Map();
for (const fn of definedFns) {
  if (!functionsByAgent.has(fn.agent)) functionsByAgent.set(fn.agent, []);
  functionsByAgent.get(fn.agent).push(fn.name);
}
const snapshotAgents = stableObject([...agentFiles.keys()].map((agent) => {
  const cadence = cadenceForAgent(agent);
  return [agent, {
    bucket: agentBucket[agent] || "other",
    files: agentFiles.get(agent) || 0,
    cadence: cadence ? { name: cadence.name || null, human: cadence.human, ms: cadence.ms || null } : null,
    writes: stableList(writeEdgeList.filter((edge) => edge.agent === agent).map((edge) => edge.tableName)),
    reads: stableList(readEdgeList.filter((edge) => edge.agent === agent).map((edge) => edge.tableName)),
    callsOut: callEdgeList.filter((edge) => edge.from === agent).map((edge) => ({ agent: edge.to, callSites: edge.callSites })),
    calledBy: callEdgeList.filter((edge) => edge.to === agent).map((edge) => ({ agent: edge.from, callSites: edge.callSites })),
    functions: stableList(functionsByAgent.get(agent) || []),
  }];
}));
const snapshotTables = stableObject([...allTables].map((table) => {
  const writers = tableWrites.get(table) ? stableList(tableWrites.get(table).keys()) : [];
  const readers = tableReads.get(table) ? stableList(tableReads.get(table)) : [];
  const cadence = writers.map(cadenceForAgent).filter(Boolean).sort((a, b) => (a.ms || 1e18) - (b.ms || 1e18))[0];
  return [table, {
    id: table,
    name: disp(table),
    writers,
    readers,
    buckets: stableList(writers.map((agent) => agentBucket[agent] || "other")),
    cadence: cadence ? { name: cadence.name || null, human: cadence.human, ms: cadence.ms || null } : null,
    state: stateForTable(table),
  }];
}));
const snapshotAnomalies = anomalies.map((a) => ({
  id: `${a.type}:${a.subject}`,
  ...a,
  displaySubject: allTables.has(a.subject) ? disp(a.subject) : a.subject,
}));
const snapshotCandidates = candidates.map((candidate) => ({ id: `${candidate.type}:${candidate.subject}`, ...candidate }));
const snapshotCore = {
  roots: stableList(ROOTS.map((root) => root.split(path.sep).join("/"))),
  counts,
  agents: snapshotAgents,
  tables: snapshotTables,
  edges: { writes: writeEdgeList, reads: readEdgeList, calls: callEdgeList },
  anomalies: snapshotAnomalies,
  candidates: snapshotCandidates,
};
const currentSnapshot = {
  kind: "arachne-architecture-snapshot",
  schemaVersion: SNAPSHOT_SCHEMA_VERSION,
  tool: { name: "arachne-web", version: ARACHNE_VERSION },
  capturedAt,
  stamp,
  source: { commit: sourceCommit, branch: sourceBranch },
  analysisHash: analysisHash(snapshotCore),
  ...snapshotCore,
};
const historyDir = path.resolve(ROOT, CONFIG.historyDir || path.join(CONFIG.outDir, "arachne-history"));

if (COMMAND === "snapshot") {
  const out = OUTPUT_PATH === "-" ? null : path.resolve(ROOT, OUTPUT_PATH || path.join(historyDir, snapshotFileName(currentSnapshot)));
  if (out) {
    writeSnapshot(out, currentSnapshot);
    console.log(`Snapshot: ${path.relative(ROOT, out)} (${currentSnapshot.analysisHash.slice(0, 12)})`);
  } else console.log(JSON.stringify(currentSnapshot, null, 2));
  process.exit(0);
}

const storedSnapshots = FLAGS.has("--no-history") ? [] : loadSnapshots(historyDir);
let baselineSnapshot = storedSnapshots.at(-1) || null;
if (BASELINE_PATH) {
  try { baselineSnapshot = readSnapshot(path.resolve(ROOT, BASELINE_PATH)); }
  catch (e) { console.error(`Could not read --baseline: ${e.message}`); process.exit(2); }
}
const currentDiff = baselineSnapshot ? diffSnapshots(baselineSnapshot, currentSnapshot) : null;

if (CI) {
  if (!baselineSnapshot) {
    console.error("Arachne CI needs a baseline snapshot. Pass --baseline <snapshot.json> or commit historyDir.");
    process.exit(2);
  }
  const configured = Array.isArray(CONFIG.ciFailOn) ? CONFIG.ciFailOn : ["new-high"];
  const policies = stableList(FAIL_ON_ARG ? FAIL_ON_ARG.split(",").map((x) => x.trim()).filter(Boolean) : configured);
  const rawMax = MAX_CALL_SITE_INCREASE_ARG ?? CONFIG.ciMaxCallSiteIncrease;
  const maxCallSiteIncrease = rawMax == null ? null : Number(rawMax);
  if (rawMax != null && !Number.isFinite(maxCallSiteIncrease)) {
    console.error("--max-call-site-increase must be a number");
    process.exit(2);
  }
  if (maxCallSiteIncrease != null && !policies.includes("call-site-increase")) policies.push("call-site-increase");
  printDiff(currentDiff);
  if (OUTPUT_PATH) {
    const out = path.resolve(ROOT, OUTPUT_PATH);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(currentDiff, null, 2) + "\n");
  }
  const failures = evaluatePolicies(currentDiff, policies, maxCallSiteIncrease);
  if (failures.length) {
    console.error(`CI policy failed (${policies.join(", ")}):`);
    for (const event of failures) console.error(`  ${describeEvent(event)}`);
    process.exit(1);
  }
  console.log(`CI policy passed (${policies.join(", ") || "no policies"}).`);
  process.exit(0);
}

function buildHistoryPayload(stored, current) {
  const snapshots = [...stored.filter((s) => s.capturedAt !== current.capturedAt || s.analysisHash !== current.analysisHash), current]
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  const entityMeta = { agents: {}, tables: {} };
  for (const snapshot of snapshots) {
    for (const name of Object.keys(snapshot.agents || {}))
      if (!entityMeta.agents[name]) entityMeta.agents[name] = { firstSeen: snapshot.capturedAt, lastChanged: snapshot.capturedAt };
    for (const table of Object.values(snapshot.tables || {}))
      if (!entityMeta.tables[table.name]) entityMeta.tables[table.name] = { firstSeen: snapshot.capturedAt, lastChanged: snapshot.capturedAt };
  }
  const events = [];
  for (let i = 1; i < snapshots.length; i++) {
    const before = snapshots[i - 1], after = snapshots[i], diff = diffSnapshots(before, after);
    for (const event of diff.events) {
      const timed = { ...event, fromCapturedAt: before.capturedAt, capturedAt: after.capturedAt };
      events.push(timed);
      if (event.entity === "agent" && entityMeta.agents[event.subject]) entityMeta.agents[event.subject].lastChanged = after.capturedAt;
      if (event.entity === "table" && entityMeta.tables[event.subject]) entityMeta.tables[event.subject].lastChanged = after.capturedAt;
      for (const related of event.related || []) if (entityMeta.agents[related]) entityMeta.agents[related].lastChanged = after.capturedAt;
    }
  }
  const maxPoints = Math.max(2, Number(CONFIG.historyMaxPoints) || 90);
  const visible = snapshots.slice(-maxPoints);
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    points: visible.map((snapshot) => ({
      capturedAt: snapshot.capturedAt,
      analysisHash: snapshot.analysisHash,
      source: snapshot.source,
      counts: snapshot.counts,
    })),
    events: events.slice(-5000),
    entities: entityMeta,
    currentDiff,
  };
}
const historyPayload = buildHistoryPayload(storedSnapshots, currentSnapshot);
const tbl = (rows) => rows.map((r) => "| " + r.join(" | ") + " |").join("\n");
const sevIcon = { high: "🔴", warn: "🟠", info: "⚪" };

// view 1 — anomaly table
const anomalyView = anomalies.length
  ? tbl([["", "Type", "Subject", "Detail"], ["---", "---", "---", "---"],
      ...anomalies.map((a) => [sevIcon[a.sev], a.type, "`" + disp(a.subject) + "`", a.detail])])
  : "_No anomalies — every strand is anchored and evenly tensioned._";

// view 2 — data-flow web (only tables touching an anomaly, to stay legible)
function dataFlowWeb() {
  const pool = FOCUS ? anomalies.filter((a) => a.sev === "high") : anomalies;
  const flagged = new Set(pool.filter((a) => tableWrites.has(a.subject)).map((a) => a.subject));
  const lines = ["graph LR"];
  if (!flagged.size) return lines.concat('  ok["✶ no table anomalies ✶"]').join("\n");
  const writeIdx = [], readIdx = [];
  let edge = 0, i = 0;
  for (const table of flagged) {
    const t = `t${i++}`;
    lines.push(`  ${t}(["${disp(table)}"]):::tbl`);
    for (const agent of tableWrites.get(table).keys()) {
      lines.push(`  ${"a_" + agent.replace(/\W/g, "_")}["${agent}"]:::agent --> ${t}`);
      writeIdx.push(edge++);
    }
    for (const reader of tableReads.get(table) || []) {
      lines.push(`  ${t} -.-> ${"a_" + reader.replace(/\W/g, "_")}["${reader}"]:::agent`);
      readIdx.push(edge++);
    }
  }
  lines.push("  classDef tbl fill:#ffd6d6,stroke:#c00,stroke-width:2px,color:#7a0000;");
  lines.push("  classDef agent fill:#e7efff,stroke:#5577aa,color:#0b2a4a;");
  if (writeIdx.length) lines.push(`  linkStyle ${writeIdx.join(",")} stroke:#dd1133,stroke-width:2px;`);
  if (readIdx.length) lines.push(`  linkStyle ${readIdx.join(",")} stroke:#1577d6,stroke-width:1.5px,stroke-dasharray:5 4;`);
  return lines.join("\n");
}

// view 3 — call web (who talks to whom), top edges only
function callWeb() {
  const top = [...callEdges.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
  const lines = ["graph LR"];
  if (!top.length) return lines.concat('  ok["no cross-agent calls resolved"]').join("\n");
  for (const [key, w] of top) {
    const [from, to] = key.split(" ");
    lines.push(`  ${"n_" + from.replace(/\W/g, "_")}["${from}"]:::node ==>|${w}| ${"n_" + to.replace(/\W/g, "_")}["${to}"]:::node`);
  }
  lines.push("  classDef node fill:#eef3ee,stroke:#5a7a5a,color:#13301a;");
  return lines.join("\n");
}

// view 4 — table lifecycle + cadence (the scaling view)
function lifecycleView() {
  const rows = [["Table", "Writers", "Readers", "Cadence", "State"], ["---", "---", "---", "---", "---"]];
  for (const table of [...allTables].sort()) {
    const writers = tableWrites.get(table);
    const readers = tableReads.get(table);
    const wAgents = writers ? [...writers.keys()] : [];
    const cad = wAgents.map(cadenceForAgent).filter(Boolean).sort((a, b) => (a.ms || 1e18) - (b.ms || 1e18))[0];
    const state = !readers ? "🟠 orphaned" : !writers ? "🟠 starved"
      : new Set(wAgents.map((a) => writers.get(a).bucket)).size > 1 ? "🔴 cross-bucket"
      : wAgents.length > 1 ? "🟠 multi-writer" : "🟢 ok";
    rows.push([
      "`" + disp(table) + "`",
      wAgents.length ? wAgents.slice(0, 3).join(", ") + (wAgents.length > 3 ? " …" : "") : "—",
      readers ? String(readers.size) : "—",
      cad ? cad.human : "—",
      state,
    ]);
  }
  return tbl(rows);
}

const web1 = dataFlowWeb();
const web2 = callWeb();
const historyRows = historyPayload.points.map((point, index, points) => {
  const previous = points[index - 1];
  const delta = previous ? point.counts.anomalies - previous.counts.anomalies : null;
  return [
    point.capturedAt.replace("T", " ").replace(/:\d\d\.\d\d\dZ$/, "Z"),
    String(point.counts.tables), String(point.counts.agents), String(point.counts.functions),
    String(point.counts.anomalies), String(point.counts.high),
    delta == null ? "baseline" : `${delta >= 0 ? "+" : ""}${delta} anomalies`,
    point.source?.commit ? `\`${point.source.commit.slice(0, 8)}\`` : "-",
  ];
});
const historyChangesMd = currentDiff?.events.length
  ? currentDiff.events.slice(0, 30).map((event) => `- **${event.type}** \`${event.subject}\` - ${event.detail}`).join("\n")
    + (currentDiff.events.length > 30 ? `\n- _...and ${currentDiff.events.length - 30} more changes in the explorer._` : "")
  : currentDiff ? "_No architectural changes from the selected baseline._"
    : "_First snapshot captured. Changes will appear after the next run._";
const historyView = `${tbl([
  ["Captured", "Tables", "Agents", "Functions", "Anomalies", "High", "Change", "Commit"],
  ["---", "---", "---", "---", "---", "---", "---", "---"],
  ...historyRows,
])}

### Since the previous snapshot

${historyChangesMd}`;

const inventoryView = tbl([["Bucket", "Agents", "Count"], ["---", "---", "---"],
  ...[...bucketInventory.entries()].sort((a, b) => b[1].size - a[1].size)
    .map(([b, s]) => [b, [...s].sort().slice(0, 8).join(", ") + (s.size > 8 ? " …" : ""), String(s.size)])]);

const md = `# Arachne — architecture web report

> Generated ${stamp} by \`arachne-web\` (deterministic, no LLM).
> Roots: ${ROOTS.map((r) => "\`" + r + "\`").join(", ")}.
> _Arachne weaves the codebase into a web and lights up the threads that do not look as they should._

> 🔎 **Interactive explorer:** open [\`arachne-explorer.html\`](./arachne-explorer.html) — filter the agent/table list and click any node to see its tables, functions, and weighted call neighbours, one legible ego-web at a time. (The static webs below are best for an overview / GitHub.)

## At a glance

| Files | Agents | Tables | Functions | Scheduled | Anomalies | High | Orphan candidates |
|---|---|---|---|---|---|---|---|
| ${counts.files} | ${counts.agents} | ${counts.tables} | ${counts.functions} | ${counts.scheduled} | ${counts.anomalies} | ${counts.high} | ${counts.candidates} |

## Architecture history

${historyView}

## Threads that do not look as they should

${anomalyView}

**Legend** — 🔴 high · 🟠 warning · ⚪ info. Types: **MULTI_BUCKET_WRITER** (table
written across bucket lines), **SEVERED_ANCHOR** (strand to a retired DB/strand
named in \`severedAnchors\`), **VERIFIER_WRITE** (audit-only agent mutating data), **MULTI_WRITER**
(no single owner), **ORPHANED_TABLE** (written, never read), **STARVED_TABLE**
(read, never written), **STUB_FUNCTION** (gutted body).

## Web 1 — data-flow (architecture × tables)

\`\`\`mermaid
${web1}
\`\`\`

## Web 2 — call graph (architecture × architecture: who talks to whom)

\`\`\`mermaid
${web2}
\`\`\`

## Web 3 — table lifecycle & cadence (architecture × tables × time)

${lifecycleView()}

## Bucket inventory

${inventoryView}

<details>
<summary>Low-confidence candidates — ${counts.candidates} possible orphan functions (regex call-tracking is approximate)</summary>

${candidates.length
  ? tbl([["Subject", "Detail"], ["---", "---"], ...candidates.slice(0, 30).map((c) => ["`" + c.subject + "`", c.detail])])
    + (candidates.length > 30 ? `\n\n_…and ${candidates.length - 30} more._` : "")
  : "_None._"}
</details>

---
_To regenerate: \`npx arachne-web\`._
`;

// ───────────── per-agent table manifest (the header block, generated) ─────────────
// Inverts the table graph to agent -> {writes, reads, cadence}. This is the
// "which tables does this agent touch" header you'd otherwise write by hand —
// derived deterministically, so it can't drift from the code.
const agentManifest = new Map();
function touch(agent) {
  if (!agentManifest.has(agent)) agentManifest.set(agent, { writes: new Set(), reads: new Set() });
  return agentManifest.get(agent);
}
for (const [table, byAgent] of tableWrites) for (const a of byAgent.keys()) touch(a).writes.add(table);
for (const [table, agents] of tableReads) for (const a of agents) touch(a).reads.add(table);

function manifestHeader(agent, m) {
  const cad = cadenceForAgent(agent);
  const w = [...m.writes].map(disp).sort(), r = [...m.reads].map(disp).sort();
  const lines = ["// ┌─ arachne: table manifest (generated — do not edit by hand) ─"];
  if (w.length) lines.push(`// │ writes:  ${w.join(", ")}`);
  if (r.length) lines.push(`// │ reads:   ${r.join(", ")}`);
  if (cad) lines.push(`// │ cadence: ${cad.human}${cad.name ? "  (" + cad.name + ")" : ""}`);
  lines.push("// └────────────────────────────────────────────────────────────");
  return lines.join("\n");
}

const manifestDoc = `# Arachne — per-agent table manifests

> Generated ${stamp}. The header block each agent could carry, derived from code
> (deterministic, no LLM). Paste at the top of the agent's entry file, or let a
> future \`--write\` mode apply them. If a hand-written header disagrees with the
> block here, the code moved and the header is stale.

${[...agentManifest.entries()]
  .filter(([a]) => !CONFIG.manifestExclude.some((x) => a === x || a.startsWith(x)))
  .sort((a, b) => (b[1].writes.size + b[1].reads.size) - (a[1].writes.size + a[1].reads.size))
  .map(([a, m]) => `### \`${a}\`\n\n\`\`\`ts\n${manifestHeader(a, m)}\n\`\`\``)
  .join("\n\n")}
`;

const outDir = path.join(ROOT, CONFIG.outDir);
const writeReports = MODE === "report" && !AGENT_TARGET;   // --check/--write/--agent must not mutate tracked report files
if (writeReports) fs.mkdirSync(outDir, { recursive: true });

// ───────── --offline: vendor Mermaid into the HTML so it renders with no network ─────────
// Resolves Mermaid from a LOCAL source first (explicit path, node_modules, tmp
// cache) and only fetches as a last resort. If it can't get it, it warns and
// falls back to the CDN so output is never broken.
const MERMAID_ESM = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
const OFFLINE = FLAGS.has("--offline");
const mermaidCache = path.join(os.tmpdir(), "arachne-mermaid-11.min.js");
async function resolveMermaid() {
  const cliPath = (ARGV.find((a) => a.startsWith("--mermaid=")) || "=").split("=").slice(1).join("=");
  const candidates = [
    CONFIG.mermaidJs && path.resolve(ROOT, CONFIG.mermaidJs),
    cliPath && path.resolve(ROOT, cliPath),
    path.join(ROOT, "node_modules/mermaid/dist/mermaid.min.js"),
    mermaidCache,
  ].filter(Boolean);
  for (const c of candidates) { try { const s = fs.readFileSync(c, "utf8"); if (s.length > 1000) return s; } catch {} }
  const res = await fetch("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js");
  if (!res.ok) throw new Error("HTTP " + res.status);
  const src = await res.text();
  try { fs.writeFileSync(mermaidCache, src); } catch {}
  return src;
}
let MERMAID_INLINE = null;
if (OFFLINE && writeReports) {
  try {
    MERMAID_INLINE = await resolveMermaid();
    console.log(`--offline: inlining Mermaid (${(MERMAID_INLINE.length / 1e6).toFixed(1)} MB/file, not committed).`);
  } catch (e) {
    console.error(`--offline: no local Mermaid and fetch failed (${e.message}).`);
    console.error(`  Provide --mermaid=<path>, set "mermaidJs" in config, or run 'npm i mermaid'. Falling back to CDN.`);
  }
}
// builds the <script> that loads Mermaid + runs app code, inline or via CDN module
const mermaidScript = (opts, app = "") => MERMAID_INLINE
  ? `<script>${MERMAID_INLINE}</script>\n<script>\nmermaid.initialize(${opts});\n${app}\n</script>`
  : `<script type="module">\nimport mermaid from "${MERMAID_ESM}";\nmermaid.initialize(${opts});\n${app}\n</script>`;

// self-contained HTML viewer — renders the webs client-side (mermaid via CDN),
// so you can zoom/pan and export to SVG for slides without a local Chromium.
const HTML_ESCAPES = { 38: "&amp;", 60: "&lt;", 62: "&gt;", 34: "&quot;", 39: "&#39;" };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char.charCodeAt(0)]);
function sparkline(values, color) {
  if (values.length < 2) return `<span class="spark-empty">baseline captured</span>`;
  const width = 180, height = 42, min = Math.min(...values), max = Math.max(...values), range = max - min || 1;
  const points = values.map((value, index) => {
    const x = 4 + index * ((width - 8) / (values.length - 1));
    const y = height - 5 - ((value - min) / range) * (height - 10);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  return `<svg class="spark" viewBox="0 0 ${width} ${height}" role="img" aria-label="values ${values.join(", ")}"><polyline points="${points}" fill="none" stroke="${color}" stroke-width="2.5" vector-effect="non-scaling-stroke"/></svg>`;
}

function historyMetric(label, key, color) {
  const values = historyPayload.points.map((point) => point.counts[key] || 0);
  const current = values.at(-1) || 0, previous = values.at(-2), delta = previous == null ? null : current - previous;
  return `<article class="metric"><span>${label}</span><strong>${current}</strong>${sparkline(values, color)}<small>${delta == null ? "first snapshot" : `${delta >= 0 ? "+" : ""}${delta} since previous run`}</small></article>`;
}
const latestEventsHtml = currentDiff?.events.length
  ? `<ol class="changes">${currentDiff.events.slice(0, 12).map((event) => `<li class="${event.severity}"><b>${escapeHtml(event.type)}</b> <code>${escapeHtml(event.subject)}</code><span>${escapeHtml(event.detail)}</span></li>`).join("")}</ol>
    ${currentDiff.events.length > 12 ? `<p class="muted">${currentDiff.events.length - 12} more changes are searchable in the explorer.</p>` : ""}`
  : `<p class="muted">${currentDiff ? "No architecture changes from the previous snapshot." : "First snapshot captured; changes appear after the next run."}</p>`;
const historyTableHtml = `<div class="history-table"><table><thead><tr><th>Captured</th><th>Tables</th><th>Agents</th><th>Functions</th><th>Anomalies</th><th>High</th><th>Commit</th></tr></thead><tbody>${historyPayload.points.slice(-15).reverse().map((point) => `<tr><td>${escapeHtml(point.capturedAt.replace("T", " ").replace(/:\d\d\.\d\d\dZ$/, "Z"))}</td><td>${point.counts.tables}</td><td>${point.counts.agents}</td><td>${point.counts.functions}</td><td>${point.counts.anomalies}</td><td>${point.counts.high}</td><td>${point.source?.commit ? `<code>${escapeHtml(point.source.commit.slice(0, 8))}</code>` : "-"}</td></tr>`).join("")}</tbody></table></div>`;
const staticHistoryHtml = `<section id="history"><div class="section-head"><div><h2>Architecture history</h2><p class="muted">Exact values by analysis run. Each sparkline uses its own labeled scale.</p></div><a href="arachne-explorer.html#history">Search all changes in the explorer</a></div>
  <div class="metrics">${historyMetric("Tables", "tables", "#315f9d")}${historyMetric("Agents", "agents", "#7a5b12")}${historyMetric("Anomalies", "anomalies", "#b14a36")}${historyMetric("High severity", "high", "#8e2430")}</div>
  ${historyTableHtml}<h3>Since the previous snapshot</h3>${latestEventsHtml}</section>`;

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Arachne — web viewer (${stamp})</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; padding: 2rem; max-width: 1100px; margin-inline: auto; }
  h1 { margin-bottom: .2rem; } .sub { opacity: .6; margin-top: 0; }
  .stat { display: inline-block; margin-right: 1.2rem; }
  section { margin: 2.5rem 0; }
  .web { border: 1px solid #8884; border-radius: 10px; padding: 1rem; overflow: auto; background: #fff; }
  .hi { color: #d00; font-weight: 600; }
  .legend { font-size: 13px; opacity: .8; margin: .3rem 0 .6rem; }
  .legend b.w { color: #dd1133; } .legend b.r { color: #1577d6; }
  .section-head { display:flex; align-items:end; justify-content:space-between; gap:1rem; }
  .section-head h2,.section-head p { margin:.2rem 0; } .section-head a { color:#315f9d; }
  .muted { opacity:.65; } .metrics { display:grid; grid-template-columns:repeat(4,minmax(150px,1fr)); gap:.8rem; margin:1rem 0; }
  .metric { border:1px solid #8884; border-radius:10px; padding:.8rem; display:grid; grid-template-columns:1fr auto; align-items:end; }
  .metric span,.metric small { opacity:.7; } .metric strong { font-size:1.7rem; } .metric .spark,.metric .spark-empty { grid-column:1/-1; width:100%; height:42px; margin:.3rem 0; }
  .spark-empty { display:flex; align-items:center; font-size:.85rem; opacity:.55; }
  .history-table { overflow:auto; border:1px solid #8884; border-radius:10px; }
  table { width:100%; border-collapse:collapse; } th,td { text-align:left; padding:.55rem .7rem; border-bottom:1px solid #8883; white-space:nowrap; } th { font-size:.78rem; text-transform:uppercase; opacity:.65; }
  .changes { padding-left:1.4rem; } .changes li { padding:.35rem .2rem; } .changes li.high { border-left:3px solid #8e2430; padding-left:.6rem; } .changes li.warn { border-left:3px solid #b8862d; padding-left:.6rem; }
  .changes span { display:block; opacity:.7; }
  @media(max-width:760px){body{padding:1rem}.metrics{grid-template-columns:1fr 1fr}.section-head{display:block}}
</style></head><body>
<h1>🕸️ Arachne</h1>
<p class="sub">Generated ${stamp} · roots ${ROOTS.join(", ")} · deterministic, no LLM</p>
<p>
  <span class="stat"><b>${counts.tables}</b> tables</span>
  <span class="stat"><b>${counts.agents}</b> agents</span>
  <span class="stat"><b>${counts.functions}</b> functions</span>
  <span class="stat"><b>${counts.scheduled}</b> cadences</span>
  <span class="stat"><b class="hi">${counts.high}</b> high-severity anomalies</span>
</p>
${staticHistoryHtml}
<section><h2>Web 1 — data-flow (architecture × tables)</h2>
  <p class="legend"><b class="w">━━ write</b> &nbsp; <b class="r">┅┅ read</b> &nbsp; · red node = table, blue node = agent</p>
  <div class="web"><pre class="mermaid">${web1}</pre></div></section>
<section><h2>Web 2 — call graph (who talks to whom)</h2>
  <p class="legend">arrow weight = number of cross-agent calls</p>
  <div class="web"><pre class="mermaid">${web2}</pre></div></section>
<p class="sub">Full report &amp; lifecycle/cadence table: <code>${CONFIG.outDir}/arachne-web.md</code>.
  Right-click a diagram → “Save image as…” to export SVG for slides.</p>
${mermaidScript('{ startOnLoad: true, securityLevel: "loose", maxEdges: 2000, theme: "default" }')}
</body></html>`;

// ───────── interactive explorer: click a node → its details + a small ego-web ─────────
// The full web is a hairball at this scale; the explorer flips it around — you
// navigate node-by-node and only ever render one legible neighbourhood.
const EX = { stamp, counts, agents: {}, tables: {} };
for (const [name, agent] of Object.entries(currentSnapshot.agents)) EX.agents[name] = {
  bucket: agent.bucket,
  cadence: agent.cadence?.human || null,
  writes: agent.writes,
  reads: agent.reads,
  out: agent.callsOut.map((edge) => [edge.agent, edge.callSites]).sort((a, b) => b[1] - a[1]),
  in: agent.calledBy.map((edge) => [edge.agent, edge.callSites]).sort((a, b) => b[1] - a[1]),
  fns: agent.functions.slice(0, 80),
  functionCount: agent.functions.length,
};
for (const table of Object.values(currentSnapshot.tables)) EX.tables[table.name] = {
  id: table.id,
  writers: table.writers,
  readers: table.readers,
  state: table.state,
  cadence: table.cadence?.human || null,
};
const EX_JSON = JSON.stringify(EX).replace(/</g, "\\u003c");
const HISTORY_JSON = JSON.stringify(historyPayload).replace(/</g, "\\u003c");
const mmExplorerOpen = MERMAID_INLINE
  ? `<script>${MERMAID_INLINE}</script>\n<script>\nmermaid.initialize({startOnLoad:false,securityLevel:"loose",theme:"default"});`
  : `<script type="module">\nimport mermaid from "${MERMAID_ESM}";\nmermaid.initialize({startOnLoad:false,securityLevel:"loose",theme:"default"});`;
const explorerHtml = `<!doctype html><meta charset="utf-8"><title>Arachne explorer · ${stamp}</title>
<style>
 body{margin:0;font:14px system-ui;display:flex;height:100vh;color:#111;background:#fff}
 #side{width:300px;border-right:1px solid #ccc;display:flex;flex-direction:column}
 #q{margin:8px;padding:7px;border:1px solid #bbb;border-radius:6px}
 #lists{overflow:auto;flex:1}
 .grp{padding:5px 10px;font-weight:700;background:#f1f1f4;position:sticky;top:0}
 .item{padding:4px 12px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .item:hover{background:#eef}.item.tbl{color:#a00}
 #main{flex:1;overflow:auto;padding:18px 26px}
 .pill{display:inline-block;background:#eef;border-radius:11px;padding:1px 9px;margin:2px;font-size:12px}
 .w{color:#c00}.r{color:#06c}
 .diagram{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin-top:12px;overflow:auto}
 h2 small{font-weight:400}
 #hd{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #eee}
 #hd a{font-size:12px;text-decoration:none;color:#06c;cursor:pointer}
 .gloss dt{font-weight:700;margin-top:10px} .gloss dd{margin:2px 0 2px 0;opacity:.85}
 .gloss{max-width:720px} .sw{display:inline-block;width:26px;height:0;border-top-width:3px;vertical-align:middle;margin-right:4px}
 .history-head{display:flex;align-items:end;justify-content:space-between;gap:12px;max-width:1100px}.history-head p{margin:.2rem 0;opacity:.65}
 .metrics{display:grid;grid-template-columns:repeat(4,minmax(145px,1fr));gap:10px;margin:16px 0;max-width:1100px}
 .metric{border:1px solid #ddd;border-radius:9px;padding:10px;display:grid;grid-template-columns:1fr auto;align-items:end}.metric strong{font-size:24px}.metric small,.metric span{opacity:.65}.metric svg,.metric .empty{grid-column:1/-1;width:100%;height:38px;margin-top:5px}.metric .empty{display:flex;align-items:center}
 .history-controls{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}.history-controls input,.history-controls select{padding:7px;border:1px solid #bbb;border-radius:6px;background:#fff;color:#111}
 .events{max-width:1100px}.event{display:grid;grid-template-columns:145px 180px minmax(180px,1fr);gap:10px;padding:9px 10px;border-bottom:1px solid #eee;border-left:3px solid #9aa}.event.high{border-left-color:#8e2430}.event.warn{border-left-color:#b8862d}.event time{font:12px ui-monospace,monospace;opacity:.65}.event b{font-size:12px}.event span{display:block;opacity:.72;margin-top:2px}
 .run-table{overflow:auto;max-width:1100px;border:1px solid #ddd;border-radius:9px;margin-top:18px}.run-table table{width:100%;border-collapse:collapse}.run-table th,.run-table td{text-align:left;padding:7px 9px;border-bottom:1px solid #eee;white-space:nowrap}.run-table th{font-size:11px;text-transform:uppercase;opacity:.6}
 .meta{display:flex;gap:7px;flex-wrap:wrap;margin:-5px 0 12px}.meta span{font-size:12px;border:1px solid #ddd;border-radius:11px;padding:2px 8px}.recent{max-width:900px;margin-top:18px}.recent .event{grid-template-columns:115px 160px minmax(180px,1fr)}
 @media(max-width:760px){body{display:block;height:auto}#side{width:auto;height:42vh;border-right:0;border-bottom:1px solid #ccc}#main{padding:15px}.metrics{grid-template-columns:1fr 1fr}.event,.recent .event{grid-template-columns:1fr}.history-head{display:block}}
</style>
<div id="side"><div id="hd"><b>🕸️ Arachne</b><a id="gloss">📖 glossary</a></div><input id="q" placeholder="filter agents & tables…"><div id="lists"></div></div>
<div id="main"></div>
${mmExplorerOpen}
const D = ${EX_JSON};
const H = ${HISTORY_JSON};
const lists=document.getElementById("lists"), main=document.getElementById("main"), q=document.getElementById("q");
const id=s=>s.replace(/\\W/g,"_"), esc=s=>s.replace(/"/g,"&quot;");
const AN=Object.keys(D.agents).sort(), TN=Object.keys(D.tables).sort();
function renderLists(f){
  f=(f||"").toLowerCase(); let h="<div class=grp>Agents ("+AN.length+")</div>";
  for(const a of AN) if(!f||a.toLowerCase().includes(f)) h+="<div class=item data-t=agent data-n=\\""+esc(a)+"\\">"+a+"</div>";
  h+="<div class=grp>Tables ("+TN.length+")</div>";
  for(const t of TN) if(!f||t.toLowerCase().includes(f)) h+="<div class='item tbl' data-t=table data-n=\\""+esc(t)+"\\">"+t+"</div>";
  lists.innerHTML=h;
}
q.oninput=()=>renderLists(q.value);
function go(e){const x=e.target.closest("[data-go]")||e.target.closest(".item"); if(!x)return; select(x.dataset.got||x.dataset.t, x.dataset.go||x.dataset.n);}
lists.onclick=go; main.onclick=go;
const HC={38:"&amp;",60:"&lt;",62:"&gt;",34:"&quot;",39:"&#39;"};
const eh=s=>String(s).replace(/[&<>"']/g,c=>HC[c.charCodeAt(0)]);
const shortTime=s=>s.replace("T"," ").replace(/:\d\d\.\d\d\dZ$/, "Z");
function historySpark(values,color){
  if(values.length<2)return "<div class=empty>baseline captured</div>";
  const w=180,h=38,min=Math.min(...values),max=Math.max(...values),range=max-min||1;
  const pts=values.map((v,i)=>(4+i*((w-8)/(values.length-1))).toFixed(1)+","+(h-5-((v-min)/range)*(h-10)).toFixed(1)).join(" ");
  return "<svg viewBox='0 0 "+w+" "+h+"' role=img aria-label='values "+values.join(", ")+"'><polyline points='"+pts+"' fill=none stroke='"+color+"' stroke-width=2.5 vector-effect=non-scaling-stroke /></svg>";
}
function historyMetric(label,key,color){
  const values=H.points.map(p=>p.counts[key]||0),cur=values.at(-1)||0,prev=values.at(-2),delta=prev==null?null:cur-prev;
  return "<article class=metric><span>"+label+"</span><strong>"+cur+"</strong>"+historySpark(values,color)+"<small>"+(delta==null?"first snapshot":(delta>=0?"+":"")+delta+" since previous run")+"</small></article>";
}
const chip=(n,t)=>"<span class=pill style='cursor:pointer' data-go=\\""+esc(n)+"\\" data-got="+t+">"+n+"</span>";
function agentEgo(n){const a=D.agents[n],L=["graph LR","AGENT[\\""+n+"\\"]:::c"],wi=[],ri=[],ci=[];let e=0;
  a.writes.forEach(t=>{L.push("AGENT-->tb_"+id(t)+"[\\""+t+"\\"]:::t");wi.push(e++);});
  a.reads.forEach(t=>{L.push("tb_"+id(t)+"[\\""+t+"\\"]:::t-.->AGENT");ri.push(e++);});
  a.out.slice(0,12).forEach(o=>{L.push("AGENT==>|"+o[1]+"|ag_"+id(o[0])+"[\\""+o[0]+"\\"]:::a");ci.push(e++);});
  a.in.slice(0,12).forEach(o=>{L.push("ag_"+id(o[0])+"[\\""+o[0]+"\\"]:::a==>|"+o[1]+"|AGENT");ci.push(e++);});
  L.push("classDef c fill:#fff3bf,stroke:#e0a800,stroke-width:3px,color:#5a4500;","classDef t fill:#ffd6d6,stroke:#c00,color:#7a0000;","classDef a fill:#e7efff,stroke:#5577aa,color:#0b2a4a;");
  if(wi.length)L.push("linkStyle "+wi.join(",")+" stroke:#dd1133,stroke-width:2px;");
  if(ri.length)L.push("linkStyle "+ri.join(",")+" stroke:#1577d6,stroke-width:1.5px,stroke-dasharray:5 4;");
  if(ci.length)L.push("linkStyle "+ci.join(",")+" stroke:#2a7a2a,stroke-width:1.5px;");
  return L.join("\\n");}
function tableEgo(n){const t=D.tables[n],L=["graph LR","T([\\""+n+"\\"]):::c"],wi=[],ri=[];let e=0;
  t.writers.forEach(a=>{L.push("aw_"+id(a)+"[\\""+a+"\\"]:::a-->T");wi.push(e++);});
  t.readers.forEach(a=>{L.push("T-.->ar_"+id(a)+"[\\""+a+"\\"]:::a");ri.push(e++);});
  L.push("classDef c fill:#ffd6d6,stroke:#c00,stroke-width:3px,color:#7a0000;","classDef a fill:#e7efff,stroke:#5577aa,color:#0b2a4a;");
  if(wi.length)L.push("linkStyle "+wi.join(",")+" stroke:#dd1133,stroke-width:2px;");
  if(ri.length)L.push("linkStyle "+ri.join(",")+" stroke:#1577d6,stroke-width:1.5px,stroke-dasharray:5 4;");
  return L.join("\\n");}
function eventCategory(type){
  if(type.startsWith("ANOMALY_"))return "anomalies";
  if(type.startsWith("CALL_"))return "coupling";
  if(type.includes("WRITER")||type.includes("READER"))return "data-flow";
  if(type.startsWith("TABLE_"))return "tables";
  return "agents";
}
function eventHtml(e){
  const subject=e.entity==="table"&&D.tables[e.subject]?chip(e.subject,"table"):e.entity==="agent"&&D.agents[e.subject]?chip(e.subject,"agent"):"<code>"+eh(e.subject)+"</code>";
  return "<div class='event "+e.severity+"'><time>"+shortTime(e.capturedAt||H.points.at(-1).capturedAt)+"</time><b>"+eh(e.type)+"</b><div>"+subject+"<span>"+eh(e.detail||"")+"</span></div></div>";
}
function entityHistory(type,name){
  const meta=H.entities[type+"s"]&&H.entities[type+"s"][name];
  if(!meta)return "";
  return "<div class=meta><span>first seen "+shortTime(meta.firstSeen)+"</span><span>last changed "+shortTime(meta.lastChanged)+"</span></div>";
}
function recentChanges(type,name){
  const found=H.events.filter(e=>(e.entity===type&&e.subject===name)||(e.related||[]).includes(name)).slice(-8).reverse();
  return found.length?"<section class=recent><h3>Recent architecture changes</h3>"+found.map(eventHtml).join("")+"</section>":"";
}
async function draw(code){const el=document.getElementById("dia");try{const{svg}=await mermaid.render("m"+Math.random().toString(36).slice(2),code);el.innerHTML=svg;}catch(err){el.textContent=err.message;}}
function select(type,name){
  if(type==="agent"){const a=D.agents[name];if(!a)return;
    let h="<h2>"+name+" <small style='opacity:.6'>"+a.bucket+(a.cadence?" · "+a.cadence:"")+"</small></h2>";
    h+="<p><b class=w>writes ("+a.writes.length+"):</b> "+(a.writes.map(t=>chip(t,"table")).join("")||"—")+"</p>";
    h+="<p><b class=r>reads ("+a.reads.length+"):</b> "+(a.reads.map(t=>chip(t,"table")).join("")||"—")+"</p>";
    h+="<p><b>calls out:</b> "+(a.out.map(o=>chip(o[0],"agent")+"<small>("+o[1]+")</small>").join(" ")||"—")+"</p>";
    h+="<p><b>called by:</b> "+(a.in.map(o=>chip(o[0],"agent")+"<small>("+o[1]+")</small>").join(" ")||"—")+"</p>";
    h+="<p><b>functions ("+a.fns.length+(a.fns.length>=80?"+":"")+"):</b> "+(a.fns.map(f=>"<span class=pill>"+f+"</span>").join("")||"—")+"</p>";
    h+="<div class=diagram id=dia>…</div>";main.innerHTML=h;draw(agentEgo(name));
  }else{const t=D.tables[name];if(!t)return;
    let h="<h2>"+name+" <small style='opacity:.6'>"+t.state+"</small></h2>";
    h+="<p><b class=w>writers ("+t.writers.length+"):</b> "+(t.writers.map(a=>chip(a,"agent")).join("")||"—")+"</p>";
    h+="<p><b class=r>readers ("+t.readers.length+"):</b> "+(t.readers.map(a=>chip(a,"agent")).join("")||"—")+"</p>";
    h+="<div class=diagram id=dia>…</div>";main.innerHTML=h;draw(tableEgo(name));
  }
}
const selectWithoutHistory=select;
select=function(type,name){
  selectWithoutHistory(type,name);
  main.insertAdjacentHTML("afterbegin",entityHistory(type,name));
  main.insertAdjacentHTML("beforeend",recentChanges(type,name));
  location.hash=type+":"+encodeURIComponent(name);
};
function renderHistoryEvents(){
  const text=(document.getElementById("changeQ").value||"").toLowerCase(), category=document.getElementById("changeType").value, run=document.getElementById("changeRun").value;
  const found=[...H.events].reverse().filter(e=>(!text||(e.type+" "+e.subject+" "+(e.detail||"")+" "+(e.related||[]).join(" ")).toLowerCase().includes(text))&&(!category||eventCategory(e.type)===category)&&(!run||e.capturedAt===run));
  document.getElementById("eventCount").textContent=found.length+" matching change"+(found.length===1?"":"s");
  document.getElementById("events").innerHTML=found.length?found.slice(0,400).map(eventHtml).join(""):"<p style='opacity:.65'>No changes match these filters.</p>";
}
function showHistory(){
  location.hash="history";
  const latest=H.currentDiff&&H.currentDiff.summary;
  let h="<div class=history-head><div><h2>Architecture history</h2><p>Exact values and deterministic change events by analysis run.</p></div>"+(latest?"<div><b>"+latest.changes+"</b> changes &middot; <b>"+latest.newHigh+"</b> new high severity</div>":"<div>First snapshot captured</div>")+"</div>";
  h+="<div class=metrics>"+historyMetric("Tables","tables","#315f9d")+historyMetric("Agents","agents","#7a5b12")+historyMetric("Anomalies","anomalies","#b14a36")+historyMetric("High severity","high","#8e2430")+"</div>";
  const runs=[...new Set(H.events.map(e=>e.capturedAt))].reverse();
  h+="<div class=history-controls><input id=changeQ placeholder='search table, agent, state, dependency...'><select id=changeType><option value=''>all change types</option><option value=tables>table states</option><option value=data-flow>writers & readers</option><option value=coupling>call coupling</option><option value=anomalies>anomalies</option><option value=agents>agents & cadence</option></select><select id=changeRun><option value=''>all runs</option>"+runs.map(r=>"<option value='"+eh(r)+"'>"+shortTime(r)+"</option>").join("")+"</select><span id=eventCount></span></div><div class=events id=events></div>";
  h+="<div class=run-table><table><thead><tr><th>Captured</th><th>Tables</th><th>Agents</th><th>Functions</th><th>Anomalies</th><th>High</th><th>Commit</th></tr></thead><tbody>"+[...H.points].reverse().map(p=>"<tr><td>"+shortTime(p.capturedAt)+"</td><td>"+p.counts.tables+"</td><td>"+p.counts.agents+"</td><td>"+p.counts.functions+"</td><td>"+p.counts.anomalies+"</td><td>"+p.counts.high+"</td><td>"+(p.source&&p.source.commit?"<code>"+eh(p.source.commit.slice(0,8))+"</code>":"-")+"</td></tr>").join("")+"</tbody></table></div>";
  main.innerHTML=h;
  document.getElementById("changeQ").oninput=renderHistoryEvents;
  document.getElementById("changeType").onchange=renderHistoryEvents;
  document.getElementById("changeRun").onchange=renderHistoryEvents;
  renderHistoryEvents();
}
function showGloss(){main.innerHTML=
 "<h2>📖 Glossary</h2><dl class=gloss>"+
 "<dt>Agent</dt><dd>A unit of code grouped from a folder of files (e.g. <b>states</b>, <b>server/routes</b>). Many files fold into one agent.</dd>"+
 "<dt>Table</dt><dd>A database table, detected from Drizzle calls (TS/JS) or raw SQL (Python).</dd>"+
 "<dt><span class=sw style='border-color:#dd1133'></span>writes / Writer</dt><dd>The agent <b>produces</b> the data — runs INSERT / UPDATE / DELETE on the table.</dd>"+
 "<dt><span class=sw style='border-color:#1577d6;border-top-style:dashed'></span>reads / Reader</dt><dd>The agent <b>consumes</b> the data — SELECTs FROM the table.</dd>"+
 "<dt><span class=sw style='border-color:#2a7a2a'></span>calls out</dt><dd>Functions in this agent that call functions <b>defined in another agent</b> — this agent depends on them. The number is how many call sites.</dd>"+
 "<dt>called by</dt><dd>The reverse — other agents whose code calls functions defined <b>here</b>; they depend on this agent.</dd>"+
 "<dt>The numbers</dt><dd>A count in a heading like <b>writes (2)</b> = how many items follow. A number on a call chip like <b>_shared (3256)</b> = the number of <b>call sites</b> — how many times this agent calls into that one (or, under “called by”, how many times it is called). Higher = tighter coupling.</dd>"+
 "<dt>bucket</dt><dd>The architectural group an agent lives in (agents, scrapers, server(legacy), …).</dd>"+
 "<dt>cadence</dt><dd>How often the agent is scheduled to run, read from the scheduler. <b>“—” means it is not registered in the scheduler.</b></dd>"+
 "<dt>functions</dt><dd>Functions defined in the agent (first 80 shown).</dd>"+
 "<dt>ego-web</dt><dd>The small diagram: the selected node centred with only its direct neighbours, so it stays legible.</dd>"+
 "<dt>Table states</dt><dd><b>ok</b> = single writer · <b>multi-writer</b> = several writers, no clear owner · <b>cross-bucket</b> = writers span architectural lines (migration drift) · <b>orphaned</b> = written but never read (dead data) · <b>starved</b> = read but never written (always empty/stale).</dd>"+
 "<dt>architecture snapshot</dt><dd>A versioned JSON record of the agents, tables, states, anomalies, and static call-site edges found in one deterministic analysis run.</dd>"+
 "<dt>architecture history</dt><dd>Changes between snapshots. Search by table, agent, state, dependency, or run to see when a relationship first appeared or changed.</dd>"+
 "<dt>first seen / last changed</dt><dd>The first snapshot containing a node and the most recent snapshot where Arachne detected a related structural change.</dd>"+
 "</dl><p style='opacity:.6'>Pick an agent or table on the left, or click any chip to jump.</p>";}
const glossLink=document.getElementById("gloss");
glossLink.insertAdjacentHTML("beforebegin","<a id=history>history</a>");
glossLink.onclick=()=>{location.hash="glossary";showGloss();};
document.getElementById("history").onclick=showHistory;
renderLists("");
if(location.hash.startsWith("#agent:")||location.hash.startsWith("#table:")){
  const parts=location.hash.slice(1).split(":"),type=parts.shift(),name=decodeURIComponent(parts.join(":"));select(type,name);
}else if(location.hash==="#glossary")showGloss();else showHistory();
</script>`;

const offlineBuild = writeReports && !!MERMAID_INLINE;   // we actually have inline Mermaid
if (offlineBuild) {
  // additive, git-ignored, self-contained copies — never overwrite the committed CDN files
  fs.writeFileSync(path.join(outDir, "arachne-web.offline.html"), html);
  fs.writeFileSync(path.join(outDir, "arachne-explorer.offline.html"), explorerHtml);
  if (!FLAGS.has("--no-history")) {
    const historyFile = path.join(historyDir, snapshotFileName(currentSnapshot));
    writeSnapshot(historyFile, currentSnapshot);
    console.log(`History:  ${path.relative(ROOT, historyFile)}`);
  }
  console.log(`Offline:  ${path.join(CONFIG.outDir, "arachne-explorer.offline.html")}  ← self-contained, no network (git-ignored)`);
} else if (writeReports) {
  fs.writeFileSync(path.join(outDir, "arachne-tables.md"), manifestDoc);
  fs.writeFileSync(path.join(outDir, "arachne-web.md"), md);
  fs.writeFileSync(path.join(outDir, "arachne-web.html"), html);
  fs.writeFileSync(path.join(outDir, "arachne-explorer.html"), explorerHtml);
  writeSnapshot(path.join(outDir, "arachne-web.json"), currentSnapshot);
  if (!FLAGS.has("--no-history")) {
    const historyFile = path.join(historyDir, snapshotFileName(currentSnapshot));
    writeSnapshot(historyFile, currentSnapshot);
    console.log(`History:  ${path.relative(ROOT, historyFile)}`);
  }

  // Sweep stale Arachne artifacts (old per-agent ego-webs, leftover offline
  // builds, renamed outputs) so the folder never accumulates cruft. Only touches
  // files in outDir whose name starts with "arachne-"; --keep disables it.
  if (!FLAGS.has("--keep")) {
    const current = new Set([
      "arachne-tables.md", "arachne-web.md", "arachne-web.html",
      "arachne-explorer.html", "arachne-web.json",
    ]);
    let cleaned = 0;
    for (const f of fs.readdirSync(outDir)) {
      const target = path.join(outDir, f);
      if (f.startsWith("arachne-") && !current.has(f) && fs.statSync(target).isFile()) { fs.unlinkSync(target); cleaned++; }
    }
    if (cleaned) console.log(`Cleaned ${cleaned} stale Arachne artifact(s) (use --keep to preserve).`);
  }
}

console.log(`Arachne wove ${counts.files} files → ${counts.agents} agents, ${counts.tables} tables, ${counts.functions} functions.`);
console.log(`Cadences from scheduler: ${counts.scheduled}. Cross-agent call edges: ${callEdges.size}.`);
console.log(`Found ${counts.anomalies} anomalies (${counts.high} high) + ${counts.candidates} low-confidence candidates.`);
if (writeReports && !offlineBuild) {
  console.log(`Report:   ${path.join(CONFIG.outDir, "arachne-web.md")}`);
  console.log(`Explorer: ${path.join(CONFIG.outDir, "arachne-explorer.html")}  ← interactive, click any node`);
}

// ───────────── --agent=<name>: ego-web for one agent/file ─────────────
// Focused web: the agent in the centre with only its own table strands (write/
// read) and its call neighbours (in/out, weighted). Lets you read one node's
// whole neighbourhood without the full hairball.
if (AGENT_TARGET) {
  const allAgents = [...agentFiles.keys()];
  const nq = norm(AGENT_TARGET);
  let agent = allAgents.find((a) => a === AGENT_TARGET)
    || allAgents.find((a) => norm(a) === nq)
    || allAgents.find((a) => norm(a).includes(nq) || a.includes(AGENT_TARGET));
  if (!agent) {
    const near = allAgents.filter((a) => norm(a).includes(nq)).slice(0, 12);
    console.error(`\nNo agent matches "${AGENT_TARGET}".`);
    if (near.length) console.error(`Did you mean: ${near.join(", ")}`);
    else console.error(`Try one of: ${allAgents.slice(0, 16).join(", ")} …`);
    process.exit(1);
  }
  const id = (s) => s.replace(/\W/g, "_");
  const L = ["graph LR", `  AGENT["${agent}"]:::center`];
  const wIdx = [], rIdx = [], cIdx = []; let e = 0;
  for (const [t, byA] of tableWrites) if (byA.has(agent)) { L.push(`  AGENT --> tb_${id(t)}["${disp(t)}"]:::tbl`); wIdx.push(e++); }
  for (const [t, rs] of tableReads) if (rs.has(agent)) { L.push(`  tb_${id(t)}["${disp(t)}"]:::tbl -.-> AGENT`); rIdx.push(e++); }
  for (const [k, w] of callEdges) {
    const [from, to] = k.split(" ");
    if (from === agent) { L.push(`  AGENT ==>|${w}| ag_${id(to)}["${to}"]:::agent`); cIdx.push(e++); }
    else if (to === agent) { L.push(`  ag_${id(from)}["${from}"]:::agent ==>|${w}| AGENT`); cIdx.push(e++); }
  }
  L.push("  classDef center fill:#fff3bf,stroke:#e0a800,stroke-width:3px,color:#5a4500;");
  L.push("  classDef tbl fill:#ffd6d6,stroke:#c00,color:#7a0000;");
  L.push("  classDef agent fill:#e7efff,stroke:#5577aa,color:#0b2a4a;");
  if (wIdx.length) L.push(`  linkStyle ${wIdx.join(",")} stroke:#dd1133,stroke-width:2px;`);
  if (rIdx.length) L.push(`  linkStyle ${rIdx.join(",")} stroke:#1577d6,stroke-width:1.5px,stroke-dasharray:5 4;`);
  if (cIdx.length) L.push(`  linkStyle ${cIdx.join(",")} stroke:#2a7a2a,stroke-width:1.5px;`);
  const ego = L.join("\n");

  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `arachne-agent-${id(agent)}.html`);
  fs.writeFileSync(out, `<!doctype html><meta charset="utf-8"><title>Arachne · ${agent}</title>
<body style="font:15px system-ui;max-width:1000px;margin:2rem auto">
<h1>🕸️ ${agent}</h1>
<p style="opacity:.7">writes ━━red · reads ┅┅blue · calls ══green &nbsp;(weight = call count)</p>
<div style="background:#fff;border:1px solid #ccc;border-radius:10px;padding:1rem;overflow:auto">
<pre class="mermaid">${ego}</pre></div>
<script type="module">import m from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";m.initialize({startOnLoad:true,securityLevel:"loose",theme:"default"});</script>`);
  console.log(`\nEgo-web for "${agent}":\n\n${ego}\n\nViewer: ${path.relative(ROOT, out)}`);
}

// ───────────── --write / --check: stamp the manifest into each file ─────────────
// A per-FILE header listing the tables THAT FILE touches (more local than the
// per-agent doc above). Idempotent: re-running replaces the block between the
// markers. --check mutates nothing and exits 1 on drift (CI gate).
if (MODE !== "report" && !AGENT_TARGET) {
  const ANNOTATE_BUCKETS = new Set(CONFIG.annotateBuckets);
  const markStart = (cp) => `${cp} ┌─ arachne`;     // language-aware comment markers
  const markEnd = (cp) => `${cp} └`;

  function fileTables(src, isPy) {
    const wPats = isPy ? rePyWrites : reWrites;
    const rPats = isPy ? rePyFroms : reFroms;
    const writes = new Set(), reads = new Set();
    for (const re of wPats) for (const m of src.matchAll(re)) {
      const raw = m[m.length - 1];
      if (raw && !TABLE_STOP.has(raw)) writes.add(canon(raw));
    }
    for (const re of rPats) for (const m of src.matchAll(re)) {
      const key = canon(m[m.length - 1]);
      if (schemaTables.has(key)) reads.add(key);
    }
    return { writes, reads };
  }
  function block(agent, writes, reads, cp) {
    const cad = cadenceForAgent(agent);
    const w = [...writes].map(disp).sort(), r = [...reads].map(disp).sort();
    const out = [`${markStart(cp)} · tables (generated by \`npm run arachne -- --write\`) ─`];
    if (w.length) out.push(`${cp} │ writes:  ${w.join(", ")}`);
    if (r.length) out.push(`${cp} │ reads:   ${r.join(", ")}`);
    if (cad) out.push(`${cp} │ cadence: ${cad.human}${cad.name ? "  (" + cad.name + ")" : ""}`);
    out.push(`${markEnd(cp)}────────────────────────────────────────────────────────`);
    return out.join("\n");
  }
  function withHeader(src, blk, cp) {
    const lines = src.split("\n");
    const s = lines.findIndex((l) => l.startsWith(markStart(cp)));   // remove old block, wherever it sits
    if (s !== -1) {
      let e = s;
      while (e < lines.length && !lines[e].startsWith(markEnd(cp))) e++;
      lines.splice(s, (e - s) + 1);
    }
    const at = lines[0] && lines[0].startsWith("#!") ? 1 : 0;        // re-insert below a shebang, always
    lines.splice(at, 0, ...blk.split("\n"));
    return lines.join("\n");
  }

  let changed = 0, drifted = [];
  for (const abs of files) {
    const rel = path.relative(ROOT, abs).split(path.sep).join("/");
    if (!ANNOTATE_BUCKETS.has(bucketOf(rel))) continue;
    const isPy = rel.endsWith(".py");
    const cp = isPy ? "#" : "//";
    let src; try { src = fs.readFileSync(abs, "utf8"); } catch { continue; }
    const { writes, reads } = fileTables(src, isPy);
    if (!writes.size && !reads.size) continue;            // only files that touch tables
    const next = withHeader(src, block(agentOf(rel), writes, reads, cp), cp);
    if (next === src) continue;
    if (MODE === "write") { fs.writeFileSync(abs, next); changed++; }
    else drifted.push(rel);
  }

  if (MODE === "write") {
    console.log(`\n--write: stamped/updated table headers in ${changed} file(s) under ${[...ANNOTATE_BUCKETS].join("/")}.`);
  } else {
    if (drifted.length) {
      console.error(`\n--check: ${drifted.length} file header(s) are missing or stale:`);
      for (const r of drifted.slice(0, 40)) console.error(`  • ${r}`);
      if (drifted.length > 40) console.error(`  …and ${drifted.length - 40} more.`);
      console.error(`Run: npm run arachne -- --write`);
      process.exit(1);
    }
    console.log(`\n--check: all table headers are in sync.`);
  }
}
