import { describe, it, expect } from 'vitest';
import { hyperlink, linkifyText, palette, paintOnly, sanitize, stripAnsi, width, truncate, pad, style, wrap } from '../ansi';

describe('stripAnsi', () => {
  it('removes colour codes', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
  });
});

describe('width', () => {
  it('ignores colour codes', () => {
    expect(width('\x1b[31mred\x1b[0m')).toBe(3);
  });

  it('counts a wide CJK glyph as two columns', () => {
    expect(width('日本')).toBe(4);
  });

  it('counts an emoji as two columns', () => {
    expect(width('✅')).toBe(2);
  });

  it('keeps text-presentation symbols to one column', () => {
    expect(width('❯◐◆✓')).toBe(4);
  });
});

describe('truncate', () => {
  it('leaves a short string alone', () => {
    expect(truncate('abc', 10)).toBe('abc');
  });

  it('cuts to the limit with an ellipsis', () => {
    expect(truncate('abcdefgh', 5)).toBe('abcd…');
    expect(width(truncate('abcdefgh', 5))).toBe(5);
  });

  it('never splits a wide glyph across the boundary', () => {
    expect(width(truncate('日本語です', 5))).toBeLessThanOrEqual(5);
  });

  it('drops the text entirely when there is no room', () => {
    expect(truncate('abc', 0)).toBe('');
  });

  it('never cuts inside a ZWJ sequence', () => {
    const cut = truncate('👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧', 5);
    expect(cut).toBe('👨‍👩‍👧👨‍👩‍👧…');
  });
});

describe('sanitize', () => {
  it('replaces a tab with a single space', () => {
    expect(sanitize('a\tb')).toBe('a b');
  });

  it('keeps the depth of a line indented with tabs, to the next column of four', () => {
    expect(sanitize('if ok {\n\treturn\n\t\tdeep\tend\n  \tmixed')).toBe('if ok {\n    return\n        deep end\n    mixed');
  });

  it('is why a tab would otherwise be measured as free width', () => {
    // string-width's own documented behaviour, and the reason a literal tab
    // slipping past `sanitize` renders wider than any layout math believes.
    expect(width('\t')).toBe(0);
  });

  it('drops the bell — the frame it lands in is repainted every 120ms', () => {
    expect(sanitize('done\x07!')).toBe('done!');
  });

  it('drops a whole CSI sequence, not only its ESC', () => {
    // Left as `[10Cmoved` it would read as text; left whole it shifts the rest
    // of the row — the pane divider with it — ten columns right.
    expect(sanitize('a\x1b[10Cb\x1b[2K\x1b[Hc')).toBe('abc');
    expect(sanitize('\x1b[31mred\x1b[0m')).toBe('red');
  });

  it('drops an OSC string, terminated by BEL or ST, and an unterminated one', () => {
    expect(sanitize('a\x1b]0;window title\x07b')).toBe('ab');
    expect(sanitize('a\x1b]52;c;Zm9v\x1b\\b')).toBe('ab');
    expect(sanitize('a\x1b]0;never ends')).toBe('a');
  });

  it('drops the two-character forms and a lone ESC', () => {
    expect(sanitize('a\x1b(Bb\x1b=c\x1b')).toBe('abc');
  });

  it('drops C1 introducers, which an 8-bit terminal reads as escapes', () => {
    expect(sanitize('a5Cb')).toBe('a5Cb');
  });

  it('normalizes carriage returns rather than gluing the halves together', () => {
    expect(sanitize('50%\r100%')).toBe('50%\n100%');
    expect(sanitize('one\r\ntwo')).toBe('one\ntwo');
  });

  it('keeps newlines — wrapping is built on them', () => {
    expect(sanitize('one\ntwo')).toBe('one\ntwo');
  });
});

