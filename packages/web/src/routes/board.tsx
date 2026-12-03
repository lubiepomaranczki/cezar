import * as React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router'
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  KanbanIcon,
  LayersIcon,
  ListChecksIcon,
  LoaderCircleIcon,
} from 'lucide-react'
import type { AgentActivity, AgentPhase } from '@open-mercato/cezar-api-client'

import { archiveProjectRun } from '@/api/client'
import { queryKeys, useProjects, workspaceQueryKeys } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { ReferenceChip } from '@/components/reference-chip'
import { StatusMark } from '@/components/status-mark'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { BOARD_STAGES, needsAttention, type BoardCard, type BoardColumn, type BoardModel } from '@/lib/board'
import { formatDuration, shortAge } from '@/lib/format'
import { REFERENCE_CONFLICT, referenceStatusPresentation } from '@/lib/reference-status'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { taskReference } from '@/lib/tasks-table'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { BoardData } from './board-data'

/** Search params — the URL is the board's state, so a dashboard link lands on the same view. */
export const BOARD_PARAMS = { attention: 'attention', stage: 'stage' } as const

/** `/board?stage=review&attention=1` — every entry point builds its link here. */
export function boardHref(options: { stage?: BoardColumn; attention?: boolean } = {}): string {
  const params = new URLSearchParams()
  if (options.stage) params.set(BOARD_PARAMS.stage, options.stage)
  if (options.attention) params.set(BOARD_PARAMS.attention, '1')
  const query = params.toString()
  return query ? `/board?${query}` : '/board'
}

/** What a running agent is doing right now, in words; the column already says the phase. */
const PHASE: Record<AgentPhase, string> = {
  thinking: 'thinking',
  planning: 'planning',
  exploring: 'reading code',
  implementing: 'editing',
  testing: 'running tests',
  reviewing: 'reviewing',
  delegating: 'sub-agent',
  shipping: 'committing',
  ci: 'waiting on CI',
  running: 'running a command',
}

const STAGE_LABEL = Object.fromEntries(BOARD_STAGES.map((s) => [s.id, s.label])) as Record<BoardColumn, string>

const URGENCY_EDGE = { alert: 'border-l-danger', warn: 'border-l-warning', none: 'border-l-transparent' } as const

/**
 * The task board (spec 2026-12-03-task-board): every project's tasks by stage, one column each,
 * your move first. Read-only — the agents move the cards; a card opens its task.
 */
export function BoardRoute() {
  const now = useNow(30_000, true)
  return <BoardData now={now}>{({ index, board }) => <BoardView index={index} board={board} now={now} />}</BoardData>
}

