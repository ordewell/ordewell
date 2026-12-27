import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@ordewell/ui/design';
import type { AiProvider } from '@ordewell/core';
import { endpointUrlProblem, isProviderRunner, PROVIDER_PRIORITY, VENDORS } from '@ordewell/core/plan-utils';
import type { KeyEntryAnswer, KeyEntryRequest } from '@ordewell/ui/host';
import './confirm.css';

// The answer's settings write and its warnings are the session host's, in ui: the dialog is the window's way of asking.
export {
  keyEntryEnv, keyEntryRefusal, unsavedChoiceWarning, unsavedKeyWarning, vendorNowPlansNote,
  type KeyEntryAnswer, type KeyEntryRequest,
} from '@ordewell/ui/host';

/** The provider whose endpoint, not a key, is what sets it up: a local server takes no key. */
const CUSTOM: AiProvider = 'openai_compatible';

interface DialogProps {
  request: KeyEntryRequest;
  answer(result: KeyEntryAnswer | null): void;
}

/** One provider's name, as core words it. */
function providerName(provider: AiProvider): string {
  return VENDORS[provider].label;
}

/** A provider in the list, marked when its key adds no built-in runner: it has no model that takes tools to run tasks on. */
function providerChoice(provider: AiProvider): string {
  return isProviderRunner(provider) ? providerName(provider) : uiText('{providerName} (planner only)', { providerName: providerName(provider) });
}

export function KeyEntryDialog({ request, answer }: DialogProps): JSX.Element {
  const [provider, setProvider] = useState<AiProvider>(request.provider ?? PROVIDER_PRIORITY[0]);
  const [key, setKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const hintId = useId();
  const urlProblemId = useId();
  const meta = VENDORS[provider];
  const custom = provider === CUSTOM;
  const urlProblem = endpointUrlProblem(baseUrl);
  const ready = custom ? urlProblem === undefined : key.trim() !== '';
  const answerOf = (): KeyEntryAnswer => (custom ? { provider, key: key.trim(), baseUrl: baseUrl.trim() } : { provider, key });
  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && ready) { event.preventDefault(); answer(answerOf()); }
  };
  // A key typed for one vendor is never saved as another's.
  const chooseProvider = (next: AiProvider): void => {
    setProvider(next);
    setKey('');
  };

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field.current?.focus();
    return () => before?.focus();
  }, []);

  return (
    <div className="frame-scrim session-confirm-scrim">
      <div
        ref={panel}
        className="session-confirm key-entry"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={hintId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); answer(null); return; }
          // A modal keeps Tab inside it: the window behind cannot be acted on until it is answered.
          if (event.key !== 'Tab') return;
          const controls = [...(panel.current?.querySelectorAll<HTMLElement>('input, select, button') ?? [])].filter((el) => !el.hasAttribute('disabled'));
          const at = controls.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey ? (at <= 0 ? controls.length - 1 : at - 1) : (at + 1) % controls.length;
          event.preventDefault();
          controls[next]?.focus();
        }}
      >
        <p id={titleId} className="session-confirm-message">{custom ? 'Endpoint' : uiText('API key')} {uiText('for')} {providerName(provider)}</p>
        <p id={hintId} className="session-confirm-detail">
          {custom
            ? <>Ordewell reaches it at this URL, stored as <code>{meta.baseUrlEnvVar}</code>. A key, if it takes one, is stored as <code>{meta.apiKeyEnvVar}</code> and never shown again; left empty, a key saved before is removed.</>
            : request.runnerLabel
              ? <>Ordewell hands this key to {request.runnerLabel}. It is stored as <code>{meta.apiKeyEnvVar}</code> and never shown again.</>
              : <>Ordewell uses it as <code>{meta.apiKeyEnvVar}</code>, and never shows it again.</>}
        </p>
        {request.provider === undefined && (
          <label className="key-entry-field">
            <span>{uiText('Provider')}</span>
            <select className="ow-select" value={provider} onChange={(event) => chooseProvider(event.target.value as AiProvider)} aria-label={uiText("Provider")}>
              {PROVIDER_PRIORITY.map((id) => <option key={id} value={id}>{providerChoice(id)}</option>)}
            </select>
          </label>
        )}
        {custom && (
          <label className="key-entry-field">
            <span>{uiText('Endpoint URL')}</span>
            <input
              ref={request.provider === CUSTOM ? field : undefined}
              type="url"
              className="key-entry-input"
              aria-label={uiText('Endpoint URL')}
              placeholder={meta.defaultBaseUrl}
              autoComplete="off"
              spellCheck={false}
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              onKeyDown={submitOnEnter}
              aria-invalid={baseUrl.trim() !== '' && urlProblem !== undefined}
              {...(baseUrl.trim() !== '' && urlProblem ? { 'aria-describedby': urlProblemId } : {})}
            />
            {/* Said only once something is typed: an empty field needs no telling off. */}
            {baseUrl.trim() !== '' && urlProblem && <span id={urlProblemId} className="key-entry-problem" role="status">{urlProblem}</span>}
          </label>
        )}
        <label className="key-entry-field">
          <span>{custom ? uiText('API key (optional)') : uiText('API key')}</span>
          <input
            ref={request.provider === CUSTOM ? undefined : field}
            type="password"
            className="key-entry-input"
            aria-label={uiText("API key")}
            autoComplete="off"
            spellCheck={false}
            value={key}
            onChange={(event) => setKey(event.target.value)}
            onKeyDown={submitOnEnter}
          />
        </label>
        <div className="session-confirm-actions">
          <Button className="session-confirm-cancel" onClick={() => answer(null)}>{uiText('Cancel')}</Button>
          <Button variant="primary" disabled={!ready} onClick={() => answer(answerOf())}>{uiText('Save')}</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Ask for one key in the window. Null is no answer, which every caller reads
 * as no: nothing is written, and nothing further is remembered.
 */
export function askForKey(request: KeyEntryRequest = {}): Promise<KeyEntryAnswer | null> {
  return new Promise((resolve) => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const answer = (result: KeyEntryAnswer | null): void => {
      root.unmount();
      container.remove();
      resolve(result);
    };
    root.render(<KeyEntryDialog request={request} answer={answer} />);
  });
}
