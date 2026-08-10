/**
 * Task tools (see docs/tasks.md) — the model-facing surface. Definition tools
 * take a `name`, instance tools take an `instanceId`. `run_task` validates inputs
 * against the definition's manifest schema and refuses a missing/ill-typed
 * required param (the LLM is expected to gather/ask for them up front).
 */
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { loadAllTaskDefs, findTaskDef, writeTaskDef, harnessImportPath } from './manager.js';
import { authorTaskSource } from './scaffold.js';
import { writeTaskDescription } from './authoring-prompt.js';
import { validateParams } from '../../../tasks/_harness/index.js';
import type { TaskParam } from '../../../tasks/_harness/index.js';
import { describeInstance, type TaskSupervisor } from './supervisor.js';

export interface TaskToolDeps {
  bot: string;
  supervisor: TaskSupervisor;
  /** SHIPPED definitions (src tree, read-only). */
  tasksRoot: string;
  /** USER/LLM-created definitions (under .data, writable, not watched). */
  userTasksRoot: string;
  /** the open conversational session id (tasks nest under it). */
  parentSessionId: () => string | undefined;
  /** effective config (brainTaskMax). */
  config: (key: string) => unknown;
  /** this bot's station-capability advertisement for the authoring prompt
   *  (CapabilityRegistry.advertiseFor); '' when the bot has no extra capabilities. */
  capabilityAd?: string;
  /** gallery pre-check (used by visual_search): is this person enrolled? + who IS enrolled. */
  knowsPerson?: (name: string) => boolean;
  knownNames?: () => string[];
}

function txt(text: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text }], details: undefined };
}

/** Translate the COMMON write_task failures into a specific, actionable fix the
 *  authoring LLM can apply on the next attempt — so it retries correctly instead
 *  of repeating the same mistake or giving up. */
