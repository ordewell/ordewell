import { describe, it, expect } from 'vitest';
import { EMPTY_HOLD, aheadOfDraft, glued, holdPrompt, sendNowGivesBack, unsendAll, unsendLatest } from '../promptHold';
import type { Attachment } from '../../models/Attachment';

describe('prompt hold', () => {
  it('takes back the newest prompt and leaves the older ones to send', () => {
    const held = holdPrompt(holdPrompt(holdPrompt(EMPTY_HOLD, 'one'), 'two'), 'three');

    const unsent = unsendLatest(held);

    expect(unsent).toEqual({ text: 'three', rest: [{ text: 'one' }, { text: 'two' }] });
    expect(unsendLatest(EMPTY_HOLD)).toBeUndefined();
  });

  it('gives every prompt at once, glued in the order typed, for the turn\'s end, a Send now or a stop', () => {
    const held = holdPrompt(holdPrompt(EMPTY_HOLD, 'one'), 'two');

    expect(unsendAll(held)).toEqual({ text: 'one\ntwo', rest: [] });
    expect(unsendAll(EMPTY_HOLD)).toBeUndefined();
  });

  it('keeps the attachments of a prompt typed during a turn: Esc gives back its own, the turn\'s end sends them all in the order typed', () => {
    const shot: Attachment = { id: 'att-1', sha256: 'a'.repeat(64), name: 'shot.png', mime: 'image/png', bytes: 73, width: 3, height: 2, kind: 'image' };
    const spec: Attachment = { id: 'att-2', sha256: 'b'.repeat(64), name: 'spec.pdf', mime: 'application/pdf', bytes: 3939, kind: 'pdf' };
    const held = holdPrompt(holdPrompt(holdPrompt(EMPTY_HOLD, 'look', [shot]), 'plain'), 'and this', [spec]);

    expect(held).toEqual([{ text: 'look', attachments: [shot] }, { text: 'plain' }, { text: 'and this', attachments: [spec] }]);
    expect(unsendLatest(held)).toEqual({ text: 'and this', attachments: [spec], rest: [{ text: 'look', attachments: [shot] }, { text: 'plain' }] });
    expect(unsendAll(held)).toEqual({ text: 'look\nplain\nand this', attachments: [shot, spec], rest: [] });
  });

  it('glues held messages into one, oldest first, a line each (ADR-0023, F1, F5)', () => {
    expect(glued(['one', 'two', 'now'])).toBe('one\ntwo\nnow');
    expect(glued(['alone'])).toBe('alone');
  });

  it('puts an unsent prompt back above the draft being typed', () => {
    expect(aheadOfDraft('take this back', 'half a thought')).toBe('take this back\nhalf a thought');
    expect(aheadOfDraft('take this back', '')).toBe('take this back');
  });

  it('gives a Send now back on a refusal or a failure, never on a stop or a left session', () => {
    expect(sendNowGivesBack('planner_not_ready')).toBe(true);
    expect(sendNowGivesBack('conversation_busy')).toBe(true);
    expect(sendNowGivesBack(undefined)).toBe(true);
    expect(sendNowGivesBack('planner_turn_stopped')).toBe(false);
    expect(sendNowGivesBack('planner_turn_discarded')).toBe(false);
  });
});
