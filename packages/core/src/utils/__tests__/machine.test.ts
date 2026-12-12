import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { homeEnv, setEnv } from '../../testing';
import { thisMachine } from '../machine';
import { controlledFrom, labelFrom, machineFromHeaders, machineHeaders, mergeLabels } from '../../models/Machine';

describe('this machine', () => {
  let home = '';
  let restore: () => void = () => undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-machine-'));
    restore = setEnv(homeEnv(home));
  });

  afterEach(() => {
    restore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('is named after the computer, and every process here reads the same id', () => {
    const first = thisMachine({ hostname: () => 'Sams-MacBook.local' });
    const second = thisMachine({ hostname: () => 'Sams-MacBook.local' });

    expect(first.name).toBe('Sams-MacBook');
    expect(first.id).toMatch(/^[A-Za-z0-9-]{8,}$/);
    expect(second.id).toBe(first.id);
    expect(fs.readFileSync(path.join(home, '.ordewell', 'machine-id'), 'utf8').trim()).toBe(first.id);
  });

  it('falls back to an id every process derives alike where none can be saved', () => {
    // A file where the folder belongs: nothing can be written under it.
    fs.writeFileSync(path.join(home, '.ordewell'), '');

    expect(thisMachine({ hostname: () => 'box' }).id).toBe(thisMachine({ hostname: () => 'box' }).id);
  });
});

describe('a machine on the wire', () => {
  it('travels in headers, a name outside ASCII included', () => {
    const headers = machineHeaders({ id: 'abc-123', name: 'Büro Rechner' });

    expect(Object.values(headers).every((value) => /^[\x20-\x7e]*$/.test(value))).toBe(true);
    expect(machineFromHeaders(headers)).toEqual({ id: 'abc-123', name: 'Büro Rechner' });
  });

  it('is nobody when a header is missing or unreadable', () => {
    expect(machineFromHeaders({})).toBeUndefined();
    expect(machineFromHeaders({ 'x-ordewell-machine': 'laptop' })).toBeUndefined();
    expect(machineFromHeaders({ 'x-ordewell-machine': '%E0%A4%A', 'x-ordewell-machine-id': 'abc' })).toBeUndefined();
    expect(machineFromHeaders({ 'x-ordewell-machine': 'laptop', 'x-ordewell-machine-id': 'a b' })).toBeUndefined();
  });

  // The name is the client's own word and is drawn in terminals.
  it('keeps no control characters and no more than 64 of a name', () => {
    const named = (name: string) => machineFromHeaders({ 'x-ordewell-machine': encodeURIComponent(name), 'x-ordewell-machine-id': 'abc' })?.name;

    expect(named('lap\u001b[2Jtop\n\u202e')).toBe('lap[2Jtop');
    expect(named('x'.repeat(200))).toBe('x'.repeat(64));
    expect(named('\u0007 \u0007')).toBeUndefined();
  });
});

describe('labels', () => {
  const host = { id: 'host-1', name: 'studio' };

  it('mark an action from another machine, even one of the same name', () => {
    expect(labelFrom({ id: 'laptop-1', name: 'laptop' }, host)).toEqual({ machine: 'laptop', elsewhere: true });
    expect(labelFrom({ id: 'other', name: 'studio' }, host)).toEqual({ machine: 'studio', elsewhere: true });
    expect(labelFrom(host, host)).toEqual({ machine: 'studio' });
  });

  it('name every machine of messages sent together, once each', () => {
    expect(mergeLabels([undefined])).toBeUndefined();
    expect(mergeLabels([{ machine: 'studio' }, { machine: 'studio' }])).toEqual({ machine: 'studio' });
    expect(mergeLabels([{ machine: 'studio' }, { machine: 'laptop', elsewhere: true }, undefined]))
      .toEqual({ machine: 'studio, laptop', elsewhere: true });
  });

  it('word who is connected, naming the machine that joined last', () => {
    const at = (minute: number) => `2026-12-07T10:0${minute}:00.000Z`;

    expect(controlledFrom([])).toBeUndefined();
    expect(controlledFrom([{ id: 'a', name: 'laptop', since: at(1) }])).toBe('Controlled from laptop · 1 connected');
    expect(controlledFrom([{ id: 'b', name: 'tablet', since: at(2) }, { id: 'a', name: 'laptop', since: at(1) }]))
      .toBe('Controlled from tablet · 2 connected');
  });
});
