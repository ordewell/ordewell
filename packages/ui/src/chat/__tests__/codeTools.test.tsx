import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { addCodeTools, copyCodeBlock, watchCodeWidths } from '../codeTools';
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

  it('says so when the clipboard refuses, and lets the message go after a while', () => {
    vi.useFakeTimers();
    const div = host('<pre><code>x</code></pre>');
    const button = div.querySelector('.code-copy')!;
    const status = div.querySelector('[aria-live="polite"]')!;

    vi.mocked(copyText).mockReturnValueOnce(false);
    copyCodeBlock(button);
    expect(button.hasAttribute('data-refused')).toBe(true);
    expect(status.textContent).toBe('Select it to copy');
    vi.advanceTimersByTime(4000);
    expect(button.hasAttribute('data-refused')).toBe(false);
    expect(status.textContent).toBe('');

    copyCodeBlock(button);
    expect(status.textContent).toBe('Copied');
  });

  it('copies the whole of a <pre> that holds more than its <code>, line breaks written as <br> included', () => {
    const div = host('<pre><code>$ </code>npm ci<br>npm test</pre>');

    copyCodeBlock(div.querySelector('.code-copy')!, () => undefined);

    expect(copyText).toHaveBeenCalledWith('$ npm ci\nnpm test');
  });

  it('marks as wide only the blocks with a line wider than themselves', () => {
    let measure: ResizeObserverCallback = () => undefined;
    const observed: Element[] = [];
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { measure = callback; }
      observe(target: Element): void { observed.push(target); }
      disconnect = disconnect;
    });
    const div = host('<pre><code>a long line</code></pre><pre><code>x</code></pre>');
    const stop = watchCodeWidths(div);
    const [long, short] = observed;
    Object.defineProperty(long, 'scrollWidth', { value: 500 });
    Object.defineProperty(long, 'clientWidth', { value: 300 });

    measure([{ target: long }, { target: short }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);

    expect(long!.parentElement!.hasAttribute('data-wide')).toBe(true);
    expect(short!.parentElement!.hasAttribute('data-wide')).toBe(false);
    stop();
    expect(disconnect).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('says a click elsewhere is not its own', () => {
    const div = host('<p>a</p><pre><code>x</code></pre>');

    expect(copyCodeBlock(div.querySelector('p')!)).toBe(false);
    expect(copyCodeBlock(div.querySelector('.code-wrap input')!)).toBe(false);
    expect(copyText).not.toHaveBeenCalled();
  });
});
