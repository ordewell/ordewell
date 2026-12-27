import { afterEach, describe, expect, it } from 'vitest';
import { setEnv } from '../../testEnv';
import { setUiLanguage, uiCount, uiLanguage, uiText } from '..';
import pl from '../pl.json';
import ru from '../ru.json';
import uk from '../uk.json';

const catalogs: Record<string, Readonly<Record<string, string>>> = { pl, ru, uk };
const placeholders = (text: string): string[] => [...text.matchAll(/\{\w+\}/g)].map(([name]) => name).sort();

afterEach(() => setUiLanguage(''));

describe('the interface language', () => {
  it('stays English unless a supported language is asked for', () => {
    const restore = setEnv({ ORDEWELL_LANG: 'de_DE.UTF-8' });
    try {
      expect(uiLanguage()).toBe('en');
      expect(uiText('Retry')).toBe('Retry');
    } finally {
      restore();
    }
  });

  it('follows ORDEWELL_LANG over LANG, and a client override over both', () => {
    const restore = setEnv({ ORDEWELL_LANG: 'uk_UA.UTF-8', LANG: 'pl_PL.UTF-8' });
    try {
      expect(uiLanguage()).toBe('uk');
      setUiLanguage('pl-PL');
      expect(uiLanguage()).toBe('pl');
    } finally {
      restore();
    }
  });

  it('fills placeholders, leaves an unknown one as written, and keeps unknown copy in English', () => {
    setUiLanguage('ru');
    expect(uiText('Wrote {file}', { file: 'plan.json' })).toContain('plan.json');
    expect(uiText('{missing} stays')).toBe('{missing} stays');
    expect(uiText('Not in any catalog')).toBe('Not in any catalog');
  });

  it('tells apart one English word by its context, falling back to the plain entry', () => {
    setUiLanguage('ru');
    expect(uiText('Run')).toBe('Запуск');
    expect(uiText('Run', undefined, 'verb')).toBe('Запустить');
    expect(uiText('Stop', undefined, 'verb')).toBe(uiText('Stop'));
    setUiLanguage('en');
    expect(uiText('Run', undefined, 'verb')).toBe('Run');
  });

  it('counts with the language plural rules', () => {
    setUiLanguage('en');
    expect(uiCount(1, 'task', 'tasks')).toBe('1 task');
    expect(uiCount(3, 'task', 'tasks')).toBe('3 tasks');
    setUiLanguage('ru');
    expect(uiCount(1, 'task', 'tasks')).toBe('1 задача');
    expect(uiCount(3, 'task', 'tasks')).toBe('3 задачи');
    expect(uiCount(5, 'task', 'tasks')).toBe('5 задач');
  });
});

describe('the catalogs', () => {
  it('translate the same English copy in every language', () => {
    const filled = Object.values(catalogs).map((catalog) => Object.keys(catalog).sort()).filter((keys) => keys.length > 0);
    for (const keys of filled) expect(keys).toEqual(filled[0]);
  });

  it.each(Object.keys(catalogs))('keep every placeholder of the English copy in %s', (language) => {
    const broken = Object.entries(catalogs[language])
      .filter(([english, text]) => text.trim() === '' || placeholders(english).join() !== placeholders(text).join())
      .map(([english]) => english);
    expect(broken).toEqual([]);
  });
});
