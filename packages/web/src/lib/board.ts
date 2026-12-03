import type { AgentActivity, BoardStage, ReferenceStatus, RunIndexEntry } from '@open-mercato/cezar-api-client'
import { ATTENTION_RANK, deriveAttention, isIdleClosed, type Attention } from '@/lib/attention'
import { taskReference } from '@/lib/tasks-table'

/**
 * The board's columns (spec 2026-12-03-task-board). A live agent's column is what it is doing
 * (its latest decisive tool call); otherwise the server's stage from the workflow step. Once a PR is
 * open its status decides between Pending review (waiting on reviewers) and Review (changes going
 * back and forth on GitHub). Whatever waits on the user leaves its stage for Waiting on you, so one
 * column answers "what needs me". Archiving takes a card off the board.
 */
export type BoardColumn = 'you' | 'queued' | 'plan' | 'build' | 'test' | 'local' | 'pending' | 'review' | 'done'

export const BOARD_STAGES: readonly { id: BoardColumn; label: string }[] = [
  { id: 'you', label: 'Waiting on you' },
  { id: 'queued', label: 'Queued' },
  { id: 'plan', label: 'Planning' },
  { id: 'build', label: 'Implementing' },
  { id: 'test', label: 'Testing' },
  { id: 'local', label: 'Local review' },
  { id: 'pending', label: 'Pending review' },
  { id: 'review', label: 'Review' },
  { id: 'done', label: 'Done' },
]

const SERVER_COLUMN: Record<BoardStage, BoardColumn> = {
  queued: 'queued',
  plan: 'plan',
  build: 'build',
  test: 'test',
  review: 'local',
  ship: 'pending',
  done: 'done',
}

const FOCUS_COLUMN: Record<NonNullable<AgentActivity['focus']>, BoardColumn> = {
  planning: 'plan',
  implementing: 'build',
  testing: 'test',
  reviewing: 'local',
}

export type BoardLane = 'you' | 'agent' | 'others'

/** `warn` and `alert` both mean "needs attention"; `alert` is the louder of the two. */
export type BoardUrgency = 'none' | 'warn' | 'alert'

/** What the forge says about a task's own PR. */
export interface BoardPr {
  number: number
  status?: ReferenceStatus
  conflicting?: boolean
}

/** Who is minding an open PR: the task itself parked on `CEZ:MONITORING`, or another live task
 *  about the same PR (a `fix-ci` run, a review). */
export type BoardWatcher = { kind: 'self' } | { kind: 'task'; run: RunIndexEntry }

