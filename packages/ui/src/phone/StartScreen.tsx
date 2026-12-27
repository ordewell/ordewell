import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Attachment } from '@ordewell/core';
import { ChevronRight } from 'lucide-react';
import { AddFiles, DraftFiles, useFileDraft } from '../chat/components/FileDraftParts';
import type { FilePort } from '../chat/fileDraft';
import { useCommandList } from '../chat/components/CommandList';
import { fromKeyboard } from '../chat/slashSuggestions';
import { Button } from '../design/Button';
import { isBuiltinSlashCommand } from '../shared/slashCommands';
import { answerTo, GOAL_COMMANDS, isBareCommand, NOT_ON_PHONE, phoneCommand } from './commands';
import { SelectField } from './fields';
import type { PhoneSessionHost } from './phoneSessionHost';
import { useScreen, type PhoneNavigation } from './navigation';
import type { PhoneTransport } from './phoneTransport';
import { plannerLine, SettingsScreen, settingsKnown, useConnected, Waiting } from './SettingsScreen';
import { useSession } from './useSession';

/** Each project by its folder's name, with the folder it is in where two share one. */
export function projectNames(projects: readonly string[]): string[] {
  const parts = projects.map((path) => path.split(/[\\/]/).filter(Boolean));
  const last = parts.map((p) => p.at(-1) ?? '/');
  return parts.map((p, at) => (last.filter((name) => name === last[at]).length > 1 && p.length > 1 ? `${last[at]} (${p.at(-2)})` : last[at]!));
}

/**
 * A new session: what, where, start. What it is planned and run with is the
 * last session's, said in one line that opens onto the choice.
 */
