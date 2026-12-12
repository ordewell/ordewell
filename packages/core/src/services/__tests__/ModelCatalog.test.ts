import { describe, expect, it } from 'vitest';
import { ModelCatalog } from '../ModelCatalog';

/** One listing answer, served through the injected fetch, which also bypasses the file cache. */
function listing(data: unknown[]): typeof fetch {
  return async () => new Response(JSON.stringify({ data }), { status: 200 });
}

describe('ModelCatalog: what a model reads', () => {
  it('reads OpenRouter\'s architecture.input_modalities, its file input as pdf', async () => {
    // In the shape OpenRouter's /api/v1/models states them.
    const models = await ModelCatalog.fetchModels('', 'https://openrouter.test/api/v1', listing([
      { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', architecture: { modality: 'text+image+file->text', input_modalities: ['text', 'image', 'file'], output_modalities: ['text'] } },
      { id: 'openai/gpt-4o-audio-preview', name: 'GPT-4o Audio', architecture: { modality: 'text+audio->text+audio', input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] } },
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek', architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] } },
    ]));
    expect(models.map((m) => m.inputs)).toEqual([['text', 'image', 'pdf'], ['text', 'audio'], ['text']]);
  });

  it('leaves the inputs unknown for a listing that names none', async () => {
    const models = await ModelCatalog.fetchModels('', 'https://compatible.test/v1', listing([
      { id: 'local-model', name: 'Local' },
      { id: 'empty', name: 'Empty', architecture: { input_modalities: [] } },
    ]));
    expect(models.map((m) => m.inputs)).toEqual([undefined, undefined]);
    expect(models.every((m) => !('inputs' in m))).toBe(true);
  });
});
