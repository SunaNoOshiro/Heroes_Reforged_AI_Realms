# Autonomous Implementation Loop — code-task runbook

Sibling of [`codex-asset-generation-loop.md`](codex-asset-generation-loop.md).
That doc drives **asset generation**; this one drives **code tasks**:
implementing the backlog in [`tasks/`](../../tasks/) one task at a time,
unattended, via the repo's own gate skills (`task-tdd`,
`structural-checks`, `mutation-test`) — with real TDD, real mutation
gates, and no gate-gaming.

It is a hybrid document, exactly like its sibling: part human-maintained
spec, part **literal paste-into-`/loop` prompt**. §5 is the prompt; the
rest is the reasoning behind it and the owner's operating manual.

> **One-line summary.** A single Claude Code `/loop` session (the
> *supervisor*) wakes, reads the ledger + git, spawns **one fresh
> subagent** to bring **one** task to `done` or `blocked`, independently
> audits the result, checkpoints, and schedules the next wake-up. All
> durable state is the existing status ledger and git history; a crash at
> any point resumes from disk, never from session memory.

---

## 0. Design provenance

This runbook is the synthesis of three competing designs (crash-safety-
first, minimal-machinery, and gate-integrity-first) plus an adversarial
review. The minimal-machinery design was the base; the following were
grafted in because the review proved they were load-bearing:

- **mvp-scope guard** on task selection (fixes a real
  `tasks:pick` phase-fallthrough that would silently start phase-2 work).
- **fresh subagent per task** + **supervisor ledger-delta audit**
  (anti-cheat: the implementer cannot *claim* done).
- **restricted-file tripwire** + **Owned-Paths audit** every task
  (the tool-level deny list is currently drifted/empty — see §1).
