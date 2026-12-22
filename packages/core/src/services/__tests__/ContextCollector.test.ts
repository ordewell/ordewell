import { describe, it, expect, vi } from 'vitest';
import { ContextCollector, collectResearchContext } from '../ContextCollector';
import { requestBody } from '../model/adapters/anthropicMessages';
import { BASE_REQUEST } from '../model/__tests__/replay';
import type { IFileSystem } from '../../interfaces/IFileSystem';

function fakeFs(overrides?: Partial<IFileSystem>): IFileSystem {
  return {
    readFile: vi.fn().mockResolvedValue({ success: false, output: '', truncated: false }),
    readFiles: vi.fn().mockResolvedValue({ success: false, output: '', truncated: false }),
    glob: vi.fn().mockResolvedValue({ success: false, output: '', truncated: false }),
    grep: vi.fn().mockResolvedValue({ success: false, output: '', truncated: false }),
    findSymbol: vi.fn().mockResolvedValue({ success: false, output: '', truncated: false }),
    listDir: vi.fn().mockResolvedValue({ success: true, output: 'file list', truncated: false }),
    bash: vi.fn().mockResolvedValue({ success: false, output: '', truncated: false }),
    getWorkspaceRoot: vi.fn().mockReturnValue('/'),
    ...overrides,
  };
}

describe('ContextCollector', () => {
  describe('collect', () => {
    it('calls listDir with depth 3 for a tree view', async () => {
      const fs = fakeFs();
      const collector = new ContextCollector(fs);

      await collector.collect('opencode');

      expect(fs.listDir).toHaveBeenCalledWith('.', 3);
    });
  });

  describe('a character past U+FFFF at a cut', () => {
    // JSON.stringify writes half a character as a \ud8xx escape, which the API refuses as invalid JSON.
    const halfCharacter = /\\ud[89a-f][0-9a-f]{2}/i;
    const sent = (system: string) => JSON.stringify(requestBody({ ...BASE_REQUEST, system: [{ text: system }] }));
    const reading = (output: string) => fakeFs({ readFile: vi.fn().mockResolvedValue({ success: true, output, truncated: false }) });

    it('sends no half of one from ORDEWELL.md', async () => {
      const context = await collectResearchContext(reading('x'.repeat(7999) + '😀 and more'), ['claude-code']);

      expect(sent(context)).not.toMatch(halfCharacter);
      expect(context).toContain('x'.repeat(7999) + '\n</aiflow_context>');
    });

    it("sends no half of one from a runner's agent config", async () => {
      // No caller hands this collector a registry yet, so the config is put in where collect() would.
      const collect = vi.spyOn(ContextCollector.prototype, 'collect').mockResolvedValue({
        agentConfig: 'y'.repeat(2999) + '😀 and more', agentConfigPath: 'CLAUDE.md', dirStructure: null, aiflowContext: null,
      });
      const context = await collectResearchContext(fakeFs(), ['claude-code']);
      collect.mockRestore();

      expect(sent(context)).not.toMatch(halfCharacter);
      expect(context).toContain('=== CLAUDE.md (claude-code) ===\n' + 'y'.repeat(2999) + '\n');
    });
  });
});
