import { describe, expect, it } from 'vitest';
import { boardPlacement } from './board-stage.ts';
import type { RunRecord, StepState } from './store.ts';

type Run = Parameters<typeof boardPlacement>[0];

const CREATED = '2026-12-03T08:00:00.000Z';
const at = (minute: number) => new Date(Date.parse(CREATED) + minute * 60_000).toISOString();

const step = (id: string, kind: 'agent' | 'check', start?: number, end?: number, name = id): StepState => ({
  id,
  name,
  kind,
  status: end !== undefined ? 'done' : start !== undefined ? 'running' : 'pending',
  iterations: 0,
  tokensUsed: 0,
  ...(start !== undefined ? { startedAt: at(start) } : {}),
  ...(end !== undefined ? { finishedAt: at(end) } : {}),
});

const run = (patch: Partial<Run>): Run => ({ status: 'running', createdAt: CREATED, steps: [], ...patch });

const graph = (nodes: object[]): RunRecord['workflowDef'] =>
  ({ name: 'g', source: 'file', steps: [], graph: { nodes, edges: [] } }) as unknown as RunRecord['workflowDef'];

describe('boardPlacement', () => {
  it('puts a task that never started in Queued, aged from creation', () => {
    expect(boardPlacement(run({ status: 'queued', steps: [step('task', 'agent')] }))).toEqual({ stage: 'queued', since: CREATED });
  });

  it('keeps a queued Continue in the stage it was working in', () => {
    const placement = boardPlacement(run({ status: 'queued', steps: [step('task', 'agent', 5, 20)] }));
    expect(placement).toEqual({ stage: 'build', since: at(5) });
  });

  it('reads a quick-task agent step as Build', () => {
    expect(boardPlacement(run({ startedAt: at(1), steps: [step('task', 'agent', 1, undefined, 'Do the task')] }))).toEqual({
      stage: 'build',
      since: at(1),
    });
  });

  it('names Plan and Review from a v1 step name or skill', () => {
    const steps = [step('plan', 'agent', 1, 10, 'Plan the change'), step('impl', 'agent', 10, 30), step('qa', 'agent', 30)];
    const workflowDef = { name: 'w', source: 'file', steps: [{ id: 'qa', skill: 'code-review' }] } as unknown as RunRecord['workflowDef'];
    expect(boardPlacement(run({ steps: steps.slice(0, 1), currentStepId: 'plan' })).stage).toBe('plan');
    expect(boardPlacement(run({ steps, currentStepId: 'impl', workflowDef }))).toEqual({ stage: 'build', since: at(10) });
    expect(boardPlacement(run({ steps, currentStepId: 'qa', workflowDef }))).toEqual({ stage: 'review', since: at(30) });
  });

  it('reads a check step as Testing, and a fix after it as Build again', () => {
    const steps = [step('implement', 'agent', 1, 10), step('tests', 'check', 10, 12), step('fix', 'agent', 12)];
    expect(boardPlacement(run({ steps: steps.slice(0, 2), currentStepId: 'tests' }))).toEqual({ stage: 'test', since: at(10) });
    expect(boardPlacement(run({ steps, currentStepId: 'fix' }))).toEqual({ stage: 'build', since: at(12) });
  });

  it('counts time from the first step of the current stage', () => {
    const steps = [step('implement', 'agent', 1, 10), step('migrate', 'agent', 10)];
    expect(boardPlacement(run({ steps, currentStepId: 'migrate' }))).toEqual({ stage: 'build', since: at(1) });
  });

  it('maps graph nodes by type: AI review, your gate, then ship', () => {
    const workflowDef = graph([
      { id: 'implement', type: 'agent', prompt: 'x' },
      { id: 'review', type: 'agent', prompt: 'x', review: true },
      { id: 'gate', type: 'gate.human', message: 'ok?' },
      { id: 'pr', type: 'github.draft-pr' },
    ]);
    const steps = [step('implement', 'agent', 1, 10), step('review', 'agent', 10, 20), step('gate', 'check', 20), step('pr', 'check')];
    expect(boardPlacement(run({ workflowDef, steps, currentStepId: 'gate', status: 'waiting' }))).toEqual({
      stage: 'review',
      since: at(10),
    });
    const shipping = [...steps.slice(0, 2), step('gate', 'check', 20, 40), step('pr', 'check', 40)];
    expect(boardPlacement(run({ workflowDef, steps: shipping, currentStepId: 'pr' }))).toEqual({ stage: 'ship', since: at(40) });
  });

  it('lets a stage-less node (a question) inherit the stage before it', () => {
    const workflowDef = graph([
      { id: 'implement', type: 'agent', prompt: 'x' },
      { id: 'ask', type: 'ask-user', question: 'which?' },
    ]);
    const steps = [step('implement', 'agent', 1, 10), step('ask', 'check', 10)];
    expect(boardPlacement(run({ workflowDef, steps, currentStepId: 'ask', status: 'waiting' }))).toEqual({
      stage: 'build',
      since: at(1),
    });
  });

  it('puts the terminal review gate in Review, aged from when the work stopped', () => {
    const placement = boardPlacement(run({ status: 'review', finishedAt: at(30), steps: [step('task', 'agent', 1, 30)] }));
    expect(placement).toEqual({ stage: 'review', since: at(30) });
  });

  it.each(['done', 'cancelled'] as const)('puts a %s task in Done', (status) => {
    expect(boardPlacement(run({ status, finishedAt: at(50), steps: [step('task', 'agent', 1, 50)] }))).toEqual({
      stage: 'done',
      since: at(50),
    });
  });

  it('puts a legacy idle close in Done, but keeps one closed on an open question where it was', () => {
    const steps = [step('task', 'agent', 1, 40)];
    expect(boardPlacement(run({ status: 'failed', idleClosedAt: at(40), finishedAt: at(40), steps }))).toEqual({
      stage: 'done',
      since: at(40),
    });
    const asking = run({ status: 'failed', idleClosedAt: at(40), awaitingAnswerSince: at(30), finishedAt: at(40), steps });
    expect(boardPlacement(asking).stage).toBe('build');
  });

  it('leaves a failed task where it failed', () => {
    const steps = [step('implement', 'agent', 1, 10), step('tests', 'check', 10, 12)];
    expect(boardPlacement(run({ status: 'failed', steps, currentStepId: 'tests' }))).toEqual({ stage: 'test', since: at(10) });
  });

  it('falls back to Build from the run start when no step has started', () => {
    expect(boardPlacement(run({ startedAt: at(3), steps: [step('task', 'agent')] }))).toEqual({ stage: 'build', since: at(3) });
  });
});
