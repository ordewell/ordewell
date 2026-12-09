import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PREVIEW_FILES, PREVIEW_FIXTURES } from './preview';

/** The fixtures the preview specs open: one per kind, each small, each what its name says. */
describe('the preview fixtures', () => {
  const read = (file: string): Buffer => fs.readFileSync(path.join(PREVIEW_FIXTURES, file));

  it('are one file of each kind asked for, and small', () => {
    // The kinds the previews were asked for (ADR-0064, Previews); preview/__tests__/registry.test.ts holds their viewers.
    expect(Object.values(PREVIEW_FILES).map((file) => path.extname(file)).sort()).toEqual(['.csv', '.docx', '.md', '.mp4', '.pdf', '.png', '.svg', '.webm', '.xlsx']);
    for (const file of Object.values(PREVIEW_FILES)) expect(read(file).length, file).toBeLessThan(64 * 1024);
  });

  it('hold what their format says they hold', () => {
    // Each format's own signature: PNG's eight bytes, a zip's local header, PDF's version line, ISO media's ftyp box, EBML's magic.
    expect([...read(PREVIEW_FILES.png).subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const zip of [PREVIEW_FILES.docx, PREVIEW_FILES.xlsx]) expect([...read(zip).subarray(0, 4)], zip).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(read(PREVIEW_FILES.pdf).subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(read(PREVIEW_FILES.pdf).toString('latin1')).toContain('/Count 2');
    expect(read(PREVIEW_FILES.mp4).subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect([...read(PREVIEW_FILES.webm).subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
    expect(read(PREVIEW_FILES.svg).toString('utf8')).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  });

  it('give the Markdown viewer a relative image, a table, a task list and a code block', () => {
    const markdown = read(PREVIEW_FILES.markdown).toString('utf8');
    expect(markdown).toContain(`](${PREVIEW_FILES.png})`);
    expect(markdown).toMatch(/^\| --- \| ---: \|$/m);
    expect(markdown).toMatch(/^- \[x\] /m);
    expect(markdown).toMatch(/^```ts$/m);
  });
});
