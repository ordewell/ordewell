import React, { useEffect, useId, useState } from 'react';
import { traceSettings } from '@ordewell/core/plan-utils';

export function TracePath({ value, disabled, onChange }: {
  value: string;
  disabled?: boolean;
  onChange(path: string): void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const result = traceSettings(true, undefined, draft);
  const invalid = typeof result === 'string';
  return (
    <>
      <label htmlFor={id}>Path</label>
      <input id={id} type="text" spellCheck={false} value={draft} disabled={disabled}
        aria-invalid={invalid} aria-describedby={invalid ? id + '-error' : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (invalid) return;
          setDraft(result.path);
          if (result.path !== value) onChange(result.path);
        }}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} />
      {invalid && <span id={id + '-error'} role="alert">{result}</span>}
    </>
  );
}
