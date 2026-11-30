# Codex-AWG 0.1.9 Sync and PR Plan

> **For agentic workers:** Follow this repository-local plan task-by-task. Checkboxes track source sync and PR preparation; GitHub records the eventual PR merge state.

**Goal:** Sync the repository-bound Codex-AWG source to 0.1.9 and merge a dedicated, auditable task-record PR into master.

**Architecture:** The AWG implementation remains in its independent nested source repository, already synced to upstream commit 79aba9debf83d732e4d69185d50c6adb5d13fbe0. The Gateway PR carries a sanitized deployment receipt, plan and task-contract archive; it does not vendor or duplicate the plugin source. Use a repository-local task worktree and keep the primary worktree's unrelated files intact.

**Tech Stack:** Git worktrees, GitHub CLI, Node.js/npm, Codex-AWG project CLI and MCP.

**Spec:** AiaiJei/Codex-AWG commit 79aba9debf83d732e4d69185d50c6adb5d13fbe0 (plugin 0.1.9).

## Global Constraints

- Repository root is the path returned by git rev-parse --show-toplevel; project ID cx-routing-gateway; repo ID aiaijei-cx-routing-gateway.
- Only this task's contract, plan, evidence, PR description, task worktree and the existing nested AWG source checkout are in scope.
- The PR contains task records only. Do not add the nested source repository, application code, workstation paths, credentials, old task snapshots or unrelated untracked files.
- Use worktree .tmp/worktrees/codex-awg-source-sync-2026-11-30 and branch codex/codex-awg-source-sync-2026-11-30 from current origin/master.
- Keep the task worktree and branch after merge. Do not delete them or unrelated worktrees.
- Authorized: create the named task worktree, commit its in-scope task records, push the branch, create and merge one dedicated PR, then fast-forward the primary master worktree. No release or unrelated PR/branch changes.

### Task 1: Sync and verify the AWG source — complete

- [x] Sync the existing clean nested checkout from d3f65d64223618626396f8f8944cc9a51d421fc4 to exact upstream commit 79aba9debf83d732e4d69185d50c6adb5d13fbe0.
- [x] Run npm test: 106 passed, 0 failed, 0 skipped.
- [x] Run the official project check and direct stdio project_status/map_get; all passed, map has zero missing paths.
- [x] Independently review and correct the evidence records. Keep native Desktop activation and Owner acceptance NOT_RUN.

### Task 2: Prepare the dedicated PR in an isolated worktree

**Files:**
- Create: docs/tasks/2026-11-30-codex-awg-source-sync-contract.json (sanitized archival contract)
- Create: docs/tasks/evidence/codex-awg-source-sync-20261130/pull-request-description.md
- Transfer: this plan and sanitized verification.jsonl into the task worktree
- Preserve locally: previous-active-awg-task.json and all unrelated primary-worktree data

- [x] Create the prechecked repository-local worktree from origin/master through the active AWG worktree tool. Expect the exact branch/path, with the new task scope and project root validated.
- [x] Transfer only the plan, sanitized contract archive, verification JSONL and PR description. Replace machine-specific absolute paths with repository-relative values; do not copy the old task-pointer snapshot or nested source checkout.
- [x] Validate all JSON records, run git diff --check, inspect the complete diff and obtain an independent read-only review.
- [ ] Commit the task records, push the branch, create one PR to master, and verify required checks; GitHub records the later merge result.

## Primary-worktree integration

After GitHub reports the PR merged, fast-forward the primary master worktree to the resulting origin/master commit. Preserve all unrelated untracked content and verify the nested AWG source remains clean at 79aba9debf83d732e4d69185d50c6adb5d13fbe0. Keep the task worktree and branch. Do not merge any other PR or worktree.