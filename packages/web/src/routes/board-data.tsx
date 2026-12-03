import * as React from 'react'
import type { RunIndexEntry } from '@open-mercato/cezar-api-client'

import { rememberReferenceStatuses, useRunsIndex } from '@/api/queries'
import { ReferenceStatusProvider, useReferenceStatusLookup } from '@/components/reference-status'
import { boardPrRequests, buildBoard, type BoardModel } from '@/lib/board'

type RunsIndexQuery = ReturnType<typeof useRunsIndex>

/**
 * The board's data, shared by `/board` and the dashboard tile so their numbers agree. PR statuses
 * go through the app's one status registry, which re-asks on the server's cadence while checks
 * run — that polling is what keeps "still in motion" true (spec 2026-12-03-task-board).
 */
export function BoardData({
  now,
  children,
}: {
  now: number
  children: (state: { index: RunsIndexQuery; board: BoardModel }) => React.ReactNode
}) {
  // Faster while an agent runs, so its "what now" line keeps up with it.
  const index = useRunsIndex(true, (data) => (data?.runs?.some((run) => run.status === 'running') ? 10_000 : 60_000))
  const indexed = index.data?.referenceStatuses
  React.useEffect(() => {
    if (indexed) rememberReferenceStatuses(indexed)
  }, [indexed])
  const runs = index.data?.runs ?? EMPTY
  const requests = React.useMemo(() => boardPrRequests(runs, now), [runs, now])
  return (
    <ReferenceStatusProvider requests={requests}>
      <BoardModelOf runs={runs} now={now} index={index}>
        {children}
      </BoardModelOf>
    </ReferenceStatusProvider>
  )
}

const EMPTY: RunIndexEntry[] = []

function BoardModelOf({
  runs,
  now,
  index,
  children,
}: {
  runs: readonly RunIndexEntry[]
  now: number
  index: RunsIndexQuery
  children: (state: { index: RunsIndexQuery; board: BoardModel }) => React.ReactNode
}) {
  const { lookup } = useReferenceStatusLookup()
  const board = React.useMemo(
    () =>
      buildBoard(
        runs,
        (run, number) => {
          const entry = lookup({ projectId: run.projectId, kind: 'PR', number })
          return entry.status === undefined ? undefined : { status: entry.status, ...(entry.conflicting ? { conflicting: true } : {}) }
        },
        now,
      ),
    [runs, lookup, now],
  )
  return <>{children({ index, board })}</>
}
