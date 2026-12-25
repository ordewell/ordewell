import { vi } from 'vitest';
import { createTask, type SurfacePlan, type SurfaceTask } from '@ordewell/core';
import type { DaemonCallResult, DaemonStatus, JoinResult, LiveWorkKind, StreamEvent } from '../../../shared/bridge';
import type { RouteId, RouteParams } from '../../../shared/routes';
import { forgetDaemonStatus } from '../../useDaemonStatus';
import { forgetSessionLists } from '../../views/plan/useSessionList';
import { forgetSessionPins } from '../../views/plan/sessionPins';

const CONNECTED: DaemonStatus = { state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } };

type Result = DaemonCallResult | Promise<DaemonCallResult>;
type Answer = Result | ((params: RouteParams | undefined, body: unknown) => Result);

/** A plan task as the daemon sends it. */
export function surfaceTask(fields: Partial<SurfaceTask> & { id: string; order: number; title: string }): SurfaceTask {
  const { id, order, title } = fields;
  return { ...createTask({ id, order, title }), subtasks: [], ...fields };
}

export function surfacePlan(tasks: SurfaceTask[], status: SurfacePlan['status'] = 'approved'): SurfacePlan {
  return { tasks, generatedAt: '', lastUpdated: '', status, runners: ['claude-code'] };
}

export const ok = (data: unknown): DaemonCallResult => ({ ok: true, status: 200, data });

/**
 * main's daemon bridge with no main behind it: each route answers what the
 * test said it would, and each session's socket is pushed frames by hand.
 */
