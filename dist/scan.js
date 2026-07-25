"use strict";

// src/scan-runner/cli.ts
var import_node_crypto = require("node:crypto");

// src/scan-runner/local-repo-tools.ts
var import_promises = require("node:fs/promises");
var import_node_path = require("node:path");
var import_node_child_process = require("node:child_process");
var import_node_util = require("node:util");
var exec = (0, import_node_util.promisify)(import_node_child_process.execFile);
var SKIP_DIRS = /* @__PURE__ */ new Set([".git", "node_modules", "dist", "build", ".next", "out", "coverage", "vendor"]);
var MAX_GREP_HITS = 200;
var MAX_FILE_BYTES = 512 * 1024;
function localRepoTools(root, opts = {}) {
  const rootAbs = (0, import_node_path.resolve)(root);
  const skip = opts.skipDirs ?? SKIP_DIRS;
  const denylist = opts.denylist ?? /* @__PURE__ */ new Set();
  const safe = (p) => {
    const abs = (0, import_node_path.resolve)(rootAbs, p);
    const rel = (0, import_node_path.relative)(rootAbs, abs);
    if (rel.startsWith("..") || rel.startsWith(import_node_path.sep) || (0, import_node_path.resolve)(rootAbs, rel) !== abs) {
      throw new Error(`path escapes repo: ${p}`);
    }
    if (denylist.has(rel)) throw new Error(`path redacted (secret-scan): ${p}`);
    return abs;
  };
  async function walk(dir, acc, depthBudget) {
    if (acc.length >= 2e4 || depthBudget < 0) return;
    let entries;
    try {
      entries = await (0, import_promises.readdir)(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && skip.has(e.name)) continue;
      const abs = (0, import_node_path.join)(dir, e.name);
      const rel = (0, import_node_path.relative)(rootAbs, abs);
      if (e.isDirectory()) {
        acc.push(rel + "/");
        await walk(abs, acc, depthBudget - 1);
      } else if (e.isFile()) {
        acc.push(rel);
      }
    }
  }
  return {
    async listTree(dir) {
      const start = dir ? safe(dir) : rootAbs;
      const out = [];
      await walk(start, out, 20);
      return out.sort();
    },
    async readFile(path, range) {
      const abs = safe(path);
      const info = await (0, import_promises.stat)(abs);
      if (info.size > MAX_FILE_BYTES) throw new Error(`file too large: ${path}`);
      const text = await (0, import_promises.readFile)(abs, "utf8");
      if (!range) return text;
      const [start, end] = range;
      return text.split("\n").slice(Math.max(0, start - 1), Math.max(0, end)).join("\n");
    },
    async grep(pattern, options) {
      let re;
      try {
        re = new RegExp(pattern);
      } catch {
        return [];
      }
      const max = options?.max ?? MAX_GREP_HITS;
      const files = [];
      await walk(options?.path ? safe(options.path) : rootAbs, files, 20);
      const hits = [];
      for (const rel of files) {
        if (rel.endsWith("/")) continue;
        if (denylist.has(rel)) continue;
        let text;
        try {
          const info = await (0, import_promises.stat)((0, import_node_path.join)(rootAbs, rel));
          if (info.size > MAX_FILE_BYTES) continue;
          text = await (0, import_promises.readFile)((0, import_node_path.join)(rootAbs, rel), "utf8");
        } catch {
          continue;
        }
        if (/[\x00-\x08]/.test(text)) continue;
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            hits.push({ path: rel, line: i + 1, text: lines[i].slice(0, 300) });
            if (hits.length >= max) return hits;
          }
        }
      }
      return hits;
    },
    async gitLog(options) {
      const limit = Math.min(options?.limit ?? 20, 100);
      const args = ["log", `-n${limit}`, "--format=%H%x1f%ad%x1f%s", "--date=short"];
      if (options?.path) args.push("--", options.path);
      try {
        const { stdout } = await exec("git", args, { cwd: rootAbs, maxBuffer: 4 * 1024 * 1024 });
        return stdout.split("\n").filter(Boolean).map((line) => {
          const [sha, date, subject] = line.split(String.fromCharCode(31));
          return { sha: (sha ?? "").slice(0, 12), date: date ?? "", subject: subject ?? "" };
        });
      } catch {
        return [];
      }
    }
  };
}

