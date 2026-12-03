import { describe, expect, it } from 'vitest';
import { classifyTool, LiveActivity } from './live-activity.ts';

const tool = (name: string, toolKind: string, input: Record<string, unknown> = {}, title?: string) => ({
  type: 'item.started',
  ts: '2026-12-03T12:00:00.000Z',
  item: { kind: 'tool', name, toolKind, input, ...(title ? { title } : {}) },
});

describe('classifyTool', () => {
  it.each([
    [{ name: 'Edit', toolKind: 'edit', input: { file_path: '/repo/src/board.tsx' } }, 'implementing', 'board.tsx'],
    [{ name: 'Bash', toolKind: 'execute', input: { command: 'npm test -- packages/web/src/lib/board.test.ts' } }, 'testing', 'npm test -- packages/web/src/lib/board.test.ts'],
    [{ name: 'Bash', toolKind: 'execute', input: { command: 'npm run typecheck' } }, 'testing', 'npm run typecheck'],
    [{ name: 'Bash', toolKind: 'execute', input: { command: 'gh pr checks 42 --watch' } }, 'ci', 'gh pr checks 42 --watch'],
    [{ name: 'Bash', toolKind: 'execute', input: { command: 'git commit -m "x" && git push' } }, 'shipping', 'git commit -m "x" && git push'],
    [{ name: 'Bash', toolKind: 'execute', input: { command: 'ls -la' } }, 'running', 'ls -la'],
    [{ name: 'Grep', toolKind: 'search', title: 'Search kanban' }, 'exploring', 'Search kanban'],
    [{ name: 'Skill', toolKind: 'other', input: { skill: 'code-review' } }, 'reviewing', 'code-review'],
    [{ name: 'Skill', toolKind: 'other', input: { skill: 'superpowers:writing-plans' } }, 'planning', 'superpowers:writing-plans'],
    [{ name: 'Agent', toolKind: 'other', input: { subagent_type: 'Plan', description: 'Design the board' } }, 'planning', 'Design the board'],
    [{ name: 'Agent', toolKind: 'other', input: { description: 'Review the diff' } }, 'reviewing', 'Review the diff'],
    [{ name: 'Agent', toolKind: 'other', input: { description: 'Find the store' } }, 'delegating', 'Find the store'],
    [{ name: 'mcp__plugin_playwright_playwright__browser_click', toolKind: 'other' }, 'testing', 'in the browser'],
  ])('%o is %s', (item, phase, detail) => {
    expect(classifyTool(item)).toEqual({ phase, detail });
  });

  it('reads plan mode as planning and ignores calls that say nothing', () => {
    expect(classifyTool({ name: 'ExitPlanMode', toolKind: 'other' })).toEqual({ phase: 'planning' });
    expect(classifyTool({ name: 'ToolSearch', toolKind: 'other' })).toBeUndefined();
    expect(classifyTool({ name: 'Skill', toolKind: 'other', input: { skill: 'update-config' } })).toBeUndefined();
  });

  it('keeps a long command to its first line', () => {
    const detail = classifyTool({ name: 'Bash', toolKind: 'execute', input: { command: `npm test\n${'x'.repeat(200)}` } })?.detail;
    expect(detail).toBe('npm test');
  });
});

describe('LiveActivity', () => {
  it('follows the latest tool call and keeps the agent todo across calls', () => {
    const live = new LiveActivity();
    expect(live.of('r')).toBeUndefined();
    live.observe('r', { type: 'item.started', ts: 't0', item: { kind: 'reasoning' } });
    expect(live.of('r')).toEqual({ phase: 'thinking', focus: 'planning', focusSince: 't0', at: 't0' });
    live.observe('r', tool('TodoWrite', 'other', { todos: [{ content: 'Add tile', activeForm: 'Adding the tile', status: 'in_progress' }] }));
    live.observe('r', tool('Edit', 'edit', { file_path: 'a/b/tile.tsx' }));
    expect(live.of('r')).toMatchObject({ phase: 'implementing', detail: 'tile.tsx', todo: 'Adding the tile' });
    live.observe('r', tool('TodoWrite', 'other', { todos: [{ content: 'Add tile', status: 'completed' }] }));
    expect(live.of('r')).not.toHaveProperty('todo');
  });

  it('names the step only on a multi-step workflow, never a Continue, and reads a check step as testing', () => {
    const live = new LiveActivity();
    live.observe('r', { type: 'step-start', name: 'Do the task', kind: 'agent', ts: 't0' });
    live.observe('r', { type: 'step-start', name: 'Continue', kind: 'agent', ts: 't1' });
    live.observe('r', tool('Edit', 'edit', { file_path: 'x.ts' }));
    expect(live.of('r', 1)).not.toHaveProperty('step');
    live.observe('r', { type: 'step-start', name: 'Run tests', kind: 'check', ts: 't2' });
    expect(live.of('r', 3)).toMatchObject({ phase: 'testing', detail: 'Run tests', step: 'Run tests' });
    expect(live.of('other')).toBeUndefined();
    live.forget('r');
    expect(live.of('r')).toBeUndefined();
  });

  it('rebuilds a live run from its event log once after a restart, and never over newer state', () => {
    const live = new LiveActivity();
    let reads = 0;
    const log = () => {
      reads++;
      return [tool('Edit', 'edit', { file_path: 'a.ts' }), tool('Bash', 'execute', { command: 'npm test' })];
    };
    live.seedOnce('r', log);
    live.seedOnce('r', log);
    expect(reads).toBe(1);
    expect(live.of('r')).toMatchObject({ phase: 'testing', detail: 'npm test' });
    live.observe('s', tool('Edit', 'edit', { file_path: 'b.ts' }));
    live.seedOnce('s', log);
    expect(live.of('s')).toMatchObject({ phase: 'implementing', detail: 'b.ts' });
  });

  it('keeps the card in its column through reads and stray commands, and moves it on decisive calls', () => {
    const live = new LiveActivity();
    live.observe('r', tool('Grep', 'search', {}, 'Search store'));
    expect(live.of('r')).toMatchObject({ phase: 'exploring', focus: 'planning' });
    live.observe('r', tool('Edit', 'edit', { file_path: 'a.ts' }));
    expect(live.of('r')?.focus).toBe('implementing');
    live.observe('r', tool('Read', 'read', {}, 'Read b.ts'));
    live.observe('r', tool('Bash', 'execute', { command: 'ls' }));
    expect(live.of('r')).toMatchObject({ phase: 'running', focus: 'implementing' });
    live.observe('r', tool('Bash', 'execute', { command: 'npm test' }));
    expect(live.of('r')?.focus).toBe('testing');
    live.observe('r', tool('Skill', 'other', { skill: 'code-review' }));
    expect(live.of('r')?.focus).toBe('reviewing');
    live.observe('r', tool('TodoWrite', 'other', { todos: [{ content: 'Fix it', status: 'in_progress' }] }));
    expect(live.of('r')).toMatchObject({ focus: 'reviewing', todo: 'Fix it' });
    live.observe('r', tool('Bash', 'execute', { command: 'git commit -m x' }));
    expect(live.of('r')?.focus).toBe('implementing');
  });
});
