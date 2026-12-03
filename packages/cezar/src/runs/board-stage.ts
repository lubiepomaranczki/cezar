// Which board column a task sits in and since when (spec 2026-12-03-task-board). Pure: the
// workspace index computes it from `steps[]` and `workflowDef`, which its slim rows omit.
import type { BoardStage, RunBoardPlacement } from '@open-mercato/cezar-contract';
import type { RunRecord, StepState } from './store.ts';

type BoardInput = Pick<
  RunRecord,
  | 'status'
  | 'createdAt'
  | 'startedAt'
  | 'finishedAt'
  | 'currentStepId'
  | 'steps'
  | 'workflowDef'
  | 'graphState'
  | 'idleClosedAt'
  | 'awaitingAnswerSince'
>;

type GraphNode = NonNullable<NonNullable<RunRecord['workflowDef']>['graph']>['nodes'][number];

const PLAN = /\bplan/i;
const REVIEW = /review|judge|audit/i;
const TEST = /\btest|\bqa\b|e2e|verify/i;

/** An agent's stage from its own words — the only signal a v1 step or an untagged node has. */
function agentStage(text: string): BoardStage {
  if (PLAN.test(text)) return 'plan';
  if (REVIEW.test(text)) return 'review';
  if (TEST.test(text)) return 'test';
  return 'build';
}

/** `null` = the node does not move the card (control flow, questions, notifications). */
function nodeStage(node: GraphNode): BoardStage | null {
  switch (node.type) {
    case 'agent':
      return node.review ? 'review' : agentStage(`${node.id} ${node.name ?? ''} ${node.skill ?? ''}`);
    case 'check':
      return 'test';
    case 'dispatch':
    case 'workflow':
    case 'git.commit':
    case 'git.sync-base':
    case 'github.pr-checkout':
      return 'build';
    case 'gate.human':
      return 'review';
    case 'github.draft-pr':
    case 'git.push':
    case 'github.wait-ci':
    case 'github.pr-update':
    case 'github.pr-comment':
      return 'ship';
    default:
      return null;
  }
}

function stepStage(run: BoardInput, step: StepState): BoardStage | null {
  const node = run.workflowDef?.graph?.nodes.find((n) => n.id === step.id);
  if (node) return nodeStage(node);
  if (step.kind === 'check') return 'test';
  const def = run.workflowDef?.steps.find((s) => s.id === step.id);
  return agentStage(`${step.id} ${step.name} ${def?.skill ?? ''}`);
}

const started = (step: StepState): step is StepState & { startedAt: string } => step.startedAt !== undefined;

export function boardPlacement(run: BoardInput): RunBoardPlacement {
  const walked = run.steps.filter(started).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  if (run.status === 'queued' && walked.length === 0) return { stage: 'queued', since: run.createdAt };
  const lastAt = walked.reduce<string | undefined>((at, step) => step.finishedAt ?? step.startedAt ?? at, undefined);
  // A legacy idle close is housekeeping, not a failure (spec 2026-11-04-idle-closed-attention-state).
  const idleClosed = run.status === 'failed' && run.idleClosedAt !== undefined && run.awaitingAnswerSince === undefined;
  if (run.status === 'done' || run.status === 'cancelled' || idleClosed) {
    return { stage: 'done', since: run.finishedAt ?? lastAt ?? run.createdAt };
  }

  // Each walked step's stage, a stage-less node inheriting the one before it.
  let previous: BoardStage = 'build';
  const stages = walked.map((step) => (previous = stepStage(run, step) ?? previous));
  const currentId = run.currentStepId ?? run.graphState?.cursor;
  let index = currentId === undefined ? -1 : walked.findIndex((step) => step.id === currentId);
  if (index === -1) index = walked.length - 1;
  const stage: BoardStage = index === -1 ? 'build' : stages[index]!;
  let first = index;
  while (first > 0 && stages[first - 1] === stage) first--;
  const since = index === -1 ? run.startedAt ?? run.createdAt : walked[first]!.startedAt;

  // The terminal review gate is the user's review, whatever the last step was.
  if (run.status === 'review' && stage !== 'review') {
    return { stage: 'review', since: run.finishedAt ?? lastAt ?? since };
  }
  return { stage, since };
}
