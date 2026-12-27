import { uiText } from '@ordewell/core/plan-utils';
import type { ShellTarget } from '../../../shared/bridge';
import type { FrameApi } from '../../frame/api';
import { SETTINGS_TAB } from '../../frame/commands';

let dismissLast: (() => void) | undefined;

/**
 * "Open in editor" for a file of the checkout, in the program chosen in
 * Settings. One that did not start is said where it can be seen, with the way
 * to choose another; nothing else is started in its place.
 */
export async function openInEditor(api: FrameApi, target: ShellTarget): Promise<void> {
  const result = await window.ordewell.shell.openInEditor(target);
  dismissLast?.();
  dismissLast = undefined;
  if (result.ok) return;
  const message = result.message ?? uiText('That did not work.');
  if (!result.inSettings) { api.announce(message); return; }
  const dismiss = api.showBanner({
    id: 'open-in-editor',
    tone: 'warning',
    title: message,
    body: uiText('Choose the program under “Open files with” in Settings.'),
    actions: [
      { label: uiText('Open Settings'), run: () => api.openTab(SETTINGS_TAB) },
      { label: uiText('Dismiss'), run: () => dismiss() },
    ],
  });
  dismissLast = dismiss;
}
