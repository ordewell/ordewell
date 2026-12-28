/** The export section's fields: a text field, a write-only secret, and one endpoint's authentication. */
import { useEffect, useId, useState } from 'react';
import { Button } from '@ordewell/ui/design';
import {
  MAX_TELEMETRY_HEADERS, validateTelemetrySecretPatch,
  type TelemetryAuth, type TelemetryOwner, type TelemetrySaved, type TelemetrySecretPatch,
} from '@ordewell/core/plan-utils';
import { endpointErrors, extraHeaderError, type SharedForm, type SignalForm } from './telemetryForm';

export const OWNER_NAMES: Record<TelemetryOwner, string> = { shared: 'Shared', traces: 'Traces', metrics: 'Metrics', logs: 'Logs' };
const AUTH_NAMES: ReadonlyArray<{ value: TelemetryAuth; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'bearer', label: 'Bearer token' },
  { value: 'basic', label: 'Basic (user and password)' },
  { value: 'header', label: 'Custom header' },
];

/** Sent on Enter or blur, as the number fields are. */
export function TextField({ label, value, error, placeholder, prefix, narrow, onCommit }: {
  label: string;
  value: string;
  error?: string;
  placeholder?: string;
  /** Fixed text before the box: what the user cannot change. */
  prefix?: string;
  narrow?: boolean;
  onCommit(value: string): void;
}): JSX.Element {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const id = useId();
  const errorId = useId();
  const commit = (): void => { if (draft !== value) onCommit(draft); };
  return (
    <div className="settings-field">
      <label className="settings-label" htmlFor={id}>{label}</label>
      <span className="telemetry-input">
        {prefix && <span className="telemetry-prefix">{prefix}</span>}
        <input
          id={id}
          className={narrow ? 'telemetry-narrow' : undefined}
          type="text"
          autoComplete="off"
          spellCheck={false}
          inputMode={narrow ? 'numeric' : undefined}
          value={draft}
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') commit(); }}
          onBlur={commit}
        />
      </span>
      {error && <span id={errorId} className="telemetry-problem" role="alert">{error}</span>}
    </div>
  );
}

/** What core's validator takes for each value, said without ever repeating the value. */
const SECRET_RULES = {
  token: 'Plain ASCII, up to 4096 characters.',
  user: 'No colon, and no control characters.',
  password: 'No control characters.',
  header: 'Plain ASCII, up to 4096 characters.',
} as const;
export type SecretKind = keyof typeof SECRET_RULES;

/** One field of one owner's secrets, as a write: a value, or null to remove it. */
export function secretPatch(owner: TelemetryOwner, kind: SecretKind, name: string, value: string | null): TelemetrySecretPatch {
  return { [owner]: kind === 'header' ? { headers: { [name]: value } } : { [kind]: value } };
}

/**
 * A value that can be written and removed, never read. What is typed lives in
 * this box only, until it is sent or cancelled.
 */
export function Secret({ owner, kind, name = '', label, saved, onWrite }: {
  owner: TelemetryOwner;
  kind: SecretKind;
  /** The header's name, when `kind` is `header`. */
  name?: string;
  label: string;
  saved: boolean;
  onWrite(patch: TelemetrySecretPatch): void;
}): JSX.Element {
  const [draft, setDraft] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [problem, setProblem] = useState<string>();
  const id = useId();
  const full = `${OWNER_NAMES[owner]} ${label}`;
  const done = (): void => { setDraft(''); setReplacing(false); setProblem(undefined); };
  const save = (): void => {
    if (!draft) return;
    const patch = secretPatch(owner, kind, name, draft);
    try {
      validateTelemetrySecretPatch(patch);
    } catch {
      setProblem(SECRET_RULES[kind]);
      return;
    }
    done();
    onWrite(patch);
  };
  if (saved && !replacing) {
    return (
      <div className="settings-field">
        <span className="settings-label">{label}</span>
        <span className="telemetry-row">
          <span className="settings-hint">Saved</span>
          <Button size="sm" aria-label={`Replace ${full}`} onClick={() => setReplacing(true)}>Replace</Button>
          <Button size="sm" variant="ghost" aria-label={`Remove ${full}`} onClick={() => onWrite(secretPatch(owner, kind, name, null))}>Remove</Button>
        </span>
      </div>
    );
  }
  return (
    <div className="settings-field">
      <label className="settings-label" htmlFor={id}>{label}</label>
      <span className="telemetry-input">
        <input
          id={id}
          type={kind === 'user' ? 'text' : 'password'}
          autoComplete={kind === 'user' ? 'off' : 'new-password'}
          spellCheck={false}
          aria-label={full}
          aria-invalid={problem ? true : undefined}
          value={draft}
          onChange={(event) => { setDraft(event.target.value); setProblem(undefined); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') save();
            if (event.key === 'Escape' && (draft || replacing)) { event.stopPropagation(); done(); }
          }}
        />
        <Button size="sm" aria-label={`Save ${full}`} disabled={!draft} onClick={save}>Save</Button>
        {replacing && <Button size="sm" variant="ghost" aria-label={`Cancel replacing ${full}`} onClick={done}>Cancel</Button>}
      </span>
      {problem && <span className="telemetry-problem" role="alert">{problem}</span>}
    </div>
  );
}

