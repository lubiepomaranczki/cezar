import { describe, expect, it } from 'vitest'
import type { ReferenceStatus, RunIndexEntry } from '@open-mercato/cezar-api-client'
import { boardPrRequests, buildBoard, placeCard } from './board'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const row = (over: Partial<RunIndexEntry> = {}): RunIndexEntry => ({
  projectId: 'p',
  id: 'r1',
  title: 'Task',
  status: 'running',
  createdAt: ago(3 * HOUR),
  startedAt: ago(3 * HOUR),
  archived: false,
  workflow: 'quick-task',
  lastActivityAt: ago(MIN),
  board: { stage: 'build', since: ago(HOUR) },
  ...over,
})

const PR_URL = 'https://github.com/o/r/pull/7'
const shipped = (over: Partial<RunIndexEntry> = {}) =>
  row({ status: 'done', finishedAt: ago(HOUR), pullRequestUrl: PR_URL, board: { stage: 'done', since: ago(HOUR) }, ...over })
const pr = (status: ReferenceStatus, extra: { conflicting?: boolean } = {}) => ({ number: 7, status, ...extra })
const statuses = (map: Record<number, ReferenceStatus>) => (_run: RunIndexEntry, number: number) =>
  map[number] ? { status: map[number] } : undefined

describe('placeCard', () => {
  it('puts a running agent in its lane, quiet until it has been on a stage for hours', () => {
    expect(placeCard(row(), undefined, NOW)).toMatchObject({ stage: 'build', lane: 'agent', urgency: 'none', runtimeMs: 3 * HOUR })
    expect(placeCard(row({ board: { stage: 'build', since: ago(3 * HOUR) } }), undefined, NOW).urgency).toBe('warn')
  })

  it('times a question from when the wait began and escalates it', () => {
    const fresh = placeCard(row({ status: 'waiting', waitingSince: ago(10 * MIN) }), undefined, NOW)
    expect(fresh).toMatchObject({ lane: 'you', laneSince: ago(10 * MIN), urgency: 'none' })
    expect(placeCard(row({ status: 'waiting', waitingSince: ago(HOUR) }), undefined, NOW).urgency).toBe('warn')
    expect(placeCard(row({ status: 'waiting', waitingSince: ago(5 * HOUR) }), undefined, NOW).urgency).toBe('alert')
  })

  it('gives the review gate days, not minutes', () => {
    const review = row({ status: 'review', finishedAt: ago(5 * HOUR), board: { stage: 'review', since: ago(5 * HOUR) } })
    expect(placeCard(review, undefined, NOW)).toMatchObject({ lane: 'you', urgency: 'none' })
    const stale = { ...review, board: { stage: 'review' as const, since: ago(4 * DAY) } }
    expect(placeCard(stale, undefined, NOW).urgency).toBe('alert')
  })

  it('flags a failure at once', () => {
    expect(placeCard(row({ status: 'failed', finishedAt: ago(MIN) }), undefined, NOW)).toMatchObject({ lane: 'you', urgency: 'warn' })
  })

  it('reads a legacy idle close as finished, even from an older server that placed it in Build', () => {
    const idle = row({ status: 'failed', idleClosedAt: ago(DAY), finishedAt: ago(DAY) })
    expect(placeCard(idle, undefined, NOW)).toMatchObject({ stage: 'done', urgency: 'none' })
    const asking = row({ status: 'failed', idleClosedAt: ago(DAY), awaitingAnswerSince: ago(DAY) })
    expect(placeCard(asking, undefined, NOW)).toMatchObject({ stage: 'build', lane: 'you' })
  })

  it('never flags a task with a booked resume', () => {
    const card = placeCard(row({ status: 'failed', autoResumeAt: ago(-HOUR), board: { stage: 'build', since: ago(3 * DAY) } }), undefined, NOW)
    expect(card).toMatchObject({ lane: 'others', urgency: 'none', resumesAt: ago(-HOUR) })
  })

  it('puts a finished task whose PR awaits reviewers in Pending review, whatever the checks say', () => {
    for (const status of ['draft', 'review-required', 'ready', 'open', 'checks-pending'] as const) {
      expect(placeCard(shipped(), pr(status), NOW), status).toMatchObject({ stage: 'pending', lane: 'others' })
    }
    // A clean PR nobody has reviewed yet (#479) is not the user's to act on.
    expect(placeCard(shipped(), pr('ready'), NOW).urgency).toBe('none')
    expect(placeCard(shipped(), pr('checks-failing'), NOW)).toMatchObject({ stage: 'pending', lane: 'you' })
    expect(placeCard(shipped(), pr('open', { conflicting: true }), NOW)).toMatchObject({ stage: 'pending', lane: 'you' })
  })

  it('moves the back-and-forth on a PR to Review, and a merged one to Done', () => {
    expect(placeCard(shipped(), pr('changes-requested'), NOW)).toMatchObject({ stage: 'review', lane: 'you' })
    expect(placeCard(shipped(), pr('merged'), NOW)).toMatchObject({ stage: 'done', urgency: 'none' })
    // Merged while the session still waits for a last word (#479): Done, not waiting on you at Testing.
    const lingering = row({ status: 'waiting', waitingSince: ago(10 * MIN), pullRequestUrl: PR_URL, agentActivity: { phase: 'testing', at: ago(11 * MIN), focus: 'testing', focusSince: ago(13 * MIN) } })
    expect(placeCard(lingering, pr('merged'), NOW)).toMatchObject({ stage: 'done', column: 'done', urgency: 'none' })
    expect(placeCard(lingering, pr('ready'), NOW)).toMatchObject({ stage: 'test', column: 'you' })
    expect(placeCard(shipped(), pr('closed'), NOW).stage).toBe('done')
    expect(placeCard(shipped(), undefined, NOW).stage).toBe('done')
  })

  it('reads a server Ship stage as Pending review', () => {
    expect(placeCard(row({ board: { stage: 'ship', since: ago(HOUR) } }), undefined, NOW).stage).toBe('pending')
  })

  it('marks running checks as motion that asks nothing of anyone', () => {
    const old = shipped({ board: { stage: 'done', since: ago(3 * DAY) } })
    expect(placeCard(old, pr('checks-pending'), NOW)).toMatchObject({ stage: 'pending', lane: 'others', prActive: true, urgency: 'none' })
  })

  it('takes a PR off your plate while an agent works on it', () => {
    const fixer = row({ id: 'fix', title: 'Fix CI', status: 'running' })
    const failing = placeCard(shipped(), pr('checks-failing'), NOW, { kind: 'task', run: fixer })
    expect(failing).toMatchObject({ stage: 'pending', lane: 'agent', prActive: true, watcher: { kind: 'task', run: fixer } })
    const addressing = placeCard(shipped(), pr('changes-requested'), NOW, { kind: 'task', run: fixer })
    expect(addressing).toMatchObject({ stage: 'review', lane: 'agent', prActive: true })
    const waiting = placeCard(shipped(), pr('checks-failing'), NOW, { kind: 'task', run: { ...fixer, status: 'queued' } })
    expect(waiting).toMatchObject({ lane: 'others', prActive: true })
  })

  it('reads a task parked watching its own PR as Ship, minded by itself', () => {
    const watching = row({ activity: 'monitoring', pullRequestUrl: PR_URL, board: { stage: 'build', since: ago(DAY) } })
    expect(placeCard(watching, pr('checks-failing'), NOW)).toMatchObject({ stage: 'pending', lane: 'others', prActive: true, watcher: { kind: 'self' } })
  })

  it('places a row from an older server by its status', () => {
    expect(placeCard(row({ status: 'queued', board: undefined }), undefined, NOW).stage).toBe('queued')
    expect(placeCard(row({ status: 'review', board: undefined }), undefined, NOW).stage).toBe('local')
  })
})

