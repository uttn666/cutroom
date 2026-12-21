import vm from 'node:vm';
import {
  type CutroomCommand,
  type DispatchResponse,
  type EditorSession,
  clipEnd,
  rtToSeconds,
} from '@cutroom/core';

export interface SandboxResult {
  ok: boolean;
  returnValue?: unknown;
  logs: string[];
  commandCount: number;
  dispatch: DispatchResponse;
  error?: string;
}

/**
 * Restricted JS sandbox (no require, no fs, no net, no process, 3s timeout).
 * Lets an AI agent execute bulk timeline logic in 1 tool call instead of 200.
 */
export function runSandboxScript(
  session: EditorSession,
  code: string,
  options?: { label?: string; dryRun?: boolean; editSessionId?: string; timeoutMs?: number },
): SandboxResult {
  const queued: CutroomCommand[] = [];
  const logs: string[] = [];
  const target = options?.editSessionId
    ? session.getEditSession(options.editSessionId)?.draft ?? session.project
    : session.project;

  const snapshot = {
    name: target.name,
    revision: target.revision,
    settings: structuredClone(target.settings),
    tracks: structuredClone(target.tracks),
    clips: structuredClone(target.clips).map((c) => ({
      ...c,
      startSeconds: rtToSeconds(c.start),
      durationSeconds: rtToSeconds(c.duration),
      endSeconds: rtToSeconds(clipEnd(c)),
    })),
    assets: structuredClone(target.assets).map((a) => ({
      ...a,
      durationSeconds: rtToSeconds(a.duration),
    })),
    markers: structuredClone(target.markers).map((m) => ({
      ...m,
      timeSeconds: rtToSeconds(m.time),
    })),
    presets: structuredClone(target.presets),
  };

  const sandbox = {
    project: Object.freeze(snapshot),
    dispatch: (cmd: CutroomCommand) => {
      if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
        throw new Error('dispatch(cmd) requires an object with string field "type".');
      }
      queued.push(cmd);
    },
    log: (...args: unknown[]) => {
      if (logs.length < 100) logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    },
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
  };

  let returnValue: unknown;
  try {
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const wrapped = `(function() {\n${code}\n})()`;
    returnValue = vm.runInContext(wrapped, context, { timeout: Math.min(5000, options?.timeoutMs ?? 3000) });
  } catch (err) {
    return {
      ok: false,
      logs,
      commandCount: queued.length,
      dispatch: {
        ok: false,
        dryRun: true,
        revision: session.project.revision,
        results: [],
        audit: { ok: true, errorCount: 0, warningCount: 0, issues: [] },
      },
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const dispatchRes = session.dispatch(queued, {
    label: options?.label ?? 'Agent sandbox script',
    actor: 'agent',
    dryRun: options?.dryRun,
    editSessionId: options?.editSessionId,
  });

  return {
    ok: dispatchRes.ok,
    returnValue,
    logs,
    commandCount: queued.length,
    dispatch: dispatchRes,
  };
}