/** The headers a receiver needs beside its authentication, folded away until wanted or there are some. */
function ExtraHeaders({ owner, endpoint, saved, onChange, onWrite }: {
  owner: TelemetryOwner;
  endpoint: SharedForm | SignalForm;
  saved: TelemetrySaved[TelemetryOwner];
  onChange(names: string[]): void;
  onWrite(patch: TelemetrySecretPatch): void;
}): JSX.Element {
  const names = endpoint.extraHeaders;
  const [open, setOpen] = useState(names.length > 0);
  // A preset can add some while this is closed.
  useEffect(() => { if (names.length > 0) setOpen(true); }, [names.length]);
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState<string>();
  const add = (): void => {
    if (!draft) return;
    const refused = extraHeaderError(owner, endpoint, draft);
    if (refused) { setProblem(refused); return; }
    setDraft('');
    onChange([...names, draft]);
  };
  return (
    <details className="telemetry-headers" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Extra headers{names.length > 0 ? ` (${names.length})` : ''}</summary>
      {names.map((name) => (
        <div key={name} className="telemetry-header">
          <Secret owner={owner} kind="header" name={name} label={name} saved={Boolean(saved?.headers?.[name])} onWrite={onWrite} />
          <Button size="sm" variant="ghost" aria-label={`Stop sending ${OWNER_NAMES[owner]} header ${name}`} onClick={() => onChange(names.filter((other) => other !== name))}>
            Remove header
          </Button>
        </div>
      ))}
      {names.length < MAX_TELEMETRY_HEADERS && (
        <div className="settings-field">
          <span className="telemetry-input">
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="Header name"
              aria-label={`${OWNER_NAMES[owner]} new header name`}
              aria-invalid={problem ? true : undefined}
              value={draft}
              onChange={(event) => { setDraft(event.target.value); setProblem(undefined); }}
              onKeyDown={(event) => { if (event.key === 'Enter') add(); }}
            />
            <Button size="sm" aria-label={`Add ${OWNER_NAMES[owner]} header`} disabled={!draft} onClick={add}>Add</Button>
          </span>
          {problem && <span className="telemetry-problem" role="alert">{problem}</span>}
        </div>
      )}
    </details>
  );
}

export function Authentication({ owner, endpoint, saved, onChange, onWrite }: {
  owner: TelemetryOwner;
  endpoint: SharedForm | SignalForm;
  saved: TelemetrySaved[TelemetryOwner];
  onChange(change: Partial<SharedForm>): void;
  onWrite(patch: TelemetrySecretPatch): void;
}): JSX.Element {
  const { auth, headerName } = endpoint;
  const errors = endpointErrors(owner, endpoint);
  const id = useId();
  return (
    <>
      <div className="settings-field">
        <label className="settings-label" htmlFor={id}>Authentication</label>
        <select
          id={id}
          className="ow-select"
          value={auth}
          // A refused header name must not stay behind in a field no longer shown.
          onChange={(event) => onChange({ auth: event.target.value as TelemetryAuth, ...(errors.headerName && { headerName: '' }) })}
        >
          {AUTH_NAMES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {auth === 'bearer' && <Secret key="token" owner={owner} kind="token" label="Token" saved={Boolean(saved?.token)} onWrite={onWrite} />}
      {auth === 'basic' && (
        <>
          <Secret key="user" owner={owner} kind="user" label="User" saved={Boolean(saved?.user)} onWrite={onWrite} />
          <Secret key="password" owner={owner} kind="password" label="Password" saved={Boolean(saved?.password)} onWrite={onWrite} />
        </>
      )}
      {auth === 'header' && (
        <>
          <TextField label="Header name" value={headerName} error={errors.headerName} onCommit={(name) => onChange({ headerName: name })} />
          {headerName && !errors.headerName && (
            <Secret key={headerName} owner={owner} kind="header" name={headerName} label="Header value" saved={Boolean(saved?.headers?.[headerName])} onWrite={onWrite} />
          )}
        </>
      )}
      {auth !== 'header' && errors.headerName && <span className="telemetry-problem" role="alert">{errors.headerName}</span>}
      <ExtraHeaders owner={owner} endpoint={endpoint} saved={saved} onChange={(extraHeaders) => onChange({ extraHeaders })} onWrite={onWrite} />
    </>
  );
}
