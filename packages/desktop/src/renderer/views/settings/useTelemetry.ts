import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  TelemetrySettingsRequest, TelemetrySettingsResponse, TelemetryTestRequest, TelemetryTestResponse,
} from '@ordewell/core';
import { DaemonRefusal, type TelemetrySecretPatch, type TelemetrySettings, type TelemetryTestResults } from '@ordewell/core/plan-utils';
import type { DaemonHost } from '../../session/DaemonHost';
import { callDaemon, messageOf } from '../../session/daemon';
import { useDaemonReturns } from '../../useDaemonReturns';
import { SETTINGS_TIMEOUT_MS, within } from './useSettings';
import { refusal, sameValue, toForm, toSettings, withoutHiddenErrors, withoutUnnamedHeaders, type TelemetryForm } from './telemetryForm';

/** The daemon's three telemetry calls. */
export interface TelemetryHost {
  read(): Promise<TelemetrySettingsResponse>;
  save(request: TelemetrySettingsRequest): Promise<TelemetrySettingsResponse>;
  test(request: TelemetryTestRequest): Promise<TelemetryTestResponse>;
  /** Tells of a settings change from anywhere, so the section reads again. Returns the undo. */
  onChange?(listener: () => void): () => void;
}

export function daemonTelemetry(host: DaemonHost): TelemetryHost {
  return {
    read: () => within(callDaemon('settings.telemetry'), SETTINGS_TIMEOUT_MS, 'its export settings'),
    save: (request) => callDaemon('settings.updateTelemetry', undefined, request),
    // Unbounded here: each signal's request has the daemon's own time limit.
    test: (request) => callDaemon('settings.testTelemetry', undefined, request),
    onChange: (listener) => host.onCatalogChange((why) => { if (why === 'settings') listener(); }),
  };
}

/** The parts that only ever send less or more, which a wrong field elsewhere must not hold back. */
type Switches = Pick<TelemetryForm, 'enabled' | 'content' | 'traces' | 'metrics' | 'logs'>;

/** A daemon from before the export has no such route: its 404 carries no code. */
const isAbsent = (error: unknown): boolean => error instanceof DaemonRefusal && error.status === 404 && error.code === undefined;

/**
 * The export's settings as the daemon holds them and as the fields draft them.
 * A draft core accepts is saved at once; one it refuses stays on screen with
 * its errors. Secrets pass straight through to a save and are held nowhere.
 */
export function useTelemetry(host: TelemetryHost) {
  const [answer, setAnswer] = useState<TelemetrySettingsResponse>();
  const [form, setForm] = useState<TelemetryForm>();
  const [absent, setAbsent] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<TelemetryTestResults>();
  const draft = useRef<TelemetryForm>();
  /** The settings last read or sent. */
  const sent = useRef<TelemetrySettings>();
  /** The daemon's last answer, which a refused save goes back to. */
  const good = useRef<TelemetrySettingsResponse>();
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);
  /** Ticks with every change, so a test's answer for older settings is dropped. */
  const version = useRef(0);

  const draw = useCallback((next: TelemetryForm): void => { draft.current = next; setForm(next); }, []);
  const receive = useCallback((next: TelemetrySettingsResponse): void => { good.current = next; setAnswer(next); }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoadError(undefined);
    const asked = version.current;
    try {
      const next = await host.read();
      // Only an answer that reads as one: one section must not take Settings down with it.
      if (!next?.settings?.content || !next.saved || !next.status) { setAbsent(true); return; }
      setAbsent(false);
      // A change made since this was asked is newer than its answer.
      if (pending.current > 0 || version.current !== asked) return;
      // A draft with a field still wrong is the user's, not to be read over.
      const dirty = draft.current && sent.current && !sameValue(toSettings(draft.current), sent.current);
      receive(next);
      sent.current = next.settings;
      if (!dirty) draw(toForm(next.settings));
    } catch (error) {
      if (isAbsent(error)) setAbsent(true);
      else setLoadError(messageOf(error));
    }
  }, [host, draw, receive]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => host.onChange?.(() => { void load(); }), [host, load]);
  const returns = useDaemonReturns(loadError !== undefined);
  useEffect(() => { if (returns > 0) void load(); }, [returns, load]);

  const send = useCallback((request: TelemetrySettingsRequest): void => {
    sent.current = request.settings;
    version.current++;
    setResults(undefined);
    pending.current++;
    setSaving(true);
    queue.current = queue.current.then(async () => {
      try {
        // Judged as it goes out, by the last answer: the save before this one can have written a value.
        const next = await host.save(withoutUnnamedHeaders(request, good.current?.saved, draft.current));
        receive(next);
        if (pending.current === 1) { sent.current = next.settings; setSaveError(undefined); }
      } catch (error) {
        setSaveError(messageOf(error));
        if (pending.current === 1 && good.current) {
          sent.current = good.current.settings;
          draw(toForm(good.current.settings));
        }
      }
      pending.current--;
      if (pending.current === 0) setSaving(false);
    });
  }, [host, draw, receive]);

  const commit = useCallback((change: (form: TelemetryForm) => TelemetryForm): void => {
    if (!draft.current || !sent.current) return;
    const next = withoutHiddenErrors(change(draft.current), sent.current);
    draw(next);
    version.current++;
    setResults(undefined);
    const settings = toSettings(next);
    if (!refusal(settings) && !sameValue(settings, sent.current)) send({ settings });
  }, [draw, send]);

  /** A switch is saved even while the draft is refused, on top of what is saved: turning the export off must always work. */
  const flip = useCallback((change: <T extends Switches>(value: T) => T): void => {
    if (!draft.current || !sent.current) return;
    const next = change(draft.current);
    if (!refusal(toSettings(next))) { commit(() => next); return; }
    draw(next);
    const form = change(toForm(sent.current));
    send({ settings: toSettings(form) });
  }, [commit, draw, send]);

  const setSecrets = useCallback((secrets: TelemetrySecretPatch): void => {
    if (sent.current) send({ settings: sent.current, secrets });
  }, [send]);

  const test = useCallback(async (): Promise<void> => {
    setTesting(true);
    setResults(undefined);
    setSaveError(undefined);
    await queue.current;
    const asked = version.current;
    try {
      const { results: outcome } = await host.test({});
      if (version.current === asked) setResults(outcome);
      await load();
    } catch (error) {
      setSaveError(messageOf(error));
    }
    setTesting(false);
  }, [host, load]);

  return { answer, form, absent, loadError, saveError, saving, testing, results, load, commit, flip, setSecrets, test };
}
