import React, { useId, useState } from 'react';
import { OTLP_TARGETS, parseOtlp, serializeOtlp, type OtlpEndpoint } from '@ordewell/core/plan-utils';

function TraceField({ field, endpoint, disabled, onChange }: {
  field: keyof OtlpEndpoint;
  endpoint: OtlpEndpoint;
  disabled: boolean;
  onChange(value: string): void;
}) {
  const [draft, setDraft] = useState(String(endpoint[field]));
  const [error, setError] = useState('');
  const errorId = useId();
  const commit = (): void => {
    const traces: Partial<OtlpEndpoint> = { ...endpoint };
    if (draft === '') delete traces[field];
    else if (field === 'port') traces.port = Number(draft);
    else traces.path = draft;
    const parsed = parseOtlp(JSON.stringify({ traces }));
    if (typeof parsed === 'string') {
      setError(parsed);
    } else if (parsed) {
      setDraft(String(parsed[field]));
      if (parsed[field] !== endpoint[field]) onChange(serializeOtlp(parsed));
    }
  };
  return (
    <>
      <label>
        <span>{field === 'port' ? 'Port' : 'Path'}</span>
        <input type="text" inputMode={field === 'port' ? 'numeric' : undefined} spellCheck={false}
          value={draft} disabled={disabled} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
          onChange={(event) => { setDraft(event.target.value); setError(''); }}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} />
      </label>
      {error && <span id={errorId} role="alert">{error}</span>}
    </>
  );
}

export function TraceSettings({ value, disabled = false, onChange }: {
  value: string;
  disabled?: boolean;
  onChange(value: string): void;
}) {
  const parsed = parseOtlp(value);
  const endpoint = typeof parsed === 'string' ? undefined : parsed;
  const selection = OTLP_TARGETS.find(({ id }) => id === value)?.id ?? (endpoint ? 'custom' : '');
  return (
    <div className="ow-trace-settings">
      <label>
        <span>Send traces to</span>
        <select className="ow-select" value={selection} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
          <option value="">Off</option>
          {OTLP_TARGETS.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          {selection === 'custom' && <option value="custom">Custom</option>}
        </select>
      </label>
      {endpoint && (
        <>
          {/* Keyed by its own value: saving one field must not reset the other mid-edit. */}
          <TraceField key={`port ${endpoint.port}`} field="port" endpoint={endpoint} disabled={disabled} onChange={onChange} />
          <TraceField key={`path ${endpoint.path}`} field="path" endpoint={endpoint} disabled={disabled} onChange={onChange} />
          <output>http://127.0.0.1:{endpoint.port}{endpoint.path}</output>
        </>
      )}
    </div>
  );
}