describe('paintOnly', () => {
  it('keeps colour and the escapes the pane divider is anchored with', () => {
    expect(paintOnly('\x1b[90m│\x1b[0m')).toBe('\x1b[90m│\x1b[0m');
    expect(paintOnly('a\x1b[K\x1b[54Gb')).toBe('a\x1b[K\x1b[54Gb');
  });

  it('drops every escape this app does not paint with', () => {
    expect(paintOnly('a\x1b[10Cb\x1b]0;t\x07c\x1b(Bd')).toBe('abcd');
  });

  it('drops raw control characters, including the tab and newline `sanitize` keeps', () => {
    expect(paintOnly('a\x07b\rc\td\ne')).toBe('abcde');
  });

  it('leaves a row with nothing to strip untouched', () => {
    const line = 'plain text';
    expect(paintOnly(line)).toBe(line);
  });
});

describe('pad', () => {
  it('fills a string out to the given width', () => {
    expect(pad('ab', 5)).toBe('ab   ');
  });

  it('measures padding by visible width, not byte length', () => {
    expect(width(pad(style.dim('ab'), 5))).toBe(5);
  });

  it('truncates something too long to fit', () => {
    expect(width(pad('abcdefgh', 4))).toBe(4);
  });
});

describe('wrap', () => {
  it('breaks a long line on word boundaries', () => {
    expect(wrap('the quick brown fox', 10)).toEqual(['the quick', 'brown fox']);
  });

  it('hard-splits a word longer than the width', () => {
    expect(wrap('supercalifragilistic', 8)).toEqual(['supercal', 'ifragili', 'stic']);
  });

  it('keeps existing line breaks', () => {
    expect(wrap('one\ntwo', 10)).toEqual(['one', 'two']);
  });

  it('returns a single empty line for empty text', () => {
    expect(wrap('', 10)).toEqual(['']);
  });

  it('keeps leading indentation, which list rows rely on for alignment', () => {
    expect(wrap('   indented', 20)).toEqual(['   indented']);
  });

  it('keeps runs of spaces inside a line', () => {
    expect(wrap('a    b', 20)).toEqual(['a    b']);
  });

  it('hard-splits a run of ZWJ emoji between clusters, never inside one', () => {
    const family = '👨‍👩‍👧';
    expect(wrap(family.repeat(5), 4)).toEqual([family.repeat(2), family.repeat(2), family]);
  });

  it('keeps indentation on a line it has to wrap', () => {
    expect(wrap('   one two three', 9)[0]).toBe('   one');
  });
});

describe('style', () => {
  it('wraps text in a colour and resets afterwards', () => {
    expect(stripAnsi(style.cyan('hi'))).toBe('hi');
    expect(style.cyan('hi')).not.toBe('hi');
  });

  it('can be disabled for a non-colour terminal', () => {
    style.enabled = false;
    expect(style.cyan('hi')).toBe('hi');
    style.enabled = true;
  });

  it('keeps inverse video when colour is off, but drops it when output is not a terminal', () => {
    style.enabled = false;
    try {
      expect(style.inverse('x')).toContain('\x1b[7m');
      style.attributes = false;
      expect(style.inverse('x')).toBe('x');
      expect(style.highlight('x')).toBe('x');
    } finally {
      style.attributes = true;
      style.enabled = true;
    }
  });
});

describe('the band, mixed from the terminal background', () => {
  const bandOpen = (background: typeof palette.background, truecolor: boolean): string => {
    const saved = { ...palette };
    Object.assign(palette, { background, truecolor });
    try { return style.band('x').split('x')[0]; } finally { Object.assign(palette, saved); }
  };

  it('keeps the dark 234 while the terminal has not said what its background is', () => {
    expect(bandOpen(null, true)).toBe('\x1b[48;5;234m');
  });

  it('lifts a dark background a step toward white', () => {
    expect(bandOpen({ r: 30, g: 30, b: 46 }, true)).toBe('\x1b[48;2;46;46;61m');
  });

  it('sinks a light background a step toward black, so its text stays dark-on-light', () => {
    expect(bandOpen({ r: 250, g: 250, b: 250 }, true)).toBe('\x1b[48;2;238;238;238m');
    expect(bandOpen({ r: 250, g: 250, b: 250 }, false)).toBe('\x1b[48;5;255m');
  });
});