describe('columns', () => {
  it('puts a live agent in the column of its latest decisive call, timed from when it got there', () => {
    const testing = row({ agentActivity: { phase: 'running', focus: 'testing', focusSince: ago(5 * MIN), at: ago(MIN) } })
    expect(placeCard(testing, undefined, NOW)).toMatchObject({ stage: 'test', since: ago(5 * MIN), lane: 'agent' })
    const asking = row({ status: 'waiting', agentActivity: { phase: 'implementing', focus: 'implementing', at: ago(MIN) } })
    expect(placeCard(asking, undefined, NOW)).toMatchObject({ stage: 'build', lane: 'you' })
    const reviewing = row({ agentActivity: { phase: 'reviewing', focus: 'reviewing', at: ago(MIN) } })
    expect(placeCard(reviewing, undefined, NOW).stage).toBe('local')
  })

  it('maps the server stage when there is no live focus, and never lets a finished task keep one', () => {
    expect(placeCard(row({ board: { stage: 'test', since: ago(HOUR) } }), undefined, NOW).stage).toBe('test')
    expect(placeCard(row({ board: { stage: 'review', since: ago(HOUR) } }), undefined, NOW).stage).toBe('local')
    const finished = shipped({ agentActivity: { phase: 'testing', focus: 'testing', at: ago(MIN) } })
    expect(placeCard(finished, undefined, NOW).stage).toBe('done')
  })
})

