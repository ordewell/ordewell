import { useEffect, useState } from 'react';
import { Button, EmptyState, LoadingState } from '@ordewell/ui/design';
import type { DaemonStatus, RemoteEditorName, WindowContext } from '../shared/bridge';
import { registerFrameCommands } from './frame/commands';
import { Frame } from './frame/Frame';
import { FrameProvider, FrameStore } from './frame/store';
import { daemonHost } from './session/DaemonHost';
import { RunnerNames } from './session/RunnerNames';
import { useDaemonStatus } from './useDaemonStatus';
import { registerViews } from './views';
import { Welcome } from './Welcome';

/** A workspace window: the frame, with every view module registered into it. */
function WorkspaceWindow({ path, host, editor, status }: { path: string; host?: string; editor?: RemoteEditorName; status: DaemonStatus | undefined }): JSX.Element | null {
  const [store, setStore] = useState<FrameStore>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setError(undefined);
    // A remote folder's layout is kept apart from the same path on this machine.
    const layoutKey = host !== undefined ? `ssh://${host}${path}` : path;
    void Promise.all([window.ordewell.app.info(), window.ordewell.prefs.get()]).then(([info, prefs]) => {
      if (!live) return;
      setStore(new FrameStore({
        workspace: path,
        ...(host !== undefined ? { host } : {}),
        ...(editor !== undefined ? { remoteEditor: editor } : {}),
        platform: info.platform,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        layout: prefs.layouts[layoutKey],
        // Only this workspace's entry: main merges it into the others'.
        persistLayout: (saved) => { void window.ordewell.prefs.set('layouts', { [layoutKey]: saved }); },
        projects: {
          // A remote folder reopens through the welcome window's picker, which connects first.
          recents: async () => (await window.ordewell.app.recentWorkspaces()).filter((entry) => entry.host === undefined),
          onRecentsChange: (cb) => window.ordewell.app.onRecentsChange(cb),
          // Main answers with a dialog of its own when it cannot; nothing comes back for the page to show.
          open: (folder, options) => { void window.ordewell.app.openWorkspace(folder, options).catch(() => undefined); },
          newWindow: () => { void window.ordewell.app.newWindow().catch(() => undefined); },
          openDropped: (file) => window.ordewell.app.openDroppedFolder(file),
        },
      }));
    }).catch((reason: unknown) => { if (live) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { live = false; };
  }, [path, host, editor, attempt]);

  useEffect(() => {
    if (!store) return;
    const offCommands = registerFrameCommands(store);
    const offViews = registerViews(store.api);
    const offMenu = window.ordewell.app.onMenuCommand((id) => {
      // Under a dialog of the frame's own a tab's key does nothing, by the menu as by the page (Frame's useShortcuts).
      if (id.startsWith('tab.') && store.modal) return;
      store.api.runCommand(id);
    });
    return () => { offMenu(); offViews(); offCommands(); };
  }, [store]);

  if (!store) return error
    ? <EmptyState title="The project could not open" body={error} action={<Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>} />
    : <LoadingState label="Opening project…" />;
  return (
    <RunnerNames host={daemonHost(path)}>
      <FrameProvider value={store}>
        <Frame daemon={status} />
      </FrameProvider>
    </RunnerNames>
  );
}

/** Main decides what this window is; the page only draws it (ADR-0063 H6). */
export function App(): JSX.Element | null {
  const [context, setContext] = useState<WindowContext>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const status = useDaemonStatus();
  useEffect(() => {
    let live = true;
    setError(undefined);
    void window.ordewell.app.context().then((value) => { if (live) setContext(value); }, (reason: unknown) => {
      if (live) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { live = false; };
  }, [attempt]);

  if (context?.kind === 'workspace') return <WorkspaceWindow path={context.path} {...(context.host !== undefined ? { host: context.host } : {})} {...(context.editor !== undefined ? { editor: context.editor } : {})} status={status} />;
  if (context?.kind !== 'welcome') return error
    ? <EmptyState title="Ordewell could not open" body={error} action={<Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>} />
    : <LoadingState label="Opening Ordewell…" />;
  return <Welcome status={status} checkUpdates={context.checkUpdates === true} />;
}