// src/scan-runner/model-client.ts
var BudgetExhaustedError = class extends Error {
  constructor() {
    super("Scan token budget exhausted");
    this.name = "BudgetExhaustedError";
  }
};
function proxyModelClient(baseUrl, scanToken) {
  const url = `${baseUrl.replace(/\/$/, "")}/api/scan/model`;
  return async (params) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${scanToken}` },
      body: JSON.stringify(params)
    });
    if (res.status === 402) throw new BudgetExhaustedError();
    if (!res.ok) throw new Error(`Model proxy error ${res.status}: ${await res.text()}`);
    return await res.json();
  };
}

// src/scan-runner/repo-map.ts
var TEST_RE = /(\.|_)(test|spec)\.[a-z]+$|(^|\/)__tests__\//i;
async function buildRepoMap(tools) {
  const entries = await tools.listTree();
  const files = entries.filter((p) => !p.endsWith("/"));
  const dirCounts = /* @__PURE__ */ new Map();
  const byExt = {};
  const testFiles = [];
  for (const path of files) {
    const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : "(root)";
    dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
    const dot = path.lastIndexOf(".");
    const slash = path.lastIndexOf("/");
    if (dot > slash) {
      const ext = path.slice(dot + 1).toLowerCase();
      byExt[ext] = (byExt[ext] ?? 0) + 1;
    }
    if (TEST_RE.test(path)) testFiles.push(path);
  }
  const topDirs = [...dirCounts.entries()].map(([dir, count]) => ({ dir, files: count })).sort((a, b) => b.files - a.files);
  return { fileCount: files.length, topDirs, byExt, testFiles };
}
function renderRepoMap(map) {
  const dirs = map.topDirs.slice(0, 25).map((d) => `  ${d.dir}/ (${d.files})`).join("\n");
  const exts = Object.entries(map.byExt).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([e, n]) => `${e}:${n}`).join(", ");
  return `Files: ${map.fileCount}
Top directories:
${dirs}
Extensions: ${exts}
Test files: ${map.testFiles.length}`;
}

// src/scan-runner/clusters.ts
var PLAN_TOOL = {
  name: "plan_clusters",
  description: "Segment the codebase into feature/module clusters and assign each task to one.",
  input_schema: {
    type: "object",
    properties: {
      clusters: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            scope: { type: "array", items: { type: "string" } },
            taskKeys: { type: "array", items: { type: "string" } }
          },
          required: ["label", "taskKeys"]
        }
      }
    },
    required: ["clusters"]
  }
};
function reconcilePlan(raw, tasks) {
  const byKey = new Map(tasks.map((t) => [t.displayKey, t]));
  const placed = /* @__PURE__ */ new Set();
  const clusters = [];
  for (const c of raw) {
    const label = typeof c.label === "string" && c.label.trim() ? c.label.trim() : "cluster";
    const scope = Array.isArray(c.scope) ? c.scope.filter((s) => typeof s === "string") : [];
    const keys = Array.isArray(c.taskKeys) ? c.taskKeys : [];
    const clusterTasks = [];
    for (const k of keys) {
      if (typeof k !== "string") continue;
      const task = byKey.get(k.trim());
      if (task && !placed.has(task.displayKey)) {
        placed.add(task.displayKey);
        clusterTasks.push(task);
      }
    }
    if (clusterTasks.length) clusters.push({ label, scope, tasks: clusterTasks });
  }
  const unclustered = tasks.filter((t) => !placed.has(t.displayKey));
  return { clusters, unclustered };
}
async function planClusters(map, tasks, model, modelId) {
  if (tasks.length === 0) return { clusters: [], unclustered: [] };
  const taskList = tasks.map((t) => `- ${t.displayKey}: ${t.title}`).join("\n");
  const res = await model({
    model: modelId,
    max_tokens: 4e3,
    tool_choice: { type: "tool", name: "plan_clusters" },
    tools: [PLAN_TOOL],
    messages: [
      {
        role: "user",
        content: `Repository map:
${renderRepoMap(map)}

Tasks to place:
${taskList}

Group the tasks into feature/module clusters that share code, and give each a scope of likely paths. Every task should be placed in exactly one cluster.`
      }
    ]
  });
  const block = res.content.find(
    (b) => b.type === "tool_use" && b.name === "plan_clusters"
  );
  const raw = block && Array.isArray(block.input.clusters) ? block.input.clusters : [];
  return reconcilePlan(raw, tasks);
}

// src/lib/upload-limits.ts
var ACCEPTED_UPLOAD_EXTENSIONS = [".pdf", ".txt", ".md", ".docx"];
var MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
var UPLOAD_ACCEPT_ATTR = ACCEPTED_UPLOAD_EXTENSIONS.join(",");

// src/lib/interview.ts
var STATUS_VERDICTS = ["todo", "in_progress", "done", "unverified"];
var STATUS_VERDICT_SET = new Set(STATUS_VERDICTS);
var EVIDENCE_KINDS = /* @__PURE__ */ new Set(["file", "test", "commit", "symbol"]);
function refScrub(v, cap2 = 200) {
  if (typeof v !== "string") return void 0;
  const one = v.replace(/\s+/g, " ").trim();
  if (!one) return void 0;
  return one.length > cap2 ? one.slice(0, cap2) : one;
}
function normalizeStatusPayload(input) {
  if (!input || typeof input !== "object") return null;
  const raw = input;
  const targetDisplayKey = typeof raw["targetDisplayKey"] === "string" ? raw["targetDisplayKey"].trim() : "";
  const status = typeof raw["status"] === "string" ? raw["status"].trim() : "";
  if (!targetDisplayKey || !STATUS_VERDICT_SET.has(status)) return null;
  const verdictClass = raw["verdictClass"] === "contradict" ? "contradict" : "confirm";
  const confNum = typeof raw["confidence"] === "number" ? raw["confidence"] : Number(raw["confidence"]);
  const confidence = Number.isFinite(confNum) ? Math.min(1, Math.max(0, confNum)) : 0;
  const claimedStatus = refScrub(raw["claimedStatus"], 40);
  const evidenceRaw = Array.isArray(raw["evidence"]) ? raw["evidence"] : [];
  const evidence = [];
  for (const e of evidenceRaw) {
    if (!e || typeof e !== "object") continue;
    const row = e;
    const kind = typeof row["kind"] === "string" ? row["kind"].trim() : "";
    const ref = refScrub(row["ref"]);
    if (!EVIDENCE_KINDS.has(kind) || !ref) continue;
    const line = Number.isInteger(row["line"]) ? row["line"] : void 0;
    const note = refScrub(row["note"]);
    evidence.push({
      kind,
      ref,
      ...line != null ? { line } : {},
      ...note ? { note } : {}
    });
  }
  return {
    kind: "status",
    targetDisplayKey,
    status,
    verdictClass,
    confidence,
    ...claimedStatus ? { claimedStatus } : {},
    evidence,
    rationale: typeof raw["rationale"] === "string" ? raw["rationale"] : ""
  };
}

// src/scan-runner/lane.ts
var MAX_TOOL_CHARS = 4e3;
var SYSTEM = `You are a code-scan lane for a brownfield migration. For each task, investigate the repository through the tools and decide whether the code CONFIRMS or CONTRADICTS the tracker's claimed status. Emit one propose_status per task. Evidence must be REFERENCES only \u2014 file paths + line numbers, test names, commit shas \u2014 never source snippets. Be conservative: if you find no evidence, use status "unverified" (never guess "done"). A claimed-done task with no implementing code, or reverted code, is a contradiction.`;
var TOOLS = [
  {
    name: "list_tree",
    description: "List files and directories under a path (repo root if omitted).",
    input_schema: { type: "object", properties: { dir: { type: "string" } } }
  },
  {
    name: "read_file",
    description: "Read a file, optionally a 1-indexed inclusive line range.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer" },
        endLine: { type: "integer" }
      },
      required: ["path"]
    }
  },
  {
    name: "grep",
    description: "Search the repository for a regex/literal pattern.",
    input_schema: {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string" } },
      required: ["pattern"]
    }
  },
  {
    name: "git_log",
    description: "Recent commits touching a path (whole repo if omitted).",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "integer" } }
    }
  },
  {
    name: "propose_status",
    description: "Record the status verdict for one task, with ref-only evidence.",
    input_schema: {
      type: "object",
      properties: {
        targetDisplayKey: { type: "string" },
        status: { type: "string", enum: ["todo", "in_progress", "done", "unverified"] },
        verdictClass: { type: "string", enum: ["confirm", "contradict"] },
        confidence: { type: "number" },
        claimedStatus: { type: "string" },
        evidence: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["file", "test", "commit", "symbol"] },
              ref: { type: "string" },
              line: { type: "integer" },
              note: { type: "string" }
            },
            required: ["kind", "ref"]
          }
        },
        rationale: { type: "string" }
      },
      required: ["targetDisplayKey", "status", "verdictClass", "confidence"]
    }
  }
];
function buildBrief(input) {
  const lines = input.tasks.map(
    (t) => `- ${t.displayKey}: ${t.title} \u2014 tracker says: ${t.claimedStatus ?? "(none)"}`
  );
  return `Cluster: ${input.clusterLabel}
` + (input.scope.length ? `Likely code paths: ${input.scope.join(", ")}
` : "") + `
Reconcile these tasks against the code:
${lines.join("\n")}

Investigate with the tools, then propose_status for each task.`;
}
function cap(s) {
  return s.length > MAX_TOOL_CHARS ? s.slice(0, MAX_TOOL_CHARS) + "\n\u2026(truncated)" : s;
}
async function execTool(name, input, tools) {
  const a = input ?? {};
  const str = (k) => typeof a[k] === "string" ? a[k] : void 0;
  const int = (k) => Number.isInteger(a[k]) ? a[k] : void 0;
  try {
    switch (name) {
      case "list_tree":
        return cap((await tools.listTree(str("dir"))).join("\n") || "(empty)");
      case "read_file": {
        const start = int("startLine");
        const end = int("endLine");
        const range = start != null && end != null ? [start, end] : void 0;
        return cap(await tools.readFile(str("path") ?? "", range));
      }
      case "grep": {
        const hits = await tools.grep(str("pattern") ?? "", { path: str("path") });
        return cap(hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join("\n") || "(no matches)");
      }
      case "git_log": {
        const commits = await tools.gitLog({ path: str("path"), limit: int("limit") });
        return cap(commits.map((c) => `${c.sha} ${c.date} ${c.subject}`).join("\n") || "(no commits)");
      }
      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e) {
    return `Tool error: ${e instanceof Error ? e.message : "failed"}`;
  }
}
async function runLane(input) {
  const maxRounds = input.maxRounds ?? 8;
  const verdicts = /* @__PURE__ */ new Map();
  const messages = [{ role: "user", content: buildBrief(input) }];
  for (let round = 0; round < maxRounds; round++) {
    let res;
    try {
      res = await input.model({
        model: input.modelId,
        max_tokens: 8e3,
        system: SYSTEM,
        tools: TOOLS,
        messages
      });
    } catch (e) {
      if (e instanceof BudgetExhaustedError) break;
      throw e;
    }
    messages.push({ role: "assistant", content: res.content });
    const toolUses = res.content.filter(
      (b) => b.type === "tool_use"
    );
    if (toolUses.length === 0) break;
    const results = [];
    for (const tu of toolUses) {
      if (tu.name === "propose_status") {
        const v = normalizeStatusPayload(tu.input);
        if (v) verdicts.set(v.targetDisplayKey, v);
        results.push({ type: "tool_result", tool_use_id: tu.id, content: v ? "recorded" : "ignored (invalid)" });
      } else {
        results.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: await execTool(tu.name, tu.input, input.tools)
        });
      }
    }
    messages.push({ role: "user", content: results });
    if (input.tasks.every((t) => verdicts.has(t.displayKey))) break;
  }
  return [...verdicts.values()];
}

