import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type RunnersResponse } from '@ordewell/core';
import { printSubplannerNote } from '../subplannerNote';

/** The note on subplanners as a command prints it (ADR-0055 D22). */

const router: RunnersResponse['runners'][number] = { id: 'openrouter', name: 'OpenRouter', enabled: true, perToken: true };
const daemon = (over: { show?: boolean; run?: Partial<typeof RUN_SETTINGS_DEFAULTS>; fails?: boolean } = {}) => ({
  getSettings: vi.fn(async () => {
    if (over.fails) throw new Error('gone');
    return { run: { ...RUN_SETTINGS_DEFAULTS, ...over.run }, delegationOffered: true } as never;
  }),
  claimSubplannerNote: vi.fn(async () => over.show ?? true),
});

describe('printSubplannerNote', () => {
  const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  afterEach(() => { said.mockClear(); });

  it('says it to a person, on stderr, with commands that work in any shell', async () => {
    await printSubplannerNote(daemon(), [router], true);
    expect(said.mock.calls).toEqual([['Subplanners are on. They can use many tokens, and OpenRouter may be billed per token. Each one stops and asks you at 200M tokens. Fine as it is. Turn them off: ordewell delegation off. Change the limit: ordewell delegation 100M.']]);
  });

  it('leaves a script alone, and the note to whoever sees one next', async () => {
    const api = daemon();
    await printSubplannerNote(api, [router], false);
    expect([said.mock.calls.length, api.claimSubplannerNote.mock.calls.length]).toEqual([0, 0]);
  });

  it('says nothing on subscriptions only, with subplanners off, or where it was shown', async () => {
    await printSubplannerNote(daemon(), [{ ...router, perToken: undefined }], true);
    await printSubplannerNote(daemon({ run: { delegationTokens: 0 } }), [router], true);
    await printSubplannerNote(daemon({ show: false }), [router], true);
    expect(said).not.toHaveBeenCalled();
  });

  it('never fails the command', async () => {
    await expect(printSubplannerNote(daemon({ fails: true }), [router], true)).resolves.toBeUndefined();
  });
});
