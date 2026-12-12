import { describe, expect, it } from 'vitest';
import type { AiProvider } from '../../../interfaces/IConfig';
import { VENDORS } from '../../apiProviders';
import { createModelClient } from '../createModelClient';
import { dialectOf } from '../dialects';
import { ModelError } from '../ModelError';
import { IMAGE_OMITTED, PDF_OMITTED } from '../readableParts';
import type { ModelRequest, UserPart } from '../types';
import { BASE_REQUEST, collect, failure, fixture, refusal, replay, sse, WITH_FILES } from './replay';

const PROVIDERS = Object.keys(VENDORS) as AiProvider[];

describe('dialects', () => {
  it('sends the three first-party APIs to their own dialects and every other vendor to chat completions', () => {
    const mapped = Object.fromEntries(PROVIDERS.map((p) => [p, dialectOf(p)]));
    expect(mapped).toMatchObject({ anthropic: 'anthropic-messages', openai: 'responses', google: 'gemini' });
    const rest = PROVIDERS.filter((p) => !['anthropic', 'openai', 'google'].includes(p));
    expect(rest.length).toBeGreaterThan(10);
    for (const provider of rest) expect(dialectOf(provider), provider).toBe('chat-completions');
  });
});

describe('createModelClient', () => {
  it('builds a client in the provider\'s dialect for every vendor', () => {
    for (const provider of PROVIDERS) {
      let client;
      try {
        client = createModelClient({ provider, apiKey: 'k' });
      } catch (err) {
        // A dialect whose adapter is still a stub says so in a ModelError.
        expect(err, provider).toBeInstanceOf(ModelError);
        expect(err, provider).toMatchObject({ kind: 'fatal' });
        continue;
      }
      expect([client.provider, client.dialect], provider).toEqual([provider, dialectOf(provider)]);
    }
  });

  it('reaches the vendor\'s default endpoint when given none', async () => {
    const transport = replay(sse(fixture('chat-completions', 'text.sse')));
    await collect(createModelClient({ provider: 'deepseek', apiKey: 'k', fetch: transport.fetch }), BASE_REQUEST);
    expect(transport.sent[0].url).toBe(`${VENDORS.deepseek.defaultBaseUrl}/chat/completions`);
  });

  it('reaches a configured endpoint instead', async () => {
    const transport = replay(sse(fixture('chat-completions', 'text.sse')));
    await collect(createModelClient({ provider: 'openai_compatible', apiKey: '', baseUrl: 'http://127.0.0.1:8080/v1', fetch: transport.fetch }), BASE_REQUEST);
    expect(transport.sent[0].url).toBe('http://127.0.0.1:8080/v1/chat/completions');
  });
});

describe('createModelClient: files a model reads', () => {
  async function sentContent(inputs: readonly string[] | undefined): Promise<unknown> {
    const transport = replay(sse(fixture('anthropic-messages', 'text.sse')));
    const client = createModelClient({ provider: 'anthropic', apiKey: 'k', baseUrl: 'https://api.anthropic.test/v1', fetch: transport.fetch });
    await collect(client, { ...WITH_FILES, ...(inputs ? { inputs } : {}) });
    return (transport.sent[0].body.messages as Array<{ content: Array<{ type: string }> }>)[0].content.map((b) => b.type);
  }

  it('sends each file whose kind the model reports it reads', async () => {
    expect(await sentContent(['text', 'image', 'pdf'])).toEqual(['image', 'document', 'text']);
  });

  it('leaves out a file of a kind the model does not report', async () => {
    expect(await sentContent(['text', 'image'])).toEqual(['image', 'text']);
    expect(await sentContent(['text'])).toEqual(['text']);
  });

  it('sends an image, but no PDF, to a model whose inputs are unknown', async () => {
    expect(await sentContent(undefined)).toEqual(['image', 'text']);
  });

  it('puts a note in the place of each file it leaves out, so the model is told one was sent', async () => {
    const textOf = async (inputs: readonly string[] | undefined): Promise<string | undefined> => {
      const transport = replay(sse(fixture('anthropic-messages', 'text.sse')));
      const client = createModelClient({ provider: 'anthropic', apiKey: 'k', baseUrl: 'https://api.anthropic.test/v1', fetch: transport.fetch });
      await collect(client, { ...WITH_FILES, ...(inputs ? { inputs } : {}) });
      return (transport.sent[0].body.messages as Array<{ content: Array<{ type: string; text?: string }> }>)[0].content.find((b) => b.type === 'text')?.text;
    };
    expect(await textOf(['text'])).toBe(`${IMAGE_OMITTED}\n${PDF_OMITTED}\n\nWhat does this show?`);
    expect(await textOf(['text', 'image'])).toBe(`${PDF_OMITTED}\n\nWhat does this show?`);
    expect(await textOf(undefined)).toBe(`${PDF_OMITTED}\n\nWhat does this show?`);
    expect(await textOf(['text', 'image', 'pdf'])).toBe('What does this show?');
  });
});