export interface BoardCard {
  run: RunIndexEntry
  /** Where the work is; never `you`. */
  stage: BoardColumn
  /** Where the card sits: `you` for the user's move, else `stage`. */
  column: BoardColumn
  /** When the card entered its stage. */
  since: string
  lane: BoardLane
  /** When the current wait began: the user's wait for the `you` lane, else `since`. */
  laneSince: string
  urgency: BoardUrgency
  attention: Attention
  /** A resume already booked: the card asks for nothing until then. */
  resumesAt?: string
  pr?: BoardPr
  /** Something is still in motion on the PR: checks running, or an agent minding it. */
  prActive: boolean
  watcher?: BoardWatcher
  /** Wall time since the agent first started; absent before it did. */
  runtimeMs?: number
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Thresholds per wait. Defaults, not settings — zero config (AGENTS.md). */
export const BOARD_THRESHOLDS = {
  /** A question or a failure the user has not answered. */
  you: { warn: 30 * MINUTE, alert: 4 * HOUR },
  /** A finished change waiting for the user's review or merge. */
  youReview: { warn: DAY, alert: 3 * DAY },
  /** An agent still on one stage after this long is worth a look, never an alarm. */
  agent: { warn: 2 * HOUR },
  /** Queued for a slot, or a PR waiting on CI or reviewers with nobody minding it. */
  others: { warn: DAY },
} as const

/** PR states that keep a task on its PR rather than Done. */
const OPEN_PR = new Set<ReferenceStatus>(['draft', 'review-required', 'changes-requested', 'checks-pending', 'checks-failing', 'ready', 'open'])
/** PR states where, with nobody minding the PR, the next move is the user's. */
const PR_NEEDS_YOU = new Set<ReferenceStatus>(['changes-requested', 'checks-failing'])

/** A task is finished when nothing more happens without the user starting it again. */
const isFinished = (run: RunIndexEntry) => run.status === 'done' || run.status === 'cancelled' || isIdleClosed(run)

function fallbackStage(run: RunIndexEntry): BoardStage {
  if (run.status === 'queued') return 'queued'
  if (isFinished(run)) return 'done'
  if (run.status === 'review') return 'review'
  return 'build'
}

/** The task's own PR number, by the rule every chip uses (#407, #526). */
export function boardPrNumber(run: RunIndexEntry): number | undefined {
  const ref = taskReference(run)
  return ref?.kind === 'PR' ? ref.number : undefined
}

const age = (iso: string, now: number) => {
  const then = Date.parse(iso)
  return Number.isNaN(then) ? 0 : Math.max(0, now - then)
}

const grade = (ms: number, limits: { warn: number; alert?: number }): BoardUrgency =>
  limits.alert !== undefined && ms >= limits.alert ? 'alert' : ms >= limits.warn ? 'warn' : 'none'

export function placeCard(run: RunIndexEntry, pr: BoardPr | undefined, now: number, watcher?: BoardWatcher): BoardCard {
  const server = run.board?.stage ?? fallbackStage(run)
  let stage = SERVER_COLUMN[server]
  let since = run.board?.since ?? run.startedAt ?? run.createdAt
  const focus = run.agentActivity?.focus
  if (focus && (run.status === 'running' || run.status === 'waiting') && server !== 'ship') {
    stage = FOCUS_COLUMN[focus]
    since = run.agentActivity?.focusSince ?? since
  }
  if (isFinished(run)) stage = 'done'
  // A merged or closed PR ends the work, even when the session still waits for a last word.
  if ((pr?.status === 'merged' || pr?.status === 'closed') && run.status !== 'running' && run.status !== 'queued') stage = 'done'
  const prOpen = pr?.status !== undefined && OPEN_PR.has(pr.status)
  // Work that has handed over to its PR: finished, at the review gate, shipping, or parked watching it.
  const handedOver = stage === 'done' || server === 'ship' || run.status === 'review' || run.activity === 'monitoring'
  if (prOpen && handedOver) stage = pr.status === 'changes-requested' ? 'review' : 'pending'
  const onPr = prOpen && (stage === 'pending' || stage === 'review')
  const minded = watcher ?? (run.activity === 'monitoring' ? ({ kind: 'self' } as const) : undefined)
  const prActive = onPr && (pr?.status === 'checks-pending' || minded !== undefined)
  const attention = deriveAttention(run)
  const resumesAt = run.status === 'failed' ? run.autoResumeAt : undefined
  const end = run.status === 'running' || run.status === 'waiting' ? now : Date.parse(run.finishedAt ?? '') || now
  const runtimeMs = run.startedAt ? Math.max(0, end - Date.parse(run.startedAt)) : undefined
  const base = {
    run,
    stage,
    column: stage,
    since,
    attention,
    prActive,
    ...(resumesAt ? { resumesAt } : {}),
    ...(pr ? { pr } : {}),
    ...(onPr && minded ? { watcher: minded } : {}),
    ...(runtimeMs !== undefined ? { runtimeMs } : {}),
  }

  if (stage === 'done') return { ...base, lane: 'others', laneSince: since, urgency: 'none' }

  const youByAttention = ATTENTION_RANK[attention.bucket] <= ATTENTION_RANK.waiting
  const youByPr = onPr && !minded && pr?.status !== undefined && (PR_NEEDS_YOU.has(pr.status) || pr.conflicting === true)
  if (youByAttention || youByPr) {
    const laneSince = run.waitingSince ?? run.awaitingAnswerSince ?? since
    const reviewing = run.status === 'review' || youByPr
    const urgency = grade(age(laneSince, now), reviewing ? BOARD_THRESHOLDS.youReview : BOARD_THRESHOLDS.you)
    // A failure is the user's problem from the first minute.
    return { ...base, column: 'you', lane: 'you', laneSince, urgency: attention.bucket === 'error' && urgency === 'none' ? 'warn' : urgency }
  }
  if (run.status === 'running' && run.activity !== 'monitoring') {
    return { ...base, lane: 'agent', laneSince: since, urgency: grade(age(since, now), BOARD_THRESHOLDS.agent) }
  }
  // Another task is working on this PR right now (a fix, a review round).
  if (onPr && minded?.kind === 'task' && minded.run.status === 'running') {
    return { ...base, lane: 'agent', laneSince: since, urgency: 'none' }
  }
  // Queued, monitoring, a booked resume, a PR waiting on CI or reviewers: someone else moves next.
  const quiet = resumesAt !== undefined || prActive || run.activity === 'monitoring'
  return { ...base, lane: 'others', laneSince: since, urgency: quiet ? 'none' : grade(age(since, now), BOARD_THRESHOLDS.others) }
}

const URGENCY_RANK: Record<BoardUrgency, number> = { alert: 0, warn: 1, none: 2 }

const LANE_RANK: Record<BoardLane, number> = { you: 0, agent: 1, others: 2 }

/** Most urgent first, then the agent's move before others', then the longest wait. */
export function compareCards(a: BoardCard, b: BoardCard): number {
  return (
    URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] ||
    LANE_RANK[a.lane] - LANE_RANK[b.lane] ||
    Date.parse(a.laneSince) - Date.parse(b.laneSince)
  )
}

