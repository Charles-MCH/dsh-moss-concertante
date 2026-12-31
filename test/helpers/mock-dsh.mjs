/**
 * Programmable fake DSH for dsh-moss-concertante unit tests.
 *
 * It mirrors the 0.3.0-rc.4 session-controller surface used by the plugin:
 * session list rows (no title/archived fields), durable event script
 * (turn/start → agent/inbox/claimed → user/message → assistant/message →
 * turn/end), queue operations, wait behavior, cancel effects, archived set,
 * title snapshots, the Cordis `agent/inbox/claimed` emit, turn boundaries and
 * an AgentToolRegistry-like dynamic tool pipeline (visibility at prepare time
 * → guard → execute).
 *
 * Importing this module also registers a Node resolve hook that lets the
 * TypeScript sources under src/ (which use `.js` specifiers) be imported
 * directly by Node's built-in type stripping.
 */
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';

let hooksRegistered = false;
export function registerTsSourceImports() {
  if (hooksRegistered) return;
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.endsWith('.js') && context.parentURL && context.parentURL.startsWith('file:')) {
          const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
          if (existsSync(candidate)) {
            return { url: candidate.href, shortCircuit: true, format: 'module-typescript' };
          }
        }
        throw error;
      }
    },
  });
}
registerTsSourceImports();

export const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2000;
  const intervalMs = options.intervalMs ?? 2;
  const start = Date.now();
  for (;;) {
    let value = false;
    try {
      value = await predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await delay(intervalMs);
  }
}

function makeError(message, code, name = 'MockDshError') {
  const error = new Error(message);
  error.code = code;
  error.name = name;
  return error;
}

function abortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

/* -------------------------------------------------------------------------- */
/* AgentToolRegistry-like fake                                                */
/* -------------------------------------------------------------------------- */

export class MockToolRegistry {
  constructor() {
    this.definitions = new Map();
    this.added = new WeakMap();
    this.guards = [];
    this.scopedGuards = new WeakMap();
    this.mounted = new WeakSet();
    this.mountedMode = new WeakMap();
    this.mountedCleanup = new WeakMap();
    this.agentEventLogs = new WeakMap();
    this.executeCalls = [];
    this.included = false;
    this.includeCalls = [];
    this.registerCalls = [];
    this.guardCalls = [];
    this.invocations = [];
    this.callSeq = 0;
  }

  register(tool) {
    this.registerCalls.push(tool);
    this.definitions.set(tool.name, tool);
    return () => {
      if (this.definitions.get(tool.name) === tool) this.definitions.delete(tool.name);
    };
  }

  /** ctx.tools.include(registry): the executor passes its port as the opaque registry handle. */
  include(registry) {
    this.included = true;
    this.includeCalls.push(registry);
    return () => {
      this.included = false;
    };
  }

  /** AgentToolRegistry.set(agent, names): per-exact-Agent visibility, unknown names throw. */
  set(agent, names) {
    if (agent === null || typeof agent !== 'object') throw new Error('registry.set requires an Agent object');
    if (!Array.isArray(names)) throw new Error('registry.set requires a name array');
    for (const name of names) {
      if (!this.definitions.has(name)) throw new Error(`cannot add unregistered tool "${name}" to an Agent`);
    }
    this.added.set(agent, new Set(names));
  }

  guard(fn) {
    this.guards.push(fn);
    return () => {
      const index = this.guards.indexOf(fn);
      if (index >= 0) this.guards.splice(index, 1);
    };
  }

  /** Agent-scope guard (the dedicated Agent registers its MOSS allowlist here). */
  guardScoped(agent, fn) {
    let record = this.scopedGuards.get(agent);
    if (!record) {
      record = [];
      this.scopedGuards.set(agent, record);
    }
    record.push(fn);
    return () => {
      const current = this.scopedGuards.get(agent);
      if (!current) return;
      const index = current.indexOf(fn);
      if (index >= 0) {
        current.splice(index, 1);
        this.pushAgentEvent(agent, 'guard-dispose');
      }
    };
  }

  scopedGuardCount(agent) {
    return this.scopedGuards.get(agent)?.length ?? 0;
  }

  /** Lifecycle ordering log for one Agent (handle/guard disposal). */
  pushAgentEvent(agent, event) {
    let log = this.agentEventLogs.get(agent);
    if (!log) {
      log = [];
      this.agentEventLogs.set(agent, log);
    }
    log.push(event);
  }

  agentEventsFor(agent) {
    return [...(this.agentEventLogs.get(agent) ?? [])];
  }

  /** agentPresets.mount(): make the preset's tools visible to this exact Agent. */
  mountAgent(agent, mode = 'native') {
    this.mounted.add(agent);
    this.mountedMode.set(agent, mode === 'ptc' ? 'ptc' : 'native');
    if (this.mountedCleanup.has(agent)) return;
    this.mountedCleanup.set(agent, () => {
      this.mounted.delete(agent);
    });
  }

  unmountAgent(agent) {
    this.mounted.delete(agent);
    this.mountedMode.delete(agent);
    const cleanup = this.mountedCleanup.get(agent);
    if (typeof cleanup === 'function') cleanup();
    this.mountedCleanup.delete(agent);
  }

  /** Synthetic root tool of a PTC-less mock PTC preset. */
  runCodeDefinition() {
    return {
      name: 'run_code',
      description: 'Programmatic tool calling entry point.',
      parameters: { type: 'object', properties: {}, additionalProperties: true },
    };
  }

  visibleNames(agent) {
    if (agent && this.mounted.has(agent)) {
      if (this.mountedMode.get(agent) === 'ptc') return ['run_code'];
      return [...this.definitions.keys()];
    }
    if (!this.included) return [];
    const names = this.added.get(agent);
    if (!names) return [];
    return [...names].filter((name) => this.definitions.has(name));
  }

  isVisible(agent, name) {
    return this.visibleNames(agent).includes(name);
  }

  /** DSH ctx.tools.get(name, agent): exact-Agent visibility truth. */
  get(name, agent) {
    if (agent !== undefined && !this.isVisible(agent, name)) return undefined;
    if (agent !== undefined && name === 'run_code' && this.mountedMode.get(agent) === 'ptc') {
      return this.definitions.get('run_code') ?? this.runCodeDefinition();
    }
    return this.definitions.get(name);
  }

  /** DSH ctx.tools.getAll(agent): the visible tool definitions for this Agent. */
  getAll(agent) {
    // Unscoped ctx.tools.getAll() (no Agent) lists the global registry.
    if (agent === undefined) return [...this.definitions.values()];
    // A PTC-mounted Agent sees only the `run_code` root; every other tool is a
    // binding (not a root definition, `get` returns undefined).
    if (this.mounted.has(agent) && this.mountedMode.get(agent) === 'ptc') {
      return [this.definitions.get('run_code') ?? this.runCodeDefinition()];
    }
    return this.visibleNames(agent)
      .map((name) => this.definitions.get(name))
      .filter((definition) => definition !== undefined);
  }

  buildExec(agent, name, args, options = {}) {
    const callId = options.callId ?? `call-${++this.callSeq}`;
    return {
      name,
      arguments: args,
      callId,
      rootCallId: callId,
      agent,
      toolStep: options.toolStep,
      parent: options.parent,
      signal: options.signal ?? new AbortController().signal,
    };
  }

  runGuards(exec) {
    const scoped = exec?.agent ? [...(this.scopedGuards.get(exec.agent) ?? [])] : [];
    for (const guard of [...this.guards, ...scoped]) {
      let result;
      try {
        result = guard(exec);
      } catch (error) {
        return { code: 'TOOL_DENIED', message: `guard threw: ${error?.message ?? String(error)}` };
      }
      if (result !== undefined) {
        const reason = typeof result === 'string' ? result : (result && typeof result.reason === 'string' ? result.reason : 'denied');
        return { code: 'TOOL_DENIED', message: reason };
      }
    }
    return undefined;
  }

