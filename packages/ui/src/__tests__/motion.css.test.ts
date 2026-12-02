import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The package's stylesheets, read as text, against the rules every motion in
 * them owes: a reader who asked for less motion sees nothing loop, and every
 * animation a rule names has keyframes to run. A rule that breaks either does
 * so silently in the browser, so the check is here.
 */
const SRC = fileURLToPath(new URL('..', import.meta.url));
const SHEETS = readdirSync(SRC).filter((name) => name.endsWith('.css'));

interface Rule {
  readonly sheet: string;
  /** The rule's selectors, each with its whitespace collapsed. */
  readonly selectors: readonly string[];
  readonly body: string;
  /** The at-rule preludes the rule sits inside, outermost first. */
  readonly within: readonly string[];
}

/** Every style rule of `css`, with the at-rules it is nested in. */
function rules(sheet: string, css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const found: Rule[] = [];
  const walk = (from: number, to: number, within: readonly string[]): void => {
    let at = from;
    while (at < to) {
      const open = text.indexOf('{', at);
      if (open < 0 || open >= to) return;
      // A statement such as @import ends at its semicolon, before any brace.
      const prelude = text.slice(at, open).split(';').pop()!.trim();
      let depth = 0;
      let close = open;
      for (; close < to; close++) {
        if (text[close] === '{') depth++;
        else if (text[close] === '}' && --depth === 0) break;
      }
      if (prelude.startsWith('@')) {
        if (!prelude.startsWith('@keyframes')) walk(open + 1, close, [...within, prelude.replace(/\s+/g, ' ')]);
      } else {
        found.push({ sheet, selectors: prelude.split(',').map((s) => s.trim().replace(/\s+/g, ' ')), body: text.slice(open + 1, close), within });
      }
      at = close + 1;
    }
  };
  walk(0, text.length, []);
  return found;
}

const all = SHEETS.flatMap((sheet) => rules(sheet, readFileSync(path.join(SRC, sheet), 'utf8')));
const reduced = (rule: Rule): boolean => rule.within.some((prelude) => /prefers-reduced-motion:\s*reduce/.test(prelude));
const declarations = (body: string, property: RegExp): string[] =>
  body.split(';').map((d) => d.trim()).filter((d) => property.test(d.split(':')[0]!.trim())).map((d) => d.slice(d.indexOf(':') + 1).trim());

describe('reduced motion', () => {
  it('stops every endless animation for a reader who asked for less motion', () => {
    const stopped = new Set(all.filter((rule) => reduced(rule) && declarations(rule.body, /^animation(-name)?$/).includes('none'))
      .flatMap((rule) => rule.selectors));
    const endless = all.filter((rule) => !reduced(rule) && declarations(rule.body, /^animation(-iteration-count)?$/).some((v) => /\binfinite\b/.test(v)));
    expect(endless.length, 'the sheets have endless animations to check').toBeGreaterThan(10);
    const moving = endless.flatMap((rule) => rule.selectors.filter((s) => !stopped.has(s)).map((s) => `${rule.sheet}: ${s}`));
    expect(moving, 'endless animations with no reduced-motion rule setting animation: none').toEqual([]);
  });

  it("zeroes the chat's transition durations, as scale.css zeroes the --ow-motion ones", () => {
    const zeroed = all.filter((rule) => reduced(rule) && rule.selectors.includes(':root'))
      .flatMap((rule) => rule.body.split(';').map((d) => d.trim().replace(/\s+/g, ' ')));
    for (const name of ['--transition-fast', '--transition-normal', '--ow-motion-fast', '--ow-motion-base', '--ow-motion-slow']) {
      expect(zeroed, name).toContain(`${name}: 0ms`);
    }
  });

  it('times every transition by a duration the reduced-motion rules zero', () => {
    const fixed = all.filter((rule) => !reduced(rule)).flatMap((rule) => declarations(rule.body, /^transition(-duration)?$/)
      .filter((value) => value !== 'none' && /(^|[\s,])[\d.]+m?s\b/.test(value.replace(/var\([^)]*\)/g, '')))
      .map((value) => `${rule.sheet}: ${rule.selectors.join(', ')} { transition: ${value} }`));
    expect(fixed).toEqual([]);
  });
});

/** What an `animation` layer may hold besides its name. */
const NOT_A_NAME = new Set(['none', 'infinite', 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'normal', 'reverse', 'alternate', 'alternate-reverse', 'forwards', 'backwards', 'both', 'running', 'paused', 'initial', 'inherit', 'unset']);

/** The animation names a declaration's value uses: each layer's token that is no keyword, time, number or function. */
function animationNames(value: string): string[] {
  const flat = value.replace(/[\w-]+\([^()]*(\([^()]*\)[^()]*)*\)/g, ' ');
  return flat.split(',').flatMap((layer) => layer.trim().split(/\s+/)
    .filter((token) => token && !NOT_A_NAME.has(token) && !/^-?[\d.]+(m?s)?$/.test(token)));
}

describe('keyframes', () => {
  const sheets = SHEETS.map((sheet) => readFileSync(path.join(SRC, sheet), 'utf8')).join('\n');
  const defined = new Set([...sheets.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]!));

  it('reads the names it checks', () => {
    expect(animationNames('fadeIn 0.2s ease-out')).toEqual(['fadeIn']);
    expect(animationNames('ow-loading-appear 0s 600ms both, ow-turn 1.2s 600ms linear infinite')).toEqual(['ow-loading-appear', 'ow-turn']);
    expect(animationNames('task-check-pop 260ms cubic-bezier(0.34, 1.56, 0.64, 1)')).toEqual(['task-check-pop']);
    expect(animationNames('fadeSlideIn var(--transition-normal)')).toEqual(['fadeSlideIn']);
  });

  it('defines every animation a rule names', () => {
    const used = all.flatMap((rule) => declarations(rule.body, /^animation(-name)?$/).flatMap(animationNames)
      .map((name) => ({ name, where: `${rule.sheet}: ${rule.selectors.join(', ')}` })));
    expect(used.length).toBeGreaterThan(10);
    expect(used.filter((use) => !defined.has(use.name)).map((use) => `${use.where} uses ${use.name}`)).toEqual([]);
  });
});

describe('the task card', () => {
  const rule = (selector: string): Rule => {
    const found = all.find((r) => !reduced(r) && r.selectors.length === 1 && r.selectors[0] === selector);
    expect(found, `no rule for ${selector}`).toBeDefined();
    return found!;
  };

  it('grows an opened body from no height to its own over the base duration, by one grid row', () => {
    const reveal = rule('.task-card-reveal').body;
    expect(declarations(reveal, /^display$/)).toEqual(['grid']);
    expect(declarations(reveal, /^grid-template-rows$/)).toEqual(['1fr']);
    expect(declarations(reveal, /^animation$/)).toEqual(['task-card-reveal var(--ow-motion-base) var(--ow-motion-easing)']);
    // The row can close to nothing only if the body inside may be shorter than its content.
    expect(declarations(rule('.task-card-reveal > .task-card-body').body, /^min-height$/)).toEqual(['0']);
    const sheets = SHEETS.map((sheet) => readFileSync(path.join(SRC, sheet), 'utf8')).join('\n');
    expect(sheets).toMatch(/@keyframes task-card-reveal\s*\{\s*from\s*\{[^}]*grid-template-rows:\s*0fr/);
  });
});
