import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ProjectListEntry, RunIndexEntry } from '@open-mercato/cezar-api-client'

import { BoardRoute, boardHref } from './board'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

const PROJECTS: ProjectListEntry[] = [
  { id: 'api', name: 'API', root: '/repos/api', addedAt: ago(HOUR), lastOpenedAt: ago(HOUR), source: 'local', status: 'ok' },
]

const row = (over: Partial<RunIndexEntry>): RunIndexEntry => ({
  projectId: 'api',
  id: 'r',
  title: 'Task',
  status: 'running',
  createdAt: ago(3 * HOUR),
  startedAt: ago(3 * HOUR),
  archived: false,
  workflow: 'quick-task',
  lastActivityAt: ago(HOUR),
  board: { stage: 'build', since: ago(HOUR) },
  ...over,
})

const RUNS: RunIndexEntry[] = [
  row({
    id: 'build',
    title: 'Refactor API',
    agentActivity: { phase: 'testing', focus: 'testing', detail: 'npm test -- api', todo: 'Running the API tests', at: ago(60_000) },
  }),
  row({ id: 'ask', title: 'Which DB driver', status: 'waiting', waitingSince: ago(5 * HOUR) }),
  row({ id: 'gate', title: 'Add tags', status: 'review', finishedAt: ago(HOUR), board: { stage: 'review', since: ago(HOUR) } }),
  row({ id: 'shipped', title: 'Chip fix', status: 'done', finishedAt: ago(HOUR), board: { stage: 'done', since: ago(HOUR) } }),
  row({
    id: 'pr',
    title: 'Checkout endpoint',
    status: 'done',
    finishedAt: ago(HOUR),
    pullRequestUrl: 'https://github.com/acme/api/pull/42',
    board: { stage: 'done', since: ago(HOUR) },
  }),
  row({ id: 'idle', title: 'Clone repos', status: 'failed', idleClosedAt: ago(HOUR), finishedAt: ago(HOUR), board: { stage: 'build', since: ago(2 * HOUR) } }),
]

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

let archivedIds: string[] = []

function renderBoard(entry = '/board') {
  archivedIds = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input)
      const archive = /^\/api\/v1\/p\/api\/runs\/([^/]+)\/archive$/.exec(path)
      if (archive && init.method === 'POST') {
        archivedIds.push(archive[1]!)
        return jsonResponse({ ...RUNS.find((run) => run.id === archive[1]), archived: true, steps: [], tokensUsed: 0, task: 'x' })
      }
      if (path === '/api/v1/projects') return jsonResponse({ projects: PROJECTS, bootProject: 'api', projectsDir: '/repos' })
      if (path.startsWith('/api/v1/p/api/github/ref-status')) {
        return jsonResponse({ available: true, prs: { 42: 'checks-pending' }, issues: {}, recheckAfterMs: 60_000 })
      }
      if (path === '/api/v1/workspace/runs-index') {
        const runs = RUNS.map((run) => (archivedIds.includes(run.id) ? { ...run, archived: true } : run))
        return jsonResponse({ runs, perProjectLimit: 200, truncated: [], referenceStatuses: {} })
      }
      return new Response('{}', { status: 404 })
    }),
  )
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <BoardRoute />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function LocationProbe() {
  return <span data-testid="search">{useLocation().search}</span>
}

const cell = (stage: string) => document.querySelector<HTMLElement>(`[role="gridcell"][data-stage="${stage}"]`)!
const cardOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-slot="board-card"]')!

