import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ModelCatalog } from '../ModelCatalog';

const cacheHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/globalDataDir', () => ({ globalDataDir: () => cacheHome.dir }));

/** One listing answer, served through the injected fetch, which also bypasses the file cache. */
function listing(data: unknown[]): typeof fetch {
  return async () => new Response(JSON.stringify({ data }), { status: 200 });
}

describe('ModelCatalog: what a model reads', () => {
  it('reads OpenRouter\'s architecture.input_modalities, its file input as pdf', async () => {
    // In the shape OpenRouter's /api/v1/models states them.
    const models = await ModelCatalog.list('openrouter', { apiKey: '', baseUrl: 'https://openrouter.test/api/v1', fetchImpl: listing([
      { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', architecture: { modality: 'text+image+file->text', input_modalities: ['text', 'image', 'file'], output_modalities: ['text'] } },
      { id: 'openai/gpt-4o-audio-preview', name: 'GPT-4o Audio', architecture: { modality: 'text+audio->text+audio', input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] } },
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek', architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] } },
    ]) });
    expect(models.map((m) => m.inputs)).toEqual([['text', 'image', 'pdf'], ['text', 'audio'], ['text']]);
  });

  it('leaves the inputs unknown for a listing that names none', async () => {
    const models = await ModelCatalog.list('openai_compatible', { apiKey: '', baseUrl: 'https://compatible.test/v1', fetchImpl: listing([
      { id: 'local-model', name: 'Local' },
      { id: 'empty', name: 'Empty', architecture: { input_modalities: [] } },
    ]) });
    expect(models.map((m) => m.inputs)).toEqual([undefined, undefined]);
    expect(models.every((m) => !('inputs' in m))).toBe(true);
  });
});

describe('ModelCatalog: a list an older Ordewell cached', () => {
  const COHERE = 'https://api.cohere.com/v1';
  const cacheFile = (baseUrl: string) => path.join(cacheHome.dir, `model-catalog:${baseUrl}`.replace(/[:/]/g, '_') + '.json');
  const calls: string[] = [];

  beforeEach(() => {
    cacheHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-catalog-format-'));
    calls.length = 0;
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ models: [{ name: 'command-a-03-2025', endpoints: ['chat'] }] }), { status: 200 });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(cacheHome.dir, { recursive: true, force: true });
  });

  it('is fetched anew, not served for its hour: 0.17.3 cached Cohere\'s list as empty', async () => {
    // What 0.17.3's generic reader wrote for Cohere's `{models}` body, a minute ago.
    fs.writeFileSync(cacheFile(COHERE), JSON.stringify({ models: [], cachedAt: Date.now() - 60_000 }));

    expect(ModelCatalog.held('cohere', COHERE, 'k')).toBeNull();
    expect((await ModelCatalog.list('cohere', { apiKey: 'k', baseUrl: COHERE })).map((m) => m.id)).toEqual(['command-a-03-2025']);
    expect(calls).toHaveLength(1);
  });

  it('is swept by a full clear, Gemini\'s whose name held the key\'s last characters included', () => {
    fs.writeFileSync(cacheFile(COHERE), '{}');
    fs.writeFileSync(path.join(cacheHome.dir, 'gemini_models_y-last-8.json'), '{}');
    fs.writeFileSync(path.join(cacheHome.dir, 'models-dev.json'), '{}');
    ModelCatalog.clearCache();
    expect(fs.readdirSync(cacheHome.dir)).toEqual(['models-dev.json']);
  });

  it('serves what this one cached until it expires', async () => {
    await ModelCatalog.list('cohere', { apiKey: 'k', baseUrl: COHERE });
    expect((await ModelCatalog.list('cohere', { apiKey: 'k', baseUrl: COHERE })).map((m) => m.id)).toEqual(['command-a-03-2025']);
    expect(ModelCatalog.held('cohere', COHERE, 'k')?.map((m) => m.id)).toEqual(['command-a-03-2025']);
    // Held for the key that fetched it, and for no other.
    expect(ModelCatalog.held('cohere', COHERE, 'another-key')).toBeNull();
    expect(ModelCatalog.held('cohere', undefined, 'k')?.map((m) => m.id)).toEqual(['command-a-03-2025']);
    expect(calls).toHaveLength(1);
  });
});