/** How far back a finished task's PR is still worth asking about. Done itself has no window:
 *  archiving is what takes a card off the board. */
export const PR_WINDOW_MS = 30 * DAY

/** The rows the board considers at all: subtasks travel with their root, archived ones are gone. */
export const onBoard = (run: RunIndexEntry) => !run.archived && !run.dispatch?.parentRunId

/** The PRs whose live status the board needs: every task's own, except long-finished ones. */
export function boardPrRequests(runs: readonly RunIndexEntry[], now: number): { projectId: string; kind: 'PR'; number: number }[] {
  const requests: { projectId: string; kind: 'PR'; number: number }[] = []
  for (const run of runs) {
    if (!onBoard(run)) continue
    if (isFinished(run) && age(run.finishedAt ?? run.lastActivityAt, now) > PR_WINDOW_MS) continue
    const number = boardPrNumber(run)
    if (number !== undefined) requests.push({ projectId: run.projectId, kind: 'PR', number })
  }
  return requests
}

const ACTIVE = new Set<RunIndexEntry['status']>(['running', 'queued'])

export interface BoardModel {
  cards: BoardCard[]
  /** Cards per column (`card.column`), sorted by `compareCards`. */
  byStage: Record<BoardColumn, BoardCard[]>
  attention: number
  /** PR cards with something still in motion. */
  prsActive: number
}

/** `prOf` answers a task's own PR status; the caller decides where that comes from. */
export function buildBoard(
  runs: readonly RunIndexEntry[],
  prOf: (run: RunIndexEntry, number: number) => Omit<BoardPr, 'number'> | undefined,
  now: number,
): BoardModel {
  // Live tasks about a PR, so a card can say someone is minding it — subtasks included.
  const watchers = new Map<string, RunIndexEntry>()
  for (const run of runs) {
    if (run.archived || !ACTIVE.has(run.status)) continue
    const number = boardPrNumber(run)
    if (number !== undefined && !watchers.has(`${run.projectId}#${number}`)) watchers.set(`${run.projectId}#${number}`, run)
  }

  const byStage = Object.fromEntries(BOARD_STAGES.map(({ id }) => [id, [] as BoardCard[]])) as Record<BoardColumn, BoardCard[]>
  const cards: BoardCard[] = []
  for (const run of runs) {
    if (!onBoard(run)) continue
    const number = boardPrNumber(run)
    const pr = number === undefined ? undefined : { number, ...prOf(run, number) }
    const other = number === undefined ? undefined : watchers.get(`${run.projectId}#${number}`)
    const watcher = other && other.id !== run.id ? ({ kind: 'task', run: other } as const) : undefined
    const card = placeCard(run, pr, now, watcher)
    cards.push(card)
    byStage[card.column].push(card)
  }
  for (const list of Object.values(byStage)) list.sort(compareCards)
  const live = cards.filter((card) => card.stage !== 'done')
  return {
    cards,
    byStage,
    attention: live.filter((card) => card.urgency !== 'none').length,
    prsActive: cards.filter((card) => card.prActive).length,
  }
}

export const needsAttention = (card: BoardCard) => card.urgency !== 'none'