describe('createModelClient: images in older messages', () => {
  const png = (name: string, width: number, height: number): UserPart => ({ type: 'image', mime: 'image/png', data: 'iVBORw0KGgo=', name, width, height });

  it('sends in full only the images of the last three user messages that carried one, and names the older ones', async () => {
    const transport = replay(sse(fixture('anthropic-messages', 'text.sse')));
    const client = createModelClient({ provider: 'anthropic', apiKey: 'k', baseUrl: 'https://api.anthropic.test/v1', fetch: transport.fetch });
    await collect(client, {
      ...BASE_REQUEST,
      inputs: ['text', 'image'],
      messages: [
        { role: 'user', text: 'one', parts: [png('a.png', 800, 600), png('b.png', 1024, 768)] },
        { role: 'assistant', text: 'ok' },
        { role: 'user', text: 'two', parts: [png('c.png', 10, 20)] },
        { role: 'assistant', text: 'ok' },
        { role: 'user', text: 'no image here' },
        { role: 'assistant', text: 'ok' },
        { role: 'user', text: 'three', parts: [png('d.png', 30, 40)] },
        { role: 'assistant', text: 'ok' },
        { role: 'user', text: 'four', parts: [png('e.png', 50, 60)] },
      ],
    });
    const users = (transport.sent[0].body.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> | string }>)
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => (b.type === 'text' ? b.text : b.type))));
    expect(users).toEqual([
      ['[image: a.png, 800x600]\n[image: b.png, 1024x768]\n\none'],
      ['image', 'two'],
      ['no image here'],
      ['image', 'three'],
      ['image', 'four'],
    ]);
  });
});

describe('createModelClient: a PDF through OpenRouter', () => {
  async function sent(inputs: readonly string[] | undefined): Promise<Record<string, unknown>> {
    const transport = replay(sse(fixture('chat-completions', 'text.sse')));
    const client = createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: transport.fetch });
    await collect(client, { ...WITH_FILES, ...(inputs ? { inputs } : {}) });
    return transport.sent[0].body;
  }
  const partTypes = (body: Record<string, unknown>): string[] => (body.messages as Array<{ content: Array<{ type: string }> }>)[1].content.map((p) => p.type);

  it('has a model that reads no PDF itself read it through the free Cloudflare parser, never the paid default', async () => {
    for (const inputs of [['text', 'image'], undefined]) {
      const body = await sent(inputs);
      expect(partTypes(body), String(inputs)).toEqual(['image_url', 'file', 'text']);
      expect(body.plugins, String(inputs)).toEqual([{ id: 'file-parser', pdf: { engine: 'cloudflare-ai' } }]);
    }
  });

  it('has a model that reads PDFs read it itself, and names no parser for a request with no PDF', async () => {
    const body = await sent(['text', 'image', 'pdf']);
    expect(partTypes(body)).toEqual(['image_url', 'file', 'text']);
    expect(body.plugins).toEqual([{ id: 'file-parser', pdf: { engine: 'native' } }]);

    const transport = replay(sse(fixture('chat-completions', 'text.sse')));
    await collect(createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: transport.fetch }), BASE_REQUEST);
    expect(transport.sent[0].body).not.toHaveProperty('plugins');
  });
});