  /**
   * DSH-like `ctx.tools.execute({ calls, agent, signal })` returning the
   * `{ results: [{ result }], additionalContexts, concluded }` batch shape.
   * Runs exact-Agent visibility, guards (global + Agent scope) and the body.
   */
  async execute(input = {}) {
    const calls = Array.isArray(input?.calls) ? input.calls : [];
    const agent = input?.agent;
    const results = [];
    for (const call of calls) {
      const name = typeof call?.name === 'string' ? call.name : '';
      const rawArgs = typeof call?.arguments === 'string' ? call.arguments : '{}';
      let args;
      try {
        args = rawArgs.trim().length === 0 ? {} : JSON.parse(rawArgs);
      } catch {
        results.push({
          callId: call?.id,
          name,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Error: invalid JSON arguments' }],
            error: { message: 'invalid JSON arguments', info: { name: 'MockError', code: 'INVALID_ARGUMENTS' } },
          },
        });
        continue;
      }
      this.executeCalls.push({ agent, name, args, callId: call?.id });
      const definition = this.get(name, agent);
      if (!definition) {
        results.push({
          callId: call?.id,
          name,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: tool "${name}" is not available to this Agent` }],
            error: {
              message: `tool "${name}" is not available to this Agent`,
              info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
            },
          },
        });
        continue;
      }
      const exec = this.buildExec(agent, name, args, { signal: input?.signal, callId: call?.id });
      const denied = this.runGuards(exec);
      this.guardCalls.push({ agent, name, denied });
      if (denied) {
        results.push({
          callId: call?.id,
          name,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${denied.message}` }],
            error: {
              message: denied.message,
              ...(denied.info !== undefined ? { info: denied.info } : {}),
            },
          },
        });
        continue;
      }
      if (input?.signal?.aborted) {
        results.push({
          callId: call?.id,
          name,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Error: aborted' }],
            error: { message: 'aborted', info: { name: 'AbortError', code: 'ABORTED' } },
          },
        });
        continue;
      }
      try {
        const value = await definition.execute(args, exec);
        let content;
        let canonical = value;
        if (value !== null && typeof value === 'object' && Array.isArray(value.__content)) {
          content = value.__content;
          canonical = Object.prototype.hasOwnProperty.call(value, '__value') ? value.__value : '';
        } else if (typeof value === 'string') {
          content = [{ type: 'text', text: value }];
        } else {
          content = [{ type: 'text', text: value === undefined ? '' : JSON.stringify(value) }];
        }
        results.push({ callId: call?.id, name, result: { isError: false, value: canonical, content } });
      } catch (error) {
        const message = error?.message ?? String(error);
        let info = error && typeof error.info === 'object' && error.info !== null ? error.info : undefined;
        if (info === undefined && error && error.name === 'ApprovalError') {
          info = { name: 'ApprovalError', code: typeof error.code === 'string' ? error.code : 'APPROVAL_UNAVAILABLE' };
        }
        if (info === undefined && error && typeof error.code === 'string') {
          info = { name: typeof error.name === 'string' ? error.name : 'MockError', code: error.code };
        }
        results.push({
          callId: call?.id,
          name,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${message}` }],
            error: { message, ...(info !== undefined ? { info } : {}) },
          },
        });
      }
    }
    return { results, additionalContexts: [], concluded: false };
  }

  /**
   * Normal call pipeline: prepare checks the Agent's current visibility (a
   * revoked/late call fails UNKNOWN_TOOL before any guard or body runs), then
   * guards, then the tool body.
   */
  async invoke(agent, name, args, options = {}) {
    const definition = this.definitions.get(name);
    const visible = this.included && this.isVisible(agent, name);
    this.invocations.push({ kind: 'invoke', agent, name, args, visible });
    if (!definition || !visible) {
      return { ok: false, error: { code: 'UNKNOWN_TOOL', message: `tool "${name}" is not available to this Agent` } };
    }
    return this.dispatch(definition, agent, name, args, options);
  }

  /**
   * Defense-in-depth probe: runs guards + body even when the registry no
   * longer offers the tool (e.g. a captured declaration from the same step).
   */
  async invokeBypassingRegistry(agent, name, args, options = {}) {
    const definition = this.definitions.get(name);
    this.invocations.push({ kind: 'bypass', agent, name, args });
    if (!definition) return { ok: false, error: { code: 'UNKNOWN_TOOL', message: `tool "${name}" is not registered` } };
    return this.dispatch(definition, agent, name, args, options);
  }

  async dispatch(definition, agent, name, args, options = {}) {
    const exec = this.buildExec(agent, name, args, options);
    const denied = this.runGuards(exec);
    this.guardCalls.push({ agent, name, denied });
    if (denied) return { ok: false, error: denied };
    try {
      const value = await definition.execute(args, exec);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: { code: 'TOOL_ERROR', message: error?.message ?? String(error) } };
    }
  }
}

/* -------------------------------------------------------------------------- */
/* createMockDsh                                                              */
/* -------------------------------------------------------------------------- */

export function createMockDsh(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  let clock = nowFn();
  const now = () => {
    if (options.now) return options.now();
    clock += 1;
    return clock;
  };
  const calls = {
    list: [],
    create: [],
    resolveAgent: [],
    prompt: [],
    state: [],
    updateQueue: [],
    cancel: [],
    wait: [],
    observeEvent: [],
    events: [],
  };

  const records = new Map();
  let msgSeq = 0;
  let createdSeq = 0;
  let turnSeqGlobal = 0;

  // --- titles snapshots ---------------------------------------------------
  const snapshots = { ...(options.snapshots ?? {}) };
  const rejectedTitles = new Set(options.rejectedTitles ?? []);
  const titleCalls = [];
  const titles = {
    async readTitleSnapshots(ids, signal) {
      throwIfAborted(signal);
      titleCalls.push([...ids]);
      if (typeof options.readTitles === 'function') return options.readTitles(ids, { snapshots, rejectedTitles });
      return ids.map((sessionId) => {
        if (rejectedTitles.has(sessionId)) {
          return { sessionId, status: 'rejected', reason: makeError('snapshot failed', 'snapshot/rejected') };
        }
        const title = snapshots[sessionId];
        return { sessionId, status: 'fulfilled', value: title !== undefined && title !== null ? { title: { title } } : {} };
      });
    },
  };

  // --- agents (live Agent identity + turn boundary + Cordis claim emit) ---
  const claimListeners = new Set();
  const sessionEventListeners = new Set();
  const boundaryBySession = new Map();
  const agentsEmit = [];
  const createdAgents = [];
  const disposedAgents = [];
  const initiatorCalls = [];
  const presetResolveCalls = [];
  const presetMountCalls = [];
  /** Every `agent.steer(message)` call: { sessionId, agent, message, target }. */
  const steerCalls = [];
  /**
   * DSH driver turn reservation: `turn()` runs inside a live `running` phase
   * (with its own abort controller). Idle/maintenance agents have no open turn.
   */
  function markAgentRunning(agent, turn) {
    if (!agent || typeof agent !== 'object') return;
    if (!('phase' in agent)) return;
    agent.phase = { kind: 'running', abort: new AbortController(), turn, step: 0, wakeRequested: false };
  }
  function makeAgent(sessionId) {
    const agent = {
      id: `agent:${sessionId}`,
      sessionId,
      kind: 'mock-agent',
      // Mirrors DSH ReactLoopAgent: `phase` is idle until a driver/turn starts.
      phase: { kind: 'idle', lastTurn: 0 },
    };
    // DSH `Agent.status`: 'running' only while a driver phase is active; both
    // `idle` and `maintenance` report 'idle'.
    Object.defineProperty(agent, 'status', {
      enumerable: true,
      configurable: true,
      get() {
        const kind = agent.phase && typeof agent.phase === 'object' ? agent.phase.kind : 'idle';
        return kind === 'idle' || kind === 'maintenance' ? 'idle' : 'running';
      },
    });
    agent.session = { id: sessionId, sessionId, agent };
    /**
     * DSH `Agent.steer(message)` = `send(msg, 'next-step', true)`:
     *  - normal running phase: next-step inbox of the SAME turn, claimed at
     *    the next step boundary (`claimSteer`). It never opens a turn itself.
     *  - idle Agent: `wakeDriver()` opens a BRAND-NEW turn immediately and
     *    claims the message there (a ghost turn: no TaskRecord owns it).
     *  - already-aborted running phase / maintenance: the waking input is
     *    re-targeted to `next-turn` and a wake is latched (`wakeRequested`);
     *    at convergence (`endTurn`) the driver opens a brand-new turn when the
     *    next-turn inbox still holds a message.
     */
    agent.steer = (message) => {
      const record = records.get(sessionId);
      const phase = agent.phase && typeof agent.phase === 'object' ? agent.phase : undefined;
      const wakingAfterAbort = !!phase && phase.kind !== 'idle' && phase.abort?.signal?.aborted === true;
      const target = !phase || phase.kind === 'idle' || phase.kind === 'maintenance' || wakingAfterAbort
        ? 'next-turn'
        : 'next-step';
      steerCalls.push({ sessionId, agent, message, target });
      if (!record) return;
      if (target === 'next-step') {
        record.nextStepInbox.push(message);
        return;
      }
      record.nextTurnInbox.push(message);
      if (phase && phase.kind !== 'idle') {
        // Maintenance / aborted driver cannot deliver the wake now: latch it.
        phase.wakeRequested = true;
        return;
      }
      // Idle wake: opens the new turn boundary right away.
      openWokenTurn(record);
    };
    /**
     * DSH `Agent.cancel(cause, options)`: aborts the running phase; clears the
     * inbox (next-turn AND next-step) unless `options.keepInbox === true`,
     * mirroring real `agent.cancel()` (`if (!options.keepInbox) inbox.clear()`).
     * `sessionController.cancel()` passes `keepInbox: true`, so the pending
     * inbox survives a controller cancel (and a later turn can claim it).
     */
    agent.abort = (cause = { kind: 'user' }, options = {}) => {
      const record = records.get(sessionId);
      if (record && options?.keepInbox !== true) {
        record.nextStepInbox.length = 0;
        record.nextTurnInbox.length = 0;
      }
      const phase = agent.phase;
      if (phase && typeof phase === 'object' && phase.kind !== 'idle') {
        phase.wakeRequested = false;
        if (phase.abort && phase.abort.signal && !phase.abort.signal.aborted) phase.abort.abort(cause);
      }
    };
    return agent;
  }
  function boundaryOf(sessionId) {
    let boundary = boundaryBySession.get(sessionId);
    if (!boundary) {
      boundary = { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 };
      boundaryBySession.set(sessionId, boundary);
    }
    return boundary;
  }
  function resolveSessionFromArg(sessionArg) {
    if (sessionArg && typeof sessionArg === 'object') {
      const id = sessionArg.sessionId ?? sessionArg.id ?? sessionArg.session?.sessionId;
      if (typeof id === 'string') return records.get(id);
    }
    return undefined;
  }
  const agents = {
    get(sessionId) {
      const record = records.get(sessionId);
      if (!record) return undefined;
      return record.agent;
    },
    turnBoundaryOf(sessionArg) {
      // Real rc.4 `agents.turnBoundaryOf(session: Session)` reads a real Session
      // object (`agent.session`); a sessionId string (or unknown object) throws
      // rather than being silently tolerated.
      if (sessionArg === null || typeof sessionArg !== 'object') {
        throw new TypeError('turnBoundaryOf expects a Session object (agent.session), not a string');
      }
      const record = resolveSessionFromArg(sessionArg);
      if (!record) throw new TypeError('turnBoundaryOf: unknown Session object');
      return { ...boundaryOf(record.sessionId) };
    },
    on(event, handler) {
      if (event !== 'agent/inbox/claimed') throw new Error(`mock agents.on: unsupported event ${event}`);
      claimListeners.add(handler);
      return () => {
        claimListeners.delete(handler);
      };
    },
    /** Synchronous Cordis `session/event` hook: (session, event) in the same tick as the append. */
    onSessionEvent(handler) {
      if (typeof handler !== 'function') throw new TypeError('onSessionEvent requires a handler function');
      sessionEventListeners.add(handler);
      return () => {
        sessionEventListeners.delete(handler);
      };
    },
    /**
     * DSH ctx.agents.create({ sessionId, meta, setup }) -> { agent, dispose }.
     * The mock Agent carries `runMaintenance`, and its setup context exposes
     * Agent-scoped `tools.guard()` / `tools.register()`.
     */
    async create(options = {}) {
      const sessionId = typeof options.sessionId === 'string' && options.sessionId.length > 0
        ? options.sessionId
        : `mock-direct-agent-${createdAgents.length + 1}`;
      const agent = {
        id: sessionId,
        sessionId,
        kind: 'mock-dedicated-agent',
        status: 'idle',
        disposed: false,
        _maintenance: new Set(),
        _maintenancePhase: null,
      };
      agent.session = { id: sessionId, sessionId, agent };
      // Real DSH runMaintenance is a non-async, per-Agent mutually exclusive
      // phase: a busy Agent throws synchronously and only task settlement
      // returns the phase to idle (cancel merely aborts its signal).
      agent.runMaintenance = (task) => {
        if (agent.disposed) throw new Error(`agent "${sessionId}" lifecycle disposed`);
        if (agent._maintenancePhase !== null) throw new Error(`agent "${sessionId}" already has active work`);
        if (typeof task !== 'function') throw new TypeError('runMaintenance requires a task function');
        const controller = new AbortController();
        agent._maintenancePhase = controller;
        agent._maintenance.add(controller);
        return (async () => {
          try {
            return await task(controller.signal);
          } finally {
            agent._maintenance.delete(controller);
            if (agent._maintenancePhase === controller) agent._maintenancePhase = null;
          }
        })();
      };
      const agentCtx = {
        agent,
        tools: {
          guard(fn) {
            return tools.guardScoped(agent, fn);
          },
          register(definition) {
            return tools.register(definition);
          },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      };
      const record = { sessionId, options, agent, agentCtx, disposed: false, handle: null };
      createdAgents.push(record);
      try {
        if (typeof options.setup === 'function') await options.setup(agentCtx);
      } catch (error) {
        agent.disposed = true;
        record.disposed = true;
        throw error;
      }
      const dispose = async () => {
        if (record.disposed) return;
        record.disposed = true;
        agent.disposed = true;
        tools.pushAgentEvent(agent, 'handle-dispose');
        for (const controller of [...agent._maintenance]) {
          try {
            controller.abort(new Error('agent disposed'));
          } catch {
            /* ignore */
          }
        }
        agent._maintenance.clear();
        tools.unmountAgent(agent);
        disposedAgents.push(sessionId);
      };
      record.handle = { agent, dispose };
      return record.handle;
    },
    /** DSH ctx.agents.withInitiator(agent, operation). */
    withInitiator(agent, operation) {
      initiatorCalls.push(agent);
      return operation();
    },
  };
  function fireClaim(payload) {
    agentsEmit.push(payload);
    for (const handler of [...claimListeners]) {
      try {
        handler(payload);
      } catch {
        // listener errors are the listener's concern
      }
    }
  }

  /**
   * DSH driver wake (`wakeDriver() -> kick() -> turn()`): open a brand-new
   * turn for the pending next-turn inbox: running phase, `turn/start`, claim
   * every waking message (`agent/inbox/claimed` + `user/message`), then the
   * first `step/start`. The turn stays open until the test ends it.
   */
  function openWokenTurn(record) {
    const agent = record.agent;
    const pending = record.nextTurnInbox.splice(0, record.nextTurnInbox.length);
    if (pending.length === 0) return undefined;
    const turn = record.turnCounter + 1;
    markAgentRunning(agent, turn);
    setRunning(record.sessionId, true);
    emit(record.sessionId, 'turn/start', { turn });
    for (const message of pending) {
      if (agent) fireClaim({ agent, message, turn });
      emit(record.sessionId, 'user/message', message);
    }
    emit(record.sessionId, 'step/start', { turn, step: 1 });
    return turn;
  }

  // --- sessions -----------------------------------------------------------
  function projectionsFor(init) {
    if (init.titleProjection === false) return undefined;
    if (Object.prototype.hasOwnProperty.call(init, 'projectionTitle')) {
      return { values: { title: init.projectionTitle } };
    }
    if (typeof init.title === 'string') return { values: { title: init.title } };
    return undefined;
  }

  function addSession(init) {
    const sessionId = init.sessionId;
    const record = {
      sessionId,
      title: init.title,
      updatedAt: init.updatedAt ?? now(),
      running: init.running === true,
      blank: init.blank === true,
      origin: init.origin,
      parentSessionId: init.parentSessionId,
      cwd: init.cwd,
      workspaceId: init.workspaceId,
      agentAvailable: init.agentAvailable !== false,
      projections: projectionsFor(init),
      agent: init.agent !== undefined ? init.agent : makeAgent(sessionId),
      cursor: -1,
      events: [],
      queue: Array.isArray(init.queue) ? init.queue.map((item) => ({ ...item })) : init.queue === null ? null : [],
      pendingInput: Array.isArray(init.pendingInput) ? [...init.pendingInput] : [],
      observers: new Set(),
      waiters: new Set(),
      promptSeen: new Set(),
      promptHandler: init.onPrompt,
      cancelHandler: init.onCancel,
      waitOverrides: [...(init.waitOverrides ?? [])],
      turnCounter: init.lastTurn ?? 0,
      openTurn: undefined,
      frozenSummary: null,
      /** Messages inserted into DSH's next-step inbox via `agent.steer()`. */
      nextStepInbox: [],
      /** Messages parked in DSH's next-turn inbox (aborted/idle/maintenance wakes). */
      nextTurnInbox: [],
    };
    records.set(sessionId, record);
    boundaryOf(sessionId).lastTurn = init.lastTurn ?? 0;
    if (record.agent && typeof record.agent === 'object' && record.agent.phase && typeof record.agent.phase === 'object' && record.agent.phase.kind === 'idle') {
      record.agent.phase = { kind: 'idle', lastTurn: init.lastTurn ?? 0 };
    }
    return record;
  }

  const initialSessions = options.sessions ?? [];
  for (const init of initialSessions) addSession(init);
  createdSeq = initialSessions.length;

  function getRecord(sessionId) {
    const record = records.get(sessionId);
    if (!record) throw makeError(`unknown mock session "${sessionId}"`, 'mock/unknown-session');
    return record;
  }

  function summaryOf(record) {
    const summary = {
      agentAvailable: record.agentAvailable === true && record.agent !== undefined,
      formatStatus: 'current',
      sessionId: record.sessionId,
      updatedAt: record.updatedAt,
      running: record.running === true,
      blank: record.blank === true,
    };
    if (record.parentSessionId !== undefined) summary.parentSessionId = record.parentSessionId;
    if (record.origin !== undefined) summary.origin = record.origin;
    if (record.cwd !== undefined) summary.cwd = record.cwd;
    if (record.projections !== undefined) summary.projections = structuredClone(record.projections);
    return summary;
  }

  function notifyWaiters(record) {
    for (const resolve of [...record.waiters]) resolve(true);
    record.waiters.clear();
  }

  function waitForChange(record, timeoutMs, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) {
        resolve(false);
        return;
      }
      let settled = false;
      let timer;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        record.waiters.delete(onChange);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onChange = () => finish(true);
      const onAbort = () => finish(false);
      record.waiters.add(onChange);
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function makeState(record) {
    // Real rc.4 `sessionController.state().queue` lists the live Agent's whole
    // inbox (`queueItems(agent)`): next-turn items as placement 'queued', plus
    // `inbox.nextStep` items as placement 'steering' (source.kind === 'user')
    // or 'context' (everything else, e.g. this plugin's voice supplement).
    // A steered message therefore stays visible in `state().queue` (with its
    // id/content) until it is claimed or removed via updateQueue.
    const queued = Array.isArray(record.queue)
      ? record.queue.map((item) => ({ ...item, content: [...item.content] }))
      : null;
    const nextStep = queued === null
      ? []
      : record.nextStepInbox.map((message) => ({
          id: message.id,
          placement: message.source?.kind === 'user' ? 'steering' : 'context',
          content: (Array.isArray(message.content) ? message.content : []).map((part) => ({ ...part })),
        }));
    return {
      cursor: record.cursor,
      // Real rc.4 session-controller state: a live Agent is ALWAYS active:true
      // (the Agent exists), while `running` independently reflects
      // `agent.status === 'running'`. An idle live Agent is {active:true,running:false}.
      active: record.agent !== undefined && record.agent !== null && record.agentAvailable !== false,
      running: record.running === true,
      queue: queued === null ? null : [...queued, ...nextStep],
      pendingInput: [...record.pendingInput],
    };
  }

  function makeWaitResult(reason, record, req) {
    const afterSeq = typeof req.afterSeq === 'number' ? req.afterSeq : -1;
    const maxMessages = typeof req.maxMessages === 'number' ? req.maxMessages : 50;
    const eligible = record.events.filter((event) => event.type === 'assistant/message' && event.seq > afterSeq);
    const selected = eligible.slice(-maxMessages).reverse();
    return {
      reason,
      state: makeState(record),
      output: {
        // Newest-first assistant records, only an auxiliary hint; never used as the attributed result.
        records: selected.map((event) => ({ type: 'event', event: structuredClone(event) })),
        truncated: eligible.length > selected.length,
      },
    };
  }

  function deliverEvent(record, event) {
    for (const observer of [...record.observers]) {
      if (observer.closed) continue;
      const frame = { type: 'event', event };
      if (observer.waiters.length > 0) {
        const resolve = observer.waiters.shift();
        resolve({ value: frame, done: false });
      } else {
        observer.queue.push(frame);
      }
    }
  }

  function closeObserver(record, observer) {
    if (observer.closed) return;
    observer.closed = true;
    observer.queue.length = 0;
    record.observers.delete(observer);
    for (const resolve of observer.waiters.splice(0)) resolve({ value: undefined, done: true });
  }

  function emit(sessionId, type, data, extra = {}) {
    const record = getRecord(sessionId);
    const seq = record.cursor + 1;
    record.cursor = seq;
    const event = { type, seq, time: now(), data, ...extra };
    record.events.push(event);
    const boundary = boundaryOf(sessionId);
    if (type === 'turn/start') {
      boundary.openTurnStartSeq = seq;
      boundary.lastTurn = data.turn;
      record.openTurn = data.turn;
      record.turnCounter = Math.max(record.turnCounter, data.turn);
    } else if (type === 'turn/end') {
      boundary.openTurnStartSeq = null;
      if (record.openTurn === data.turn) record.openTurn = undefined;
    } else if (type === 'step/start') {
      boundary.lastStepStartSeq = seq;
      boundary.lastStepBoundary = { kind: 'start', seq };
    } else if (type === 'step/end') {
      boundary.lastStepBoundary = { kind: 'end', seq };
    }
    // Cordis `session/event` is emitted synchronously with the durable append,
    // before the agent can continue to the next step / next turn.
    const sessionObject = record.agent !== null && typeof record.agent === 'object' ? record.agent.session : undefined;
    for (const listener of [...sessionEventListeners]) {
      try {
        listener(sessionObject, event);
      } catch {
        // listener errors are the listener's concern
      }
    }
    deliverEvent(record, event);
    notifyWaiters(record);
    return event;
  }

  function setRunning(sessionId, running) {
    const record = getRecord(sessionId);
    record.running = running === true;
    if (record.running) record.blank = false;
    record.updatedAt = now();
    notifyWaiters(record);
  }

  function setPendingInput(sessionId, kinds) {
    const record = getRecord(sessionId);
    record.pendingInput = Array.isArray(kinds) ? [...kinds] : [];
    notifyWaiters(record);
  }

  function setQueue(sessionId, items) {
    const record = getRecord(sessionId);
    record.queue = items === null ? null : Array.isArray(items) ? items.map((item) => ({ ...item, content: [...(item.content ?? [])] })) : [];
    notifyWaiters(record);
  }

  // --- pause-aware wait ---------------------------------------------------
  async function waitImpl(record, req, signal) {
    throwIfAborted(signal);
    calls.wait.push({ sessionId: record.sessionId, ...req });
    if (record.waitOverrides.length > 0) {
      const override = record.waitOverrides.shift();
      if (override === 'timeout') {
        if (record.running && record.pendingInput.length === 0) {
          // a real wait would have blocked until timeoutMs; keep it immediate for tests but still a timeout
          return makeWaitResult('timeout', record, req);
        }
        return makeWaitResult('timeout', record, req);
      }
      if (override === 'throw-timeout') {
        throw makeError('session/wait-timeout', 'session/wait-timeout');
      }
      if (override === 'throw-observation-ended') {
        throw makeError('session/observation-ended', 'session/observation-ended');
      }
      if (override === 'input-required') {
        return makeWaitResult('input-required', record, req);
      }
      if (override && typeof override === 'object' && typeof override.reason === 'string') {
        return makeWaitResult(override.reason, record, req);
      }
    }
    const timeoutMs = typeof req.timeoutMs === 'number' ? req.timeoutMs : 30000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      throwIfAborted(signal);
      if (record.pendingInput.length > 0) return makeWaitResult('input-required', record, req);
      if (!record.running) return makeWaitResult('idle', record, req);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return makeWaitResult('timeout', record, req);
      const changed = await waitForChange(record, remaining, signal);
      throwIfAborted(signal);
      if (!changed) return makeWaitResult('timeout', record, req);
    }
  }

  // --- workspaces ---------------------------------------------------------
  const archived = [...(options.archivedSessionIds ?? [])];
  // v3 workspace shape support (DSH 0.4.0-alpha.1+, including rc.1):
  // `workspaceEnvironments` is a Map or plain object of environmentId -> main
  // directory, or a function (which may throw, like the real registry's
  // EnvironmentUnknownError). When omitted the mock registry has no
  // `environments` member (legacy 0.3.x / pre-tag local tree / mock-only
  // registry shape); every real 0.4.0-alpha.1+ registry exposes `environments`.
  const environmentUnknownError = (id) => {
    const error = makeError(`no environment has the id '${id}'`, 'ENVIRONMENT_UNKNOWN');
    error.name = 'EnvironmentUnknownError';
    return error;
  };
  const workspaceEnvironmentDirectories = options.workspaceEnvironments;
  const environments = workspaceEnvironmentDirectories === undefined
    ? undefined
    : {
        mainDirectory(id) {
          if (typeof workspaceEnvironmentDirectories === 'function') return workspaceEnvironmentDirectories(id);
          if (workspaceEnvironmentDirectories instanceof Map) {
            if (workspaceEnvironmentDirectories.has(id)) return workspaceEnvironmentDirectories.get(id);
            throw environmentUnknownError(id);
          }
          if (workspaceEnvironmentDirectories !== null
            && typeof workspaceEnvironmentDirectories === 'object'
            && Object.prototype.hasOwnProperty.call(workspaceEnvironmentDirectories, id)) {
            return workspaceEnvironmentDirectories[id];
          }
          throw environmentUnknownError(id);
        },
      };
  const workspaces = (options.workspaces ?? []).map((ws) => {
    const sessionIds = ws.sessionIds !== undefined
      ? [...ws.sessionIds]
      : [...records.values()].filter((record) => record.workspaceId === ws.id).map((record) => record.sessionId);
    const record = { id: ws.id, title: ws.title, sessionIds };
    if (ws.path !== undefined) record.path = ws.path;
    if (ws.defaultEnvironmentId !== undefined) record.defaultEnvironmentId = ws.defaultEnvironmentId;
    return record;
  });
  /**
   * Directory for a newly created workspace session. Mirrors real DSH
   * 0.4.0-alpha.1+ create: a workspace whose `defaultEnvironmentId` cannot be
   * resolved (missing registry service, unknown id, throwing or unusable read)
   * throws `EnvironmentUnknownError` instead of silently creating a cwd-less
   * session. A non-empty legacy `path` keeps priority (merged legacy/mock-only
   * fixture shape).
   */
  const workspaceDirectoryOrThrow = (ws) => {
    if (!ws) return undefined;
    if (typeof ws.path === 'string' && ws.path.trim().length > 0) return ws.path;
    const environmentId = ws.defaultEnvironmentId;
    if (typeof environmentId !== 'string' || environmentId.trim().length === 0) return undefined;
    if (environments === undefined) throw environmentUnknownError(environmentId);
    let directory;
    try {
      directory = environments.mainDirectory(environmentId);
    } catch {
      throw environmentUnknownError(environmentId);
    }
    if (typeof directory !== 'string' || directory.trim().length === 0) {
      throw environmentUnknownError(environmentId);
    }
    return directory;
  };
  const workspaceRegistry = {
    list() {
      return workspaces.map((ws) => ({ ...ws, sessionIds: [...ws.sessionIds] }));
    },
    get archivedSessionIds() {
      return archived;
    },
    ...(environments !== undefined ? { environments } : {}),
  };

  // --- prompt handlers / cancel handlers ----------------------------------
  const promptHandlers = [];
  const cancelHandlers = [];
  function onPrompt(handler) {
    promptHandlers.push(handler);
  }
  function onCancel(handler) {
    cancelHandlers.push(handler);
  }

  // --- session controller port --------------------------------------------
  const sessionsPort = {
    async list(request, signal) {
      throwIfAborted(signal);
      calls.list.push({ request });
      return { items: [...records.values()].map(summaryOf) };
    },
    // Real rc.4 signatures: create(request), resolveAgent(sessionId),
    // updateQueue(request), cancel(request) take NO AbortSignal. The mock no
    // longer pretends to abort them via signal (that masked real TOCTOU gaps).
    async create(request) {
      calls.create.push(structuredClone(request));
      if (typeof options.create === 'function') return options.create(request, { dsh: harness, now });
      if (options.createError) throw options.createError;
      const ws = request.workspaceId !== undefined
        ? workspaces.find((item) => item.id === request.workspaceId)
        : undefined;
      if (request.workspaceId !== undefined && !ws) {
        throw makeError(`workspace "${request.workspaceId}" not found`, 'workspace/not-found');
      }
      // Real DSH 0.4.0-alpha.1+ (v3) create throws when the workspace's default
      // environment cannot be resolved.
      const workspaceDirectory = workspaceDirectoryOrThrow(ws);
      const sessionId = options.createdSessionId ?? `sess-new-${++createdSeq}`;
      addSession({
        sessionId,
        title: undefined,
        blank: true,
        cwd: request.cwd ?? workspaceDirectory,
        workspaceId: request.workspaceId,
        updatedAt: now(),
      });
      // Real DSH attaches a workspace-created session to that workspace.
      if (ws && !ws.sessionIds.includes(sessionId)) ws.sessionIds.unshift(sessionId);
      return { sessionId };
    },
    async resolveAgent(sessionId) {
      calls.resolveAgent.push(sessionId);
      if (typeof options.resolveAgent === 'function') return options.resolveAgent(sessionId, { dsh: harness });
      const record = records.get(sessionId);
      if (!record) return { error: makeError(`session "${sessionId}" not found`, 'session/not-found') };
      if (record.agentAvailable === false || record.agent === undefined) {
        return { error: makeError('目标会话当前没有可用的 live Agent', 'session/agent-unavailable') };
      }
      return { agent: record.agent };
    },
    async prompt(request, signal) {
      throwIfAborted(signal);
      calls.prompt.push(structuredClone(request));
      const record = getRecord(request.sessionId);
      if (record.promptSeen.has(request.requestId)) return { accepted: true };
      record.promptSeen.add(request.requestId);
      const item = {
        id: `msg-${++msgSeq}`,
        rpcId: request.requestId,
        placement: 'queued',
        content: request.content.map((part) => ({ ...part })),
      };
      if (Array.isArray(record.queue)) record.queue.push(item);
      notifyWaiters(record);
      const text = request.content.map((part) => part.text ?? '').join('\n');
      const handlers = [...promptHandlers, ...(typeof record.promptHandler === 'function' ? [record.promptHandler] : [])];
      for (const handler of handlers) {
        try {
          const out = handler({ sessionId: request.sessionId, requestId: request.requestId, text, request, item, dsh: harness });
          if (out && typeof out.then === 'function') out.catch(() => {});
        } catch {
          // a throwing prompt handler is a broken test script, surfaced through missing outcomes
        }
      }
      return { accepted: true };
    },
    async state(request, signal) {
      throwIfAborted(signal);
      calls.state.push(request.sessionId);
      const record = getRecord(request.sessionId);
      return makeState(record);
    },
    async updateQueue(request) {
      calls.updateQueue.push(structuredClone(request));
      const record = getRecord(request.sessionId);
      if (record.queue === null) throw makeError('session is cold; queue item not found', 'session/queue-item-not-found');
      const index = record.queue.findIndex((item) => item.id === request.itemId);
      if (index >= 0) {
        if (request.action?.kind === 'remove') record.queue.splice(index, 1);
        record.updatedAt = now();
        notifyWaiters(record);
        return { accepted: true };
      }
      // DSH `updateQueue` locates the item across BOTH inboxes (next-turn and
      // next-step): a steered next-step message is removable by its message id.
      // Unknown ids throw the real `session/queue-item-not-found` RemoteError.
      const stepIndex = record.nextStepInbox.findIndex((message) => message.id === request.itemId);
      if (stepIndex < 0) throw makeError(`queue item "${request.itemId}" not found`, 'session/queue-item-not-found');
      if (request.action?.kind === 'remove') record.nextStepInbox.splice(stepIndex, 1);
      record.updatedAt = now();
      notifyWaiters(record);
      return { accepted: true };
    },
    async cancel(request) {
      calls.cancel.push(structuredClone(request));
      const record = getRecord(request.sessionId);
      if (typeof options.cancel === 'function') return options.cancel(request, record, { dsh: harness });
      if (record.agent === undefined || record.agentAvailable === false) {
        throw makeError(`session "${request.sessionId}" is not live`, 'session/not-found');
      }
      if (record.cold === true) throw makeError(`session "${request.sessionId}" is not live`, 'session/not-found');
      if (record.cancelError) throw record.cancelError;
      if (record.subagentOrigin === true || record.origin === 'subagent') {
        throw makeError('session is a subagent session', 'session/agent-busy');
      }
      // Real DSH: `sessionController.cancel()` aborts the live Agent's phase
      // (`agent.cancel({kind:'user'}, {keepInbox:true})`) synchronously and
      // RETAINS the pending inbox (next-turn AND next-step); the turn then
      // converges to `turn/end` asynchronously. Between the two, `agent.status`
      // is still 'running' and the turn boundary is still open. A next-step
      // supplement left in the retained inbox would be claimed by the next
      // turn's preStep (e.g. another task's prompt).
      if (record.agent && typeof record.agent === 'object' && typeof record.agent.abort === 'function') {
        record.agent.abort({ kind: 'user' }, { keepInbox: true });
      }
      const handlers = [...cancelHandlers, ...(typeof record.cancelHandler === 'function' ? [record.cancelHandler] : [])];
      for (const handler of handlers) {
        try {
          const out = handler({ sessionId: request.sessionId, record, dsh: harness });
          if (out && typeof out.then === 'function') await out;
        } catch {
          // ignore scripted cancel handler failures
        }
      }
      return { accepted: true };
    },
    async wait(request, signal) {
      return waitImpl(getRecord(request.sessionId), request, signal);
    },
    /**
     * Cold-safe chronological history page (mirrors rc.4 events(request, signal)
     * with the backwards pagination + turnWindow stop rule of the real
     * controller). Used by the executor to back-fill an already-open turn.
     */
    async events(request, signal) {
      throwIfAborted(signal);
      calls.events.push(structuredClone(request));
      const record = getRecord(request.address.sessionId);
      const cursor = typeof request.throughSeq === 'number' ? request.throughSeq : record.cursor;
      let end = cursor + 1;
      if (typeof request.beforeSeq === 'number') end = Math.min(end, request.beforeSeq);
      const before = record.events.filter((event) => event.seq < end && event.seq <= cursor);
      const maxMessages = typeof request.maxMessages === 'number' && request.maxMessages > 0 ? request.maxMessages : 50;
      const turnWindow = request.turnWindow;
      const MESSAGE_TYPES = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result']);
      let count = 0;
      let turns = 0;
      let cut = 0;
      for (let index = before.length - 1; index >= 0; index--) {
        const event = before[index];
        if (turnWindow && event.type === 'turn/start') {
          turns += 1;
          if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
            cut = index;
            break;
          }
        }
        const isAppendMessage = MESSAGE_TYPES.has(event.type) && (event.surfaceOp === undefined || event.surfaceOp === 'append');
        if (!isAppendMessage) continue;
        count += 1;
        if (count >= maxMessages) {
          cut = index;
          break;
        }
      }
      const selected = before.slice(cut);
      return {
        cursor,
        records: selected.map((event) => ({ type: 'event', event: structuredClone(event) })),
        hasMore: cut > 0,
      };
    },
    observeEvent(request, signal) {
      calls.observeEvent.push(structuredClone(request));
      const record = getRecord(request.address.sessionId);
      const observer = { queue: [{ type: 'ready' }], waiters: [], closed: false };
      record.observers.add(observer);
      if (signal) {
        if (signal.aborted) closeObserver(record, observer);
        else signal.addEventListener('abort', () => closeObserver(record, observer), { once: true });
      }
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (observer.queue.length > 0) return Promise.resolve({ value: observer.queue.shift(), done: false });
              if (observer.closed) return Promise.resolve({ value: undefined, done: true });
              return new Promise((resolve) => observer.waiters.push(resolve));
            },
            return() {
              closeObserver(record, observer);
              return Promise.resolve({ value: undefined, done: true });
            },
          };
        },
      };
    },
    async projections() {
      return null;
    },
  };

  // --- settings port ------------------------------------------------------
  const allowed = [...(options.allowed ?? [])];
  let currentTarget = options.currentTarget ?? null;
  const settings = {
    getAllowedSessionIds() {
      return [...allowed];
    },
    addAllowedSession(id) {
      if (typeof id === 'string' && id.length > 0 && !allowed.includes(id)) allowed.push(id);
    },
    getCurrentTarget() {
      return currentTarget;
    },
    setCurrentTarget(id) {
      currentTarget = id ?? null;
    },
    // Optional: only present when the test configures the preset setting, so
    // every other test keeps the legacy "no agentPreset" create request.
    ...(options.sessionCreatePreset !== undefined
      ? { getSessionCreatePreset: () => options.sessionCreatePreset }
      : {}),
    // Optional preset pre-create probe (manager capability in production).
    ...(options.canCreateWithStandardPreset !== undefined
      ? { canCreateWithStandardPreset: () => options.canCreateWithStandardPreset }
      : {}),
    _allowed: allowed,
    _currentTarget() {
      return currentTarget;
    },
  };

  // --- local task table / receipt summaries / pending questions -----------
  const taskRecords = [...(options.tasks ?? [])];
  const tasks = {
    async list() {
      return taskRecords.map((task) => structuredClone(task));
    },
    async get(taskId) {
      const found = taskRecords.find((task) => task.taskId === taskId);
      return found === undefined ? undefined : structuredClone(found);
    },
    _records: taskRecords,
  };

  const summaryRecords = [...(options.summaries ?? [])];
  const markedDeliveries = [];
  const summaries = {
    async pendingSummaries() {
      return summaryRecords.filter((record) => record.deliveredAt === undefined).map((record) => ({ ...record }));
    },
    async markSummaryDelivered(delegationId, deliveredAt) {
      markedDeliveries.push({ delegationId, deliveredAt });
      const record = summaryRecords.find((item) => item.delegationId === delegationId);
      if (!record) return undefined;
      if (record.deliveredAt === undefined) record.deliveredAt = deliveredAt ?? now();
      return { ...record };
    },
    _records: summaryRecords,
  };

  const interactions = [...(options.questions ?? [])];
  const questionResolutions = [];
  const questions = {
    async pendingInteractions() {
      return interactions.map((item) => ({ ...item }));
    },
    async resolveQuestion(requestId, answers) {
      questionResolutions.push({ requestId, answers: structuredClone(answers) });
      const index = interactions.findIndex((item) => item.requestId === requestId);
      if (index < 0) return false;
      interactions.splice(index, 1);
      return true;
    },
    _records: interactions,
  };

  // --- tools --------------------------------------------------------------
  const tools = new MockToolRegistry();

  // --- agent presets (default preset + per-Agent tool mount) ---------------
  // `options.agentPresets` selects one of these modes (default = existing
  // behaviour, so tests written before PTC keep passing):
  //   undefined/'legacy' : resolve() (no id) -> { id:'default' }, an explicit
  //                        id round-trips ({ id: id }), mount exposes every
  //                        registered tool natively.
  //   'ptc'              : resolve() -> 'ptc', resolve('standard') -> 'standard',
  //                        but mount exposes only `run_code` as root; every
  //                        other tool is a binding (get -> undefined, execute ->
  //                        UNKNOWN_TOOL).
  //   'standard'         : resolve() (no id) -> 'ptc' (default is PTC), but
  //                        resolve('standard') -> 'standard' and its mount is
  //                        native (all tools visible).
  //   'not-found'        : resolve('standard') and mount('standard') throw
  //                        agent-preset/not-found; default resolves to 'ptc'.
  //   'broken'           : resolve('standard') -> { id:'standard', broken };
  //                        mount('standard') throws agent-preset/invalid.
  const agentPresetsMode = options.agentPresets ?? 'legacy';
  const presetError = (code, message) => makeError(message, code, 'RemoteError');
  const agentPresets = {
    async resolve(id) {
      presetResolveCalls.push(id);
      const requested = typeof id === 'string' && id.length > 0 ? id : undefined;
      if (agentPresetsMode === 'legacy') return { id: requested ?? 'default' };
      if (agentPresetsMode === 'ptc' || agentPresetsMode === 'standard') {
        return { id: requested ?? 'ptc' };
      }
      if (agentPresetsMode === 'not-found') {
        if (requested === 'standard') throw presetError('agent-preset/not-found', 'Unknown agent preset: standard');
        return { id: requested ?? 'ptc' };
      }
      if (agentPresetsMode === 'broken') {
        if (requested === 'standard') return { id: 'standard', broken: 'agent preset activation failed' };
        return { id: requested ?? 'ptc' };
      }
      throw new Error(`unknown mock agentPresets mode: ${String(agentPresetsMode)}`);
    },
    async mount(agentCtx, id) {
      presetMountCalls.push({ agent: agentCtx?.agent, id });
      const requested = typeof id === 'string' && id.length > 0 ? id : undefined;
      if (agentPresetsMode === 'legacy') {
        if (agentCtx?.agent) tools.mountAgent(agentCtx.agent, 'native');
        return;
      }
      if (agentPresetsMode === 'standard') {
        if (agentCtx?.agent) tools.mountAgent(agentCtx.agent, requested === 'standard' ? 'native' : 'ptc');
        return;
      }
      if (agentPresetsMode === 'not-found') {
        if (requested === 'standard') throw presetError('agent-preset/not-found', 'Unknown agent preset: standard');
        if (agentCtx?.agent) tools.mountAgent(agentCtx.agent, 'ptc');
        return;
      }
      if (agentPresetsMode === 'broken') {
        if (requested === 'standard') throw presetError('agent-preset/invalid', 'Agent preset is broken');
        if (agentCtx?.agent) tools.mountAgent(agentCtx.agent, 'ptc');
        return;
      }
      // 'ptc': even a resolved `standard` mounts the PTC root.
      if (agentCtx?.agent) tools.mountAgent(agentCtx.agent, 'ptc');
    },
  };

  // --- turn scripting helpers ---------------------------------------------
  function startTurn(sessionId, opts = {}) {
    const record = getRecord(sessionId);
    const turn = opts.turn ?? ++record.turnCounter;
    const turnAgent = opts.agent ?? record.agent;
    // Opening a turn reserves a live DSH driver phase: `agent.status` is
    // 'running' until this turn is ended (`endTurn`) or aborted.
    markAgentRunning(turnAgent, turn);
    // Opening/claiming a turn consumes the matching inbox item (a real queue no longer lists it).
    if (Array.isArray(record.queue) && opts.rpcId) {
      const queuedIndex = record.queue.findIndex((item) => item.rpcId === opts.rpcId);
      if (queuedIndex >= 0) record.queue.splice(queuedIndex, 1);
    }
    if (opts.setRunning !== false) setRunning(sessionId, true);
    const event = emit(sessionId, 'turn/start', { turn });
    // A new turn's first preStep targets the next-turn inbox (a followup or a
    // steer parked while idle/aborted is claimed here).
    const waking = record.nextTurnInbox.splice(0, record.nextTurnInbox.length);
    for (const message of waking) {
      if (turnAgent) fireClaim({ agent: turnAgent, message, turn });
      emit(sessionId, 'user/message', message);
    }
    if (opts.claim !== false && opts.rpcId) {
      const agent = opts.agent ?? record.agent;
      if (agent) {
        fireClaim({
          agent,
          message: {
            id: `msg-claim-${++msgSeq}`,
            role: 'user',
            source: { kind: 'user', rpcId: opts.rpcId },
            content: [{ type: 'text', text: opts.text ?? 'voice task' }],
          },
          turn,
        });
      }
    }
    if (opts.step !== false) emit(sessionId, 'step/start', { turn, step: 1 });
    return turn;
  }

  function userMessage(sessionId, opts = {}) {
    const source = opts.source ?? (opts.rpcId ? { kind: 'user', rpcId: opts.rpcId } : { kind: 'user' });
    return emit(sessionId, 'user/message', {
      id: opts.id ?? `msg-${++msgSeq}`,
      role: 'user',
      content: opts.content ?? [{ type: 'text', text: opts.text ?? 'task' }],
      source,
    });
  }

  function assistantMessage(sessionId, opts = {}) {
    const record = getRecord(sessionId);
    const turn = opts.turn ?? record.openTurn ?? record.turnCounter;
    const content = opts.content ?? [{ type: 'text', text: opts.text ?? '' }];
    const data = {
      turn,
      step: opts.step ?? 1,
      message: {
        id: `msg-${++msgSeq}`,
        role: 'assistant',
        content,
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      },
      stream: [],
      ...(opts.extra ?? {}),
    };
    if (opts.interrupted === true) data.interrupted = true;
    const extra = opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {};
    return emit(sessionId, 'assistant/message', data, extra);
  }

  function toolResult(sessionId, opts = {}) {
    const record = getRecord(sessionId);
    const turn = opts.turn ?? record.openTurn ?? record.turnCounter;
    return emit(sessionId, 'tool/result', {
      turn,
      step: opts.step ?? 1,
      message: { id: `msg-${++msgSeq}`, role: 'tool', content: opts.content ?? [{ type: 'text', text: opts.text ?? 'ok' }], source: { kind: 'tool', callId: opts.callId ?? 'call-x' }, toolCallId: opts.callId ?? 'call-x' },
    });
  }

  function endTurn(sessionId, opts = {}) {
    const record = getRecord(sessionId);
    const turn = opts.turn ?? record.openTurn ?? record.turnCounter;
    const kind = opts.kind ?? 'completed';
    let reason;
    if (opts.reason !== undefined) reason = opts.reason;
    else if (kind === 'aborted') reason = { kind: 'aborted', reason: opts.cancelCause ?? { kind: 'user' } };
    else if (kind === 'error') reason = { kind: 'error', error: { code: opts.errorCode ?? 'UNKNOWN', message: opts.errorMessage ?? 'mock failure' } };
    else reason = { kind };
    const event = emit(sessionId, 'turn/end', { turn, reason });
    if (opts.stopRunning !== false) setRunning(sessionId, false);
    // DSH driver convergence (`kick()` finally): the running phase settles to
    // idle; a wake latched while the phase was aborted (or in maintenance)
    // opens a BRAND-NEW turn when the next-turn inbox still has a message.
    // Without a latched wake (or with an empty inbox) the Agent simply idles.
    const phaseAgent = record.agent;
    const phase = phaseAgent && typeof phaseAgent === 'object' ? phaseAgent.phase : undefined;
    if (phase && typeof phase === 'object' && phase.kind === 'running' && (phase.turn === undefined || phase.turn === turn)) {
      const wake = phase.wakeRequested === true;
      phaseAgent.phase = { kind: 'idle', lastTurn: turn };
      if (wake && record.nextTurnInbox.length > 0) openWokenTurn(record);
    }
    return event;
  }

  /**
   * Simulate DSH's next `preStep` boundary claiming the next-step inbox:
   * every steered message becomes a `user/message` event of the open turn
   * (with its own `source`/`content`, exactly like `agent.ts` step()).
   * Returns the number of messages claimed (0 when no turn is open).
   */
  function claimSteer(sessionId) {
    const record = getRecord(sessionId);
    if (record.openTurn === undefined || record.nextStepInbox.length === 0) return 0;
    const batch = record.nextStepInbox.splice(0, record.nextStepInbox.length);
    const turn = record.openTurn;
    for (const message of batch) {
      // Real DSH `inbox.claim()` emits `agent/inbox/claimed` for EVERY claimed
      // message (the task's own prompt and any steer) before `user/message`.
      if (record.agent) fireClaim({ agent: record.agent, message, turn });
      emit(sessionId, 'user/message', message);
    }
    return batch.length;
  }

  /** Whole synchronous turn: turn/start(+claim) → user/message → assistant/message → turn/end. */
  function completeTurn(sessionId, opts = {}) {
    const turn = startTurn(sessionId, {
      turn: opts.turn,
      rpcId: opts.rpcId,
      claim: opts.claim,
      agent: opts.agent,
      text: opts.promptText,
      step: opts.stepStart,
    });
    if (opts.ownMessage !== false) userMessage(sessionId, { rpcId: opts.rpcId, text: opts.promptText ?? 'task' });
    if (opts.interrupted !== undefined || opts.text !== undefined) {
      assistantMessage(sessionId, { turn, text: opts.text, interrupted: opts.interrupted === true, content: opts.content, extra: opts.extra });
    }
    endTurn(sessionId, {
      turn,
      kind: opts.endKind ?? 'completed',
      reason: opts.reason,
      cancelCause: opts.cancelCause,
      errorCode: opts.errorCode,
      errorMessage: opts.errorMessage,
      stopRunning: opts.stopRunning !== false,
    });
    return turn;
  }

  // --- harness ------------------------------------------------------------
  const harness = {
    calls,
    sessions: sessionsPort,
    workspaceRegistry,
    workspaces,
    archived,
    titles,
    titleCalls,
    snapshots,
    settings,
    tasks,
    summaries,
    markedDeliveries,
    questions,
    questionResolutions,
    agents,
    agentPresets,
    tools,
    createdAgents,
    disposedAgents,
    initiatorCalls,
    presetResolveCalls,
    presetMountCalls,
    agentEmitLog: agentsEmit,
    steerCalls,
    claimSteer,
    steerInbox(sessionId) {
      return [...getRecord(sessionId).nextStepInbox];
    },
    get sessionEventHookCount() {
      return sessionEventListeners.size;
    },
    get claimHookCount() {
      return claimListeners.size;
    },
    get now() {
      return now();
    },
    record(sessionId) {
      return getRecord(sessionId);
    },
    agent(sessionId) {
      return getRecord(sessionId).agent;
    },
    setAgent(sessionId, agent) {
      getRecord(sessionId).agent = agent;
      notifyWaiters(getRecord(sessionId));
    },
    setRunning,
    setPendingInput,
    setQueue,
    setBlank(sessionId, blank) {
      getRecord(sessionId).blank = blank === true;
    },
    emit,
    startTurn,
    userMessage,
    assistantMessage,
    toolResult,
    endTurn,
    completeTurn,
    onPrompt,
    onCancel,
    fireClaim,
    /** Run one task with a fresh recorder for progress/status calls. */
    newTask(overrides = {}) {
      const ts = now();
      return {
        taskId: overrides.taskId ?? `task-${String(taskRecords.length + 1).padStart(4, '0')}`,
        delegationId: overrides.delegationId ?? `del-${String(taskRecords.length + 1).padStart(4, '0')}`,
        targetSessionId: overrides.targetSessionId ?? initialSessions[0]?.sessionId ?? '',
        targetTitle: overrides.targetTitle ?? '测试会话',
        objective: overrides.objective ?? '请完成测试任务',
        status: overrides.status ?? 'queued',
        createdAt: overrides.createdAt ?? ts,
        updatedAt: overrides.updatedAt ?? ts,
        progress: overrides.progress ?? [],
        ...overrides,
      };
    },
    runRecorder() {
      const controller = new AbortController();
      const progress = [];
      const statuses = [];
      const options = {
        signal: controller.signal,
        reportProgress(text, reportOptions) {
          progress.push({ text, spoken: reportOptions?.spoken === true });
          return true;
        },
        onStatus(status, detail) {
          statuses.push(detail === undefined ? { status } : { status, detail });
        },
      };
      return { controller, progress, statuses, options };
    },
    executorDeps(extra = {}) {
      return {
        sessions: sessionsPort,
        workspaces: workspaceRegistry,
        titles,
        settings,
        agents,
        tools,
        ...extra,
      };
    },
    /** Add a session at runtime (e.g. archive/whitelist mutations in tests). */
    addSession,
  };

  harness.workspaces = workspaces;
  harness.records = records;
  harness.taskRecords = taskRecords;
  harness.summaryRecords = summaryRecords;
  harness.interactions = interactions;
  return harness;
}
