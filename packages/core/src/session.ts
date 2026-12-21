import { type CutroomProject, cloneProject, makeId, projectDuration } from './schema.js';
import { type CommandResult, type CutroomCommand, executeCommand } from './commands.js';
import { type AuditReport, auditTimeline } from './lint.js';
import { rtToSeconds } from './time.js';

export interface HistoryEntry {
  id: string;
  label: string;
  actor: 'human' | 'agent';
  timestamp: string;
  before: CutroomProject;
  after: CutroomProject;
}

export interface ProjectDiff {
  durationDeltaSeconds: number;
  addedClipIds: string[];
  removedClipIds: string[];
  modifiedClipIds: string[];
  addedTrackIds: string[];
  removedTrackIds: string[];
  addedPresetIds: string[];
  addedMarkerIds: string[];
}

export interface EditSession {
  id: string;
  label: string;
  approvalMode: 'manual' | 'auto';
  baseRevision: number;
  createdAt: string;
  draft: CutroomProject;
  results: CommandResult[];
}

export interface DispatchOptions {
  label?: string;
  actor?: 'human' | 'agent';
  dryRun?: boolean;
  expectedRevision?: number;
  editSessionId?: string;
  stopOnError?: boolean;
}

export interface DispatchResponse {
  ok: boolean;
  dryRun: boolean;
  revision: number;
  editSessionId?: string;
  results: CommandResult[];
  diff?: ProjectDiff;
  audit: AuditReport;
  conflict?: { expectedRevision: number; actualRevision: number; message: string };
}

export function computeDiff(before: CutroomProject, after: CutroomProject): ProjectDiff {
  const bClips = new Map(before.clips.map((c) => [c.id, JSON.stringify(c)]));
  const aClips = new Map(after.clips.map((c) => [c.id, JSON.stringify(c)]));
  const addedClipIds: string[] = [];
  const removedClipIds: string[] = [];
  const modifiedClipIds: string[] = [];
  for (const [id, json] of aClips) {
    if (!bClips.has(id)) addedClipIds.push(id);
    else if (bClips.get(id) !== json) modifiedClipIds.push(id);
  }
  for (const id of bClips.keys()) {
    if (!aClips.has(id)) removedClipIds.push(id);
  }
  const bTracks = new Set(before.tracks.map((t) => t.id));
  const aTracks = new Set(after.tracks.map((t) => t.id));
  const bPresets = new Set(before.presets.map((p) => p.id));
  const aPresets = new Set(after.presets.map((p) => p.id));
  const bMarkers = new Set(before.markers.map((m) => m.id));
  const aMarkers = new Set(after.markers.map((m) => m.id));

  return {
    durationDeltaSeconds: Number((rtToSeconds(projectDuration(after)) - rtToSeconds(projectDuration(before))).toFixed(3)),
    addedClipIds,
    removedClipIds,
    modifiedClipIds,
    addedTrackIds: [...aTracks].filter((id) => !bTracks.has(id)),
    removedTrackIds: [...bTracks].filter((id) => !aTracks.has(id)),
    addedPresetIds: [...aPresets].filter((id) => !bPresets.has(id)),
    addedMarkerIds: [...aMarkers].filter((id) => !bMarkers.has(id)),
  };
}

export class EditorSession {
  public project: CutroomProject;
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private editSessions = new Map<string, EditSession>();
  private readonly maxHistory = 100;

  constructor(initialProject: CutroomProject) {
    this.project = cloneProject(initialProject);
  }

  getHistorySummary() {
    return {
      revision: this.project.revision,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoCount: this.undoStack.length,
      redoCount: this.redoStack.length,
      lastUndoLabel: this.undoStack[this.undoStack.length - 1]?.label,
      openEditSessions: [...this.editSessions.values()].map((s) => ({
        id: s.id,
        label: s.label,
        approvalMode: s.approvalMode,
        baseRevision: s.baseRevision,
        commandCount: s.results.length,
        diff: computeDiff(this.project, s.draft),
      })),
    };
  }

  beginEditSession(options?: { label?: string; approvalMode?: 'manual' | 'auto'; reuseExisting?: boolean }): EditSession {
    if (options?.reuseExisting && this.editSessions.size > 0) {
      const existing = [...this.editSessions.values()][this.editSessions.size - 1]!;
      return existing;
    }
    const session: EditSession = {
      id: makeId('es'),
      label: options?.label?.trim() || 'Agent 编辑会话',
      approvalMode: options?.approvalMode ?? 'manual',
      baseRevision: this.project.revision,
      createdAt: new Date().toISOString(),
      draft: cloneProject(this.project),
      results: [],
    };
    this.editSessions.set(session.id, session);
    return session;
  }

  getEditSession(id: string): EditSession | undefined {
    return this.editSessions.get(id);
  }