export function StartScreen({ host, transport, navigation, projects, onProject, goal, onGoal, onSent, files: port }: {
  host: PhoneSessionHost;
  transport: PhoneTransport;
  navigation: PhoneNavigation;
  projects: readonly string[];
  /** False when the app keeps the project it has: a start sent there may still stand. */
  onProject: (workspace: string) => Promise<boolean>;
  goal: string;
  onGoal: (goal: string) => void;
  /** The goal went to the computer, or, with false, started nothing it told of. */
  onSent: (gone: boolean) => void;
  files?: FilePort;
}): JSX.Element {
  const { state } = useSession(host);
  const connected = useConnected(transport);
  const { draft: files, view: fileView } = useFileDraft(port);
  const sending = fileView.sending !== undefined;
  const [choosing, setChoosing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState('');
  const line = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const choosePlanner = (): void => { onGoal(''); setProblem(''); setChoosing(true); };
  const { list, follow } = useCommandList({ text: goal, write: onGoal, field, commands: GOAL_COMMANDS, skills: state.skills, onCommand: choosePlanner });
  const leave = useCallback(() => { setChoosing(false); setTimeout(() => line.current?.focus(), 0); }, []);
  useScreen(navigation, true, choosing ? uiText("Planner and runners") : undefined, leave);

  useEffect(() => {
    // As a chat does when it can draw: the host reads the planner and runners for it.
    const port = host.port('start');
    const off = port.subscribe((msg) => {
      if (msg.type !== 'showError') return;
      // One the computer is still getting ready for is in no list yet: Start asks after it, and starts it once.
      if (msg.code !== 'connection_lost') setProblem(msg.error);
      else setProblem(msg.mayBeDone ? uiText("The computer has not said whether this started. Tap Start to look again: it cannot start twice.") : uiText('{error} Nothing was started.', { error: msg.error }));
    });
    port.post({ type: 'ready' });
    let gone = false;
    setStarting(true);
    void host.resume().catch((error: unknown) => { if (!gone) setProblem(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!gone) setStarting(false); });
    return () => { gone = true; off(); };
  }, [host]);

  const known = settingsKnown(state);
  const canPlan = state.configuredProviders.length > 0 || state.planner.backends.some((b) => b.usable);
  const begin = (kept: Attachment[]): void => {
    setStarting(true);
    onSent(true);
    port?.write([]);
    // Left mounted when it started: the session takes this screen's place.
    void host.begin(goal.trim(), kept).then((started) => {
      if (started) return files?.clear();
      setStarting(false);
      onSent(false);
      port?.write(files?.getSnapshot().files ?? []);
      return undefined;
    });
  };
  const start = (): void => {
    setProblem('');
    const typed = fromKeyboard(goal);
    // With words behind it, it is a goal. One a phone never runs is refused all the same: a key may follow `/key-set`.
    if (isBuiltinSlashCommand(typed) && (isBareCommand(typed) || phoneCommand(typed) in NOT_ON_PHONE)) {
      const command = phoneCommand(typed);
      if (GOAL_COMMANDS.some(({ label }) => phoneCommand(label) === command)) choosePlanner();
      else setProblem(answerTo(typed, uiText('once the session has started')));
      return;
    }
    // They stay until it has started: a start that is refused is tried again with them, and none is uploaded twice.
    if (files) void files.send(begin, { keep: true });
    else begin([]);
  };

  if (choosing) {
    return (
      <main className="phone">
        {problem && <p className="phone-notice phone-problem" role="alert"><span>{problem}</span> <button type="button" className="phone-link" onClick={() => setProblem('')}>{uiText('OK')}</button></p>}
        <SettingsScreen host={host} transport={transport} />
      </main>
    );
  }
  const names = projectNames(projects);
  return (
    <main className="phone phone-start">
      <div className="phone-scroll phone-details">
        <label className="phone-goal">
          <span className="visually-hidden">{uiText("Goal")}</span>
          <textarea ref={field} className="ow-input" rows={4} value={goal} disabled={starting} readOnly={sending} placeholder={uiText("What do you want done?")} onChange={(event) => { onGoal(event.target.value); follow(event.target); }} onSelect={(event) => follow(event.currentTarget)} />
        </label>
        {files && <div className="phone-goal-files"><DraftFiles draft={files} view={fileView} /><AddFiles draft={files} view={fileView} disabled={starting} /></div>}
        <section aria-label={uiText("Where and with what")}>
          <SelectField label={uiText("Project")} value={host.workspace} disabled={starting || sending} onPick={(workspace) => {
            setProblem('');
            void onProject(workspace).then((moved) => { if (!moved) setProblem(uiText('This session may have started already. Look for it in the list of sessions before you start one in another project.')); });
          }}>
            {projects.map((path, at) => <option key={path} value={path}>{names[at]}</option>)}
          </SelectField>
          {!known ? <Waiting host={host} state={state} />
            : canPlan ? (
              <button ref={line} type="button" className="phone-field phone-row" disabled={starting || sending} aria-label={uiText('Planner and runners: {plannerLine}. Change', { plannerLine: plannerLine(state) })} onClick={() => { setProblem(''); setChoosing(true); }}>
                <span className="phone-field-label">{uiText('Planner')}</span><span className="phone-row-value">{plannerLine(state)}</span><ChevronRight size={16} aria-hidden="true" />
              </button>
            ) : <p className="phone-hint" role="note">{uiText("Nothing on the computer can plan yet. Set up a coding agent or an API key there first.")}</p>}
        </section>
        {problem && <p className="phone-start-problem" role="alert">{problem}</p>}
      </div>
      {!starting && !sending && list}
      <div className="phone-start-bar">
        {starting && !connected && <p className="phone-hint" role="status">{uiText("Waiting for the computer, to see whether the session started.")}</p>}
        {sending ? <Button size="lg" onClick={() => { files?.cancel(); host.dropUploads(); }}>{uiText("Cancel")}</Button> : <Button size="lg" variant="primary" aria-busy={starting} disabled={starting || !(files?.ready ?? true) || !connected || !known || !canPlan || goal.trim() === ''} onClick={start}>
          {starting && goal ? uiText("Starting…") : uiText("Start")}
        </Button>}
      </div>
    </main>
  );
}
