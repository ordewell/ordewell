import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { addCodeTools, copyCodeBlock } from '../codeTools';
import { copyText } from '../../shared/copyText';

vi.mock('../../shared/copyText', () => ({ copyText: vi.fn(() => true) }));

const host = (html: string): HTMLElement => {
  const div = document.createElement('div');
  div.innerHTML = html;
  addCodeTools(div);
  return div;
};

describe('codeTools', () => {
  beforeEach(() => { vi.mocked(copyText).mockClear().mockReturnValue(true); });
  afterEach(() => { vi.useRealTimers(); });

  it('puts each <pre> in a block with a copy button and a wrap checkbox, once', () => {
    const div = host('<p>a</p><pre><code>one</code></pre><pre><code>two</code></pre>');
    addCodeTools(div);

    const blocks = div.querySelectorAll('.code-block');
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block.querySelector(':scope > .code-tools .code-copy')?.getAttribute('aria-label')).toBe('Copy to clipboard');
      expect(block.querySelector<HTMLInputElement>(':scope > .code-tools .code-wrap input')?.type).toBe('checkbox');
      expect(block.lastElementChild?.localName).toBe('pre');
    }
    expect(div.querySelector('.code-wrap input:checked')).toBeNull();
  });

  it('leaves alone a <pre> the caller skips', () => {
    const div = document.createElement('div');
    div.innerHTML = '<pre class="skip"><code>graph</code></pre><pre><code>x</code></pre>';
    addCodeTools(div, (pre) => pre.classList.contains('skip'));

    expect(div.querySelector('pre.skip')?.parentElement).toBe(div);
    expect(div.querySelectorAll('.code-block')).toHaveLength(1);
  });

  it('copies the code without the trailing newline, and none of the tools', () => {
    const div = host('<pre><code>npm ci\nnpm test\n</code></pre>');

    expect(copyCodeBlock(div.querySelector('.code-copy svg')!)).toBe(true);
    expect(copyText).toHaveBeenCalledWith('npm ci\nnpm test');
  });

  it('copies what the host says the code holds', () => {
    const div = host('<pre><code>coloured</code></pre>');

    copyCodeBlock(div.querySelector('.code-copy')!, () => 'source');

    expect(copyText).toHaveBeenCalledWith('source');
  });

  it('marks the button copied for a moment, and only when the copy worked', () => {
    vi.useFakeTimers();
    const div = host('<pre><code>x</code></pre>');
    const button = div.querySelector('.code-copy')!;

    vi.mocked(copyText).mockReturnValueOnce(false);
    copyCodeBlock(button);
    expect(button.hasAttribute('data-copied')).toBe(false);

    copyCodeBlock(button);
    expect(button.hasAttribute('data-copied')).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(button.hasAttribute('data-copied')).toBe(false);
  });

  it('says a click elsewhere is not its own', () => {
    const div = host('<p>a</p><pre><code>x</code></pre>');

    expect(copyCodeBlock(div.querySelector('p')!)).toBe(false);
    expect(copyCodeBlock(div.querySelector('.code-wrap input')!)).toBe(false);
    expect(copyText).not.toHaveBeenCalled();
  });
});
