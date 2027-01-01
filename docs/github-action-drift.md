# Engram PR Memory Drift Detector (GitHub Action)

Coding-agent memory rots as soon as code changes. Engram lets you attach optional `code_refs` (`path`, directory prefix, or glob, plus optional `symbol` / `git_sha`) to project contexts and team lessons, then flags potentially stale memories directly on every Pull Request.

## Quickstart (10-line workflow)

Create `.github/workflows/engram-drift.yml`:

```yaml
name: Engram Memory Drift
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: Giack/engram/.github/actions/engram-drift@main
        with:
          engram-url: ${{ secrets.ENGRAM_URL }}
          engram-api-key: ${{ secrets.ENGRAM_API_KEY }}
          project-slug: my-app
          dashboard-url: https://engram.example.com
```

## Severity Levels

| Severity | Trigger | Recommended Action |
| --- | --- | --- |
| **High** | Referenced file was **deleted** or **renamed** | Update `code_refs`, supersede the decision, or archive it |
| **Medium** | Referenced file was **modified** or **added** | Confirm the memory still holds and mark it **Verified** in the dashboard |

The action maintains a single non-spammy PR comment identified by `<!-- engram-drift-report -->`: it creates the comment when drift is detected, updates it on new commits, and flips it to green once the team verifies or supersedes the flagged memories.

## Local CLI Usage

```bash
# Check working tree changes (or last commit) against local PGLite
npx @engram-team/cli check-drift

# Check a branch diff and fail CI if drift is found (exit code 2)
npx @engram-team/cli check-drift --base origin/main --head HEAD --fail-on-drift

# Check explicit files and mark matching memories as stale in the DB
npx @engram-team/cli check-drift --files packages/core/src/rate-limit.ts --mark-stale
```
