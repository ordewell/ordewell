import { uiText } from '@ordewell/core/plan-utils';
import * as vscode from 'vscode';
import { bytesWord, listPins, listSessions, markSessionOpened, pinnedFirst, pinSession, sessionDataBytes, unpinSession, watchSessionList, type SessionMeta } from '@ordewell/core';
import { liveRunSessionIds } from './sessionStatusWord';

/**
 * The window's saved-session picker. The pins are the workspace's one list,
 * every surface's (the desktop's sidebar, the TUI's picker): a pinned session
 * is listed first, each row's button pins or unpins it there, and a pin or
 * unpin made on another surface moves the row while the picker is open. This
 * extension runs core in its own process and holds no daemon socket, so it
 * hears that from the list's file, as it hears the shared settings.
 */

type Row = vscode.QuickPickItem & { sessionId: string };

const PIN: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('pin'), tooltip: uiText('Pin') };
const UNPIN: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('pinned'), tooltip: uiText('Unpin') };

/** What a session that cannot be read says: which one, and where to go next. */
export function unreadableSessionMessage(sessionId: string): string {
  return uiText('Could not load session {sessionId}: its file is missing or unreadable. Pick another one with /sessions.', { sessionId });
}

export interface SessionPickerOptions {
  placeholder: (count: number) => string;
  /** The row's words beside the goal; `liveIds` are the sessions whose run is live. */
  describe: (meta: SessionMeta, liveIds: ReadonlySet<string>) => Pick<vscode.QuickPickItem, 'description' | 'detail'>;
  /** Past this many the oldest unpinned sessions are left out; every pinned one is listed. */
  limit?: number;
  matchOnDescription?: boolean;
  matchOnDetail?: boolean;
}

function rows(workspace: string, sessions: readonly SessionMeta[], options: SessionPickerOptions, sizes: ReadonlyMap<string, number>, liveIds: ReadonlySet<string>): Row[] {
  const pins = listPins(workspace);
  const pinned = new Set(pins);
  const ordered = pinnedFirst(sessions, pins);
  const shown = options.limit === undefined
    ? ordered
    : [...ordered.filter((s) => pinned.has(s.id)), ...ordered.filter((s) => !pinned.has(s.id)).slice(0, options.limit)];
  return shown.map((meta) => {
    const described = options.describe(meta, liveIds);
    const size = sizes.get(meta.id);
    return {
      label: pinned.has(meta.id) ? `$(pinned) ${meta.goal}` : meta.goal,
      ...described,
      ...(size !== undefined ? { description: [described.description, bytesWord(size)].filter(Boolean).join(' · ') } : {}),
      sessionId: meta.id,
      buttons: [pinned.has(meta.id) ? UNPIN : PIN],
    };
  });
}

/** What each listed session's data dir holds on disk, as every surface's list says it. */
async function measured(workspace: string, sessions: readonly SessionMeta[]): Promise<Map<string, number>> {
  return new Map(await Promise.all(sessions.map(async (meta) => [meta.id, await sessionDataBytes(meta.id, workspace)] as const)));
}

/** The session the user picked, or undefined when they dismissed the picker. `sessions`: the list as just read. */
export function pickSession(workspace: string, sessions: readonly SessionMeta[], options: SessionPickerOptions): Promise<string | undefined> {
  const pick = vscode.window.createQuickPick<Row>();
  pick.placeholder = options.placeholder(sessions.length);
  pick.matchOnDescription = options.matchOnDescription ?? false;
  pick.matchOnDetail = options.matchOnDetail ?? false;
  let listed = sessions;
  let liveIds = liveRunSessionIds(workspace);
  let sizes: ReadonlyMap<string, number> = new Map();
  let closed = false;

  // The highlight stays on the row it was on, wherever a pin moved it.
  const show = (): void => {
    const on = pick.activeItems[0]?.sessionId;
    pick.items = rows(workspace, listed, options, sizes, liveIds);
    const again = pick.items.find((row) => row.sessionId === on);
    if (again) pick.activeItems = [again];
  };
  // Walked after the rows are up, so a long session's logs never hold the picker back; a size it cannot read is left off.
  const measure = (): void => {
    const of = listed;
    void measured(workspace, of).then((found) => {
      if (closed || of !== listed) return;
      sizes = found;
      show();
    }, () => undefined);
  };
  show();
  measure();

  // Read afresh, the list too: the change may be a session another surface just opened or saved.
  const watching = watchSessionList(workspace, () => {
    listed = listSessions(workspace);
    liveIds = liveRunSessionIds(workspace);
    show();
    measure();
  });

  return new Promise((resolve) => {
    let picked: string | undefined;
    pick.onDidTriggerItemButton(({ item }) => {
      try {
        if (listPins(workspace).includes(item.sessionId)) unpinSession(workspace, item.sessionId);
        else pinSession(workspace, item.sessionId);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not change the pin: ${err instanceof Error ? err.message : String(err)}`);
      }
      show();
    });
    pick.onDidAccept(() => {
      picked = pick.selectedItems[0]?.sessionId;
      pick.hide();
    });
    pick.onDidHide(() => {
      closed = true;
      watching?.dispose();
      pick.dispose();
      resolve(picked);
    });
    pick.show();
  });
}

/**
 * The user opened the session, which every surface's list shows as its
 * lastOpenedAt. Only a pick says so: a window reload's restore is no open. A
 * record that cannot be written leaves the session opened all the same.
 */
export function recordSessionOpen(workspace: string, sessionId: string, log: (line: string) => void = () => {}): void {
  try {
    markSessionOpened(workspace, sessionId);
  } catch (err) {
    log(`Could not record the session open: ${err instanceof Error ? err.message : String(err)}`);
  }
}
