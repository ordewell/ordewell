import { describe, expect, it, vi } from 'vitest';

const { handleModel } = vi.hoisted(() => ({ handleModel: vi.fn(async () => undefined) }));
vi.mock('../model', () => ({ handleModel }));

import { handleModels } from '../models';

describe('ordewell models --set', () => {
  it.each([[['--set', 'openai/gpt-5', '--port', '4000']], [['--set=openai/gpt-5', '--port', '4000']]])('hands %j over to model set', async (args) => {
    handleModel.mockClear();

    await handleModels(args);

    expect(handleModel).toHaveBeenCalledWith(['set', 'openai/gpt-5', '--port', '4000']);
  });
});
