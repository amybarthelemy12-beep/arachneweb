import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "..", "arachne.mjs");

function run(cwd, args, timestamp) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ARACHNE_TIMESTAMP: timestamp },
  });
}

function source(hasRead, callCount) {
  return `import { jobs } from "../schema";
export function consume() {
  ${hasRead ? "db.select().from(jobs);" : ""}
  ${Array.from({ length: callCount }, () => "publish();").join("\n  ")}
}
`;
}

test("snapshots produce deterministic architecture diffs, history, and CI regressions", (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "arachne-history-test-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, "src", "consumer"), { recursive: true });
  fs.mkdirSync(path.join(fixture, "src", "producer"), { recursive: true });
  fs.writeFileSync(path.join(fixture, "arachne.config.json"), JSON.stringify({
    roots: ["src"],
    outDir: "out",
    historyDir: ".arachne/history",
    buckets: [{ match: "src/", name: "services", agentSeg: 1 }],
  }, null, 2));
  fs.writeFileSync(path.join(fixture, "src", "producer", "index.ts"), `import { jobs } from "../schema";
export function publish() { db.insert(jobs); }
`);
  fs.writeFileSync(path.join(fixture, "src", "consumer", "index.ts"), source(true, 1));

  const beforeFile = path.join(fixture, "before.json");
  let result = run(fixture, ["snapshot", "--output", beforeFile], "2026-07-30T12:00:00.000Z");
  assert.equal(result.status, 0, result.stderr);
  const before = JSON.parse(fs.readFileSync(beforeFile, "utf8"));
  assert.equal(before.schemaVersion, 1);
  assert.equal(before.tables.jobs.state, "ok");
  assert.equal(before.edges.calls.find((edge) => edge.from === "consumer" && edge.to === "producer").callSites, 1);

  fs.writeFileSync(path.join(fixture, "src", "consumer", "index.ts"), source(false, 2));
  const afterFile = path.join(fixture, "after.json");
  result = run(fixture, ["snapshot", "--output", afterFile], "2026-07-31T12:00:00.000Z");
  assert.equal(result.status, 0, result.stderr);

  const diffFile = path.join(fixture, "diff.json");
  result = run(fixture, ["diff", beforeFile, afterFile, "--output", diffFile], "2026-07-31T12:00:00.000Z");
  assert.equal(result.status, 0, result.stderr);
  const diff = JSON.parse(fs.readFileSync(diffFile, "utf8"));
  assert.ok(diff.events.some((event) => event.type === "TABLE_STATE_CHANGED" && event.subject === "jobs" && event.to === "orphaned"));
  assert.ok(diff.events.some((event) => event.type === "READER_REMOVED" && event.related.includes("consumer")));
  assert.ok(diff.events.some((event) => event.type === "CALL_SITES_CHANGED" && event.delta === 1));
  assert.ok(diff.events.some((event) => event.type === "ANOMALY_INTRODUCED" && event.severity === "warn"));

  result = run(fixture, ["--ci", "--baseline", beforeFile, "--fail-on", "new-anomaly"], "2026-07-31T12:00:00.000Z");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CI policy failed/);

  result = run(fixture, [], "2026-07-31T12:00:00.000Z");
  assert.equal(result.status, 0, result.stderr);
  fs.writeFileSync(path.join(fixture, "src", "consumer", "index.ts"), source(true, 1));
  result = run(fixture, [], "2026-08-01T12:00:00.000Z");
  assert.equal(result.status, 0, result.stderr);

  const historyFiles = fs.readdirSync(path.join(fixture, ".arachne", "history"));
  assert.equal(historyFiles.length, 2);
  const report = fs.readFileSync(path.join(fixture, "out", "arachne-web.html"), "utf8");
  const explorer = fs.readFileSync(path.join(fixture, "out", "arachne-explorer.html"), "utf8");
  assert.match(report, /Architecture history/);
  assert.match(report, /Since the previous snapshot/);
  assert.match(explorer, /search table, agent, state, dependency/);
  assert.match(explorer, /TABLE_STATE_CHANGED/);
  assert.match(explorer, /first seen/);
  const moduleStart = explorer.indexOf('<script type="module">');
  const moduleEnd = explorer.lastIndexOf("</script>");
  const moduleBody = explorer.slice(moduleStart + '<script type="module">'.length, moduleEnd)
    .replace(/^\s*import mermaid[^\n]+\n/, "");
  assert.doesNotThrow(() => new Function("mermaid", moduleBody));
});
