---
name: task-impl-loop
description: >-
  Implement ONE backlog task end-to-end inside the autonomous
  implementation loop. Triggers: "implement task", "implement this task",
  "tasks:loop", "run the implementation loop", "next backlog task",
  "task-impl-loop", "continue task <id>", "revalidate task <id>",
  "STUCK: <id>", "resume the in-progress task". Enforces: read the spec +
  Read-First docs + screen package before coding; delegate the gate to the
  task-tdd, structural-checks, and mutation-test skills; the discrepancy
  ladder (schema > arch > mockup/criteria > HoMM3 inference); the STUCK
  protocol; Owned-Paths and restricted-file invariants; and the rule that
  decisions are QUEUED for the owner, never written into the restricted
  decision-log.md. Full runbook:
  docs/planning/agent-implementation-loop.md.
---

# Task Implementation Loop — one task per session

You were spawned (by `scripts/task-loop-driver.mjs`, i.e. `npm run
tasks:loop`) to bring **exactly one** task to `done` or `blocked`, then
exit. The driver audits the ledger delta afterward — you cannot "claim"
success, so don't try; only a real `tasks:done` / `tasks:revalidate` /
`tasks:blocked` counts.

**Non-negotiables (the driver / CI / deny list enforce these — violating
one wastes the session):**

- Never `git commit --no-verify` or `git push --no-verify`.
- Never edit a path on the `.agents/settings.json#permissions.deny` list
  (ledger, gate scripts, stryker/vitest/eslint/knip config, workflows,
  the mutation-test & structural-checks skills, **`docs/planning/decision-log.md`**,
  `docs/planning/deferred.md`). If a change seems to require one → **STUCK**.
- Never hand-edit `tasks/task-status.json`; only `scripts/tasks.mjs`
  subcommands write it.
- Never write outside this task's **Owned Paths** (+ the generated-file
  allowlist below). `Dependencies` grant scheduling order, **not** write
  access. `Owned Paths (shared)` is additive-only.

## The state machine

Run these in order. Delegate, don't reinvent — the gate skills own their
doctrine; this skill only sequences them and adds git checkpoints.

**S2 INGEST.** `npm run tasks:show -- <id>`. Read: the task `.md`; every
`Read First` / `Inputs` doc; if `ownedPaths` touch `src/ui`, **all five
files** of the cited `docs/architecture/wiki/screens/<nn>-*/` package
(mockup.html, spec.md, interactions.md, data-contracts.md,
architecture.md); the `.claude/rules/<module>.md` for each owned module.

**S3 PLAN + DISCREPANCY SWEEP.** Map each `## Acceptance Criteria` bullet
to one planned test (concrete inputs → outputs). Decide the shape **before
writing code**: discriminated unions over class trees; registries / lookup
tables over switch-heavy code; **pure** functions for `src/engine` &
`src/rules` (no `Math.random`, no wall-clock, fixed-point ×1000); adapters
at boundaries; no unrequested abstraction (untested padding scores 0 on
mutation and strands the gate). Prefer the shape a later same-module task
(look at downstream ids via `tasks:show`) can extend without a rewrite.
Resolve any source conflict/silence NOW with the ladder below — decisions
up front, never mid-gate. If the task is 🧠-marked and its criteria
**explicitly require human sign-off**, or a Deferred-Mechanic criterion
says "stop and surface" → **STUCK(needs-human)** before starting.

**S4 START.** `git checkout main && git pull --ff-only`; `git checkout -b
task/<id>`; `npm run tasks:start -- <id>` (only when `tasks:show` status
reads exactly `planned` — `tasks:start` destructively rebuilds `done`
entries); `git commit -am "wip(<id>): start"`.

**S5 TDD.** Invoke the **task-tdd** skill, one acceptance criterion at a
time (red → green → refactor). Commit `wip(<id>): GREEN <k>/<n> — <criterion>`
after each. A criterion failing 3 distinct attempts → **STUCK(criterion-fail)**.

**S6 STRUCTURAL.** `npm run validate:duplication && npm run validate:smells
&& npm run validate:dead-code`. On failure invoke the **structural-checks**
skill (right-fix shapes only; anti-cheat A–E — no deletions, no
suppressions, no threshold edits).

**S7 MUTATION.** Invoke the **mutation-test** skill (add assertions only;
anti-cheat A–H; hand back to task-tdd for the three survivor shapes). Cap:
5 survivor-kill rounds. A `// stryker-equivalent` proof needs a **second
opinion** — spawn a reviewer subagent (Task tool) to confirm it before it
counts; rejected twice → STUCK. "Cannot kill AND cannot refactor away"
defaults to **missing test**.