// src/scan-runner/artifact.ts
function assembleArtifact(runId, clustersTotal, totalTasks, laneResults, truncations = []) {
  const verdicts = laneResults.flat();
  const clustersExplored = laneResults.length;
  const verified = new Set(
    verdicts.filter((v) => v.status !== "unverified").map((v) => v.targetDisplayKey)
  ).size;
  return {
    runId,
    coverage: {
      clustersExplored,
      clustersTotal,
      tasksVerified: verified,
      tasksUnverified: Math.max(0, totalTasks - verified),
      truncations
    },
    verdicts
  };
}

// src/scan-runner/run.ts
async function pool(items, limit) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await items[i]();
    }
  });
  await Promise.all(workers);
  return out;
}
async function runScan(deps) {
  const truncations = [];
  if (deps.tasks.length === 0) {
    return assembleArtifact(deps.runId, 0, 0, []);
  }
  const map = await buildRepoMap(deps.tools);
  const plan = await planClusters(map, deps.tasks, deps.model, deps.skeletonModel);
  const clusters = [...plan.clusters];
  if (plan.unclustered.length) {
    clusters.push({ label: "unclustered", scope: [], tasks: plan.unclustered });
    truncations.push(`${plan.unclustered.length} task(s) could not be clustered \u2014 scanned as a catch-all.`);
  }
  const results = await pool(
    clusters.map(
      (c) => () => runLane({
        clusterLabel: c.label,
        scope: c.scope,
        tasks: c.tasks,
        tools: deps.tools,
        model: deps.model,
        modelId: deps.laneModel
      })
    ),
    deps.concurrency ?? 4
  );
  return assembleArtifact(deps.runId, clusters.length, deps.tasks.length, results, truncations);
}

