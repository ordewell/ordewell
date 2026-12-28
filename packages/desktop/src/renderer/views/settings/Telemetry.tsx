/**
 * The OpenTelemetry export (Settings, Advanced): everything about it, with no
 * config file. Every receiver is on 127.0.0.1 of the machine the daemon runs on.
 */
import { useId, useState } from 'react';
import { Button, LoadingState } from '@ordewell/ui/design';
import {
  TELEMETRY_CONTENT, TELEMETRY_PRESETS, TELEMETRY_SIGNALS, telemetryEndpoint, telemetryPresetSettings,
  type TelemetryContent, type TelemetryOwner, type TelemetryPreset, type TelemetrySaved, type TelemetrySecretPatch,
  type TelemetrySignal, type TelemetrySignalStatus,
} from '@ordewell/core/plan-utils';
import { Authentication, OWNER_NAMES, secretPatch, TextField, type SecretKind } from './TelemetryFields';
import {
  endpointErrors, hasTypedEndpoints, matchesPreset, presetAuthWords, refusal, resultWords, SIGNAL_NAMES,
  toForm, toSettings, type SignalForm, type TelemetryForm,
} from './telemetryForm';
import { useTelemetry, type TelemetryHost } from './useTelemetry';

const HOST = '127.0.0.1';

const CONTENT_NAMES: Record<TelemetryContent, string> = {
  prompts: 'Prompts', replies: 'Replies', thinking: 'Thinking',
  toolArguments: 'Tool arguments', toolOutput: 'Tool output', filePaths: 'File paths',
};