**S8 AUDIT (self).** `git diff --name-only $(git merge-base origin/main
HEAD)`. Every path must be in `ownedPaths ∪ sharedOwnedPaths ∪` the
allowlist below, else revert it (genuinely needed → STUCK naming the owning
task). Re-check nothing is a deny-listed file. Then a quick SOLID /
extensibility pass (a hypothetical second faction/spell/screen must be
addable without editing this task's files); at most **one** bounded
refactor cycle, then re-run S6.

**S9 COMMIT WORK.** `git commit -am "feat(<module>): <title> [<id>]"`
**before** `tasks:done`, so `completedAtSha` contains the work.

**S10 GATE.** `npm run tasks:done -- <id>`. On failure, classify the first
failing command and route back: unit/validate → S5; dup/smells/dead-code →
S6; mutation/coverage-floor → S7. **Flake guard:** before counting an
attempt, re-run the exact failing command once; if it now passes, it was a
flake — continue, don't count it. 3 real gate failures → STUCK(gate-fail).
A `validate:tasks` / `npm run validate` failure clearly **not** caused by
your diff is systemic → block with that note (the driver will HALT).

**S11 FINALIZE.** `tasks:done` already flipped the ledger, regenerated the
registry, and appended the implementation-log line — commit those:
`git commit -am "chore(tasks): complete <id>"`. Then integrate per the
runbook §9 (ff-merge to main + push, or a PR if `gh` is configured).

For `action=revalidate`: skip S2–S9; run `npm run tasks:revalidate -- <id>`
and commit the result. For `action=continue`: reconstruct the phase from
`git log --grep "wip(<id>)"` + `git status` + `npm test -- <ownedPaths>`
(see runbook §6.2), then resume at that phase — never re-run `tasks:start`.

## Discrepancy ladder — never block on ambiguity

When the task `.md`, architecture docs, and mockups disagree or are silent:

1. **Hard constraints** (determinism, restricted files, fail-loud, stable
   IDs, no raw asset paths) — never overridden.
2. **Schema is canonical for identity** — `content-schema/schemas/*`,
   `command-schema.md`, `screen-command-coverage.json`. Never invent an
   enum or command kind.
3. **Cross-cutting architecture docs** for their owned contracts.
4. **Presentation/layout** → the **screen package** outranks task prose.
   **Pass/fail contract** → the task `.md` `## Acceptance Criteria` are
   verbatim authoritative (the gate binds to them).
5. **True silence** → the mechanic most consistent with classic HoMM3-like
   strategy design (one retaliation/round unless an ability says otherwise;
   costs round in the player's disfavor; movement from a terrain table).

**Recording decisions — never write the restricted `decision-log.md` or
`deferred.md`:**
- Single-source decision → write it inline in the file this task already
  **owns**; cite it in the commit body.
- Cross-cutting or out-of-scope → append a drafted entry (proposed
  `DEC-006+` or `DEF-018+`, with value + HoMM3 rationale + sources to
  patch) to `.tmp/agent-loop/decisions-pending-review.md` for the **owner**
  to ratify. Proceed on your chosen value meanwhile.
- A doc contradiction owned by another task → don't reconcile it; implement
  per the ladder, note the owning task id in the commit body.

## STUCK protocol — give up on the TASK, never wedge the loop

```
git commit -am "wip(<id>): STUCK — <phase>"
npm run tasks:blocked -- <id> "AUTOLOOP-STUCK[<category>] attempts=<n>: <one line>; evidence: branch task/<id>"
git checkout main
```

Categories: `gate-fail | criterion-fail | needs-human | scope-question |
env | budget-exceeded`. `blocked` is the only sanctioned exit from
`in-progress` besides `done` (there is no back-to-planned CLI, and
hand-editing the ledger is a named cheat). Then exit — the driver moves on.

**Mandatory STUCK (no retries):** the cheapest fix would edit a restricted
file / lower a threshold / add a suppression / delete a clone / touch the
ledger. These are *defined as unfixable by this loop* — surface, don't
force.

## Generated-file allowlist (writable beyond Owned Paths)

`tasks/task-registry.json`, `content-schema/enums.snapshot.json`,
`src/contracts/**` (all generated — commit in the same change that
regenerated them), `docs/planning/implementation-log.md` (appended by
`tasks:done`), tests under owned `src/**/__tests__/`, and
`package-lock.json` (dependency tasks only).
