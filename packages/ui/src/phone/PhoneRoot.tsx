import { useEffect, useRef, useState } from 'react';
import type { PhoneBridge, PhoneSessionStart } from './bridge';
import { PhoneApp } from './PhoneApp';
import { PhoneSessionHost } from './phoneSessionHost';
import type { PhoneNavigation } from './navigation';
import type { PhoneTransport } from './phoneTransport';
import { StartScreen } from './StartScreen';
import { useSession } from './useSession';

/** The app's button for the settings, as a page hears it; returns the undo. */
export type OnSettings = (listener: () => void) => () => void;

/**
 * The page: one session, or the one still to be started that it then becomes.
 * Until then its project may change, each with a host of its own, since
 * what plans and runs there is that folder's.
 */
export function PhoneRoot({ start, bridge, transport, navigation, onSettings }: { start: PhoneSessionStart; bridge: PhoneBridge; transport: PhoneTransport; navigation: PhoneNavigation; onSettings?: OnSettings }): JSX.Element {
  const [host, setHost] = useState(() => new PhoneSessionHost(start, transport, bridge));
  const [goal, setGoal] = useState('');
  useSession(host);
  const { started } = host;
  const told = useRef(start.start === undefined);
  useEffect(() => {
    if (started && !told.current) {
      told.current = true;
      host.tellStarted();
    }
  }, [host, started]);
  useEffect(() => { void host.show(); }, [host]);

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
    return <StartScreen host={host} transport={transport} navigation={navigation} projects={start.start.projects} onProject={choose} goal={goal} onGoal={setGoal} />;
  }
  return <PhoneApp host={host} transport={transport} navigation={navigation} onSettings={onSettings} kept={start.place} />;
}