function Switch({ label, checked, onChange }: { label: string; checked: boolean; onChange(checked: boolean): void }): JSX.Element {
  return (
    <label className="settings-toggle">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

function PresetPicker({ presets, form, onPick }: {
  presets: readonly TelemetryPreset[];
  form: TelemetryForm;
  onPick(preset: TelemetryPreset): void;
}): JSX.Element {
  /** The last one chosen here: several can fill in the same fields. '' is Custom. */
  const [picked, setPicked] = useState<string>();
  const [asking, setAsking] = useState<TelemetryPreset>();
  const id = useId();
  const settings = toSettings(form);
  const chosen = presets.find((preset) => preset.id === picked);
  const matching = picked === undefined ? presets.find((preset) => matchesPreset(preset, settings)) : undefined;
  const stands = chosen ? matchesPreset(chosen, settings) : false;
  const about = chosen ?? matching;
  const shown = stands ? chosen?.id : matching?.id;
  const use = (preset: TelemetryPreset): void => { setPicked(preset.id); setAsking(undefined); onPick(preset); };
  return (
    <>
      <div className="settings-field">
        <label className="settings-label" htmlFor={id}>Preset</label>
        <select
          id={id}
          className="ow-select"
          value={asking?.id ?? shown ?? ''}
          onChange={(event) => {
            const preset = presets.find((candidate) => candidate.id === event.target.value);
            if (!preset) { setPicked(''); setAsking(undefined); return; }
            if (hasTypedEndpoints(settings, presets)) setAsking(preset);
            else use(preset);
          }}
        >
          <option value="">Custom</option>
          {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
        </select>
        {chosen && !stands && <span className="settings-hint">Changed since you picked {chosen.name}.</span>}
        {about && (
          <>
            <span className="settings-hint">
              Signals: {about.signals.map((signal) => SIGNAL_NAMES[signal].toLowerCase()).join(', ')}. Authentication: {presetAuthWords(about)}.
            </span>
            <span className="settings-hint">{about.note}</span>
          </>
        )}
      </div>
      {asking && (
        <div className="settings-confirm" role="group" aria-label="Replace endpoints">
          <span className="settings-confirm-text">Replace your endpoints with those of {asking.name}?</span>
          <Button size="sm" variant="primary" onClick={() => use(asking)}>Replace</Button>
          <Button size="sm" variant="ghost" onClick={() => setAsking(undefined)}>Cancel</Button>
        </div>
      )}
    </>
  );
}

/** Where a signal goes, once its fields make an address. */
function Address({ form, signal }: { form: TelemetryForm; signal: TelemetrySignal }): JSX.Element | null {
  const owner = form[signal].shared ? 'shared' : signal;
  const errors = endpointErrors(owner, form[owner]);
  if (errors.port || errors.path || endpointErrors(signal, form[signal]).path) return null;
  const { port, path } = telemetryEndpoint(toSettings(form), signal);
  return <p className="settings-hint telemetry-address">http://{HOST}:{port}{path}</p>;
}

function Signal({ signal, form, saved, onSwitch, onChange, onWrite }: {
  signal: TelemetrySignal;
  form: TelemetryForm;
  saved: TelemetrySaved;
  onSwitch(enabled: boolean): void;
  onChange(change: Partial<SignalForm>): void;
  onWrite(patch: TelemetrySecretPatch): void;
}): JSX.Element {
  const own = form[signal];
  const derived = telemetryEndpoint({ ...toSettings(form), [signal]: { ...toSettings(form)[signal], path: '' } }, signal).path;
  return (
    <div className="telemetry-endpoint" role="group" aria-label={`${SIGNAL_NAMES[signal]} endpoint`}>
      <Switch label={SIGNAL_NAMES[signal]} checked={own.enabled} onChange={onSwitch} />
      {own.enabled && (
        <>
          <Switch label="Use the shared endpoint" checked={own.shared} onChange={(shared) => onChange({ shared })} />
          {!own.shared && <TextField label="Port" prefix={`${HOST}:`} narrow value={own.port} error={endpointErrors(signal, own).port} onCommit={(port) => onChange({ port })} />}
          <TextField label="Path" placeholder={derived} value={own.path} error={endpointErrors(signal, own).path} onCommit={(path) => onChange({ path })} />
          <Address form={form} signal={signal} />
          {!own.shared && <Authentication owner={signal} endpoint={own} saved={saved[signal]} onChange={onChange} onWrite={onWrite} />}
        </>
      )}
    </div>
  );
}

/** A value saved for an authentication or header that no field on screen uses: kept until removed here. */
function unusedSecrets(form: TelemetryForm, saved: TelemetrySaved): Array<{ owner: TelemetryOwner; kind: SecretKind; name: string; label: string }> {
  return (['shared', ...TELEMETRY_SIGNALS] as const).flatMap((owner) => {
    const endpoint = form[owner];
    const shown = owner === 'shared' || (form[owner].enabled && !form[owner].shared);
    const fields = saved[owner] ?? {};
    const used = {
      token: shown && endpoint.auth === 'bearer',
      user: shown && endpoint.auth === 'basic',
      password: shown && endpoint.auth === 'basic',
    };
    const headers = shown ? [...endpoint.extraHeaders, ...(endpoint.auth === 'header' ? [endpoint.headerName] : [])] : [];
    return [
      ...(['token', 'user', 'password'] as const).filter((kind) => fields[kind] && !used[kind]).map((kind) => ({ owner, kind, name: '', label: kind })),
      ...Object.keys(fields.headers ?? {}).filter((name) => !headers.includes(name)).map((name) => ({ owner, kind: 'header' as const, name, label: `header ${name}` })),
    ];
  });
}

function when(time: number): string {
  return new Date(time).toLocaleString();
}

function Health({ signal, status }: { signal: TelemetrySignal; status: TelemetrySignalStatus | undefined }): JSX.Element | null {
  if (!status?.lastError && !status?.dropped) return null;
  return (
    <li className="settings-hint">
      {SIGNAL_NAMES[signal]}:
      {status.lastError && ` last error ${when(status.lastError.at)}: ${resultWords(status.lastError)}.`}
      {status.dropped > 0 && ` ${status.dropped} dropped.`}
    </li>
  );
}

export function Telemetry({ host, machine, presets = TELEMETRY_PRESETS }: {
  host: TelemetryHost;
  /** The machine the session runs on, when it is not this one. */
  machine?: string;
  presets?: readonly TelemetryPreset[];
}): JSX.Element | null {
  const {
    answer, form, absent, loadError, saveError, saving, testing, results, load, commit, flip, setSecrets, test,
  } = useTelemetry(host);
  // Absent from a daemon older than the export, which would send nothing whatever is chosen here.
  if (absent) return null;
  const invalid = form ? refusal(toSettings(form)) : undefined;
  const sharedErrors = form ? endpointErrors('shared', form.shared) : {};
  const fieldError = form && (['shared', ...TELEMETRY_SIGNALS] as const).some((owner) => Object.keys(endpointErrors(owner, form[owner])).length > 0);
  const signalsOn = form ? TELEMETRY_SIGNALS.filter((signal) => form[signal].enabled) : [];
  const unused = form && answer ? unusedSecrets(form, answer.saved) : [];
  return (
    <div className="settings-group telemetry" role="group" aria-label="OpenTelemetry export">
      <h4>OpenTelemetry export</h4>
      {loadError && (
        <p className="settings-error" role="alert">
          <span>Couldn't load the export settings: {loadError}{' '}<Button size="sm" onClick={() => { void load(); }}>Retry</Button></span>
        </p>
      )}
      {saveError && <p className="settings-error" role="alert"><span>{saveError}</span></p>}
      {saving && <LoadingState className="settings-saving" inline label="Saving…" />}
      {form && answer && (
        <>
          <label className="settings-toggle">
            <input type="checkbox" checked={form.enabled} onChange={(event) => { const enabled = event.target.checked; flip((value) => ({ ...value, enabled })); }} />
            <span>Export traces, metrics and logs</span>
            <span className="settings-hint">
              To receivers on {HOST} only{machine === undefined ? '.' : `, which here means ${machine}, not this computer.`}
            </span>
          </label>
          {form.enabled && (
            <>
              <PresetPicker presets={presets} form={form} onPick={(preset) => commit((current) => toForm(telemetryPresetSettings(preset, toSettings(current))))} />

              <div className="telemetry-endpoint" role="group" aria-label="Shared endpoint">
                <span className="settings-label">Shared endpoint</span>
                <TextField label="Port" prefix={`${HOST}:`} narrow value={form.shared.port} error={sharedErrors.port} onCommit={(port) => commit((current) => ({ ...current, shared: { ...current.shared, port } }))} />
                <TextField label="Base path" placeholder="None" value={form.shared.basePath} error={sharedErrors.path} onCommit={(basePath) => commit((current) => ({ ...current, shared: { ...current.shared, basePath } }))} />
                <Authentication
                  owner="shared"
                  endpoint={form.shared}
                  saved={answer.saved.shared}
                  onChange={(change) => commit((current) => ({ ...current, shared: { ...current.shared, ...change } }))}
                  onWrite={setSecrets}
                />
              </div>

              {TELEMETRY_SIGNALS.map((signal) => (
                <Signal
                  key={signal}
                  signal={signal}
                  form={form}
                  saved={answer.saved}
                  onSwitch={(enabled) => flip((value) => ({ ...value, [signal]: { ...value[signal], enabled } }))}
                  onChange={(change) => commit((current) => ({ ...current, [signal]: { ...current[signal], ...change } }))}
                  onWrite={setSecrets}
                />
              ))}
              {signalsOn.length === 0 && <p className="settings-hint">No signal is on, so nothing is sent.</p>}

              {unused.length > 0 && (
                <ul className="telemetry-list" aria-label="Saved values not in use">
                  {unused.map(({ owner, kind, name, label }) => (
                    <li key={`${owner} ${label}`} className="telemetry-row">
                      <span className="settings-hint">{OWNER_NAMES[owner]} {label}: saved, not in use</span>
                      <Button size="sm" variant="ghost" aria-label={`Remove ${OWNER_NAMES[owner]} ${label}`} onClick={() => setSecrets(secretPatch(owner, kind, name, null))}>Remove</Button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="telemetry-endpoint" role="group" aria-label="Text to send">
                <span className="settings-label">Text to send</span>
                <span className="settings-hint">None of these texts is sent unless switched on.</span>
                {TELEMETRY_CONTENT.map((key) => (
                  <Switch
                    key={key}
                    label={CONTENT_NAMES[key]}
                    checked={form.content[key]}
                    onChange={(on) => flip((value) => ({ ...value, content: { ...value.content, [key]: on } }))}
                  />
                ))}
              </div>

              <div className="telemetry-row">
                <Button size="sm" busy={testing} disabled={invalid !== undefined || signalsOn.length === 0} onClick={() => { void test(); }}>Test</Button>
                {invalid !== undefined && <span className="telemetry-problem" role="alert">{fieldError ? 'Not saved until the fields above are fixed.' : invalid}</span>}
              </div>
              <ul className="telemetry-list" aria-label="Test results" aria-live="polite">
                {results && TELEMETRY_SIGNALS.map((signal) => {
                  const result = results[signal];
                  return result && <li key={signal} className="settings-hint">{SIGNAL_NAMES[signal]}: {resultWords(result)}</li>;
                })}
              </ul>
              <ul className="telemetry-list" aria-label="Export problems">
                {signalsOn.map((signal) => <Health key={signal} signal={signal} status={answer.status[signal]} />)}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