  reviewEditSession(
    editSessionId: string,
    decision: 'commit' | 'discard' | 'inspect',
  ): { ok: boolean; message: string; revision: number; diff?: ProjectDiff; audit: AuditReport; session?: Omit<EditSession, 'draft'> } {
    const session = this.editSessions.get(editSessionId);
    if (!session) {
      return {
        ok: false,
        message: `Edit session "${editSessionId}" not found.`,
        revision: this.project.revision,
        audit: auditTimeline(this.project),
      };
    }
    const diff = computeDiff(this.project, session.draft);
    if (decision === 'inspect') {
      const { draft: _d, ...meta } = session;
      return { ok: true, message: `Session "${session.label}" has ${session.results.length} staged command(s).`, revision: this.project.revision, diff, audit: auditTimeline(session.draft), session: meta };
    }
    if (decision === 'discard') {
      this.editSessions.delete(editSessionId);
      return { ok: true, message: `Discarded edit session "${session.label}".`, revision: this.project.revision, diff, audit: auditTimeline(this.project) };
    }
    // Commit atomically as a single Undo node
    if (session.baseRevision !== this.project.revision) {
      return {
        ok: false,
        message: `Conflict: edit session started at revision ${session.baseRevision}, but live project is now at revision ${this.project.revision}. Inspect/discard and retry on latest state.`,
        revision: this.project.revision,
        diff,
        audit: auditTimeline(this.project),
      };
    }
    const before = cloneProject(this.project);
    const after = cloneProject(session.draft);
    after.revision = before.revision + 1;
    after.updatedAt = new Date().toISOString();
    this.pushHistory({ id: makeId('hist'), label: `Agent: ${session.label}`, actor: 'agent', timestamp: after.updatedAt, before, after });
    this.project = after;
    this.editSessions.delete(editSessionId);
    return {
      ok: true,
      message: `Committed edit session "${session.label}" as 1 Undo node (rev ${after.revision}).`,
      revision: after.revision,
      diff,
      audit: auditTimeline(after),
    };
  }

  dispatch(commands: CutroomCommand[], options?: DispatchOptions): DispatchResponse {
    const actor = options?.actor ?? 'human';
    const dryRun = options?.dryRun === true;
    const stopOnError = options?.stopOnError !== false;

    if (options?.editSessionId) {
      const session = this.editSessions.get(options.editSessionId);
      if (!session) {
        return {
          ok: false,
          dryRun,
          revision: this.project.revision,
          editSessionId: options.editSessionId,
          results: [{ type: 'session', ok: false, message: `Edit session "${options.editSessionId}" not found.`, error: { code: 'SESSION_NOT_FOUND', message: `Edit session "${options.editSessionId}" not found.` } }],
          audit: auditTimeline(this.project),
        };
      }
      const target = dryRun ? cloneProject(session.draft) : session.draft;
      const before = cloneProject(session.draft);
      const results: CommandResult[] = [];
      for (const cmd of commands) {
        const res = executeCommand(target, cmd);
        results.push(res);
        if (!res.ok && stopOnError) break;
      }
      if (!dryRun && results.every((r) => r.ok)) {
        session.results.push(...results);
      } else if (!dryRun && results.some((r) => !r.ok) && stopOnError) {
        // Roll back partial failed batch inside session draft
        session.draft = before;
      }
      return {
        ok: results.every((r) => r.ok),
        dryRun,
        revision: this.project.revision,
        editSessionId: session.id,
        results,
        diff: computeDiff(this.project, target),
        audit: auditTimeline(target),
      };
    }

    if (options?.expectedRevision !== undefined && options.expectedRevision !== this.project.revision) {
      return {
        ok: false,
        dryRun,
        revision: this.project.revision,
        results: [],
        audit: auditTimeline(this.project),
        conflict: {
          expectedRevision: options.expectedRevision,
          actualRevision: this.project.revision,
          message: `Optimistic lock conflict: expected revision ${options.expectedRevision}, actual ${this.project.revision}. Refresh project state and retry.`,
        },
      };
    }

    const before = cloneProject(this.project);
    const working = cloneProject(this.project);
    const results: CommandResult[] = [];
    for (const cmd of commands) {
      const res = executeCommand(working, cmd);
      results.push(res);
      if (!res.ok && stopOnError) break;
    }
    const allOk = results.every((r) => r.ok);
    const diff = computeDiff(before, working);

    if (!dryRun && (allOk || (!stopOnError && results.some((r) => r.ok)))) {
      working.revision = before.revision + 1;
      working.updatedAt = new Date().toISOString();
      const label = options?.label?.trim() || `${actor === 'agent' ? 'Agent: ' : ''}${commands.length === 1 ? commands[0]!.type : `${commands.length} commands`}`;
      this.pushHistory({ id: makeId('hist'), label, actor, timestamp: working.updatedAt, before, after: cloneProject(working) });
      this.project = working;
    }

    return {
      ok: allOk,
      dryRun,
      revision: this.project.revision,
      results,
      diff,
      audit: auditTimeline(dryRun ? working : this.project),
    };
  }

  undo(): { ok: boolean; label?: string; revision: number } {
    const entry = this.undoStack.pop();
    if (!entry) return { ok: false, revision: this.project.revision };
    this.redoStack.push(entry);
    const restored = cloneProject(entry.before);
    restored.revision = this.project.revision + 1;
    restored.updatedAt = new Date().toISOString();
    this.project = restored;
    return { ok: true, label: entry.label, revision: this.project.revision };
  }

  redo(): { ok: boolean; label?: string; revision: number } {
    const entry = this.redoStack.pop();
    if (!entry) return { ok: false, revision: this.project.revision };
    this.undoStack.push(entry);
    const restored = cloneProject(entry.after);
    restored.revision = this.project.revision + 1;
    restored.updatedAt = new Date().toISOString();
    this.project = restored;
    return { ok: true, label: entry.label, revision: this.project.revision };
  }

  replaceProject(next: CutroomProject): void {
    this.project = cloneProject(next);
    this.undoStack = [];
    this.redoStack = [];
    this.editSessions.clear();
  }

  private pushHistory(entry: HistoryEntry): void {
    this.undoStack.push(entry);
    if (this.undoStack.length > this.maxHistory) this.undoStack.shift();
    this.redoStack = [];
  }
}