function BoardView({
  index,
  board,
  now,
}: {
  index: { isError: boolean; isPending: boolean; isSuccess: boolean; error: Error | null; refetch: () => unknown }
  board: BoardModel
  now: number
}) {
  const projects = useProjects()
  const [searchParams, setSearchParams] = useSearchParams()
  const onlyAttention = searchParams.get(BOARD_PARAMS.attention) === '1'
  const archive = useArchive()
  const focus = BOARD_STAGES.find((s) => s.id === searchParams.get(BOARD_PARAMS.stage))?.id
  const focusRef = React.useRef<HTMLDivElement>(null)

  const projectNames = React.useMemo(
    () => new Map((projects.data?.projects ?? []).map((p) => [p.id, p.name])),
    [projects.data],
  )

  React.useEffect(() => {
    focusRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'center' })
  }, [focus, index.isSuccess])

  const toggle = (param: string, on: boolean) => {
    const next = new URLSearchParams(searchParams)
    if (on) next.delete(param)
    else next.set(param, '1')
    setSearchParams(next, { replace: true })
  }

  if (index.isError) {
    return (
      <div data-route="board" className="flex min-h-full flex-col">
        <CenteredState
          icon={<LayersIcon />}
          tone="danger"
          title="The board did not load"
          subtitle={index.error?.message}
          actions={
            <Button type="button" variant="outline" onClick={() => void index.refetch()}>
              Try again
            </Button>
          }
        />
      </div>
    )
  }

  const visible = (cards: BoardCard[]) => (onlyAttention ? cards.filter(needsAttention) : cards)

  return (
    <div data-route="board" className="flex min-h-full flex-col">
      <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center gap-3 border-b border-border bg-background px-3 md:h-14 md:px-5">
        <Link
          to="/dashboard"
          aria-label="Back to dashboard"
          className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
          <span className="hidden sm:inline">Dashboard</span>
        </Link>
        <h1 className="text-base font-semibold">Board</h1>
        <Button
          type="button"
          variant={onlyAttention ? 'primary' : 'outline'}
          size="sm"
          aria-pressed={onlyAttention}
          data-action="board-attention"
          onClick={() => toggle(BOARD_PARAMS.attention, onlyAttention)}
        >
          <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
          Needs attention · {board.attention}
        </Button>
        {board.prsActive > 0 ? (
          <span data-slot="board-prs-active" className="inline-flex items-center gap-1 text-label text-muted-foreground">
            <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
            {board.prsActive} PR{board.prsActive === 1 ? '' : 's'} in motion
          </span>
        ) : null}
        <div className="flex-1" />
        <Link to="/tasks" className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
          <ListChecksIcon aria-hidden="true" className="size-3.5" />
          List
        </Link>
      </header>

      {index.isPending ? (
        <p role="status" className="p-5 text-sm text-muted-foreground">
          Loading board…
        </p>
      ) : board.cards.length === 0 ? (
        <CenteredState
          heading="h2"
          icon={<KanbanIcon />}
          tone="neutral"
          title="Nothing on the board"
          subtitle="Start a task in any project and it shows up here. Archived tasks stay off it."
        />
      ) : (
        <div className="flex-1 overflow-x-auto p-3 md:p-5">
          <div
            role="grid"
            aria-label="Tasks by stage"
            className="grid min-w-[96rem] gap-2"
            style={{ gridTemplateColumns: `repeat(${BOARD_STAGES.length}, minmax(12rem, 1fr))` }}
          >
            <div role="row" className="contents">
              {BOARD_STAGES.map((stage) => (
                <div
                  key={stage.id}
                  role="columnheader"
                  ref={stage.id === focus ? focusRef : undefined}
                  data-stage={stage.id}
                  className={cn(
                    'flex h-9 items-center gap-2 rounded-md px-2 text-sm font-semibold',
                    stage.id === focus && 'bg-muted ring-2 ring-ring/40',
                  )}
                >
                  {stage.label}
                  <span className="text-label font-normal text-muted-foreground tabular-nums">
                    {visible(board.byStage[stage.id]).length}
                  </span>
                  {stage.id === 'done' && board.byStage.done.length > 0 ? (
                    <ArchiveAll cards={board.byStage.done} archive={archive} />
                  ) : null}
                </div>
              ))}
            </div>
            <div role="row" className="contents">
              {BOARD_STAGES.map((stage) => (
                <div
                  key={stage.id}
                  role="gridcell"
                  data-stage={stage.id}
                  className={cn('flex min-h-32 flex-col gap-2 rounded-md bg-muted/30 p-2', stage.id === focus && 'ring-2 ring-ring/40')}
                >
                  {visible(board.byStage[stage.id]).map((card) => (
                    <Card
                      key={`${card.run.projectId}:${card.run.id}`}
                      card={card}
                      now={now}
                      projectName={projectNames.get(card.run.projectId)}
                      {...(stage.id === 'done' ? { onArchive: () => archive([card]) } : {})}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Card({
  card,
  now,
  projectName,
  onArchive,
}: {
  card: BoardCard
  now: number
  projectName?: string
  onArchive?: () => void
}) {
  const { run } = card
  const title = runTitle(run)
  const reference = taskReference(run)
  const waited = card.lane === 'you' && card.laneSince !== card.since
  const prState = card.pr?.conflicting ? REFERENCE_CONFLICT : referenceStatusPresentation(card.pr?.status)
  return (
    <article
      data-slot="board-card"
      data-urgency={card.urgency}
      data-lane={card.lane}
      className={cn('flex flex-col gap-1.5 rounded-md border border-l-4 bg-card p-2 text-sm shadow-xs', URGENCY_EDGE[card.urgency])}
    >
      {card.column === 'you' ? (
        <span
          data-slot="board-card-stage"
          className={cn(
            'self-start rounded-sm px-1.5 text-label font-medium',
            card.urgency === 'alert' ? 'bg-danger/15 text-danger' : card.urgency === 'warn' ? 'bg-warning/15 text-warning' : 'bg-muted text-muted-foreground',
          )}
        >
          at {STAGE_LABEL[card.stage]}
        </span>
      ) : null}
      <div className="flex items-start gap-1.5">
        <StatusMark attention={card.attention} className="mt-0.5 shrink-0" />
        <Link to={scopeTo(run.projectId, `/tasks/${run.id}`)} className="line-clamp-2 min-w-0 flex-1 font-medium hover:underline">
          {title}
        </Link>
        {onArchive ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-mt-1 -mr-1 size-7 shrink-0"
            aria-label={`Archive ${title}`}
            title="Archive — takes it off the board"
            data-action="board-archive"
            onClick={onArchive}
          >
            <ArchiveIcon aria-hidden="true" className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-label text-muted-foreground">
        {projectName ? <span className="truncate">{projectName}</span> : null}
        {reference ? (
          <ReferenceChip
            reference={reference}
            taskTitle={title}
            projectId={run.projectId}
            {...(card.pr?.status ? { status: card.pr.status } : {})}
            {...(card.pr?.conflicting ? { conflicting: true } : {})}
            compact
          />
        ) : null}
        {prState ? <span data-slot="board-pr-state">{prState.label}</span> : null}
      </div>
      {run.status === 'running' && run.agentActivity ? <ActivityLine activity={run.agentActivity} now={now} /> : null}
      {card.prActive ? (
        <div data-slot="board-pr-active" className="flex min-w-0 items-center gap-1 text-label text-muted-foreground">
          <LoaderCircleIcon aria-hidden="true" className="size-3 shrink-0 animate-spin motion-reduce:animate-none" />
          {card.watcher?.kind === 'task' ? (
            <span className="min-w-0 truncate">
              minded by{' '}
              <Link to={scopeTo(card.watcher.run.projectId, `/tasks/${card.watcher.run.id}`)} className="hover:underline">
                {runTitle(card.watcher.run)}
              </Link>
            </span>
          ) : card.watcher?.kind === 'self' ? (
            <span>agent watching the PR</span>
          ) : (
            <span>checks running</span>
          )}
        </div>
      ) : null}
      <dl className="flex flex-wrap gap-x-3 text-label text-muted-foreground tabular-nums">
        {card.stage !== 'done' ? (
          <div className="flex gap-1" title="Time in this stage">
            <dt className="sr-only">In stage</dt>
            <dd>{card.stage === 'queued' ? 'queued' : 'in stage'} {shortAge(card.since, now)}</dd>
          </div>
        ) : (
          <div className="flex gap-1">
            <dt className="sr-only">Finished</dt>
            <dd>finished {shortAge(card.since, now)} ago</dd>
          </div>
        )}
        {waited ? (
          <div className={cn('flex gap-1', card.urgency === 'alert' ? 'text-danger' : card.urgency === 'warn' ? 'text-warning' : undefined)}>
            <dt className="sr-only">Waiting on you</dt>
            <dd>waiting {shortAge(card.laneSince, now)}</dd>
          </div>
        ) : null}
        {card.runtimeMs !== undefined ? (
          <div className="flex gap-1" title="Time since the agent started">
            <dt className="sr-only">Runtime</dt>
            <dd>⏱ {formatDuration(card.runtimeMs)}</dd>
          </div>
        ) : null}
        {card.resumesAt ? (
          <div className="flex gap-1">
            <dt className="sr-only">Resumes</dt>
            <dd>resumes {new Date(card.resumesAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</dd>
          </div>
        ) : null}
        {run.activity === 'monitoring' && !card.prActive ? (
          <div className="flex gap-1">
            <dt className="sr-only">Activity</dt>
            <dd>watching</dd>
          </div>
        ) : null}
      </dl>
    </article>
  )
}

type Archive = (cards: readonly BoardCard[]) => void

/** Archiving is what takes a finished card off the board; Tasks → Archived restores it. */
function useArchive(): Archive {
  const queryClient = useQueryClient()
  return React.useCallback(
    (cards) => {
      void Promise.allSettled(cards.map((card) => archiveProjectRun(card.run.projectId, card.run.id, true))).then((results) => {
        const failed = results.filter((result) => result.status === 'rejected').length
        if (failed > 0) toast(`${failed} of ${cards.length} could not be archived`, { tone: 'danger' })
        void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.runsIndex })
        void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
      })
    },
    [queryClient],
  )
}

/** Two clicks, so a stray one cannot clear the column. */
function ArchiveAll({ cards, archive }: { cards: readonly BoardCard[]; archive: Archive }) {
  const [armed, setArmed] = React.useState(false)
  React.useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(timer)
  }, [armed])
  return (
    <Button
      type="button"
      variant={armed ? 'primary' : 'ghost'}
      size="sm"
      className="ml-auto h-7 px-2 text-label font-normal"
      data-action="board-archive-all"
      onClick={() => {
        if (!armed) return setArmed(true)
        setArmed(false)
        archive(cards)
      }}
    >
      <ArchiveIcon aria-hidden="true" className="size-3.5" />
      {armed ? `Archive ${cards.length}?` : 'Archive all'}
    </Button>
  )
}

/** "What now" for a running agent: the latest call in a few words, and its own todo. */
function ActivityLine({ activity, now }: { activity: AgentActivity; now: number }) {
  return (
    <div data-slot="board-activity" data-phase={activity.phase} className="flex min-w-0 flex-col gap-0.5 rounded-sm bg-muted/40 px-1.5 py-1 text-label">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 font-medium text-foreground">{PHASE[activity.phase]}</span>
        {activity.step ? <span className="min-w-0 truncate text-muted-foreground">· {activity.step}</span> : null}
        <span className="ml-auto shrink-0 text-soft-foreground tabular-nums" title="Since the agent's last tool call">
          {shortAge(activity.at, now)}
        </span>
      </div>
      {activity.detail ? (
        <code className="min-w-0 truncate font-mono text-muted-foreground" title={activity.detail}>
          {activity.detail}
        </code>
      ) : null}
      {activity.todo ? (
        <span className="min-w-0 truncate text-muted-foreground" title={activity.todo}>
          ▸ {activity.todo}
        </span>
      ) : null}
    </div>
  )
}