// src/scan-runner/cli.ts
var SKELETON_MODEL = "claude-opus-4-8";
var LANE_MODEL = "claude-sonnet-5";
async function main() {
  const baseUrl = required("MERIDIAN_URL");
  const token = required("SCAN_TOKEN");
  const root = process.env["GITHUB_WORKSPACE"] || process.cwd();
  const denylist = new Set(
    (process.env["SCAN_DENYLIST"] ?? "").split("\n").map((s) => s.trim()).filter(Boolean)
  );
  const runId = (0, import_node_crypto.randomUUID)();
  const ctx = await getJson(`${baseUrl}/api/scan/context`, token);
  const tasks = ctx.tasks.filter((t) => t.provenance === "migrated").map((t) => ({ displayKey: t.displayKey, title: t.title, claimedStatus: t.claimedStatus }));
  if (tasks.length === 0) {
    console.log("No migrated tasks to reconcile \u2014 nothing to scan.");
    return;
  }
  console.log(`Scanning ${tasks.length} task(s) over ${root} \u2026`);
  const artifact = await runScan({
    tasks,
    tools: localRepoTools(root, { denylist }),
    model: proxyModelClient(baseUrl, token),
    skeletonModel: SKELETON_MODEL,
    laneModel: LANE_MODEL,
    runId
  });
  const res = await postJson(`${baseUrl}/api/scan/ingest`, token, artifact);
  console.log(
    `Ingested run ${runId}: ${res.proposalsCreated ?? 0} verdict(s) queued for review${res.skippedNoTarget ? `, ${res.skippedNoTarget} skipped` : ""}. ${artifact.coverage.tasksUnverified} unverified.`
  );
}
function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env: ${name}`);
  return v;
}
async function getJson(url, token) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET ${url} \u2192 ${res.status}: ${await res.text()}`);
  return await res.json();
}
async function postJson(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`POST ${url} \u2192 ${res.status}: ${await res.text()}`);
  return await res.json();
}
main().catch((e) => {
  console.error(`Scan failed: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
});
