# Task board

Status: implemented (local, 2026-12-03) · Related: draft PR #2483 (`2026-11-15-framework-board`), #1277

## Goal

One view that answers "where is every task, and what is waiting on me": every project's tasks on
a board whose columns are stages, one row of cards, with time in stage and an attention flag. Read-only — the agents move the cards.

## Shape

- **Columns:** Waiting on you → Queued → Planning → Implementing → Testing → Local review → Pending review → Review →
  Done. Archiving a card (one, or
  "Archive all" with a second click) takes it off the board; Tasks → Archived restores it.
- **Waiting on you** is a column, not a badge: any card whose next move is the user's (a question,
  a permission, a failure, the review gate, a PR with changes requested, failing checks or conflicts
  nobody is minding) leaves its stage column for it, and says where the work stopped ("at Testing").
  Each column sorts flagged first, then the agent's move before others', longest wait first. A merged
  or closed PR puts a task that is not running in Done, even while its session waits for a last word.
- **Card:** title (opens the task), project, PR chip with its status, time in stage, the user's
  wait when it differs, runtime since the agent started, "resumes HH:MM" for a booked resume.

## Stage — server (`packages/cezar/src/runs/board-stage.ts`)

`boardPlacement(run)` → `{ stage, since }`, shipped on every `GET /workspace/runs-index` row as
`board` (the slim row omits `steps[]` and `workflowDef`, so the client cannot derive it).

| Input | Stage |
| --- | --- |
| `queued`, no step started | queued (since `createdAt`) |
| `done` / `cancelled`, or a legacy idle close (`failed` + `idleClosedAt`, no open question) | done (since `finishedAt`) |
| graph `agent` with `review: true`, `gate.human` | review |
| graph `check` node, v1 check step | test |
| graph `dispatch`, `workflow`, `git.commit`, `git.sync-base`, `github.pr-checkout` | build |
| graph `github.draft-pr`, `git.push`, `github.wait-ci`, `github.pr-update`, `github.pr-comment` | ship |
| any other graph node (`ask-user`, `if`, `loop`…) | inherits the stage before it |
| v1 step / untagged agent: id, name or skill matching `\bplan` / `review\|judge\|audit` / `test\|qa\|e2e\|verify` | plan / review / test, else build |
| status `review` (terminal gate) | review (since `finishedAt`) |

`since` is the start of the first step in the trailing run of steps with the current stage, so a
test-and-fix loop does not reset the clock. When #2483 lands, its explicit `stage` node tag should
win over this inference.

## Columns and lanes — cockpit (`packages/web/src/lib/board.ts`)

Columns: server `plan`→Planning, `build`→Implementing, `test`→Testing, `review`→Local review,
`ship`→Pending review. A `running` or `waiting` task with a live `agentActivity.focus` goes to the
column of that focus instead (planning, implementing, testing, reviewing → Local review), timed from
`focusSince`. Once a task has handed over to an open PR
(finished, at the review gate, in a ship node, or monitoring), the PR decides the column:
`changes-requested` → **Review**; any other open state — draft, waiting for
review, ready, checks running or failing — → **Pending review**; merged or closed → **Done**.

- **You:** `deriveAttention` bucket ≤ waiting (question, sign-in, failure, review gate), or an
  unminded PR in `changes-requested` / `checks-failing` or with merge conflicts. A clean PR nobody
  has reviewed yet waits on others. Clock: `waitingSince` → `awaitingAnswerSince`
  → `since` (`waitingSince` is now on the index row too).
- **Agent:** `running`, not monitoring; or another task running on the card's PR right now.
- **Others:** queued, monitoring, a booked auto-resume, a PR on CI or reviewers.
- **PR status is live:** the board registers every task's own PR (live tasks, and finished ones up
  to 30 days back) with the app's status registry, which re-asks GitHub on the server's
  `recheckAfterMs` cadence while checks run. A cold status leaves a finished task in Done.
- **Minding a PR:** a Pending review or Review card is "in motion" while checks run, while the task itself is parked on
  `CEZ:MONITORING`, or while another live task (`running`/`queued`, subtasks included) is about the
  same PR — a `fix-ci` run, a review. A minded PR never lands in the you lane, even when failing.

Thresholds are code defaults (zero config): you 30 min warn / 4 h alert; review gate or PR 1 d /
3 d; a failure warns at once; agent on one stage 2 h warn; others 1 d warn. Monitoring and booked
resumes never flag. Archived tasks and dispatched subtasks are left out.

## What a running agent is doing (`packages/cezar/src/runs/live-activity.ts`)

`RunStore` feeds every appended event to `LiveActivity`, which keeps, in memory, each run's latest
meaningful tool call as `agentActivity: { phase, detail?, todo?, step?, at }` on the index row of a
`running` task (never persisted; a restart forgets it until the next call). Phases: thinking,
planning (plan mode, planning skills, a Plan sub-agent), exploring (read/search/fetch),
implementing (edits), testing (test/typecheck/lint/build commands, browser tools, check steps),
reviewing (review skills or sub-agents, `codex … review`), delegating (other sub-agents), shipping
(`git commit/push`, `gh pr create/…`), ci (`gh pr checks`, `gh run watch`), running (other
commands). `focus` is the latest DECISIVE phase (planning; implementing, incl. commits; testing,
incl. CI; reviewing) and picks the column — reads, stray commands, sub-agents and thoughts keep the
card where it is, except that exploring before anything else is planning. It rides on `running` and
`waiting` rows, and a restart rebuilds it once from the run's event log. `todo` is the agent's
in-progress TodoWrite item; `step` names the workflow step on a
chain of more than one. The board re-reads the index every 10 s while anything runs.

## Entry points

`/board` (workspace-level, like `/tasks`; `?stage=<id>` highlights a column, `?attention=1` keeps
only flagged cards), the sidebar's Workspace group, the `/tasks` header, and the dashboard's
**Board** tile (Overview), which counts per stage with the same `buildBoard` and lists the three
longest waits on you.

## Not in this change

Backlog / drag to start, WIP limits, per-user thresholds — #2483 covers the first two for
framework cards.