describe('OSC 8 hyperlinks', () => {
  it('wraps only http(s) URLs in OSC 8 and counts them as zero width', () => {
    const linked = hyperlink('https://example.com/path?a=1', 'docs');
    expect(linked).toBe('\x1b]8;;https://example.com/path?a=1\x1b\\docs\x1b]8;;\x1b\\');
    expect(stripAnsi(linked)).toBe('docs');
    expect(width(linked)).toBe(4);
    expect(hyperlink('javascript:alert(1)', 'x')).toBe('x');
    expect(hyperlink('file:///etc/passwd', 'x')).toBe('x');
    expect(hyperlink('https://example.com/\x07bad', 'x')).toBe('x');
  });

  it('keeps safe http(s) OSC 8 hyperlinks through paintOnly and drops unsafe ones', () => {
    const safe = hyperlink('https://example.com', 'docs');
    expect(paintOnly(safe)).toBe(safe);
    expect(paintOnly('\x1b]8;;https://example.com\x1b\\unclosed')).toBe('\x1b]8;;https://example.com\x1b\\unclosed\x1b]8;;\x1b\\');
    expect(paintOnly('\x1b]8;;javascript:alert(1)\x1b\\click\x1b]8;;\x1b\\')).toBe('click');
    expect(paintOnly('\x1b]8;;file:///etc/passwd\x1b\\click\x1b]8;;\x1b\\')).toBe('click');
  });

  it('closes an open hyperlink when truncating mid-link', () => {
    const linked = hyperlink('https://example.com/abcdefgh', 'abcdefgh');
    const cut = truncate(linked, 5);
    expect(stripAnsi(cut)).toBe('abcd…');
    expect(width(cut)).toBe(5);
    expect(cut).toBe('\x1b]8;;https://example.com/abcdefgh\x1b\\abcd\x1b]8;;\x1b\\…'.replace('\x1b]8;;\x1b\\…', '…\x1b]8;;\x1b\\'));
  });

  it('wraps an over-long hyperlink across lines with closed and reopened OSC 8', () => {
    const url = 'https://example.com/abcdefghij';
    const lines = wrap(hyperlink(url, url), 12);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(width(line)).toBeLessThanOrEqual(12);
      expect(line.startsWith(`\x1b]8;;${url}\x1b\\`)).toBe(true);
      expect(line.endsWith('\x1b]8;;\x1b\\')).toBe(true);
    }
    expect(lines.map(stripAnsi).join('')).toBe(url);
  });

  it('skips OSC 8 wrapping when the URL exceeds 2048 characters', () => {
    const hugeUrl = `https://example.com/${'a'.repeat(2040)}`;
    expect(hyperlink(hugeUrl, 'docs')).toBe('docs');
    expect(linkifyText(`See ${hugeUrl} now`)).toBe(`See ${hugeUrl} now`);
  });

  it('linkifies bare http(s) URLs in plain text without trailing punctuation', () => {
    const out = linkifyText('See (https://example.com/a_(b)).');
    expect(stripAnsi(out)).toBe('See (https://example.com/a_(b)).');
    expect(out).toBe('See (\x1b]8;;https://example.com/a_(b)\x1b\\https://example.com/a_(b)\x1b]8;;\x1b\\).');
  });

  it('does not link a URL that carries a username or password', () => {
    expect(hyperlink('https://user:pass@example.com/path', 'docs')).toBe('docs');
    expect(hyperlink('https://user@example.com/path', 'docs')).toBe('docs');
    expect(hyperlink('HTTP://user:pass@example.com', 'docs')).toBe('docs');
    expect(linkifyText('See https://user:pass@example.com/path now')).toBe('See https://user:pass@example.com/path now');
    // A backslash before @ is still userinfo to URL parsers and HTTP clients.
    expect(hyperlink('https://user:pass\\@example.com/path', 'docs')).toBe('docs');
    expect(linkifyText('See https://user:pass\\@example.com/path now')).toBe('See https://user:pass\\@example.com/path now');
    // An @ after the host is part of the path, not credentials.
    expect(hyperlink('https://example.com/@user', 'docs')).toBe('\x1b]8;;https://example.com/@user\x1b\\docs\x1b]8;;\x1b\\');
    expect(hyperlink('https://example.com/a?to=me@example.org', 'docs')).toBe(
      '\x1b]8;;https://example.com/a?to=me@example.org\x1b\\docs\x1b]8;;\x1b\\',
    );
  });
});
