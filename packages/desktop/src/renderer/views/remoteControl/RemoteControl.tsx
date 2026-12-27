import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useState } from 'react';
import { Button, LoadingState } from '@ordewell/ui/design';
import { remoteControlGuide, sshOsOf } from '@ordewell/core/plan-utils';
import type { AppInfo } from '../../../shared/bridge';
import { writeClipboardText } from '../../clipboard';
import type { FrameApi, Unregister } from '../../frame/api';
import { useDaemonStatus } from '../../useDaemonStatus';
import { all } from '../Stub';
import './remoteControl.css';

const TITLE = uiText('Control from another machine');
const TAB = { kind: 'remoteControl', id: 'remoteControl', title: TITLE } as const;

function Command({ command }: { command: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    // A refused clipboard leaves the command on the page to select.
    void writeClipboardText(command).then(() => setCopied(true), () => undefined);
  };
  return (
    <div className="remote-control-command">
      <code>{command}</code>
      <Button size="sm" variant="ghost" aria-label={`Copy ${command}`} onClick={copy}>{copied ? uiText('Copied') : uiText('Copy')}</Button>
    </div>
  );
}

/**
 * *Control from another machine* (ADR-0084 M12): core's steps for the computer
 * this window's folder is on. It only says them; turning SSH on stays the
 * user's to do.
 */
function RemoteControl({ folder, host, platform }: { folder: string; host?: string; platform: string }): JSX.Element {
  const [computer, setComputer] = useState<AppInfo['computer']>();
  const status = useDaemonStatus();
  useEffect(() => {
    let live = true;
    void window.ordewell.app.info().then((info) => { if (live) setComputer(info.computer); });
    return () => { live = false; };
  }, []);

  if (!computer || !status) return <LoadingState label={uiText('Reading this computer…')} />;
  const guide = remoteControlGuide({
    client: 'desktop',
    folder,
    ...(host !== undefined ? { remote: host } : { os: sshOsOf(platform), user: computer.user, hostname: computer.hostname }),
    port: status.port,
    sharedPort: computer.sharedPort,
  });
  let step = 0;
  return (
    <article className="remote-control" aria-label={TITLE}>
      <h2>{TITLE}</h2>
      {guide.map((section, index) => (
        <section key={index}>
          {section.title !== undefined && <h3>{`${++step}. ${section.title}`}</h3>}
          {section.lines.map((line) => ('command' in line
            ? <Command key={line.command} command={line.command} />
            : <p key={line.text}>{line.text}</p>))}
        </section>
      ))}
    </article>
  );
}

export function register(api: FrameApi): Unregister {
  return all(
    api.registerTabKind({
      kind: TAB.kind,
      render: () => <RemoteControl folder={api.workspace} platform={api.platform} {...(api.host !== undefined ? { host: api.host } : {})} />,
    }),
    // The title bar's ⋯ menu holds the session's other actions.
    api.registerCommand({ id: 'remote.control', title: TITLE, more: true, run: () => api.openTab(TAB) }),
  );
}
