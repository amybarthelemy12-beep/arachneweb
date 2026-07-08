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

const ROOT = process.cwd();
const ARGV = process.argv.slice(2);
const FLAGS = new Set(ARGV.filter((a) => a.startsWith("--")));
// --agent accepts both `--agent=name` and `--agent name`
let AGENT_TARGET = null;
const agentEq = ARGV.find((a) => a.startsWith("--agent="));
const agentIdx = ARGV.indexOf("--agent");
const consumed = new Set();
if (agentEq) AGENT_TARGET = agentEq.slice("--agent=".length) || null;
else if (agentIdx >= 0) { AGENT_TARGET = ARGV[agentIdx + 1] || null; consumed.add(agentIdx + 1); }
const CLI_ROOTS = ARGV.filter((a, i) => !a.startsWith("--") && !consumed.has(i));
const MODE = FLAGS.has("--write") ? "write" : FLAGS.has("--check") ? "check" : "report";
const FOCUS = FLAGS.has("--focus");   // data-flow web shows only high-severity strands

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

// ───────────────────── schedule registry (from scheduler) ─────────────────────
// One parse of the scheduler file yields BOTH the cadence registry (name →
// interval) and the raw schedule entries used later for scheduler-granular
// resolution: each entry keeps the identifiers and inline imports found in its
// window so pass 3 can join it to the FILE that implements it, not just the
// folder. The scheduler is name-granular (cdcCancer, cdcSvi, …) while the
// folder web is agent-granular (cdc) — this is what bridges the two.
function humanMs(ms) {
  const m = ms / 60000, h = m / 60, d = h / 24;
  if (d >= 1) return `${+d.toFixed(d < 10 ? 1 : 0)}d`;
  if (h >= 1) return `${+h.toFixed(1)}h`;
  return `${Math.round(m)}min`;
}
// identifiers in a schedule entry that are never its handler
const SCHED_IDENT_STOP = new Set([
  "name", "key", "intervalMs", "cadence", "true", "false", "null", "undefined",
  "async", "await", "return", "function", "const", "let", "var", "new", "if", "else",
  "import", "require", "run", "fn", "handler", "job", "task", "exec", "callback",
  "enabled", "disabled", "description", "retries", "priority", "timeoutMs", "then", "catch",
  "console", "log", "String", "Number", "Boolean", "Date", "Math", "JSON", "Promise",
  "Array", "Object", "setTimeout", "setInterval", "parseInt", "parseFloat",
]);
function parseScheduleEntries() {
  const file = path.join(ROOT, CONFIG.scheduleFile);
  let src; try { src = fs.readFileSync(file, "utf8"); } catch { return { entries: [], importMap: new Map() }; }
  // numeric consts (const HOUR = 60 * 60 * 1000) so `intervalMs: 6 * HOUR` evaluates
  const consts = new Map();
  for (const m of src.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([0-9][\d_*+\-\s()]*)[;\n]/g)) {
    try { consts.set(m[1], Function(`"use strict";return (${m[2]})`)()); } catch {}
  }
  // static imports: local identifier -> module spec (the strongest handler signal)
  const importMap = new Map();
  for (const m of src.matchAll(/import\s*(?:type\s+)?(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["']([^"']+)["']/g)) {
    if (m[1]) importMap.set(m[1], m[3]);
    if (m[2]) for (const part of m[2].split(",")) {
      const id = part.trim().split(/\s+as\s+/).pop();
      if (id) importMap.set(id.trim(), m[3]);
    }
  }
  // each `name:`/`key:` opens an entry window that runs to the next one; a
  // window only counts as a schedule entry if it carries intervalMs or cadence
  const marks = [...src.matchAll(/(?<![\w$])["']?(?:name|key)["']?\s*:\s*["']([^"']+)["']/g)];
  const entries = [], seenNames = new Set();
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1].index : src.length;
    const win = src.slice(m.index, Math.min(end, m.index + 1600));
    const iv = win.match(/intervalMs\s*:\s*([^,\n}]+)/);
    const cad = win.match(/cadence\s*:\s*["']([^"']+)["']/);
    if (!iv && !cad) continue;                       // a `name:` that isn't a schedule entry
    if (seenNames.has(m[1])) continue;               // first entry per name wins
    seenNames.add(m[1]);
    let ms = 0;
    if (iv) {
      const expr = iv[1].replace(/[A-Za-z_$][\w$]*/g, (id) => consts.has(id) ? String(consts.get(id)) : id);
      try { ms = Function(`"use strict";return (${expr})`)(); } catch { ms = 0; }
      if (!Number.isFinite(ms) || ms < 0) ms = 0;
    }
    // handler-position identifiers (`run: runCdcCancer`) are strong; anything
    // merely called in the window is weak (accepted only into agent buckets)
    const strongIds = [...win.matchAll(/\b(?:run|fn|handler|job|task|exec|callback)\s*:\s*(?:async\s+)?(?:\(\s*\)\s*=>\s*)?([A-Za-z_$][\w$]*)/g)]
      .map((x) => x[1]).filter((s) => !SCHED_IDENT_STOP.has(s));
    const calledIds = [...win.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)]
      .map((x) => x[1]).filter((s) => !SCHED_IDENT_STOP.has(s));
    const idents = [], seenIds = new Set();
    for (const [list, strong] of [[strongIds, true], [calledIds, false]])
      for (const id of list) if (!seenIds.has(id)) { seenIds.add(id); idents.push({ id, strong }); }
    const inlineImports = [...win.matchAll(/(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)].map((x) => x[1]);
    entries.push({ name: m[1], ms, human: ms > 0 ? humanMs(ms) : (cad ? cad[1] : null), idents, inlineImports });
  }
  return { entries, importMap };
}
const SCHED = parseScheduleEntries();
const cadenceReg = new Map();   // normalized name -> { name, ms, human }
for (const e of SCHED.entries) {
  if (!e.ms && !e.human) continue;                   // interval didn't evaluate and no cadence string
  const k = norm(e.name), cur = cadenceReg.get(k);
  if (!cur || (e.ms && (!cur.ms || e.ms < cur.ms))) cadenceReg.set(k, { name: e.name, ms: e.ms, human: e.human });
}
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
const fileWrites = new Map();    // rel -> Set(table)              (file granularity, for pass 3)
const fileReadToks = new Map();  // rel -> Set(token)              (filtered against schema in pass 3)
const fileImports = new Map();   // rel -> Set(module spec)        (to follow an entry file's local imports)
const definedFns = [];           // {name, rel, bucket, agent, stub}
const fnOwner = new Map();        // fn name -> agent (first definer wins)
const fnFile = new Map();         // fn name -> rel   (first definer wins)
const readSites = [];            // {token, agent}      (resolved in pass 2)
const callSites = [];            // {name, agent}       (resolved in pass 2)
const heliumHits = [];
const verifierWrites = [];
const schemaTables = new Set();
const bucketInventory = new Map();
const agentFiles = new Map();    // agent -> count

const files = ROOTS.flatMap((r) => walk(path.join(ROOT, r)));
const fileRels = files.map((abs) => path.relative(ROOT, abs).split(path.sep).join("/"));
const fileRelSet = new Set(fileRels);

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
    if (!fileWrites.has(rel)) fileWrites.set(rel, new Set());
    fileWrites.get(rel).add(key);
    if (bucket === "verifiers" && !/quarantine|flag/i.test(raw))
      verifierWrites.push({ agent, table: raw, rel });
  }

  for (const re of rPats) for (const m of src.matchAll(re)) {
    const token = canon(m[m.length - 1]);
    readSites.push({ token, agent });
    if (!fileReadToks.has(rel)) fileReadToks.set(rel, new Set());
    fileReadToks.get(rel).add(token);
  }

  if (!isPy)
    for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"']+)["']/g)) {
      if (!fileImports.has(rel)) fileImports.set(rel, new Set());
      fileImports.get(rel).add(m[1]);
    }

  for (const re of [reFnDecl, reFnConst, rePyDef]) {
    for (const m of src.matchAll(re)) {
      const stub = STUB_HINTS.some((h) => h.test(captureBody(src, m.index)));
      definedFns.push({ name: m[1], rel, bucket, agent, stub });
      if (!fnOwner.has(m[1])) fnOwner.set(m[1], agent);
      if (!fnFile.has(m[1])) fnFile.set(m[1], rel);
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

// per-agent manifest: agent -> {writes, reads} (also feeds pass 3's folder fallback)
const agentManifest = new Map();
function touch(agent) {
  if (!agentManifest.has(agent)) agentManifest.set(agent, { writes: new Set(), reads: new Set() });
  return agentManifest.get(agent);
}
for (const [table, byAgent] of tableWrites) for (const a of byAgent.keys()) touch(a).writes.add(table);
for (const [table, agents] of tableReads) for (const a of agents) touch(a).reads.add(table);

// ───────────── pass 3: scheduler-granular web (entry → file → tables) ─────────────
// The agent web above is FOLDER-granular — many-to-one against the scheduler:
// one folder (cdc) can carry many scheduled tasks (cdcCancer, cdcSvi, …), each
// writing different tables, and a task that writes nothing silently inherits
// its folder's writes. This pass re-keys the web by SCHEDULER ENTRY: each
// entry is resolved to the file that implements it, and its writes/reads come
// from that file plus its same-agent import closure only — so at file
// granularity, "writes: —" genuinely means the task writes nothing.
const ANNOTATE = new Set(CONFIG.annotateBuckets);
const EXT_TRY = [...CODE_EXT];
function resolveModule(fromRel, spec) {
  let base;
  if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  else if (spec.startsWith("@/") || spec.startsWith("~/")) base = spec.slice(2);
  else base = spec;                                  // maybe a root-relative alias
  for (const p of [base, ...EXT_TRY.map((e) => base + e), ...EXT_TRY.map((e) => base + "/index" + e)])
    if (fileRelSet.has(p)) return p;
  return null;
}
// filename index: norm(folder + file stem) → files, so cdcCancer ⇒ cdc/cancer.ts
const fileKeyIndex = new Map();
{
  const idx = (k, rel) => {
    if (!k) return;
    if (!fileKeyIndex.has(k)) fileKeyIndex.set(k, new Set());
    fileKeyIndex.get(k).add(rel);
  };
  for (const rel of fileRels) {
    if (!ANNOTATE.has(bucketOf(rel))) continue;
    const stem = path.basename(rel).replace(/\.[^.]+$/, "");
    idx(norm(agentOf(rel) + (stem === "index" ? "" : stem)), rel);
    if (stem !== "index") idx(norm(stem), rel);
  }
}
// entry file(s) + everything they import WITHIN the same agent folder — deep
// enough to catch delegated writes, narrow enough not to re-inflate to folder
function agentClosure(entryFiles) {
  const seen = new Set(entryFiles), queue = [...entryFiles];
  const own = new Set(entryFiles.map(agentOf));
  while (queue.length) {
    const cur = queue.shift();
    for (const spec of fileImports.get(cur) || []) {
      const dep = resolveModule(cur, spec);
      if (!dep || seen.has(dep) || !own.has(agentOf(dep))) continue;
      seen.add(dep); queue.push(dep);
    }
  }
  const writes = new Set(), reads = new Set();
  for (const f of seen) {
    for (const t of fileWrites.get(f) || []) writes.add(t);
    for (const t of fileReadToks.get(f) || []) if (schemaTables.has(t)) reads.add(t);
  }
  return { files: [...seen], writes, reads };
}

const schedManifest = [];        // {name, cadence, ms, agent, entryFiles, files, writes, reads, resolution}
{
  const schedRel = CONFIG.scheduleFile.split(path.sep).join("/");
  for (const e of SCHED.entries) {
    let files = [], resolution = "unresolved";
    // 1. dynamic import inside the entry itself
    for (const spec of e.inlineImports) {
      const f = resolveModule(schedRel, spec);
      if (f && !files.includes(f)) files.push(f);
    }
    if (files.length) resolution = "import";
    // 2. an identifier in the entry that the scheduler statically imports
    if (!files.length) for (const x of e.idents) {
      const spec = SCHED.importMap.get(x.id);
      if (!spec) continue;
      const f = resolveModule(schedRel, spec);
      if (f && (x.strong || ANNOTATE.has(bucketOf(f)))) { files = [f]; resolution = "import"; break; }
    }
    // 3. an identifier (or the entry name itself) that is a defined function
    if (!files.length) {
      const cands = [...e.idents.filter((x) => x.strong).map((x) => x.id), e.name,
                     ...e.idents.filter((x) => !x.strong).map((x) => x.id)];
      for (const id of cands) {
        const f = fnFile.get(id);
        if (!f) continue;
        const strong = e.idents.some((x) => x.id === id && x.strong);
        if (strong || ANNOTATE.has(bucketOf(f))) { files = [f]; resolution = "function"; break; }
      }
    }
    // 4. folder+filename fuzzy match (cdcCancer ⇒ workers/agents/cdc/cancer.ts)
    if (!files.length) {
      const hit = fileKeyIndex.get(norm(e.name));
      if (hit && hit.size === 1) { files = [...hit]; resolution = "name"; }
      else if (hit && hit.size > 1) { files = [...hit]; resolution = "ambiguous"; }
    }
    let agent = null, writes = [], reads = [], closure = [];
    const entryFiles = [...files];
    if (files.length && resolution !== "ambiguous") {
      agent = agentOf(files[0]);
      const c = agentClosure(files);
      closure = c.files;
      writes = [...c.writes].map(disp).sort();
      reads = [...c.reads].map(disp).sort();
    } else if (resolution === "ambiguous") {
      // several files match the name — list candidates, claim no tables
      const agents = new Set(files.map(agentOf));
      if (agents.size === 1) agent = [...agents][0];
    } else {
      // 5. last resort: the old folder-level fuzzy join, clearly marked as
      // over-approximate (writes/reads are the whole folder's union)
      const nk = norm(e.name);
      let best = null, bestLen = -1;
      for (const a of agentFiles.keys()) {
        const ak = norm(String(a).replace(/^server\//, "").replace(/^verifiers\//, ""));
        if (!ak) continue;
        if ((ak === nk || nk.startsWith(ak) || ak.startsWith(nk)) && ak.length > bestLen) { best = a; bestLen = ak.length; }
      }
      if (best) {
        agent = best; resolution = "folder";
        const m = agentManifest.get(best);
        if (m) { writes = [...m.writes].map(disp).sort(); reads = [...m.reads].map(disp).sort(); }
      }
    }
    schedManifest.push({ name: e.name, cadence: e.human, ms: e.ms, agent, entryFiles, files: closure, writes, reads, resolution });
  }
  schedManifest.sort((a, b) => a.name.localeCompare(b.name));
}
const schedResolution = {};
for (const s of schedManifest) schedResolution[s.resolution] = (schedResolution[s.resolution] || 0) + 1;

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
const stamp = new Date().toISOString().slice(0, 10);
const counts = {
  files: files.length,
  agents: [...agentFiles.keys()].length,
  tables: allTables.size,
  functions: definedFns.length,
  anomalies: anomalies.length,
  high: anomalies.filter((a) => a.sev === "high").length,
  candidates: candidates.length,
  scheduled: cadenceReg.size,
  schedules: schedManifest.length,
  schedFileGranular: (schedResolution.import || 0) + (schedResolution.function || 0) + (schedResolution.name || 0),
};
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
const inventoryView = tbl([["Bucket", "Agents", "Count"], ["---", "---", "---"],
  ...[...bucketInventory.entries()].sort((a, b) => b[1].size - a[1].size)
    .map(([b, s]) => [b, [...s].sort().slice(0, 8).join(", ") + (s.size > 8 ? " …" : ""), String(s.size)])]);

const md = `# Arachne — architecture web report

> Generated ${stamp} by \`arachne-web\` (deterministic, no LLM).
> Roots: ${ROOTS.map((r) => "\`" + r + "\`").join(", ")}.
> _Arachne weaves the codebase into a web and lights up the threads that do not look as they should._

> 🔎 **Interactive explorer:** open [\`arachne-explorer.html\`](./arachne-explorer.html) — filter the agent/table list and click any node to see its tables, functions, and weighted call neighbours, one legible ego-web at a time. (The static webs below are best for an overview / GitHub.)
${counts.schedules ? `> ⏱ **Scheduler-granular manifests:** [\`arachne-schedules.md\`](./arachne-schedules.md) — one row per scheduler entry (finer than the folder-level agents here); ${counts.schedFileGranular}/${counts.schedules} entries resolved to file granularity. Join against anything keyed by scheduler name.` : ""}

## At a glance

| Files | Agents | Tables | Functions | Scheduled | Anomalies | High | Orphan candidates |
|---|---|---|---|---|---|---|---|
| ${counts.files} | ${counts.agents} | ${counts.tables} | ${counts.functions} | ${counts.scheduled} | ${counts.anomalies} | ${counts.high} | ${counts.candidates} |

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
// agentManifest (built in pass 3's prelude) inverts the table graph to
// agent -> {writes, reads, cadence}: the "which tables does this agent touch"
// header you'd otherwise write by hand — derived deterministically, so it
// can't drift from the code.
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

// ───────────── scheduler-granular manifest doc (join key: scheduler name) ─────────────
const schedRow = (s) => [
  "`" + s.name + "`",
  s.cadence || "—",
  s.agent ? "`" + s.agent + "`" : "—",
  s.entryFiles.length ? s.entryFiles.map((f) => "`" + f + "`").join("<br>") : "—",
  s.writes.length ? s.writes.map((t) => "`" + t + "`").join(", ") : "—",
  s.reads.length ? s.reads.map((t) => "`" + t + "`").join(", ") : "—",
  s.resolution === "folder" || s.resolution === "ambiguous" ? "⚠ " + s.resolution : s.resolution,
];
const schedDoc = `# Arachne — scheduler-granular manifests

> Generated ${stamp}. One row per **scheduler entry** in \`${CONFIG.scheduleFile}\`,
> not per folder: a folder-agent like \`cdc\` may carry many scheduled tasks
> (cdcCancer, cdcSvi, …) writing different tables. **This is the view to join
> against anything keyed by scheduler name** (smoke tests, dashboards, runbooks).
>
> **Resolution** says how the entry was tied to code — \`import\` (the scheduler
> imports the handler; strongest) · \`function\` (the handler function's defining
> file) · \`name\` (folder+filename matches the entry name) · \`⚠ folder\`
> (folder-level fallback: writes/reads are the whole folder's union,
> over-approximate) · \`⚠ ambiguous\` (several files match — candidates listed,
> no tables claimed) · \`unresolved\` (no join found).
>
> At \`import\`/\`function\`/\`name\` granularity the tables come from the entry
> file **plus its same-folder import closure**, so **"writes: —" is
> meaningful**: the task genuinely performs no table writes (e.g. a pure
> monitor) — it does not inherit its folder's writes.

**${counts.schedules} entries** — ${Object.entries(schedResolution).map(([k, v]) => `${k}: ${v}`).join(" · ") || "none"}.

| Schedule | Cadence | Agent (folder) | Entry file | Writes | Reads | Resolution |
|---|---|---|---|---|---|---|
${schedManifest.map((s) => "| " + schedRow(s).join(" | ") + " |").join("\n")}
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
const agentBucket = {};
for (const [b, set] of bucketInventory) for (const a of set) agentBucket[a] = b;
const EX = { stamp, counts, agents: {}, tables: {}, schedules: {} };
const ea = (a) => (EX.agents[a] ||= { bucket: agentBucket[a] || "other", cadence: (cadenceForAgent(a) || {}).human || null, writes: [], reads: [], out: [], in: [], fns: [] });
for (const [t, byA] of tableWrites) for (const a of byA.keys()) ea(a).writes.push(disp(t));
for (const [t, rs] of tableReads) for (const a of rs) ea(a).reads.push(disp(t));
for (const [k, w] of callEdges) { const [from, to] = k.split(" "); ea(from).out.push([to, w]); ea(to).in.push([from, w]); }
{
  const seen = {};
  for (const f of definedFns) { const s = (seen[f.agent] ||= new Set()); if (s.size < 80) s.add(f.name); }
  for (const a in EX.agents) EX.agents[a].fns = [...(seen[a] || [])].sort();
}
for (const a in EX.agents) { EX.agents[a].out.sort((x, y) => y[1] - x[1]); EX.agents[a].in.sort((x, y) => y[1] - x[1]); }
for (const s of schedManifest) {
  EX.schedules[s.name] = { cadence: s.cadence, agent: s.agent, files: s.entryFiles, resolution: s.resolution, writes: s.writes, reads: s.reads };
  if (s.agent) { const a = ea(s.agent); (a.sch = a.sch || []).push(s.name); }
}
for (const t of allTables) {
  const writers = tableWrites.get(t) ? [...tableWrites.get(t).keys()] : [];
  const readers = tableReads.get(t) ? [...tableReads.get(t)] : [];
  const buckets = new Set(writers.map((a) => agentBucket[a]));
  const state = writers.length && !readers.length ? "orphaned" : !writers.length ? "starved"
    : buckets.size > 1 ? "cross-bucket" : writers.length > 1 ? "multi-writer" : "ok";
  EX.tables[disp(t)] = { writers, readers, state };
}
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
 .item:hover{background:#eef}.item.tbl{color:#a00}.item.sch{color:#7040a0}
 #main{flex:1;overflow:auto;padding:18px 26px}
 .pill{display:inline-block;background:#eef;border-radius:11px;padding:1px 9px;margin:2px;font-size:12px}
 .w{color:#c00}.r{color:#06c}
 .diagram{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin-top:12px;overflow:auto}
 h2 small{font-weight:400}
 #hd{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #eee}
 #hd a{font-size:12px;text-decoration:none;color:#06c;cursor:pointer}
 .gloss dt{font-weight:700;margin-top:10px} .gloss dd{margin:2px 0 2px 0;opacity:.85}
 .gloss{max-width:720px} .sw{display:inline-block;width:26px;height:0;border-top-width:3px;vertical-align:middle;margin-right:4px}
</style>
<div id="side"><div id="hd"><b>🕸️ Arachne</b><a id="gloss">📖 glossary</a></div><input id="q" placeholder="filter agents & tables…"><div id="lists"></div></div>
<div id="main"></div>
${mmExplorerOpen}
const D = ${JSON.stringify(EX)};
const lists=document.getElementById("lists"), main=document.getElementById("main"), q=document.getElementById("q");
const id=s=>s.replace(/\\W/g,"_"), esc=s=>s.replace(/"/g,"&quot;");
const AN=Object.keys(D.agents).sort(), TN=Object.keys(D.tables).sort(), SN=Object.keys(D.schedules).sort();
function renderLists(f){
  f=(f||"").toLowerCase(); let h="<div class=grp>Agents ("+AN.length+")</div>";
  for(const a of AN) if(!f||a.toLowerCase().includes(f)) h+="<div class=item data-t=agent data-n=\\""+esc(a)+"\\">"+a+"</div>";
  if(SN.length){h+="<div class=grp>⏱ Schedules ("+SN.length+")</div>";
  for(const s of SN) if(!f||s.toLowerCase().includes(f)) h+="<div class='item sch' data-t=schedule data-n=\\""+esc(s)+"\\">"+s+"</div>";}
  h+="<div class=grp>Tables ("+TN.length+")</div>";
  for(const t of TN) if(!f||t.toLowerCase().includes(f)) h+="<div class='item tbl' data-t=table data-n=\\""+esc(t)+"\\">"+t+"</div>";
  lists.innerHTML=h;
}
q.oninput=()=>renderLists(q.value);
function go(e){const x=e.target.closest("[data-go]")||e.target.closest(".item"); if(!x)return; select(x.dataset.got||x.dataset.t, x.dataset.go||x.dataset.n);}
lists.onclick=go; main.onclick=go;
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
function schedEgo(n){const s=D.schedules[n],L=["graph LR","S([\\"⏱ "+n+"\\"]):::c"],wi=[],ri=[];let e=0;
  s.writes.forEach(t=>{L.push("S-->tb_"+id(t)+"[\\""+t+"\\"]:::t");wi.push(e++);});
  s.reads.forEach(t=>{L.push("tb_"+id(t)+"[\\""+t+"\\"]:::t-.->S");ri.push(e++);});
  if(s.agent)L.push("ag_"+id(s.agent)+"[\\""+s.agent+"\\"]:::a---S");
  L.push("classDef c fill:#efe0ff,stroke:#7040a0,stroke-width:3px,color:#2d1050;","classDef t fill:#ffd6d6,stroke:#c00,color:#7a0000;","classDef a fill:#e7efff,stroke:#5577aa,color:#0b2a4a;");
  if(wi.length)L.push("linkStyle "+wi.join(",")+" stroke:#dd1133,stroke-width:2px;");
  if(ri.length)L.push("linkStyle "+ri.join(",")+" stroke:#1577d6,stroke-width:1.5px,stroke-dasharray:5 4;");
  return L.join("\\n");}
function tableEgo(n){const t=D.tables[n],L=["graph LR","T([\\""+n+"\\"]):::c"],wi=[],ri=[];let e=0;
  t.writers.forEach(a=>{L.push("aw_"+id(a)+"[\\""+a+"\\"]:::a-->T");wi.push(e++);});
  t.readers.forEach(a=>{L.push("T-.->ar_"+id(a)+"[\\""+a+"\\"]:::a");ri.push(e++);});
  L.push("classDef c fill:#ffd6d6,stroke:#c00,stroke-width:3px,color:#7a0000;","classDef a fill:#e7efff,stroke:#5577aa,color:#0b2a4a;");
  if(wi.length)L.push("linkStyle "+wi.join(",")+" stroke:#dd1133,stroke-width:2px;");
  if(ri.length)L.push("linkStyle "+ri.join(",")+" stroke:#1577d6,stroke-width:1.5px,stroke-dasharray:5 4;");
  return L.join("\\n");}
async function draw(code){const el=document.getElementById("dia");try{const{svg}=await mermaid.render("m"+Math.random().toString(36).slice(2),code);el.innerHTML=svg;}catch(err){el.textContent=err.message;}}
function select(type,name){
  if(type==="schedule"){const s=D.schedules[name];if(!s)return;
    let h="<h2>⏱ "+name+" <small style='opacity:.6'>"+(s.cadence||"—")+" · resolution: "+s.resolution+"</small></h2>";
    h+="<p><b>agent (folder):</b> "+(s.agent?chip(s.agent,"agent"):"—")+" &nbsp; <b>file:</b> "+(s.files.length?s.files.map(f=>"<code>"+f+"</code>").join(", "):"—")+"</p>";
    if(s.resolution==="folder")h+="<p style='color:#a66000'>⚠ folder-level fallback — the tables below are the whole folder's union (over-approximate).</p>";
    if(s.resolution==="ambiguous")h+="<p style='color:#a66000'>⚠ several files match this name — no tables claimed; candidate files listed above.</p>";
    h+="<p><b class=w>writes ("+s.writes.length+"):</b> "+(s.writes.map(t=>chip(t,"table")).join("")||"— <small>(at file granularity this task writes nothing)</small>")+"</p>";
    h+="<p><b class=r>reads ("+s.reads.length+"):</b> "+(s.reads.map(t=>chip(t,"table")).join("")||"—")+"</p>";
    h+="<div class=diagram id=dia>…</div>";main.innerHTML=h;draw(schedEgo(name));
  }else if(type==="agent"){const a=D.agents[name];if(!a)return;
    let h="<h2>"+name+" <small style='opacity:.6'>"+a.bucket+(a.cadence?" · "+a.cadence:"")+"</small></h2>";
    h+="<p><b>⏱ schedules ("+((a.sch||[]).length)+"):</b> "+((a.sch||[]).map(s=>chip(s,"schedule")).join("")||"—")+"</p>";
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
function showGloss(){main.innerHTML=
 "<h2>📖 Glossary</h2><dl class=gloss>"+
 "<dt>Agent</dt><dd>A unit of code grouped from a folder of files (e.g. <b>states</b>, <b>server/routes</b>). Many files fold into one agent — so one agent may carry several <b>schedules</b>.</dd>"+
 "<dt>⏱ Schedule</dt><dd>One entry in the scheduler file, keyed by its <b>scheduler name</b> (e.g. cdcCancer) — finer than an agent: the entry is resolved to the file that implements it, and its tables come from that file plus its same-folder imports only. At this granularity <b>writes (0)</b> really means the task writes nothing (e.g. a pure monitor) — it does not inherit its folder's writes.</dd>"+
 "<dt>resolution</dt><dd>How a schedule was tied to code: <b>import</b> (the scheduler imports the handler — strongest) · <b>function</b> (the handler function's defining file) · <b>name</b> (folder+filename matches the entry name) · <b>⚠ folder</b> (folder-level fallback; tables are the folder's union, over-approximate) · <b>⚠ ambiguous</b> (several files match; no tables claimed) · <b>unresolved</b> (no join found).</dd>"+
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
 "</dl><p style='opacity:.6'>Pick an agent or table on the left, or click any chip to jump.</p>";}
document.getElementById("gloss").onclick=showGloss;
renderLists("");
showGloss();
</script>`;

const offlineBuild = writeReports && !!MERMAID_INLINE;   // we actually have inline Mermaid
if (offlineBuild) {
  // additive, git-ignored, self-contained copies — never overwrite the committed CDN files
  fs.writeFileSync(path.join(outDir, "arachne-web.offline.html"), html);
  fs.writeFileSync(path.join(outDir, "arachne-explorer.offline.html"), explorerHtml);
  console.log(`Offline:  ${path.join(CONFIG.outDir, "arachne-explorer.offline.html")}  ← self-contained, no network (git-ignored)`);
} else if (writeReports) {
  fs.writeFileSync(path.join(outDir, "arachne-tables.md"), manifestDoc);
  fs.writeFileSync(path.join(outDir, "arachne-schedules.md"), schedDoc);
  fs.writeFileSync(path.join(outDir, "arachne-web.md"), md);
  fs.writeFileSync(path.join(outDir, "arachne-web.html"), html);
  fs.writeFileSync(path.join(outDir, "arachne-explorer.html"), explorerHtml);
  const agentsJson = {};
  for (const [a, m] of agentManifest) agentsJson[a] = {
    bucket: agentBucket[a] || "other",
    cadence: (cadenceForAgent(a) || {}).human || null,
    writes: [...m.writes].map(disp).sort(),
    reads: [...m.reads].map(disp).sort(),
  };
  fs.writeFileSync(path.join(outDir, "arachne-web.json"),
    JSON.stringify({ stamp, roots: ROOTS, counts, anomalies, candidates,
      agents: agentsJson, schedules: schedManifest }, null, 2));

  // Sweep stale Arachne artifacts (old per-agent ego-webs, leftover offline
  // builds, renamed outputs) so the folder never accumulates cruft. Only touches
  // files in outDir whose name starts with "arachne-"; --keep disables it.
  if (!FLAGS.has("--keep")) {
    const current = new Set([
      "arachne-tables.md", "arachne-schedules.md", "arachne-web.md",
      "arachne-web.html", "arachne-explorer.html", "arachne-web.json",
    ]);
    let cleaned = 0;
    for (const f of fs.readdirSync(outDir))
      if (f.startsWith("arachne-") && !current.has(f)) { fs.unlinkSync(path.join(outDir, f)); cleaned++; }
    if (cleaned) console.log(`Cleaned ${cleaned} stale Arachne artifact(s) (use --keep to preserve).`);
  }
}

console.log(`Arachne wove ${counts.files} files → ${counts.agents} agents, ${counts.tables} tables, ${counts.functions} functions.`);
console.log(`Cadences from scheduler: ${counts.scheduled}. Cross-agent call edges: ${callEdges.size}.`);
if (counts.schedules)
  console.log(`Schedules: ${counts.schedules} entries, ${counts.schedFileGranular} file-granular (${Object.entries(schedResolution).map(([k, v]) => `${k} ${v}`).join(", ")}).`);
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
