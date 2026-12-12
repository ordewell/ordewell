import { describe, expect, it } from 'vitest';
import { hasPreviewToggle, previewFor } from '../registry';

// The extensions the preview work was asked for, by kind (docs/adr/surfaces/0064, Previews).
const ASKED: Record<string, string[]> = {
  markdown: ['md', 'markdown'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg'],
  video: ['mp4', 'webm', 'mov', 'm4v'],
  pdf: ['pdf'],
  docx: ['docx'],
  sheet: ['xlsx', 'xls', 'ods', 'csv', 'tsv'],
};

describe('the preview registry', () => {
  it('names a viewer for every extension asked for, whatever its case or folder', () => {
    for (const [kind, extensions] of Object.entries(ASKED)) {
      for (const extension of extensions) {
        expect(previewFor(`docs/file.${extension}`)?.kind, extension).toBe(kind);
        expect(previewFor(`A.${extension.toUpperCase()}`)?.kind, extension).toBe(kind);
      }
    }
  });

  it('names none for any other file, a file with no extension or a dotfile', () => {
    for (const path of ['src/a.ts', 'Makefile', '.md', 'docs/.png', 'archive.zip', 'notes.txt', 'a.md.bak', 'md']) {
      expect(previewFor(path), path).toBeUndefined();
    }
  });

  it('reads the text of Markdown and delimited text, and the bytes of the rest, svg included', () => {
    expect(previewFor('a.md')).toMatchObject({ needsBytes: false, bytesFallback: false, toggle: true, defaultView: 'source', maxBytes: 1024 * 1024 });
    // Delimited text opens on its grid, and reads its bytes where the text read cannot answer: past its cap, up to a workbook's, or not UTF-8.
    expect(previewFor('a.csv')).toMatchObject({ needsBytes: false, bytesFallback: true, toggle: true, defaultView: 'preview', maxBytes: 20 * 1024 * 1024 });
    expect(previewFor('a.tsv')).toMatchObject({ needsBytes: false, bytesFallback: true, toggle: true, defaultView: 'preview' });
    // An SVG is drawn from its bytes and keeps its source a toggle away.
    expect(previewFor('a.svg')).toMatchObject({ needsBytes: true, toggle: true, defaultView: 'preview', maxBytes: 20 * 1024 * 1024 });
    for (const path of ['a.png', 'a.mp4', 'a.pdf', 'a.docx', 'a.xlsx', 'a.xls', 'a.ods']) {
      expect(previewFor(path), path).toMatchObject({ needsBytes: true, toggle: false, defaultView: 'preview' });
      expect(previewFor(path)?.maxBytes, path).toBeLessThanOrEqual(50 * 1024 * 1024);
    }
  });

  it('offers the source/preview toggle for Markdown, delimited text and SVG only', () => {
    expect(['a.md', 'b.markdown', 'c.csv', 'd.TSV', 'e.svg'].map(hasPreviewToggle)).toEqual([true, true, true, true, true]);
    expect(['a.png', 'a.pdf', 'a.xlsx', 'a.ts', 'README'].map(hasPreviewToggle)).toEqual([false, false, false, false, false]);
  });

  it('loads each kind\'s viewer module only when asked, as a component', async () => {
    for (const path of ['a.md', 'a.png', 'a.mp4', 'a.pdf', 'a.docx', 'a.xlsx', 'a.csv']) {
      const module = await previewFor(path)?.load();
      expect(typeof module?.default, path).toBe('function');
    }
  });
});
