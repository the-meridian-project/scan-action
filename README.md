# Meridian scan runner (M-60)

The **customer-side** half of brownfield code-scan reconciliation. It runs in the
customer's CI (a GitHub Action), crawls their checkout, and posts back a
**ref-only** verdict artifact — which imported tasks look done, in progress, or
contradicted. The Meridian app *ingests* that artifact (`/api/scan/ingest`) into
gated status proposals for the migration review.

> ⚠️ **Standalone.** Everything here runs *outside* the Next app. Modules in this
> directory must **never** import Next / `server-only` code — only plain-data
> types from `src/lib` (which carry no server deps). That boundary is what lets
> the same code run in a customer's runner.

## Architecture (two seams keep it swappable)

```
context ──▶ repo-map ──▶ clusters ──▶  lanes  ──▶ artifact ──▶ ingest
(what to     (T-156 deterministic +    (T-157 agentic     (ref-only)
 reconcile)   Opus cluster pass)        evidence lanes)
```

- **`RepoTools` (the eyes)** — `repo-tools.ts` interface; `local-repo-tools.ts`
  is the MVP (fs + git, path-safe, denylist-aware, skips vendored dirs). A
  security-strict customer could implement it remotely; the lanes never change.
- **`ScanModelClient` (the brain)** — `model-client.ts`. Default `proxyModelClient`
  POSTs to Meridian's `/api/scan/model` with the scan token, so the customer needs
  **no Anthropic key** and Meridian enforces the token budget (402 → the lane
  degrades, contradictions first). BYO-key is a preserved escape hatch (same lane
  code, a direct-Anthropic client).
- **`runLane`** (`lane.ts`) — the model investigates via RepoTools, then emits one
  `propose_status` per task. Evidence is **ref-only by construction**
  (`normalizeStatusPayload` scrubs any stray snippet **before it leaves the CI**).
- **`runScan`** (`run.ts`) — map → clusters → bounded-concurrency lanes → artifact.

## What crosses the boundary

The **whole repo never leaves the customer's runner.** Only the specific lines a
lane *reads* transit Meridian's proxy (in a prompt, never persisted; scrubbed from
logs), and the returned artifact is refs + verdicts only. "Code never leaves your
perimeter" is the BYO-key claim; the proxy claim is "only the lines a lane reads
reach the model, never stored."

## Build & publish

The runner has **no runtime dependencies** beyond Node built-ins + `fetch` (the
Anthropic SDK is types-only, erased at build). To ship:

1. **Build:** `npm run build:scan` → `dist/scan-action/scan.js` (+ a sibling
   `package.json` pinning it CommonJS). The script guards the standalone boundary
   at build time — it fails if the bundle pulls in Next / `server-only` / the SDK,
   or if it doesn't run. CI runs the same guard on every PR (`scan-bundle` job).
2. **Release:** the `Release scan action` workflow (manual, takes a version)
   bundles + stages `action.yml` + `dist/scan.js` and uploads the artifact.
3. **Publish:** commit that artifact to its own action repo
   (`the-meridian-project/scan-action`), `git tag v1.0.0` + a moving `v1`.
4. Customers add `example-workflow.yml` and a `MERIDIAN_SCAN_TOKEN` secret
   (minted in project **Settings → Code scan tokens**).

## Status

Built + unit-tested against fakes/fixtures (lanes, artifact, local-fs tools,
repo-map, clusters, full `runScan`). **Not yet exercised end-to-end** against a
live deploy + real Action run — that's the remaining integration step (needs a
Meridian deploy + a customer repo). `cli.ts`, `action.yml`, and the bundling are
the scaffold for it.
