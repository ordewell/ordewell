// Reading what an agent's job left. All of it is a stranger's: a file may be
// missing, cut, or anything at all.
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

const MOST = 20_000_000;

export function returned(folder) {
  const text = (name) => {
    const file = join(folder, name);
    try {
      return statSync(file).size > MOST ? '' : readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const json = (name) => {
    try {
      const value = JSON.parse(text(name));
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  };
  return { text, json, path: (name) => resolve(folder, name) };
}

export const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
export const words = (value) => (typeof value === 'string' ? value : '');

/** Marks a message, to know later that it is still the one that was sent. */
export const digest = (text) => createHash('sha256').update(text.trim()).digest('hex').slice(0, 32);

/** What an agent's program printed last, less the marks of its spinner. */
export const lastWords = (log) => log.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map((line) => line.replace(/^\.+/, '').trim()).filter(Boolean).slice(-4).join('\n').slice(-1000);

export const hitLimit = (log) => /usage limit|rate limit|quota/i.test(log);
