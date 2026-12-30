import { useEffect, useRef, useState } from 'react';
import type { PhoneBridge, PhoneSessionStart } from './bridge';
import { GOAL, GOAL_SENT, PhoneDrafts } from './drafts';
import { PhoneFiles } from './files';
import { PhoneApp } from './PhoneApp';
import { PhoneSessionHost } from './phoneSessionHost';
import type { PhoneNavigation } from './navigation';
import type { PhoneTransport } from './phoneTransport';
import { StartScreen } from './StartScreen';
import { useSession } from './useSession';

/** Something the app says with no more to it, as a page hears it: its button for the settings, or a tapped notice. Returns the undo. */
export type OnAppSays = (listener: () => void) => () => void;

/**
 * The page: one session, or the one still to be started that it then becomes.
 * Until then its project may change, each with a host of its own, since
 * what plans and runs there is that folder's.
 */
export function PhoneRoot({ start, bridge, transport, navigation, onSettings, onWaiting, onHost }: {
  start: PhoneSessionStart; bridge: PhoneBridge; transport: PhoneTransport; navigation: PhoneNavigation; onSettings?: OnAppSays; onWaiting?: OnAppSays;
  /** The host the page draws, each time it is another. */
  onHost?: (host: PhoneSessionHost) => void;
}): JSX.Element {
  const [host, setHost] = useState(() => new PhoneSessionHost(start, transport, bridge));
  const [drafts] = useState(() => new PhoneDrafts((text) => { void bridge.drafts(text).catch(() => undefined); }, start.drafts));
  // Kept in the session as it is now: until it is started, its project may change under its files.
  const at = useRef('');
  at.current = `${start.sessionId} ${host.workspace}`;
  const [files] = useState(() => new PhoneFiles(bridge, transport, drafts, () => at.current));
  useEffect(() => files.keepDrafted(), [files]);
  const [goalFiles] = useState(() => files.of(GOAL));
  const [goal, setGoal] = useState(() => drafts.of(GOAL).read());
  const writeGoal = (text: string): void => {
    setGoal(text);
    drafts.of(GOAL).write(text);
    if (text === '') drafts.of(GOAL_SENT).write('');
  };
  const [doubt] = useState(() => !['', start.sessionId].includes(drafts.of(GOAL_SENT).read()));
  useSession(host);
  const { started } = host;
  const told = useRef(start.start === undefined);
  useEffect(() => {
    if (started && !told.current) {
      told.current = true;
      // The goal and its files stay until now, so a page ended while the start was out leaves them to the next one.
      // Let go before the app is told: from then on it keeps what the page writes with the session.
      drafts.of(GOAL).write('');
      drafts.of(GOAL_SENT).write('');
      drafts.writeFiles(GOAL, []);
      host.tellStarted();
    }
  }, [host, started, drafts]);
  useEffect(() => { onHost?.(host); void host.show(); }, [host, onHost]);

  const moving = useRef(false);
  /** Whether the page is in that project now. */
  const choose = async (workspace: string): Promise<boolean> => {
    if (moving.current || workspace === host.workspace) return true;
    moving.current = true;
    try {
      // The app takes the page to the folder first: until then every call is still the last one's.
      await bridge.project(workspace);
      host.release();
      setHost(new PhoneSessionHost({ ...start, workspace }, transport, bridge));
      return true;
    } catch {
      // Refused: the folder shown is still the one the session would start in.
      return false;
    } finally {
      moving.current = false;
    }
  };

  if (start.start && !started) {
    return <StartScreen host={host} transport={transport} navigation={navigation} projects={start.start.projects} onProject={choose} goal={goal} onGoal={writeGoal} files={goalFiles}
      doubt={doubt} onSent={(out) => drafts.of(GOAL_SENT).write(out ? start.sessionId : '')} />;
  }
  return <PhoneApp host={host} transport={transport} navigation={navigation} onSettings={onSettings} onWaiting={onWaiting} kept={start.place} drafts={drafts} files={files} />;
}
