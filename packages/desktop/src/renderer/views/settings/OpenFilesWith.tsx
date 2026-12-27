import { uiText } from '@ordewell/core/plan-utils';
import { useState } from 'react';
import type { ActionResult, EditorsView } from '../../../shared/bridge';
import { useEditors } from '../../editors';

/** The list's own last row; main's ids are never this. */
const PICK = 'pick-other';

/** What applies in a window on another machine, where only VS Code and Cursor can open a file (ADR-0084). Nothing to say when it is the same program. */
function onAnotherMachine({ opensIn, remoteEditor }: EditorsView): string {
  if (remoteEditor === undefined) return uiText(' In a window on another machine, it is offered only with VS Code or Cursor.');
  return remoteEditor === opensIn ? '' : uiText(' In a window on another machine, it uses {editor}.', { editor: remoteEditor });
}

/**
 * Which program "Open in editor" starts. The page draws main's list and sends
 * back an id; "Other program…" has main open the system's file picker, so no
 * program or path is ever named here.
 */
export function OpenFilesWith(): JSX.Element | null {
  const view = useEditors();
  const [problem, setProblem] = useState<string>();
  if (!view) return null;
  const choose = async (id: string): Promise<void> => {
    setProblem(undefined);
    const answer: Promise<ActionResult> = id === PICK ? window.ordewell.editors.pickOther() : window.ordewell.editors.choose(id);
    const result = await answer.catch((error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
    if (!result.ok) setProblem(result.message ?? uiText('That did not work.'));
  };
  return (
    <div className="settings-field">
      <label className="settings-label" htmlFor="settings-open-files-with">{uiText('Open files with')}</label>
      {/* Main's answer moves the selection, so a cancelled or refused pick leaves it where it was. */}
      <select className="ow-select" id="settings-open-files-with" aria-describedby="settings-open-files-with-hint" value={view.current} onChange={(event) => { void choose(event.target.value); }}>
        {view.choices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        <option value={PICK}>{uiText('Other program…')}</option>
      </select>
      <span className="settings-hint" id="settings-open-files-with-hint">{uiText('The program Open in editor uses.')}{onAnotherMachine(view)}</span>
      {problem && <span className="settings-hint" role="alert">{problem}</span>}
    </div>
  );
}