export function fakeDaemon(answers: Partial<Record<RouteId, Answer>> = {}) {
  forgetDaemonStatus();
  forgetSessionLists();
  forgetSessionPins();
  // main's prefs file, where pins were kept before the daemon kept them: each window's, merged as main merges them, until taken in.
  const sessionPins: Record<string, string[]> = {};
  // The daemon's own pin list, per workspace, as its routes keep it: only an unpin removes one, and a source comes in once.
  const daemonPins: Record<string, string[]> = {};
  const migratedSources = new Set<string>();
  const pinsOf = (params: RouteParams | undefined): string[] => {
    const workspace = String(params?.workspace ?? '');
    daemonPins[workspace] ??= [];
    return daemonPins[workspace]!;
  };
  const pinRoutes: Partial<Record<RouteId, Answer>> = {
    'sessions.pins': (params) => ok({ pins: [...pinsOf(params)] }),
    'sessions.pin': (params) => {
      const pins = pinsOf(params);
      const id = String(params?.id);
      if (!pins.includes(id)) pins.push(id);
      return ok({ pins: [...pins] });
    },
    'sessions.unpin': (params) => {
      const pins = pinsOf(params);
      const at = pins.indexOf(String(params?.id));
      if (at >= 0) pins.splice(at, 1);
      return ok({ pins: [...pins] });
    },
    'sessions.migratePins': (params, body) => {
      const { source, pins: offered } = body as { source: string; pins: string[] };
      const pins = pinsOf(params);
      const key = `${String(params?.workspace)}\0${source}`;
      if (migratedSources.has(key)) return ok({ migrated: false, pins: [...pins] });
      migratedSources.add(key);
      for (const id of offered) if (!pins.includes(id)) pins.push(id);
      return ok({ migrated: true, pins: [...pins] });
    },
    // No relay set, as on most computers: nothing about phones is shown (ADR-0088).
    'phones.list': () => ok({ relay: null, link: 'off', phones: [] }),
    'sessions.open': () => ok({ lastOpenedAt: '2026-12-11T09:00:00.000Z' }),
  };
  const childSockets = new Map<string, ((event: StreamEvent) => void)[]>();
  const prefsGet = vi.fn(async () => ({ sessionPins: { ...sessionPins } }));
  const prefsSet = vi.fn(async (key: string, value: unknown) => {
    if (key === 'sessionPins') {
      for (const [workspace, ids] of Object.entries(value as Record<string, string[]>)) {
        delete sessionPins[workspace];
        if (ids.length > 0) sessionPins[workspace] = ids;
      }
    }
    return { sessionPins: { ...sessionPins } };
  });
  const sockets = new Map<string, Set<(event: StreamEvent) => void>>();
  const statusListeners = new Set<(status: DaemonStatus) => void>();
  let current: DaemonStatus = CONNECTED;
  let joinAnswer: (sessionId: string) => JoinResult = () => ({ ok: false, reason: 'free', message: 'Nothing holds this session now.' });
  const join = vi.fn(async (sessionId: string): Promise<JoinResult> => joinAnswer(sessionId));
  const leave = vi.fn(async (_sessionId: string): Promise<void> => undefined);
  const call = vi.fn(async (route: RouteId, params?: RouteParams, body?: unknown): Promise<DaemonCallResult> => {
    const answer = answers[route] ?? pinRoutes[route];
    if (typeof answer === 'function') return answer(params, body);
    return answer ?? ok({ ok: true });
  });
  const subscribe = vi.fn((sessionId: string, cb: (event: StreamEvent) => void) => {
    const set = sockets.get(sessionId) ?? new Set();
    set.add(cb);
    sockets.set(sessionId, set);
    return () => { set.delete(cb); };
  });
  const reportLiveWork = vi.fn(async (_kinds: readonly LiveWorkKind[]): Promise<void> => undefined);
  const openExternal = vi.fn(async (_url: string) => ({ ok: true }));
  Object.defineProperty(window, 'ordewell', {
    configurable: true,
    value: {
      app: { reportLiveWork },
      shell: { openExternal },
      prefs: { get: prefsGet, set: prefsSet },
      daemon: {
        status: async () => current,
        onStatus: (cb: (status: DaemonStatus) => void) => { statusListeners.add(cb); return () => { statusListeners.delete(cb); }; },
        retry: async () => ({ ok: true }),
        call,
        subscribe,
        join,
        leave,
        subscribeChild: (_rootId: string, childId: string, cb: (event: StreamEvent) => void) => {
          childSockets.set(childId, [...childSockets.get(childId) ?? [], cb]);
          return () => { childSockets.set(childId, (childSockets.get(childId) ?? []).filter((one) => one !== cb)); };
        },
      },
    },
  });
  return {
    call,
    subscribe,
    /** What the window told main it has live, each time that changed. */
    reportLiveWork,
    /** The pages the window asked main to open in the browser. */
    openExternal,
    join,
    leave,
    answers,
    /** The pins main's prefs kept before the daemon did, by window key: set them before a list is drawn to see them taken in. */
    sessionPins,
    /** The daemon's pin list, by workspace: set it before a list is drawn to start from pins saved there. */
    daemonPins,
    prefsGet,
    prefsSet,
    /** What main says when the window asks to join a session's holder. */
    joinWith(answer: JoinResult | ((sessionId: string) => JoinResult)): void {
      joinAnswer = typeof answer === 'function' ? answer : () => answer;
    },
    /** The session's socket closing, as when its daemon goes away. */
    closeChild(childId: string, code: number, reason = ''): void {
      for (const cb of [...childSockets.get(childId) ?? []]) cb({ kind: 'closed', code, reason });
    },
    close(sessionId: string, code = 1006, reason = ''): void {
      for (const cb of [...(sockets.get(sessionId) ?? [])]) cb({ kind: 'closed', code, reason });
    },
    /** Each frame as the session's socket would deliver it, numbered in one stream. */
    push(sessionId: string, ...frames: unknown[]): void {
      for (const frame of frames) for (const cb of [...(sockets.get(sessionId) ?? [])]) cb({ kind: 'frame', frame });
    },
    /** main's word that the connection changed, to every window listening. */
    setStatus(status: DaemonStatus): void {
      current = status;
      for (const cb of [...statusListeners]) cb(status);
    },
    connected: CONNECTED,
    calls(route: RouteId): Array<[RouteParams | undefined, unknown]> {
      return call.mock.calls.filter(([r]) => r === route).map(([, params, body]) => [params, body]);
    },
  };
}