function authoringFixHints(diag: string): string {
  const hints: string[] = [];
  if (/TS1232|import declaration can only be used at the top level|'import' .*top level/i.test(diag)) {
    hints.push('FIX: do NOT put `import` lines inside `body` — that is invalid. List every module '
      + 'you need in the `imports` array argument instead (e.g. imports: ["import { execFile } from '
      + '\'node:child_process\'"]), then reference them in `body`.');
  }
  if (/Cannot find name '(\w+)'/i.test(diag)) {
    const m = diag.match(/Cannot find name '(\w+)'/i);
    hints.push(`FIX: "${m?.[1]}" is undefined — if it's a module, add it to \`imports\`; if it's a `
      + `typo for a Task method, the available ones are this.status / this.notifyAgent / `
      + `this.askAgentInput / this.finish / this.errored / this.sleep / this.sleepUntil / `
      + `this.checkpoint / this.frame / this.move (camera/body only if this bot has them).`);
  }
  if (/Property '(\w+)' does not exist on type 'Task'|does not exist on type/i.test(diag)) {
    hints.push('FIX: you called a method that does not exist on the Task base. Use only: this.status, '
      + 'this.notifyAgent, this.askAgentInput, this.finish, this.errored, this.sleep, this.sleepUntil, '
      + 'this.checkpoint, this.params, this.state (and this.frame/this.move if advertised). For anything '
      + 'else, write plain code or import a module via `imports`.');
  }
  if (/'(\w+)' is of type 'unknown'|is possibly 'undefined'|not assignable to/i.test(diag)) {
    hints.push('FIX: `this.params.X` is typed `unknown` — CAST it before use '
      + '(e.g. `this.params.delay as string`, `this.params.count as number`).');
  }
  if (hints.length === 0) {
    hints.push('FIX: address the TypeScript error above in `body`/`imports` and call write_task again. '
      + 'Remember: imports go in the `imports` array, params are `unknown` (cast them), and the work '
      + 'goes in `body` using `this.*` methods.');
  }
  return hints.join('\n');
}
function tool(name: string, description: string, parameters: object,
  execute: (id: string, args: any) => Promise<AgentToolResult<unknown>>): AgentTool<any> {
  return { name, label: name, description, parameters: parameters as never, execute };
}
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function buildTaskTools(d: TaskToolDeps): AgentTool<any>[] {
  if (d.config('brainTaskMax') === 0) return []; // tasks disabled
  // search PACKAGED first, then GENERATED — a curated, committed task must always
  // beat an LLM-authored one with the same name, otherwise a stale generated def
  // keeps masking every fix promoted into packaged/. (write_task also refuses
  // packaged-name collisions, but defs authored before that guard may still exist.)
  const roots = [
    { root: d.tasksRoot, source: 'packaged' as const },
    { root: d.userTasksRoot, source: 'generated' as const },
  ];

  // The models a task author may pick for a task's own reasoning (config
  // brainTaskModels). Falls back to just the bot brain model if unset/empty.
  const allowedTaskModels = (): string[] => {
    const v = d.config('brainTaskModels');
    const list = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : [];
    if (list.length) return list;
    const brain = d.config('brainModel');
    return [typeof brain === 'string' && brain ? brain : 'google/gemini-2.5-flash'];
  };

  const list = tool('list_tasks',
    'List available background TASK definitions you can run, AND this bot\'s currently running task '
    + 'instances (id, definition, state). Browse this before writing a new task — reuse an existing '
    + 'one when it fits. NOT for reminders: anything of the form "tell me X later" / "remind me" / '
    + '"at 7pm" / "every morning" is the `errand` tool, not a task.',
    { type: 'object', properties: {} },
    async () => {
      const defs = await loadAllTaskDefs(roots);
      const instances = d.supervisor.list(d.bot);
      const defLines = defs.length
        // surface the source PATH so you can read_file/edit_file a task's code when
        // the user asks how it works (or wants it changed) — otherwise you'd have no
        // path to read and would be stuck guessing.
        ? defs.map((t) => `- ${t.name} [${t.source ?? 'packaged'}]: ${t.description}`
            + (t.filePath ? `\n    code: ${t.filePath}` : '')).join('\n')
        : '(no task definitions yet)';
      const instLines = instances.length
        ? instances.map((i) => `- ${i.instanceId} [${i.name}] ${i.state.toUpperCase()}${i.lastSignal ? ` — ${i.lastSignal}` : ''}`).join('\n')
        : '(no tasks running)';
      return txt(`DEFINITIONS (reusable):\n${defLines}\n\nRUNNING INSTANCES (this bot):\n${instLines}`);
    });

  const run = tool('run_task',
    'Start (instantiate) an existing task definition as a background process on this bot. Provide '
    + 'values for the definition\'s params; if you don\'t have a required value, ASK the user first '
    + 'rather than guessing. Returns the new instanceId. Do NOT start a task to remind someone of '
    + 'something — that is the `errand` tool.',
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'the task definition name' },
        params: { type: 'object', description: 'the input values for the definition\'s param schema' },
      },
      required: ['name'],
    },
    async (_id, args: { name?: string; params?: Record<string, unknown> }) => {
      const name = args?.name;
      if (!name) throw new Error('run_task needs a task name');
      const parent = d.parentSessionId();
      if (!parent) throw new Error('no open session to run a task under');
      const max = num(d.config('brainTaskMax'), 3);
      if (d.supervisor.countRunning(d.bot) >= max) {
        throw new Error(`too many tasks already running (max ${max}); stop one first`);
      }
      const def = await findTaskDef(roots, name); // throws if unknown
      const v = validateParams(def.manifest, args?.params ?? {});
      if (!v.ok) throw new Error(`bad params for "${name}": ${v.errors.join('; ')}`);
      const instanceId = d.supervisor.start({ bot: d.bot, name, filePath: def.filePath, params: v.values, parentSessionId: parent, model: def.manifest.model, bgTask: def.manifest.bgTask });
      return txt(`started task ${instanceId} (${name}). Watch it with list_tasks / get_task_status.`);
    });

  const status = tool('get_task_status',
    'Pull a running task instance\'s current progress: its self-maintained status + recent log + state. Call this when the user asks how a task is going.',
    { type: 'object', properties: { instanceId: { type: 'string' } }, required: ['instanceId'] },
    async (_id, args: { instanceId?: string }) => {
      const info = d.supervisor.get(args?.instanceId ?? '');
      if (!info) return txt(`no task "${args?.instanceId}" — use list_tasks for ids.`);
      const md = d.supervisor.status(info.instanceId);
      const log = d.supervisor.logTail(info.instanceId, 12);
      const started = new Date(info.startedAt).toISOString();
      const ageMin = Math.round((Date.now() - info.startedAt) / 60_000);
      return txt(`${info.instanceId} [${info.name}] ${info.state.toUpperCase()}\n`
        + `about: ${describeInstance(info)}\n`
        + `code: ${info.filePath} (read_file/edit_file this to inspect or change how it works)\n`
        + `started: ${started} (${ageMin}m ago)${info.runCount > 1 ? `, run #${info.runCount}` : ''}\n`
        + `${md || '(no status yet)'}\n\nrecent log:\n${log}`);
    });

  const provideInput = tool('provide_input',
    'Give an answer to a task that is STUCK waiting for user input (it asked a question). Resumes the task from where it parked.',
    { type: 'object', properties: { instanceId: { type: 'string' }, answer: { type: 'string' } }, required: ['instanceId', 'answer'] },
    async (_id, args: { instanceId?: string; answer?: string }) => {
      const ok = d.supervisor.provideInput(args?.instanceId ?? '', args?.answer ?? '');
      return txt(ok ? `delivered to ${args?.instanceId}.` : `task ${args?.instanceId} is not waiting for input.`);
    });

  const write = tool('write_task',
    writeTaskDescription(d.capabilityAd),
    {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'short kebab-case name, e.g. "watch-mug" or "poll-inbox"' },
        description: { type: 'string', description: 'one line describing what it does (for reuse discovery)' },
        goal: { type: 'string', description: 'a few lines of plain-English goal (becomes the doc-comment)' },
        params: {
          type: 'array',
          description: 'the input schema run() reads as this.params.*',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              type: { type: 'string', enum: ['string', 'number', 'boolean', 'duration', 'string[]'] },
              required: { type: 'boolean' },
              default: {},
            },
            required: ['name', 'type'],
          },
        },
        imports: {
          type: 'array', items: { type: 'string' },
          description: 'extra import lines run() needs, e.g. ["import { execFile } from \'node:child_process\'"]',
        },
        body: { type: 'string', description: 'the JavaScript body of `async run() { … }` — the actual task logic, using `this`' },
        status: { type: 'string', description: 'a JS expression for getStatus() (e.g. `` `waiting ${this.params.delay}` ``); optional' },
        model: { type: 'string', description: `OPTIONAL — the model this task's OWN reasoning (this.ask/this.agent/vision) runs on. ONLY set it if the task actually calls an LLM; omit entirely for a plain timer/watcher with no this.ask. Pick from this bot's allowed task models (${allowedTaskModels().join(', ')}) trading SPEED (a tight camera loop wants the fastest) vs ACCURACY (a careful judgement wants the strongest). Omit = the bot's default model.` },
      },
      required: ['name', 'description', 'body'],
    },
    async (_id, args: { name?: string; description?: string; goal?: string; params?: TaskParam[]; imports?: string[]; body?: string; status?: string; model?: string }) => {
      if (!args?.name || !args?.description || !args?.body) throw new Error('write_task needs name, description, body');
      // PACKAGED names are reserved — a generated def must never shadow a curated one.
      try {
        await findTaskDef([{ root: d.tasksRoot, source: 'packaged' }], args.name);
        return txt(`"${args.name}" is a SHIPPED task — do not re-author it. Start it directly with `
          + `run_task("${args.name}", { … }) (list_tasks shows its params). If you need genuinely `
          + `different behaviour, pick a different name.`);
      } catch { /* no packaged def with that name — free to create */ }
      const allowed = allowedTaskModels();
      if (args.model && !allowed.includes(args.model)) {
        throw new Error(`model "${args.model}" is not allowed for tasks on this bot. Choose one of: ${allowed.join(', ')} (or omit model for the bot default).`);
      }
      const source = authorTaskSource(
        { name: args.name, description: args.description, goal: args.goal ?? args.description, params: args.params, imports: args.imports, body: args.body, status: args.status, model: args.model },
        harnessImportPath(),
      );
      // writeTaskDef typechecks + import-validates. On failure, hand the LLM the
      // diagnostics AS ACTIONABLE FEEDBACK (translate the common mistakes) and tell
      // it to FIX + call write_task again — so it retries instead of giving up.
      try {
        const created = await writeTaskDef(d.userTasksRoot, args.name, source);
        const modelNote = args.model
          // tell the user which model it runs on (so they can ask to change it) —
          // only when one was chosen; a no-LLM task has nothing to mention.
          ? `\nIt reasons on the "${args.model}" model (chosen for speed/accuracy). TELL THE USER this `
            + `and that they can ask you to switch it (allowed: ${allowed.join(', ')}).`
          : '';
        return txt(`created + typechecked task "${created.name}". Now start it with run_task("${created.name}", { … }).\n`
          + `Its source lives at ${created.filePath} — use read_file/edit_file on that path to inspect or `
          + `change the code later (e.g. when the user asks how it works or how often it runs).${modelNote}`);
      } catch (err) {
        const diag = String((err as Error)?.message ?? err);
        return txt(`write_task FAILED — fix the body and call write_task again (do NOT give up).\n\n`
          + `${diag}\n\n`
          + `${authoringFixHints(diag)}`);
      }
    });

  const lifecycle = (toolName: string, verb: 'pause' | 'resume' | 'stop') => tool(toolName,
    `${verb[0]!.toUpperCase()}${verb.slice(1)} a running task instance (or "all").`,
    { type: 'object', properties: { instanceId: { type: 'string' } }, required: ['instanceId'] },
    async (_id, args: { instanceId?: string }) => {
      const target = args?.instanceId ?? '';
      const ids = target === 'all' ? d.supervisor.list(d.bot).map((i) => i.instanceId) : [target];
      let n = 0;
      for (const id of ids) { if (d.supervisor[verb](id)) n++; }
      return txt(`${verb}ed ${n} task(s).`);
    });

  // (find_person — the "follow a named person" tool — was retired with the faceFollow behaviour
  // it wrapped; see docs/decision-traces/thin-client-consolidation.md. The richer acquisition
  // path is the brain's visual_search tool, which finds a named person / anyone / any object.)

  return [
    list, run, write, status, provideInput,
    lifecycle('pause_task', 'pause'),
    lifecycle('resume_task', 'resume'),
    lifecycle('stop_task', 'stop'),
  ];
}