describe('BoardRoute', () => {
  it('lays cards out by stage, with your moves in Waiting on you', async () => {
    renderBoard()
    await screen.findByText('Refactor API')
    expect(screen.queryByRole('rowheader')).toBeNull()
    // The agent is running tests, so its card sits in Testing whatever its workflow step says.
    expect(within(cell('test')).getByText('Refactor API')).toBeTruthy()
    expect(cardOf('Refactor API').querySelector('[data-slot="board-card-stage"]')).toBeNull()
    // A question leaves its stage column; the card still says where the work stopped.
    expect(within(cell('you')).getByText('Which DB driver')).toBeTruthy()
    expect(cardOf('Which DB driver').querySelector('[data-slot="board-card-stage"]')?.textContent).toBe('at Implementing')
    // The cezar review gate is a local review; Review is the back-and-forth on GitHub.
    expect(within(cell('you')).getByText('Add tags')).toBeTruthy()
    expect(cardOf('Add tags').querySelector('[data-slot="board-card-stage"]')?.textContent).toBe('at Local review')
    expect(within(cell('local')).queryByText('Add tags')).toBeNull()
    expect(screen.getByRole('link', { name: 'Refactor API' }).getAttribute('href')).toBe('/p/api/tasks/build')
  })

  it('shows Done, a legacy idle close included, until a card is archived', async () => {
    renderBoard()
    const done = (await screen.findByText('Chip fix')).closest<HTMLElement>('[role="gridcell"]')!
    expect(done.getAttribute('data-stage')).toBe('done')
    expect(within(done).getByText('Clone repos')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Archive Chip fix' }))
    await waitFor(() => expect(screen.queryByText('Chip fix')).toBeNull())
    expect(archivedIds).toEqual(['shipped'])
    expect(screen.getByText('Clone repos')).toBeTruthy()
  })

  it('archives the whole Done column only on a second click', async () => {
    renderBoard()
    await screen.findByText('Chip fix')
    fireEvent.click(screen.getByRole('button', { name: /Archive all/ }))
    expect(archivedIds).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Archive 2?' }))
    await waitFor(() => expect(screen.queryByText('Clone repos')).toBeNull())
    expect(archivedIds.sort()).toEqual(['idle', 'shipped'])
  })

  it('keeps a finished task in Pending review while its PR awaits reviewers', async () => {
    renderBoard()
    const card = (await screen.findByText('Checkout endpoint')).closest<HTMLElement>('[data-slot="board-card"]')!
    expect(within(cell('pending')).getByText('Checkout endpoint')).toBeTruthy()
    expect(within(card).getByText('Checks running')).toBeTruthy()
    expect(within(card).getByText('checks running')).toBeTruthy()
    expect(screen.getByText('1 PR in motion')).toBeTruthy()
  })

  it('says what a running agent is doing now', async () => {
    renderBoard()
    const card = (await screen.findByText('Refactor API')).closest<HTMLElement>('[data-slot="board-card"]')!
    const line = within(card).getByText('running tests').closest<HTMLElement>('[data-slot="board-activity"]')!
    expect(line.getAttribute('data-phase')).toBe('testing')
    expect(within(line).getByText('npm test -- api')).toBeTruthy()
    expect(within(line).getByText('▸ Running the API tests')).toBeTruthy()
    expect(within(line).getByText('1m')).toBeTruthy()
    // Only a running task has a "now": a finished one's last call is history.
    const done = (await screen.findByText('Chip fix')).closest<HTMLElement>('[data-slot="board-card"]')!
    expect(done.querySelector('[data-slot="board-activity"]')).toBeNull()
  })

  it('shows the wait and flags it, and filters to what needs attention', async () => {
    renderBoard()
    const card = (await screen.findByText('Which DB driver')).closest('[data-slot="board-card"]')!
    expect(card.getAttribute('data-urgency')).toBe('alert')
    expect(within(card as HTMLElement).getByText('waiting 5h')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Needs attention · 1/ }))
    expect(screen.getByTestId('search').textContent).toBe('?attention=1')
    expect(screen.queryByText('Refactor API')).toBeNull()
    expect(screen.getByText('Which DB driver')).toBeTruthy()
  })

  it('opens filtered from a dashboard link', async () => {
    renderBoard(boardHref({ attention: true, stage: 'review' }))
    await screen.findByText('Which DB driver')
    expect(screen.queryByText('Add tags')).toBeNull()
    expect(screen.getByRole('columnheader', { name: /^Review/ }).className).toContain('ring-2')
  })
})

describe('boardHref', () => {
  it('builds the links every entry point uses', () => {
    expect(boardHref()).toBe('/board')
    expect(boardHref({ stage: 'pending', attention: true })).toBe('/board?stage=pending&attention=1')
  })
})
