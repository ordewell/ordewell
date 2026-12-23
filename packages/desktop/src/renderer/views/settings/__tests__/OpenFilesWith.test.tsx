import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionResult, EditorsView } from '../../../../shared/bridge';
import { OpenFilesWith } from '../OpenFilesWith';

const CHOICES = [{ id: 'default', name: 'System default' }, { id: 'vscode', name: 'VS Code' }, { id: 'zed', name: 'Zed' }];

/** Main's half: it keeps the choice and tells every window when it changed. */
let view: EditorsView;
let tell: (next: EditorsView) => void;
const choose = vi.fn(async (id: string): Promise<ActionResult> => {
  tell({ ...view, current: id, opensIn: CHOICES.find((choice) => choice.id === id)?.name });
  return { ok: true };
});
const pickOther = vi.fn(async (): Promise<ActionResult> => ({ ok: true }));

beforeEach(() => {
  choose.mockClear();
  pickOther.mockClear();
  view = { choices: CHOICES, current: 'default', remoteEditor: 'VS Code' };
  Object.defineProperty(window, 'ordewell', {
    configurable: true,
    value: { editors: { state: async () => view, choose, pickOther, onChange: (cb: typeof tell) => { tell = (next) => { view = next; cb(next); }; return () => undefined; } } },
  });
});

const list = async (): Promise<HTMLSelectElement> => screen.findByRole('combobox', { name: 'Open files with' });
const pick = (select: HTMLSelectElement, name: string): void => {
  const option = within(select).getByRole<HTMLOptionElement>('option', { name });
  fireEvent.change(select, { target: { value: option.value } });
};

describe('Open files with', () => {
  it('lists what main found and Other program…, and has no field to type in', async () => {
    render(<OpenFilesWith />);
    const select = await list();
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['System default', 'VS Code', 'Zed', 'Other program…']);
    expect(select).toHaveDisplayValue('System default');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('sends main an id, and shows the choice main made', async () => {
    render(<OpenFilesWith />);
    pick(await list(), 'Zed');
    expect(choose.mock.calls).toEqual([['zed']]);
    await waitFor(async () => expect(await list()).toHaveDisplayValue('Zed'));
  });

  it('has main open the picker, sending it nothing, and keeps the choice when it is cancelled', async () => {
    render(<OpenFilesWith />);
    pick(await list(), 'Other program…');
    expect(pickOther.mock.calls).toEqual([[]]);
    expect(choose).not.toHaveBeenCalled();
    expect(await list()).toHaveDisplayValue('System default');
  });

  it('says why a pick was refused', async () => {
    pickOther.mockResolvedValueOnce({ ok: false, message: '“notes.txt” is not a program that can be started.' });
    render(<OpenFilesWith />);
    pick(await list(), 'Other program…');
    expect(await screen.findByRole('alert')).toHaveTextContent('“notes.txt” is not a program that can be started.');
    expect(await list()).toHaveDisplayValue('System default');
  });

  it('follows a choice made in another window, a command from prefs.json among them', async () => {
    render(<OpenFilesWith />);
    await list();
    act(() => tell({ choices: [...CHOICES, { id: 'custom', name: 'Custom command (prefs.json)' }], current: 'custom' }));
    expect(await list()).toHaveDisplayValue('Custom command (prefs.json)');
  });

  it('says what applies on another machine only where it differs', async () => {
    render(<OpenFilesWith />);
    await list();
    expect(screen.getByText('The program Open in editor uses. In a window on another machine, it uses VS Code.')).toBeInTheDocument();
    act(() => tell({ choices: CHOICES, current: 'vscode', opensIn: 'VS Code', remoteEditor: 'VS Code' }));
    expect(screen.getByText('The program Open in editor uses.')).toBeInTheDocument();
    act(() => tell({ choices: CHOICES, current: 'zed', opensIn: 'Zed' }));
    expect(screen.getByText('The program Open in editor uses. In a window on another machine, it is offered only with VS Code or Cursor.')).toBeInTheDocument();
  });
});