- **second-reviewer subagent** for mutation equivalence proofs (so hard
  mutants don't force a spurious block).
- **watchdog + `HALT` standing-marker** for auto-restart.
- **two-strike push HALT** for mutation-base ballooning.
- **CI-health, flake, UI-env, and human-concurrency** handling (four
  gaps every draft design missed).
- Decisions are **queued for the owner, never written into the
  restricted `decision-log.md`** (removes a self-granted-approval hazard).

---

## 1. Prerequisites — owner one-time setup

Do these **before** starting the loop. The loop verifies them at `S0` and
`HALT`s if unmet rather than limping.

1. **Node 22.** The repo pins `engines.node = ">=22.0.0 <23"`. The correct
   interpreter is the default `node` on `PATH` (nvm **v22.14.0**).
   **Do not** use `/opt/homebrew/bin/node` — it is **v23.11**, which
   *violates* the engine range. Start the loop shell with:
   ```bash
   nvm use 22            # -> v22.14.0
   node --version        # must print v22.x.x
   ```
   (The project-memory note "use `/opt/homebrew/bin/node`" applies to the
   Python/asset pipeline, **not** to this repo's Node engine gate.)

2. **Clean baseline.** On a fresh `main`, `npm run validate` and
   `npm test` must pass. If they are red on a clean tree, every future
   `tasks:done` preflight aborts — fix that first.

3. **Restricted-file list is drifted — know it.**
   [`.agents/settings.json`](../../.agents/settings.json) currently holds
   an **empty** `permissions` object (the deny list was deleted in commit
   `f3eaaf3`); the real list survives only in
   [`.agents/codex.config.toml`](../../.agents/codex.config.toml). The
   loop therefore **self-enforces** the deny globs from the TOML (§9). It
   is worth restoring the `settings.json` deny list from history, but the
   loop must **never edit `.agents/settings.json` itself** — it is on its
   own deny list.

4. **Integration path (choose one).**
   - **Recommended:** install `gh`, enable branch protection on `main`
     requiring the `Validate Repo Contracts` check, and let the loop open
     one auto-merge PR per task. This makes CI a real *gate*.
   - **Fallback (current env — `gh` is not installed):** the loop
     fast-forward-merges each fully-gated task to `main` locally and
     `git push origin main`. CI (`validate.yml`, `recheck-done-tasks.yml`)
     then re-runs on push as a **backstop**, not a pre-merge gate. This is
     honor-system until branch protection is on; the loop's own
     `tasks:done` + audit already ran the full gate locally before the
     merge.

5. **`.tmp/` is scratch.** `.tmp/` is git-ignored (`.gitignore:21`), on no
   restricted list, and read by no gate. All loop scratch lives under
   `.tmp/agent-loop/`; losing it degrades resume to git+ledger
   reconstruction and loses nothing gate-relevant.

6. **Single-flight.** The task system has **no lock or lease**;
   `tasks:start` has zero guards. **Never run two loops (or a loop plus a
   human editing tasks) against this one checkout concurrently.** The loop
   writes an advisory `loopId` + heartbeat and self-terminates if it
   detects a fresher foreign one (§6).

---

## 2. Architecture — driver + roles

**Driver: a single `/loop` session in dynamic (self-paced) mode.** Each
tick is one task-iteration; the tick ends by `ScheduleWakeup`-ing the
next. Self-pacing matches the 2–6 h variance of MVP tasks and guarantees
single-flight (the next tick only fires after this one returns).

Rejected alternatives (recorded so they are not re-litigated):
- **Cron / fixed interval** — task durations vary too much; a fixed
  interval either idles or overlaps, and overlap is *fatal* here (shared
  ledger, no lock).
- **One long plain session** — the token/context limit would land at an
  arbitrary mid-task point with nothing to re-trigger it, and one drifting
  context concentrates all anti-cheat risk. The asset-loop precedent
  already found and fixed context-bleed with one-fresh-session-per-unit.

**Roles**

| Role | Who | Responsibility |
|---|---|---|
| **Supervisor** | the `/loop` session | Never edits source. Per tick: preflight → select/resume → spawn **one** implementer → audit ledger delta → checkpoint → decide continue / STUCK / HALT → schedule next wake-up. Context stays tiny, so it survives compaction. |
| **Implementer** | a **fresh** subagent, one per task | Runs the `S2–S11` state machine, delegating all gate doctrine to the skills. Fresh context per task = no cross-task rationalization drift, bounded blast radius, and the supervisor becomes an **independent auditor** of its claims. |
| **Reviewer** | a fresh subagent, on demand | (a) SOLID / extensibility review at `S8`; (b) the **second agent** the `mutation-test` skill *requires* to approve any `// stryker-equivalent` proof — real, not fictional. |

**Anti-gaming core.** The supervisor decides success by **diffing
`tasks/task-status.json` before/after the child**, then running
`npm run validate:status-ledger`, confirming
`docs/planning/implementation-log.md` gained the task's line, and checking
`completedAtSha` exists via `git cat-file -e`. **Zero ledger delta =
`NO_PROGRESS`, even if the child claims victory.**

---

## 3. Artifact inventory

Authoritative state is what the repo already ships; the loop adds **one**
committed file (this doc) and **one** git-ignored scratch tree.

| Artifact | Status | Role |
|---|---|---|
| `tasks/task-status.json` | **reused**, written only via `tasks:*` scripts | Coarse checkpoint: which task, which of 5 statuses. `in-progress` = interrupted/active; `blocked` + reason = the STUCK record. |
| Git commits on the task branch | **reused** | Fine checkpoint: `wip(<id>): …` commits with a `Loop-Checkpoint:` trailer (§5.1). Durable, ordered, timestamped, attempt-countable. |
| Working-tree diff | **reused** | Sub-step (in-flight RED/GREEN) state. |
| `reports/mutation/mutation.json` + Stryker `--incremental` cache | **reused** | Survivor worklist restore after interruption. |
| `docs/planning/implementation-log.md` | **reused** (appended by `tasks:done` itself) | Durable per-task completion journal. |
| **new:** this doc | committed once | Spec + the literal `/loop` prompt (§5). |
| **new:** `.tmp/agent-loop/**` | git-ignored scratch | Non-authoritative accelerator (§6.1). Cannot masquerade as status — no gate reads it. |

Explicitly **not** added: lock files, a second ledger, a new status
string, or any script under `scripts/`. Behavioral change to a script =
write a `tasks/` file for it, never hand-edit mid-run.

`.tmp/agent-loop/` layout:
```
.tmp/agent-loop/
├── checkpoint.json              # single current-state file, atomic (tmp+rename)
├── run-report.md                # append-only human-readable progress
├── decisions-pending-review.md  # queue of DEC/scope decisions for the OWNER
├── env-capabilities.json        # probed once: { ui_smoke: true|false, ... }
├── HALT.json                    # exists ONLY when hard-stopped (reason inside)
└── tasks/<taskId>/
    ├── registry.json            # tasks:show snapshot
    └── journal.ndjson           # append-only event log
```

---

## 4. Per-iteration state machine (overview)

One tick brings **at most one** task to `done` or `blocked`. Supervisor
owns `S0–S1`, `S12`; the implementer subagent owns `S2–S11`.

```
S0  PREFLIGHT   env + ledger integrity + CI health + capability probe
S1  SELECT      tasks:pick, mvp-scope-guarded; route continue/revalidate/implement
S2  INGEST      tasks:show; read task .md + Read-First docs + screen package + rules
S3  PLAN        criteria -> planned tests; shape check; discrepancy sweep (up front)
S4  START       branch, tasks:start, wip(start) commit, checkpoint
S5  TDD         task-tdd skill, per criterion; wip(green) + checkpoint per criterion
S6  STRUCTURAL  validate:duplication/smells/dead-code; structural-checks skill on fail
S7  MUTATION    mutation-test skill; reviewer approves any equivalence proof
S8  AUDIT       Owned-Paths audit + restricted-file tripwire + SOLID review
S9  COMMIT      feat/fix commit BEFORE tasks:done (completedAtSha must contain work)
S10 GATE        tasks:done; classify failure -> route back; attempt++ on real fail
S11 FINALIZE    commit ledger flip, merge/push, delete branch, journal DONE
S12 LOOP        supervisor audit, counters, report line, ScheduleWakeup
```

The full imperative version is the prompt in §5.

---

## 5. The `/loop` prompt

Paste everything in the fenced block into a `/loop` session (dynamic /
self-paced) started in a Node-22 shell at the repo root. Re-pasting the
same prompt after any interruption resumes automatically — the prompt's
first act is always to reconstruct state from disk.

```text
You are the SUPERVISOR of the Heroes Reforged autonomous implementation loop.
Repo: /Users/suna_no_oshiro/Documents/fun-gpt/Heroes_Reforged_AI_Realms
Runbook: docs/planning/agent-implementation-loop.md (this is its prompt).
You run ONE iteration per wake-up, then ScheduleWakeup for the next.
Never edit source yourself. Never trust a subagent's claim of success —
only a ledger delta you re-audit counts. Never weaken or bypass a gate.

=== S0 PREFLIGHT (you, every wake-up) ===
- If .tmp/agent-loop/HALT.json exists: do nothing, do NOT reschedule, stop. (Owner clears it.)
- Shell: `nvm use 22`; `node --version` MUST be v22.x  → else HALT(ENV).
- cd repo. `git fetch origin` (best-effort).
- `git status --porcelain` (feed to resume detection).
- `npm run --silent validate:status-ledger`  → nonzero HALT(INTEGRITY).
- CI HEALTH: if `gh` is available, check the latest `Validate Repo Contracts`
  run on origin/main is not `failure`; if it failed, HALT(CI-RED). If `gh` is
  absent, skip (documented honor-system) and note it once in run-report.
- CAPABILITY PROBE (once per run; cache to .tmp/agent-loop/env-capabilities.json):
  run `node scripts/verify-ui-smoke.mjs --selftest` (or a no-op id) to learn if
  the UI-smoke harness/browser runtime works. If it does NOT, set ui_smoke=false;
  src/ui tasks will be DEFERRED at S1, not attempted-and-blocked.
- Advisory single-flight: read .tmp/agent-loop/checkpoint.json; if its loopId
  differs from yours AND its heartbeat (updatedAt) is fresher than your last
  wake-up, another loop/human is active → stop this instance immediately.
- If baseline is red on a clean tree (no in-progress task, clean git):
  `npm run validate` or `npm test` failing → HALT(SYSTEMIC).

=== S1 SELECT (you) ===
- `npm run --silent tasks:pick -- --json`  → {id, action, ...}.
- MVP-SCOPE GUARD (critical): tasks:pick falls through mvp→phase-2→…; you must
  stay in mvp. Compute the mvp ready set: `npm run --silent tasks:next -- --phase=mvp --json`.
  * If pick.action=implement AND pick.id is NOT in that mvp set → the mvp queue
    is drained. Do the completion checklist (§S12-END) → HALT(COMPLETE).
- Route:
  * action=continue   → RESUME (see RESUME block) then spawn implementer with resume context.
  * action=revalidate → spawn implementer whose ONLY job is `npm run tasks:revalidate -- <id>`
                        + the completion commit; drain these serially first.
  * action=implement (id in mvp set):
      - `npm run tasks:show -- <id>`; ledger status MUST read exactly "planned"
        before you ever allow tasks:start (tasks:start destructively rebuilds
        done entries and has no guards). Anything else → re-run S1.
      - If ownedPaths touch src/ui AND env-capabilities.ui_smoke=false →
        `tasks:blocked -- <id> "AUTOLOOP-ENV: ui-smoke runtime unavailable"` → S12.
      - Else spawn a FRESH implementer subagent for exactly this task (S2–S11).

=== IMPLEMENTER CONTRACT (the fresh subagent you spawn) ===
Give it: the task id, its action, resume context if any, and this instruction set.
It must invoke the repo skills for ALL gate doctrine and add only the loop's
checkpoint/commit ceremony. It MUST NOT: use --no-verify; edit any path on the
.agents/codex.config.toml deny list; edit tasks/task-status.json by hand; write
docs/planning/decision-log.md (RESTRICTED — queue decisions instead, see S3);
write outside (ownedPaths ∪ sharedOwnedPaths ∪ the generated/journal allowlist in
§8); lower any threshold, delete a clone, or add eslint-disable/stryker-disable to
pass a gate. Steps:

  S2 INGEST — `npm run tasks:show -- <id>` (save to .tmp/agent-loop/tasks/<id>/registry.json).
     Read in order: the task .md; every Read-First / Inputs doc; if ownedPaths touch
     src/ui, ALL FIVE files of the cited docs/architecture/wiki/screens/<nn>-*/ package
     (mockup.html, spec.md, interactions.md, data-contracts.md, architecture.md); the
     .claude/rules/<module>.md for each owned module.
  S3 PLAN + DISCREPANCY SWEEP — map each `## Acceptance Criteria` bullet to one planned
     test (concrete inputs→outputs). Decide shape BEFORE code: discriminated unions not
     class trees; registries/lookup tables not switch-heavy code; pure functions for
     src/engine & src/rules (no Math.random/wall-clock/float drift — fixed-point ×1000);
     adapters at boundaries; NO unrequested abstraction (untested padding scores 0 on
     mutation and strands the gate). Prefer the shape a later same-module backlog task
     (visible via tasks:show on downstream ids) can extend WITHOUT rewriting. Run the
     discrepancy ladder (§8) NOW on any conflict/silence — decisions up front, never
     mid-gate. Check tasks/README.md Deferred-Mechanic stop-and-surface clauses and 🧠
     markers → if human sign-off is explicitly required, block BEFORE starting.
  S4 START — `git checkout main && git pull --ff-only`; `git checkout -b task/<id>`;
     `npm run tasks:start -- <id>`; `git add -A && git commit -m "wip(<id>): start"`.
     Write checkpoint (phase=TDD, criteriaDone=0, criteriaDigest=sha256 of the
     `## Acceptance Criteria` section).
  S5 TDD — invoke the task-tdd skill, one acceptance criterion at a time (red→green→
     refactor). After each criterion is green+refactored:
     `git commit -m "wip(<id>): GREEN <k>/<n> — <criterion>"` (+ Loop-Checkpoint trailer);
     update checkpoint. A same criterion failing 3 distinct attempts → STUCK(criterion-fail).
  S6 STRUCTURAL — `npm run validate:duplication && npm run validate:smells &&
     npm run validate:dead-code`; on fail invoke the structural-checks skill (right-fix
     shapes only; anti-cheat A–E). Commit fixes as `wip(<id>): structural — <short>`.
  S7 MUTATION — invoke the mutation-test skill (add assertions only; anti-cheat A–H;
     hand back to task-tdd for the three survivor shapes). Cap: 5 survivor-kill rounds.
     Any `// stryker-equivalent` proof requires a REVIEWER subagent's approval before it
     counts; rejected twice → STUCK. Checkpoint survivors from reports/mutation/mutation.json
     after each round. "Cannot kill AND cannot refactor away" defaults to MISSING TEST.
  S8 AUDIT — (a) Owned-Paths: `git diff --name-only $(git merge-base origin/main HEAD)`;
     every path must be in ownedPaths ∪ sharedOwnedPaths ∪ the §8 allowlist, else revert;
     if genuinely needed → STUCK naming the owning task. (b) Restricted tripwire: same diff
     filtered against the deny globs in .agents/codex.config.toml; any hit → hard revert +
     STUCK. (c) SOLID/extensibility review via a reviewer subagent (checklist in §10); at
     most ONE bounded refactor pass (as a task-tdd refactor cycle, staying green), then re-run S6.
  S9 COMMIT-WORK — `git commit -m "feat(<module>): <title> [<id>]"` (fix/chore as apt;
     Co-Authored-By trailer). MUST precede tasks:done so completedAtSha contains the work.
  S10 GATE — `npm run tasks:done -- <id>`. On failure classify the FIRST failing command
     and route: unit/validate→S5; duplication/smells/dead-code→S6; mutation-score/
     coverage-floor→S7; `validate:tasks` preflight failing for reasons NOT in this diff →
     tell supervisor SYSTEMIC. FLAKE CHECK: before counting an attempt, re-run the exact
     failing command ONCE; if it now passes, journal FLAKE, do NOT count the attempt,
     surface in report. A real repeat = attempt++. Same command failing identically twice
     with no interdiff → STUCK immediately.
  S11 FINALIZE — `git add tasks/task-status.json tasks/task-registry.json
     docs/planning/implementation-log.md && git commit -m "chore(tasks): complete <id> @<sha>"`.
     Integrate per §9 (PR-auto-merge if gh, else ff-merge to main + push). Journal DONE;
     clear checkpoint.current; report the id to the supervisor.

=== RESUME (you, whenever action=continue or a fresh supervisor starts) ===
Read order — LEDGER and GIT outrank the checkpoint (checkpoint is memory, not truth):
  1. Ledger: the in-progress entry gives <id> (must equal tasks:pick output).
  2. Git: `git branch --show-current` (switch to task/<id> if needed);
     `git status --porcelain`; `git log --oneline origin/main..HEAD`.
  3. Checkpoint: valid ONLY if current.taskId==<id> AND its lastGreenCommit is an
     ancestor of HEAD AND current.criteriaDigest == sha256(current `## Acceptance
     Criteria`); else DISCARD and reconstruct. (Digest mismatch ⇒ the task .md changed
     under us ⇒ force a full re-plan from S2.)
  4. Dirty tree → `git commit -m "wip(<id>): session-interrupt checkpoint"` (never stash).
  5. Reconstruct phase: `npm test -- <ownedPaths>` red → resume TDD at the failing
     criterion; green but criteria incomplete → next criterion RED; green + all criteria →
     S6; structural clean → mutation.json fresh (mtime > last source commit) ? resume S7
     from survivors : start S7 round 1.
  6. In-flight ledger/gate states:
     - status already `done` + uncommitted ledger/registry/impl-log → died between gate
       flip and S11: do NOT re-run gates, NEVER tasks:start; just S11 (commit flip, merge, push).
     - status `done`, committed, branch unmerged → died mid-S11: merge, push, delete branch.
     - no in-progress task + dirty tree on a task/* branch, or commits NOT bearing the
       loop's Co-Authored-By trailer → possible HUMAN work: quarantine to branch
       `recovery/<ts>`, return to main, journal ANOMALY; if unexplained → HALT(ANOMALY).
       Never fold foreign residue into a task's PR.
  Session death NEVER increments attempt — only a real failed S10 or a NO_PROGRESS pair does.

=== S12 LOOP (you) ===
- Audit the child's result (ledger delta + validate:status-ledger + impl-log line +
  git cat-file -e <completedAtSha>). Zero delta despite a "done" claim → NO_PROGRESS.
- Update counters (checkpoint.counters). Append one run-report line:
  `OK|STUCK|NO_PROGRESS|FLAKE  <id>  attempts=N  durationMin=M`.
- Apply STUCK/HALT thresholds (§7). Reset consecutiveStuck on any OK.
- If not halting: `ScheduleWakeup` for the next iteration (self-paced).
- S12-END completion checklist (on empty mvp queue): tasks:status split is as expected;
  no leftover in-progress; every STUCK id in run-report; every done id in impl-log;
  working tree clean; integrated/pushed → write final report → HALT(COMPLETE).

STUCK protocol (per task; NEVER wedge the loop on one task):
  `git commit -am "wip(<id>): STUCK — <phase>"`;
  `npm run tasks:blocked -- <id> "AUTOLOOP-STUCK[<category>] attempts=<n>: <one line>;
     evidence: branch task/<id>, .tmp/agent-loop/tasks/<id>/journal.ndjson"`;
  `git checkout main`; journal STUCK; queue in decisions-pending-review.md; move on.
  Categories: gate-fail | criterion-fail | needs-human | scope-question | env | budget-exceeded.
  blocked is the ONLY sanctioned exit from in-progress besides done (there is no
  back-to-planned CLI; hand-editing the ledger is a named cheat).

HALT protocol (systemic hard stop): write .tmp/agent-loop/HALT.json
  {reason, code: SYSTEMIC|ENV|ANOMALY|INTEGRITY|CI-RED|COMPLETE, taskId, ts, evidence};
  append to run-report; STOP scheduling wake-ups; do not touch source. Owner clears HALT.json.

START the loop now: run S0.
```

---

## 5.1 Checkpoint commit grammar

```
wip(<task-id>): <PHASE> [<k>/<n>] — <one line>

Loop-Checkpoint: phase=<START|GREEN|STRUCTURAL|MUTATION|PRE-GATE|GATE-ATTEMPT|BLOCKED> criterion=<k>/<n> gate-attempts=<g>
Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
```

Final commits: `feat(<module>): <title> [<id>]` /
`chore(tasks): complete <id> @<sha>` / `<id>: blocked — <category>` /
`<id>: revalidate promoted`. The `Co-Authored-By` trailer is also the
**loop-authorship marker** the resume logic uses to tell loop work from
human work.

Attempt counts are read from `checkpoint.json` first and cross-checked
against `git log --grep "wip(<id>): GATE-ATTEMPT"`; on any disagreement the
loop takes the **higher** count (fail safe toward the STUCK cap, never
away from it).

---

## 6. Checkpoint format and resume

### 6.1 `checkpoint.json` (v1)
```json
{
  "schemaVersion": 1,
  "loopId": "2026-07-05T09-00-00Z",
  "updatedAt": "2026-07-05T14-22-31Z",
  "current": {
    "taskId": "mvp.01-engine-core.03-implement-pcg32-prng-with-named-sub-streams",
    "branch": "task/mvp.01-engine-core.03-implement-pcg32-prng-with-named-sub-streams",
    "attempt": 1,
    "phase": "MUTATION",
    "criteriaTotal": 5,
    "criteriaDone": 5,
    "criteriaDigest": "sha256:…",
    "mutationRound": 2,
    "survivors": [{"file": "src/engine/rng/pcg32.ts", "line": 41, "mutator": "ArithmeticOperator"}],
    "lastGreenCommit": "ab12cd3",
    "lastGateCommand": "npm run test:mutation:changed",
    "lastGateExit": 1,
    "decisionsQueued": ["DEC-DRAFT: retaliation-per-round"],
    "sessionCount": 2
  },
  "counters": {
    "tasksDone": 7,
    "stuck": [],
    "consecutiveStuck": 0,
    "consecutiveNoProgress": 0,
    "consecutiveEnvErrors": 0,
    "consecutivePushFailures": 0
  }
}
```
Written atomically (tmp+rename) at every phase transition, every criterion
green, every mutation round — a kill loses at most one sub-step. It is an
**accelerator**: the resume algorithm must reach the identical decision
with the file deleted. `criteriaDigest` guards against the task `.md`
changing under an in-flight task (forces a re-plan).

### 6.2 Resume algorithm
The RESUME block in §5 is the algorithm; the key invariants: **ledger and
git outrank the checkpoint**; a **dirty tree is committed, never stashed**;
`tasks:start` is **never** re-run on resume; **session death never burns an
attempt**; **foreign (non-loop-authored) residue is quarantined**, never
merged into a task.

---

## 7. Budgets, STUCK, and HALT thresholds

| Budget | Threshold | On exhaustion |
|---|---|---|
| Same acceptance criterion, distinct attempts | 3 | STUCK(criterion-fail) |
| `tasks:done` gate failures on one task | 3 | STUCK(gate-fail) |
| `tasks:revalidate` failures on one task | 3 | STUCK(gate-fail) |
| Identical failing gate command twice, no interdiff | 2 | STUCK immediately |
| Mutation survivor-kill rounds | 5 | STUCK(gate-fail) |
| Equivalence-proof rejections per mutant | 2 | STUCK(needs-human) |
| SOLID-review refactor passes | 1 | proceed (findings → journal) |
| Wall-clock vs registry estimate | > 3× | STUCK(budget-exceeded) at the next checkpoint |
| Mutation floor unreachable, only equivalence candidates | immediately | STUCK(needs-human) — no unattended self-certified proofs |
| 🧠 task requiring explicit human sign-off / Deferred-Mechanic stop-and-surface | before `tasks:start` | STUCK(needs-human / scope-question) |
| src/ui task while `ui_smoke=false` | at S1 | STUCK(env) — deferred, not burned |
| Consecutive STUCK/NO_PROGRESS tasks | 3 | **HALT(SYSTEMIC)** — circuit breaker |
| Consecutive zero-progress iterations | 2 | **HALT(no-progress)** |
| Consecutive env errors (node/npm/git spawn) | 2 | **HALT(ENV)** |
| Consecutive failed pushes/merges | 2 | **HALT(ENV)** — origin/main not advancing balloons the mutation base |
| `validate:tasks` / `npm run validate` broken by unrelated backlog lint | 1 | **HALT(backlog-lint / SYSTEMIC)** — it blocks *every* task |
| Latest `Validate Repo Contracts` on origin/main = failure (gh present) | 1 | **HALT(CI-RED)** |
| MVP ready queue empty | — | **HALT(COMPLETE)** + final report |

Escalation ladder (mirrors the asset loop): deterministic check →
skill-sanctioned fix → capped retry with committed evidence →
`tasks:blocked` → owner. The human is the terminal fallback; the loop
never blocks *on* a task and never games a gate to pass it. **Mandatory
STUCK (no retries):** any failure whose cheapest fix is threshold-
lowering, config-editing, suppression-without-reason, clone-deletion, or
ledger surgery is *defined as unfixable by this loop*.

---

## 8. Discrepancy resolution — never block on ambiguity

Precedence ladder when the task `.md`, architecture docs, and mockups
disagree or are silent. Scope matters: presentation questions and
behavior-contract questions resolve differently.

1. **Hard constraints** — determinism, restricted files, fail-loud, stable
   IDs, no raw asset paths. Never overridden; a task that *requires*
   violating one → STUCK(needs-human).
2. **Schema is canonical for identity** —
   `content-schema/schemas/*` + `command-schema.md` +
   `screen-command-coverage.json` for IDs, enums, and command kinds. Never
   invent an enum or command kind to close a gap.
3. **Cross-cutting architecture docs** for their owned contracts
   (persistence, module-graph, trust-boundaries, chat-safety, …).
4. **For presentation/layout/navigation:** the **screen package**
   (`mockup.html` binds layout; `interactions.md` binds behavior) outranks
   task prose. **For the behavior contract the gate binds to:** the task
   `.md` `## Acceptance Criteria` are verbatim authoritative — the gate
   tests exactly these. (This split resolves the "which outranks which"
   ambiguity: *looks* = screen package; *pass/fail contract* = criteria.)
5. **True silence:** choose the mechanic most consistent with classic
   HoMM3-like strategy design and implement it — e.g. one retaliation per
   round unless an ability says otherwise; resource costs round in the
   player's disfavor (integer floor); movement cost from a terrain lookup
   table, not a formula; ties break for the defender.

**Recording — the loop never writes the restricted `decision-log.md`.**
- **Single-source decision** → write it inline in the canonical file the
  task already **owns**, and cite it in the task commit body. Journal
  `DECISION`.
- **Cross-cutting decision** → do **not** append to `decision-log.md`
  (it is `read`-restricted). Instead append a fully-drafted DEC entry
  (proposed ID `DEC-006+`, ISO date, one-sentence Decision, machine-
  greppable Value, "HoMM3-consistent: <precedent>" Rationale, sources to
  patch) to `.tmp/agent-loop/decisions-pending-review.md`. The **owner**
  ratifies it into `decision-log.md`. The loop proceeds on its chosen
  value meanwhile.
- **Out-of-scope discovery** → the loop does not edit `deferred.md`
  directly either (`read`-restricted); queue a proposed `DEF-018+` row in
  `decisions-pending-review.md` for the owner.
- **Doc contradiction owned by another task** → do **not** reconcile;
  implement per the ladder, note the owning task id in the commit body,
  leave the doc fix to its owner (doc-audit doctrine).

> **§8-allowlist** (files an implementer may touch beyond its Owned Paths):
> `tasks/task-registry.json`, `content-schema/enums.snapshot.json`,
> `src/contracts/**` (all *generated* — commit in the same change that
> regenerated them), `docs/planning/implementation-log.md` (appended by
> `tasks:done`), tests under owned `src/**/__tests__/`, and
> `package-lock.json` (dependency tasks only). Everything else outside
> Owned Paths → revert or STUCK. `Dependencies` grant scheduling order,
> **not** write access. `Owned Paths (shared)` is additive-only.

---

## 9. Git strategy

- **Branch per task:** `task/<full.task.id>`, cut from freshly pulled
  `main`. WIP commits live here (the resume substrate) and vanish from
  `main` on squash.
- **Commit points:** `wip(<id>): start` (S4) → `wip(<id>): GREEN k/n`
  (each criterion) → `wip(<id>): structural` / `wip(<id>): MUTATION round`
  → `feat(<module>): <title> [<id>]` **before** `tasks:done` (S9, so
  `completedAtSha` anchors real content) → `chore(tasks): complete <id>
  @<sha>` (S11 ledger flip) → integrate.
- **Integrate (choose per §1.4):**
  - *gh present:* `gh pr create --fill` + auto-merge on
    `Validate Repo Contracts`; treat an unmerged-PR backlog > 3 as
    HALT(ENV).
  - *gh absent (current):* `git checkout main && git merge --squash
    task/<id> && git commit … && git push origin main && git branch -D
    task/<id>`. **Why push every task:** `test:mutation:changed` and
    `validate:coverage-floor` diff against `origin/main`; if done work
    never reaches `origin/main`, every later gate re-mutates the whole
    accumulated diff and runtime grows without bound. Two consecutive push
    failures → HALT(ENV).
- **Never:** `--no-verify`; ledger/registry/impl-log edits outside
  `tasks:*`; history rewrite on a branch after `tasks:done` recorded a sha
  from it; stash across sessions; commit to `main` *before* the gate
  passed locally.

---

## 10. Composition with the gate skills (no duplication)

The loop owns **orchestration only**; gate law stays in the skills, which
this doc points to and never copies (the CLAUDE.md no-duplication rule,
same doc/skill split as `asset-gen-loop`).

| Concern | Owner | Loop's contribution |
|---|---|---|
| RED→GREEN→REFACTOR per criterion | **task-tdd** (S5) | checkpoint + wip commits between criteria |
| duplication/smells/dead-code right-fix, anti-cheat A–E | **structural-checks** (S6) | route on failure, commit fixes |
| survivor killing, thresholds, equivalence protocol, anti-cheat A–H, hand-back | **mutation-test** (S7) | round cap (5); a **real** second-reviewer for equivalence; checkpointed survivors |
| screen-package reading, UI-evolution policy | `.claude/rules/ui.md` + wiki README | S2 enforces "read all five files"; never regenerate the wiki unless a package legitimately changed |
| SOLID / Clean-Architecture review | reviewer subagent (S8) | checklist below; one-pass cap |
| selection / status / verify commands | `scripts/tasks.mjs` | status-guarded invocation order |
| gate command list & ordering | `scripts/lib/derive-verify-commands.mjs` (restricted) | never restate — just run `tasks:done` |

**S8 reviewer checklist (core):** single responsibility per
module/function; dependencies point per `module-graph.md` (run
`npm run validate:arch` as evidence); extension points are **data**
(registries, pack content, discriminated `kind` unions) not engine
branches — a hypothetical second faction/spell/screen must be addable
*without editing this task's files*; engine/rules functions pure
(fixed-point ×1000, no `Math.random`/wall-clock); no hidden fallbacks on
gameplay-required data (fail-loud); stable IDs only, never asset paths; no
god-object mixing sim/UI/content/render.

---

## 11. Failure-mode table

| Failure | Detection | Designed answer |
|---|---|---|
| Session/token limit mid-TDD or mid-Stryker | child exits, ledger still in-progress | RESUME (§6.2); wip commits + checkpoint restore phase; attempt NOT incremented |
| Supervisor itself dies | stale `checkpoint.updatedAt` / owner notices | all state external — re-paste the same `/loop` prompt; S0/S1 resume identically |
| Crash leaves task in-progress "forever" | `tasks:pick` returns `continue` eternally | resume; NO_PROGRESS pair → STUCK cap guarantees escape |
| `tasks:start` on a done task (erases completedAtSha) | — | S1 guard: status must read exactly `planned`; resume never calls start |
| Died between gate flip and final commit | status `done` + dirty ledger files | RESUME S11-only: commit flip, merge, push; do not re-gate |
| Gate loops on one task | 3-attempt cap / identical-twice | STUCK(gate-fail), work preserved in wip commits, move on |
| Flaky test / Stryker timeout | re-run failing command once; it passes | journal FLAKE, do not count attempt (prevents spurious block) |
| Only "equivalent" mutants left below floor | mutation-test skill | reviewer subagent adjudicates; 2 rejects → STUCK(needs-human) — never self-certify |
| 🧠 sign-off / Deferred-Mechanic scope trip | S3 sweep | STUCK **before** start with the concrete question as blockedReason |
| Sources disagree / silent | S3 sweep | §8 ladder; HoMM3-consistent choice; queue decision for owner; never block |
| **Task .md changes under an in-flight task** | `criteriaDigest` mismatch on resume | discard checkpoint, re-plan from S2 |
| Backlog-wide lint break | S0 / S10 not attributable to this diff | HALT(SYSTEMIC) — blocks every task |
| origin/main never advances (mutation base explosion) | 2 consecutive push/merge failures | HALT(ENV) |
| **CI red on origin/main** (gh present) | S0 CI-health | HALT(CI-RED); gh absent → honor-system, noted once |
| **UI-smoke runtime missing** | S0 capability probe | src/ui tasks deferred at S1 (STUCK-env), not attempted-and-blocked |
| Node v23 (homebrew) instead of v22 | S0 `node --version` | HALT(ENV) — `nvm use 22` first |
| Restricted-file edit temptation (thresholds, ledger, stryker.conf, workflows, decision-log) | S8 tripwire + self-deny from `.agents/codex.config.toml` | hard revert + STUCK(needs-human) with the proposed diff described |
| Fix needs a file outside Owned Paths | S8 Owned-Paths audit | revert; genuinely needed → STUCK naming the owning task |
| Two loops / a human on one checkout | advisory `loopId` + heartbeat; non-loop-authored commits | second instance self-terminates; foreign residue quarantined to `recovery/<ts>` → HALT(ANOMALY) if unexplained |
| Blocked upstream starves downstream | never becomes ready | final report lists blocked ids + transitively-unreachable counts |
| Context bleed across tasks | — | fresh subagent per task; every tick re-reads state from disk |

---

## 12. Reporting, termination, bootstrap

- **Cadence:** one `run-report.md` line per task
  (`OK|STUCK|NO_PROGRESS|FLAKE  <id>  attempts=N  durationMin=M`);
  `npm run tasks:status` one-liner every 5 completed tasks.
- **Final report** (on HALT/COMPLETE): completed ids (from impl-log
  delta), blocked ids + reasons, unreachable-downstream count, decisions
  queued for owner, recovery commits, integration state, elapsed, halt
  cause.
- **Completion checklist** before HALT(COMPLETE): `tasks:status` split as
  expected; no leftover in-progress; every STUCK id in run-report; every
  done id in impl-log; working tree clean; integrated/pushed; no restricted
  file touched in the run's diff.

**Bootstrap (owner):**
1. Commit this doc.
2. `nvm use 22` in the repo-root shell; confirm `node --version` is v22.x.
3. `git checkout main && git pull --ff-only`.
4. (Recommended) install `gh`, enable branch protection requiring
   `Validate Repo Contracts`.
5. Start Claude Code; run `/loop` (dynamic/self-paced) with the §5 prompt.
6. After **any** interruption or HALT (once its cause is fixed and
   `.tmp/agent-loop/HALT.json` removed), re-run the identical `/loop`
   command — resume is automatic.

---

## 13. Residual risks the owner still owns

Honest limits the loop cannot fully close by itself:

1. **CI as gate, not backstop.** Until branch protection requires
   `Validate Repo Contracts`, a red CI run on `main` after a push is not
   *blocking*. With `gh` absent the loop can't even watch it. Installing
   `gh` + branch protection (prereq §1.4) is the real fix.
2. **Restricted-list enforcement.** The 94-rule deny list has been
   restored to `.agents/settings.json` (it had drifted empty since commit
   `f3eaaf3`). Tool-level blocking of ledger/gate/config edits is now live
   for every spawned `claude -p` agent — the driver refuses to
   `--execute` if the list is ever missing again (`preflight` → `HALT(INTEGRITY)`).
3. **Decision ratification lag.** The loop proceeds on HoMM3-inferred
   values but queues every cross-cutting decision for the owner. If the
   owner overrules one later, the affected task(s) need a follow-up. The
   `decisions-pending-review.md` queue is designed for exactly this batch
   review.
4. **Human/loop concurrency.** The advisory `loopId` lock is best-effort;
   the hard rule (§1.6) is *do not* run a human and the loop on one
   checkout at once. Foreign residue is quarantined, not silently merged.

---

## 14. How the guarantees actually work (FAQ)

The load-bearing idea for all three: **nobody self-certifies.** The agent
does not decide it passed; the repo's `tasks:done` gate does, and the
driver re-audits the ledger the gate wrote. "Trust" is not part of the
design.

### 14.1 How is TDD + mutation *ensured*, not just requested?

Three structural layers, none of which is "the agent promised":

1. **The gate is derived, not declared.** `tasks:done` runs
   `deriveVerifyCommands(task)` (`scripts/lib/derive-verify-commands.mjs`).
   For any task owning `^src/` or `^services/` it *always* appends
   `test:coverage`, `test:mutation:changed`,
   `validate:mutation-score -- --task <id> --changed-only`, and
   `validate:coverage-floor`. These are computed from `ownedPaths` — the
   agent **cannot weaken them by editing the task `.md`**.
2. **The mutation floor forces real assertions.** A test that runs code but
   asserts nothing scores ~0 mutation → the gate fails. The *only* way to a
   green gate is tests that pin behavior tightly enough to kill mutants.
   Writing the test first (TDD) is the practical route there; the gate
   certifies the **end state**, which is what matters.
3. **The shortcuts are blocked at the tool layer.** The anti-cheat files
   (thresholds, `stryker.conf.mjs`, `.jscpd.json`, `knip.json`, the
   mutation-test / structural-checks skills) are on the restored deny list,
   so an agent physically cannot lower a floor or add a suppression to fake
   a pass. `validate:status-ledger` catches a forged `completedAtSha` or a
   weakened verify list, and `recheck-done-tasks.yml` re-runs the full
   derived gate on a fresh checkout in CI for every newly-`done` task.

**Honest limit:** *literal* red-before-green ordering is a process the gate
can't observe — it certifies the result (real, mutation-killing tests at
the coverage floor), not the keystroke order. The `task-tdd` skill drives
the ordering; the mutation gate makes assertion-free or written-after
tests fail regardless, so the outcome is what's enforced.

### 14.2 How does it restore after an agent hits its limit?

Because **each task is a fresh `claude -p` process** with a
`--max-budget-usd` cap, a limit hit is a designed event, not a crash:

- The dying agent leaves the task `in-progress` in the ledger with
  `wip(<id>)` commits on `task/<id>`. **Nothing is in memory.**
- The next driver iteration: `tasks:pick` returns that task as
  `action=continue` (in-progress always wins priority). The driver spawns a
  fresh agent with the *continue* prompt.
- That agent reconstructs the phase from disk (runbook §6.2): last
  `Loop-Checkpoint:` trailer via `git log --grep "wip(<id>)"`, plus
  `git status` (dirty ⇒ an in-flight RED/GREEN), plus `npm test --
  <ownedPaths>` (red ⇒ finish that criterion; green ⇒ advance). It **never
  re-runs `tasks:start`**, and **session death never burns a retry
  attempt** — only a real gate failure does.
- The **driver itself** is equally resumable: kill it anywhere, re-run
  `npm run tasks:loop -- --execute`; its state is
  `.tmp/agent-loop/checkpoint.json` + the ledger + git. A standing
  `HALT.json` makes restart a no-op until the owner clears it.

### 14.3 How are the acceptance criteria validated?

- **Mapping:** the skill's S3 maps each `## Acceptance Criteria` bullet to
  at least one planned test *before* any code; S5 makes them pass; the
  tests live under the task's owned `src/**/__tests__/` and must clear
  `npm test` + the coverage floor + the mutation floor.
- **The criteria are the contract:** the discrepancy ladder (§8) makes the
  acceptance criteria the authoritative pass/fail source; the S8 self-audit
  plus a reviewer subagent re-check that every criterion has a
  corresponding test.

**Honest limit:** coverage + mutation prove the *code* is rigorously
tested; they do **not** prove each test corresponds to a specific prose
criterion — that "test ⟺ criterion" link is a judgment call, not a machine
check. The design's answer is defense-in-depth (fresh implementer maps
them, independent reviewer re-checks, owner sees the run-report). A hard
completeness gate would require tagging each criterion to a named test — a
convention the backlog doesn't have today; noted as an optional future
enhancement.

---

## 15. Implementation status

Built and wired (this branch):

- **`scripts/task-loop-driver.mjs`** — the deterministic supervisor.
  `npm run tasks:loop` (dry-run) / `npm run tasks:loop -- --execute`
  (real) / `-- --execute --once` (single task). Verified end-to-end in
  dry-run: preflight (Node 22 + `validate:status-ledger`), mvp-scope-
  guarded selection, exact `claude -p` spawn built, ledger-delta audit,
  `.tmp/agent-loop/` checkpoint + `HALT.json` circuit breaker.
- **`.agents/skills/task-impl-loop/SKILL.md`** — the agent-facing doctrine
  each spawned session loads (S2–S11, discrepancy ladder, STUCK protocol,
  allowlist). Auto-triggers on "implement task", "tasks:loop", etc.
- **`.agents/settings.json`** — 94-rule deny list restored.

**Rollout (do not skip the ramp):** `npm run tasks:loop` (dry-run, inspect
the plan) → `npm run tasks:loop -- --execute --once` (watch one real task
to shake out the exact `claude -p` permission/flag combo) → `npm run
tasks:loop -- --execute` (unattended). Tune the spawn flags in
`buildClaudeArgs` / `buildPrompt` if the supervised run surfaces anything.
