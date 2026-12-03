import * as React from 'react'
import { Link } from 'react-router'
import { AlertTriangleIcon, ArrowRightIcon, LoaderCircleIcon } from 'lucide-react'

import { Card } from '@/components/ui/card'
import { BOARD_STAGES, type BoardModel } from '@/lib/board'
import { shortAge } from '@/lib/format'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { boardHref } from '../board'
import { BoardData } from '../board-data'
import { widgetHeader, widgetHeading } from './presentation'

const STAGE_LABEL = Object.fromEntries(BOARD_STAGES.map((s) => [s.id, s.label]))
// The tile is about work in flight; Done lives on the board until archived.
const TILE_STAGES = BOARD_STAGES.filter((s) => s.id !== 'done')

/** The board at a glance (spec 2026-12-03-task-board): counts per stage, and the longest waits
 *  on you. Built by the same `buildBoard` as `/board`, so the numbers agree with it. */
export function DashboardBoardTile() {
  const now = useNow(30_000, true)
  return <BoardData now={now}>{({ index, board }) => <Tile pending={index.isPending} board={board} now={now} />}</BoardData>
}

function Tile({ pending, board, now }: { pending: boolean; board: BoardModel; now: number }) {
  const waiting = board.cards.filter((card) => card.lane === 'you' && card.urgency !== 'none').slice(0, 3)
  return (
    <Card className="gap-0 py-0" data-slot="dashboard-board">
      <div className={widgetHeader}>
        <h2 className={widgetHeading}>Board</h2>
        <Link to={boardHref()} className="inline-flex items-center gap-1 text-label font-medium text-muted-foreground hover:text-foreground">
          Open board
          <ArrowRightIcon aria-hidden="true" className="size-3.5" />
        </Link>
      </div>
      {pending ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          Loading board…
        </p>
      ) : (
        <div className="space-y-3 p-4">
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 xl:grid-cols-8">
            {TILE_STAGES.map((stage) => {
              const cards = board.byStage[stage.id]
              const flagged = cards.filter((card) => card.urgency !== 'none').length
              return (
                <Link
                  key={stage.id}
                  to={boardHref({ stage: stage.id })}
                  data-board-stage={stage.id}
                  aria-label={`${stage.label}: ${cards.length}${flagged ? `, ${flagged} need attention` : ''}`}
                  className="rounded-md border p-3 transition-colors hover:bg-muted/40 focus-visible:outline-ring"
                >
                  <span className="block eyebrow text-muted-foreground">{stage.label}</span>
                  <span className="mt-2 flex items-baseline gap-1.5">
                    <span className="text-2xl font-semibold leading-none tabular-nums">{cards.length}</span>
                    {flagged ? (
                      <span className="inline-flex items-center gap-0.5 text-label text-warning">
                        <AlertTriangleIcon aria-hidden="true" className="size-3" />
                        {flagged}
                      </span>
                    ) : null}
                  </span>
                </Link>
              )
            })}
          </div>
          {board.prsActive > 0 ? (
            <Link
              to={boardHref({ stage: 'pending' })}
              data-slot="dashboard-board-prs"
              className="inline-flex items-center gap-1.5 text-label text-muted-foreground hover:text-foreground"
            >
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
              {board.prsActive} PR{board.prsActive === 1 ? '' : 's'} still in motion: checks running or an agent minding them
            </Link>
          ) : null}
          {waiting.length > 0 ? (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <h3 className="text-label font-medium text-muted-foreground">Waiting on you the longest</h3>
                <Link to={boardHref({ attention: true })} className="text-label text-muted-foreground hover:text-foreground">
                  All {board.attention} needing attention
                </Link>
              </div>
              <ul className="divide-y">
                {waiting.map((card) => (
                  <li key={`${card.run.projectId}:${card.run.id}`} className="flex items-center gap-2 py-1.5 text-sm">
                    <AlertTriangleIcon
                      aria-hidden="true"
                      className={cn('size-3.5 shrink-0', card.urgency === 'alert' ? 'text-danger' : 'text-warning')}
                    />
                    <Link to={scopeTo(card.run.projectId, `/tasks/${card.run.id}`)} className="min-w-0 flex-1 truncate hover:underline">
                      {runTitle(card.run)}
                    </Link>
                    <span className="shrink-0 text-label text-muted-foreground tabular-nums">
                      {STAGE_LABEL[card.stage]} · {shortAge(card.laneSince, now)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Nothing has been waiting on you for long.</p>
          )}
        </div>
      )}
    </Card>
  )
}