describe('createModelClient: a model that turns out not to read images', () => {
  const IMAGE_ONLY: ModelRequest = {
    ...BASE_REQUEST,
    messages: [{ role: 'user', text: 'What does this show?', parts: [{ type: 'image', mime: 'image/png', data: 'iVBORw0KGgo=' }] }],
  };
  const NOTE = '[image omitted: this model cannot read images]';

  it('sends the turn once more with the image as a note when OpenRouter finds no endpoint that reads images', async () => {
    const transport = replay(
      refusal(404, { error: { message: 'No endpoints found that support image input', code: 404 } }),
      sse(fixture('chat-completions', 'text.sse')),
    );
    const client = createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: transport.fetch });
    await collect(client, IMAGE_ONLY);
    expect(transport.sent).toHaveLength(2);
    expect(transport.sent[1].body.messages).toEqual([
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: `${NOTE}\n\nWhat does this show?` },
    ]);
  });

  // Each provider's own refusal of an image, as its API words it.
  const REFUSALS: ReadonlyArray<{ name: string; provider: AiProvider; dialect: string; status: number; body: unknown }> = [
    {
      name: 'Anthropic',
      provider: 'anthropic',
      dialect: 'anthropic-messages',
      status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: "'claude-3-5-haiku-20241022' does not support image input." } },
    },
    {
      name: 'OpenAI, over Responses',
      provider: 'openai',
      dialect: 'responses',
      status: 400,
      body: { error: { message: 'Invalid content type. image_url is only supported by certain models.', type: 'invalid_request_error', param: 'input[0].content[0].type', code: null } },
    },
    {
      name: 'an OpenAI-compatible server, over chat completions',
      provider: 'deepseek',
      dialect: 'chat-completions',
      status: 400,
      body: { error: { message: 'Failed to deserialize the JSON body into the target type: messages[1]: unknown variant `image_url`, expected `text`', type: 'invalid_request_error', param: null, code: 'invalid_request_error' } },
    },
    {
      name: 'Gemini',
      provider: 'google',
      dialect: 'gemini',
      status: 400,
      body: { error: { code: 400, message: 'Image input modality is not enabled for models/gemma-3-1b-it', status: 'INVALID_ARGUMENT' } },
    },
  ];

  it.each(REFUSALS)('sends the turn once more with the note when $name refuses the image', async ({ provider, dialect, status, body }) => {
    const transport = replay(refusal(status, body), sse(fixture(dialect, 'text.sse')));
    const client = createModelClient({ provider, apiKey: 'k', baseUrl: 'https://api.provider.test/v1', fetch: transport.fetch });
    await collect(client, IMAGE_ONLY);
    expect(transport.sent).toHaveLength(2);
    expect(JSON.stringify(transport.sent[1].body)).toContain(NOTE);
    expect(JSON.stringify(transport.sent[1].body)).not.toContain('iVBORw0KGgo=');
  });

  it('remembers the model refused, so a client made later sends it the note alone', async () => {
    const refused = new Set<string>();
    const images = { refused: (provider: AiProvider, model: string) => refused.has(`${provider} ${model}`), refuse: (provider: AiProvider, model: string) => { refused.add(`${provider} ${model}`); } };
    const first = replay(refusal(404, { error: { message: 'No endpoints found that support image input', code: 404 } }), sse(fixture('chat-completions', 'text.sse')));
    await collect(createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: first.fetch, images }), IMAGE_ONLY);
    expect([...refused]).toEqual(['openrouter test-model']);

    const later = replay(sse(fixture('chat-completions', 'text.sse')));
    await collect(createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: later.fetch, images }), IMAGE_ONLY);
    expect(later.sent).toHaveLength(1);
    expect(later.sent[0].body.messages).toEqual([
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: `${NOTE}\n\nWhat does this show?` },
    ]);
  });

  it('sends the turn again only once: a second refusal ends it', async () => {
    const refuse = () => refusal(404, { error: { message: 'No endpoints found that support image input', code: 404 } });
    const transport = replay(refuse, refuse, refuse);
    const client = createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: transport.fetch });
    expect(await failure(client, IMAGE_ONLY)).toMatchObject({ kind: 'bad-request', status: 404 });
    expect(transport.sent).toHaveLength(2);
  });

  it('does not take another refusal for an image one', async () => {
    const transport = replay(refusal(400, { error: { message: 'Invalid value for temperature.', type: 'invalid_request_error', param: 'temperature', code: null } }));
    const client = createModelClient({ provider: 'deepseek', apiKey: 'k', fetch: transport.fetch });
    expect(await failure(client, IMAGE_ONLY)).toMatchObject({ kind: 'bad-request' });
    expect(transport.sent).toHaveLength(1);
  });

  function memoryOf(refused: Set<string>) {
    return { refused: (provider: AiProvider, model: string) => refused.has(`${provider} ${model}`), refuse: (provider: AiProvider, model: string) => { refused.add(`${provider} ${model}`); } };
  }

  // invalid_image means a corrupt or unreadable image, not a model that reads none.
  const CORRUPT_IMAGES: ReadonlyArray<{ name: string; provider: AiProvider; status: number; body: unknown }> = [
    {
      name: 'OpenRouter, as an upstream\'s invalid_image',
      provider: 'openrouter',
      status: 400,
      body: { error: { message: 'Provider returned error', code: 400, metadata: { provider_name: 'Mistral', error_type: 'invalid_image', raw: '{"message":"Image is not valid"}' } } },
    },
    {
      name: 'OpenAI\'s invalid_image',
      provider: 'openai',
      status: 400,
      body: { error: { message: 'You uploaded an unsupported image. Please make sure your image is valid.', type: 'invalid_request_error', param: null, code: 'invalid_image' } },
    },
  ];

  it.each(CORRUPT_IMAGES)('neither resends nor remembers when $name reports a corrupt image', async ({ provider, status, body }) => {
    const refused = new Set<string>();
    const transport = replay(refusal(status, body));
    const client = createModelClient({ provider, apiKey: 'k', baseUrl: 'https://api.provider.test/v1', fetch: transport.fetch, images: memoryOf(refused) });
    expect(await failure(client, IMAGE_ONLY)).toMatchObject({ kind: 'bad-request' });
    expect(transport.sent).toHaveLength(1);
    expect([...refused]).toEqual([]);
  });

  it('neither resends nor remembers for a model listed as reading images, whatever the refusal says', async () => {
    const refused = new Set<string>();
    const transport = replay(refusal(404, { error: { message: 'No endpoints found that support image input', code: 404 } }));
    const client = createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: transport.fetch, images: memoryOf(refused) });
    expect(await failure(client, { ...IMAGE_ONLY, inputs: ['text', 'image'] })).toMatchObject({ kind: 'bad-request', status: 404 });
    expect(transport.sent).toHaveLength(1);
    expect([...refused]).toEqual([]);
  });

  it('still sends the image to a model listed as reading images that an earlier refusal was remembered for', async () => {
    const transport = replay(sse(fixture('chat-completions', 'text.sse')));
    const images = memoryOf(new Set(['openrouter test-model']));
    await collect(createModelClient({ provider: 'openrouter', apiKey: 'k', fetch: transport.fetch, images }), { ...IMAGE_ONLY, inputs: ['text', 'image'] });
    const body = JSON.stringify(transport.sent[0].body);
    expect(body).toContain('iVBORw0KGgo=');
    expect(body).not.toContain(NOTE);
  });
});
