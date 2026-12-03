// What each live agent is doing, read off its event stream (spec 2026-12-03-task-board). In memory
// only: it answers "what now", and a restart forgets it until the agent's next tool call.
import type { AgentActivity, AgentPhase } from '@open-mercato/cezar-contract';

type Event = { type: string; ts?: string; [key: string]: unknown };
type Item = { kind?: unknown; name?: unknown; toolKind?: unknown; title?: unknown; input?: unknown };

const TESTS =
  /\b(test|tests|vitest|jest|pytest|mocha|rspec|phpunit|playwright|cypress|e2e|go test|cargo test|dotnet test|typecheck|tsc|lint|eslint|ruff|mypy|build)\b/i;
const CI = /\bgh (pr checks|run (watch|view|list))\b|\bgh pr view\b.*\bchecks\b/i;
const SHIPPING = /\bgit (commit|push)\b|\bgh pr (create|edit|ready|merge)\b/i;
const REVIEWING = /\b(codex\b.*review|review)\b/i;
const PLANNING = /\b(plan\w*|brainstorm\w*|specs?|grill|design)\b/i;

const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const clip = (text: string, max: number) => {
  const line = text.split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const base = (path: string) => path.split(/[\\/]/).pop() || path;

/** One tool call's phase and detail; `undefined` for calls that say nothing about the phase. */
export function classifyTool(item: Item): { phase: AgentPhase; detail?: string } | undefined {
  const name = str(item.name) ?? '';
  const kind = str(item.toolKind);
  const input = record(item.input);
  const title = str(item.title);
  if (name === 'TodoWrite' || name === 'ToolSearch') return undefined;
  if (name === 'ExitPlanMode' || name === 'EnterPlanMode') return { phase: 'planning' };
  if (name === 'Skill') {
    const skill = str(input.skill) ?? str(input.name) ?? '';
    const detail = skill ? clip(skill, 80) : undefined;
    if (REVIEWING.test(skill)) return { phase: 'reviewing', ...(detail ? { detail } : {}) };
    if (PLANNING.test(skill)) return { phase: 'planning', ...(detail ? { detail } : {}) };
    return undefined;
  }
  if (name === 'Agent' || name === 'Task') {
    const about = `${str(input.subagent_type) ?? ''} ${str(input.description) ?? ''}`;
    const detail = str(input.description) ? clip(str(input.description)!, 80) : undefined;
    const phase: AgentPhase = REVIEWING.test(about) ? 'reviewing' : /\bplan\b/i.test(about) ? 'planning' : 'delegating';
    return { phase, ...(detail ? { detail } : {}) };
  }
  if (/playwright|browser|agent-browser/i.test(name)) return { phase: 'testing', detail: 'in the browser' };
  if (kind === 'edit') {
    const path = str(input.file_path) ?? str(input.path) ?? str(input.notebook_path);
    return { phase: 'implementing', ...(path ? { detail: base(path) } : title ? { detail: clip(title, 80) } : {}) };
  }
  if (kind === 'read' || kind === 'search' || kind === 'fetch' || /^Web(Fetch|Search)$/.test(name)) {
    return { phase: 'exploring', ...(title ? { detail: clip(title, 80) } : {}) };
  }
  if (kind === 'execute') {
    const command = str(input.command) ?? str(input.cmd) ?? title ?? '';
    const detail = command ? clip(command, 80) : undefined;
    const phase: AgentPhase = CI.test(command)
      ? 'ci'
      : SHIPPING.test(command)
        ? 'shipping'
        : /\bcodex\b.*\breview\b/i.test(command)
          ? 'reviewing'
          : TESTS.test(command)
            ? 'testing'
            : 'running';
    return { phase, ...(detail ? { detail } : {}) };
  }
  return undefined;
}

/** The in-progress item of a TodoWrite list: its present-tense form when it has one. */
function todoOf(item: Item): string | undefined {
  const todos = record(item.input).todos;
  if (!Array.isArray(todos)) return undefined;
  const active = todos.map(record).find((todo) => todo.status === 'in_progress');
  const text = active ? (str(active.activeForm) ?? str(active.content)) : undefined;
  return text ? clip(text, 120) : undefined;
}

type Focus = NonNullable<AgentActivity['focus']>;

/** Phases that move the card. Reading code, a stray command, a sub-agent or a thought keep it
 *  where the last decisive call put it — except at the start, where exploring is planning. */
const FOCUS: Partial<Record<AgentPhase, Focus>> = {
  planning: 'planning',
  implementing: 'implementing',
  shipping: 'implementing',
  testing: 'testing',
  ci: 'testing',
  reviewing: 'reviewing',
};

interface State {
  activity?: AgentActivity;
  step?: string;
}

export class LiveActivity {
  private readonly runs = new Map<string, State>();
  /** Runs already rebuilt from their event log, so a restart costs one read per run at most. */
  private readonly seeded = new Set<string>();

  /** After a restart memory is empty: rebuild a live run's state from its persisted events once. */
  seedOnce(runId: string, read: () => readonly Event[]): void {
    if (this.runs.has(runId) || this.seeded.has(runId)) return;
    this.seeded.add(runId);
    for (const event of read()) this.observe(runId, event);
  }

  /** Feed every event of a run, in order. */
  observe(runId: string, event: Event): void {
    const state = this.runs.get(runId) ?? {};
    this.runs.set(runId, state);
    const at = str(event.ts) ?? new Date().toISOString();
    if (event.type === 'step-start') {
      const name = str(event.name);
      if (name !== undefined) state.step = clip(name, 80);
      if (event.kind === 'check') this.set(state, { phase: 'testing', ...(name ? { detail: clip(name, 80) } : {}), at });
      return;
    }
    if (event.type !== 'item.started') return;
    const item = record(event.item) as Item;
    if (item.kind === 'reasoning' && !state.activity) {
      this.set(state, { phase: 'thinking', at });
      return;
    }
    if (item.kind !== 'tool') return;
    if (str(item.name) === 'TodoWrite') {
      const todo = todoOf(item);
      if (state.activity) {
        const { todo: _old, ...rest } = state.activity;
        state.activity = { ...rest, ...(todo ? { todo } : {}), at };
      } else if (todo) {
        this.set(state, { phase: 'planning', todo, at });
      }
      return;
    }
    const classified = classifyTool(item);
    if (classified) this.set(state, { ...classified, ...(state.activity?.todo ? { todo: state.activity.todo } : {}), at });
  }

  private set(state: State, activity: AgentActivity): void {
    const opening = activity.phase === 'exploring' || activity.phase === 'thinking' ? 'planning' : undefined;
    const previous = state.activity;
    const focus = FOCUS[activity.phase] ?? previous?.focus ?? opening;
    const focusSince = focus && focus === previous?.focus ? (previous.focusSince ?? activity.at) : activity.at;
    const { focus: _drop, focusSince: _since, ...rest } = activity;
    state.activity = { ...rest, ...(focus ? { focus, focusSince } : {}) };
  }

  /** The run's current activity, with its step name when the workflow defines more than one
   *  (a Continue adds a step record, not a workflow step). */
  of(runId: string, workflowSteps = 1): AgentActivity | undefined {
    const state = this.runs.get(runId);
    if (!state?.activity) return undefined;
    const step = workflowSteps > 1 && state.step ? { step: state.step } : {};
    return { ...state.activity, ...step };
  }

  forget(runId: string): void {
    this.runs.delete(runId);
    this.seeded.delete(runId);
  }
}
