# Meridian Code Scan

**Find out what's actually built.** When you bring an in-flight project into
[Meridian](https://meridian.dev), nobody remembers what's really done versus what
a tracker *claims* is done. This action scans your repository — in your own CI —
and reconciles it against your imported tasks: which are done, which are still in
progress, and which are **contradicted** (marked done but reverted, or quietly
shipping while still in the backlog).

Findings land in your project's **Migration review** in Meridian. Nothing changes
until you accept it.

## Your code stays yours

- The scan runs **entirely in your GitHub Actions runner** — your repository is
  crawled locally and never uploaded.
- It sends back **references only** — file paths and line numbers, test names,
  commit SHAs. Never your source.
- Only the specific lines a scan *reads* reach the model (to reason about them),
  passed through transiently and **never stored**. No AI keys to manage — Meridian
  handles the model and the budget.
- The scan token is **project-scoped, revocable, and budget-limited**. Revoke it
  anytime.

## Usage

```yaml
# .github/workflows/meridian-scan.yml
name: Meridian scan
on:
  workflow_dispatch: {}
  schedule:
    - cron: '0 6 * * 1' # weekly re-scan → drift detection

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # full history gives the scan better signals

      - uses: the-meridian-project/scan-action@v1
        with:
          meridian-url: https://app.meridian.dev
          scan-token: ${{ secrets.MERIDIAN_SCAN_TOKEN }}
```

## Setup

1. In Meridian, open your project → **Settings → Code scan tokens** → **Generate token**.
2. Add it to your repo as a secret named **`MERIDIAN_SCAN_TOKEN`**
   (*Settings → Secrets and variables → Actions*).
3. Add the workflow above and run it — manually first, then let the schedule keep
   it honest.
4. Open **Migration review** in Meridian to accept the findings.

## Inputs

| Input          | Required | Description                                                              |
| -------------- | -------- | ------------------------------------------------------------------------ |
| `meridian-url` | yes      | Your Meridian instance URL (e.g. `https://app.meridian.dev`).            |
| `scan-token`   | yes      | A project scan token from **Settings → Code scan tokens**. Store it as a secret. |

## Re-running = drift detection

Leaving the `schedule:` on turns each run into a continuous honesty check:
*"3 tasks you marked done have regressed; 2 backlog tasks are shipping."* Re-runs
are idempotent and only surface what changed.

## What lands in Meridian

Each finding is a **status verdict** with ref-only evidence, waiting in your
Migration review — contradictions pinned, high-confidence confirmations
bulk-acceptable. You stay in control: a verdict only moves a task's status once
you accept it, and a real merged pull request always outranks a scan.

---

Built and maintained by the Meridian team. Questions or issues → open one on this
repo, or see the [Meridian docs](https://meridian.dev/docs).