describe('buildBoard', () => {
  it('drops archived rows and subtasks, keeps every unarchived Done, and sorts the urgent first', () => {
    const runs = [
      row({ id: 'calm', status: 'waiting', waitingSince: ago(MIN) }),
      row({ id: 'urgent', status: 'waiting', waitingSince: ago(6 * HOUR) }),
      row({ id: 'archived', archived: true }),
      row({ id: 'child', dispatch: { rootRunId: 'r1', parentRunId: 'r1' } }),
      row({ id: 'old', status: 'done', finishedAt: ago(30 * DAY), board: { stage: 'done', since: ago(30 * DAY) } }),
      row({ id: 'recent', status: 'done', finishedAt: ago(DAY), board: { stage: 'done', since: ago(DAY) } }),
    ]
    const board = buildBoard(runs, statuses({}), NOW)
    // Both wait on the user: Waiting on you, urgent first, each still knowing its stage.
    expect(board.byStage.you.map((card) => card.run.id)).toEqual(['urgent', 'calm'])
    expect(board.byStage.you.every((card) => card.stage === 'build')).toBe(true)
    expect(board.byStage.build).toEqual([])
    expect(board.byStage.done.map((card) => card.run.id)).toEqual(['old', 'recent'])
    expect(board.attention).toBe(1)
  })

  it('takes your move out of its stage column, leaving the agent working there', () => {
    const runs = [
      row({ id: 'working', startedAt: ago(10 * HOUR) }),
      row({ id: 'asking', status: 'waiting', waitingSince: ago(MIN) }),
    ]
    const board = buildBoard(runs, statuses({}), NOW)
    expect(board.byStage.build.map((card) => card.run.id)).toEqual(['working'])
    expect(board.byStage.you.map((card) => card.run.id)).toEqual(['asking'])
  })

  it('finds the live task minding a PR, a dispatched one included, and counts PRs in motion', () => {
    const fixer = row({ id: 'fix', status: 'running', pullRequestUrl: PR_URL, dispatch: { rootRunId: 'x', parentRunId: 'x' } })
    const board = buildBoard([shipped({ id: 'origin' }), fixer], statuses({ 7: 'checks-failing' }), NOW)
    const card = board.byStage.pending.find((c) => c.run.id === 'origin')!
    expect(card).toMatchObject({ lane: 'agent', watcher: { kind: 'task', run: fixer } })
    expect(board.prsActive).toBe(1)
  })
})

describe('boardPrRequests', () => {
  it('asks about live tasks and recent finished ones, never archived or long-finished ones', () => {
    const runs = [
      row({ id: 'live', pullRequestUrl: 'https://github.com/o/r/pull/1' }),
      shipped({ id: 'recent', pullRequestUrl: 'https://github.com/o/r/pull/2' }),
      shipped({ id: 'old', finishedAt: ago(40 * DAY), pullRequestUrl: 'https://github.com/o/r/pull/3' }),
      row({ id: 'archived', archived: true, pullRequestUrl: 'https://github.com/o/r/pull/4' }),
      row({ id: 'none' }),
    ]
    expect(boardPrRequests(runs, NOW).map((r) => r.number)).toEqual([1, 2])
  })
})
