import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepFieldInSight } from '../keyboard';

describe('the keyboard over a field low on the screen', () => {
  const moved: string[] = [];
  let undo: () => void;
  beforeEach(() => {
    moved.length = 0;
    window.HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) { moved.push(this.id); });
    document.body.innerHTML = '<form id="form"><textarea id="note"></textarea><button id="send">Reply</button></form>';
    undo = keepFieldInSight();
  });
  afterEach(() => { undo(); document.body.innerHTML = ''; });

  it('brings the field and its form into sight once the keyboard has taken its room', () => {
    document.getElementById('note')!.focus();
    moved.length = 0;
    window.dispatchEvent(new Event('resize'));
    expect(moved).toEqual(['form', 'note']);
  });

  it('brings a field into sight that takes the focus with the keyboard already up', () => {
    document.getElementById('note')!.focus();
    expect(moved).toEqual(['form', 'note']);
  });

  it('moves nothing when no field is being typed in', () => {
    document.getElementById('send')!.focus();
    window.dispatchEvent(new Event('resize'));
    expect(moved).toEqual([]);
  });
});
