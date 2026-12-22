import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import ModelSelector from '../ModelSelector';
import { ModelDiscoveryContext } from '../../modelLoading';
import type { DiscoveredModel } from '@ordewell/core';

function model(modelId: string, modelLabel = modelId, runnerProvider?: string): DiscoveredModel {
  return { modelId, modelLabel, runnerProvider, variants: [] };
}

const MODELS: DiscoveredModel[] = [
  model('openai/gpt-4o', 'GPT-4o'),
  model('anthropic/claude-sonnet-4', 'Claude Sonnet 4'),
  model('google/gemini-2.5-pro', 'Gemini 2.5 Pro'),
  model('local/mystery-model', 'Mystery'),
];

const MAPPING: Record<string, ('openrouter' | 'google')[]> = {
  'openai/gpt-4o': ['openrouter'],
  'anthropic/claude-sonnet-4': ['openrouter'],
  'google/gemini-2.5-pro': ['google'],
  'local/mystery-model': [],
};

it('uses shared catalog progress in a task picker and opens only once models are available', () => {
  const onOpen = vi.fn();
  const { rerender } = render(<ModelDiscoveryContext.Provider value={{ state: 'loading' }}><ModelSelector models={[]} currentModel={undefined} onChange={vi.fn()} onOpen={onOpen} /></ModelDiscoveryContext.Provider>);
  fireEvent.click(screen.getByText('Loading models…'));
  expect(onOpen).not.toHaveBeenCalled();
  expect(screen.queryByText('No models found')).toBeNull();
  rerender(<ModelDiscoveryContext.Provider value={{ state: 'ready' }}><ModelSelector models={MODELS} currentModel={undefined} onChange={vi.fn()} onOpen={onOpen} /></ModelDiscoveryContext.Provider>);
  fireEvent.click(screen.getByText('Select model...'));
  expect(screen.getByText('GPT-4o')).toBeInTheDocument();
  expect(onOpen).toHaveBeenCalledOnce();
});

it('offers Retry for a failed task catalog instead of an empty list', () => {
  const retry = vi.fn();
  render(<ModelDiscoveryContext.Provider value={{ state: 'failed', error: 'The daemon did not answer.' }}><ModelSelector models={[]} currentModel={undefined} onChange={vi.fn()} onOpen={retry} /></ModelDiscoveryContext.Provider>);
  fireEvent.click(screen.getByText('Models unavailable'));
  expect(screen.queryByText('No models found')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry models' }));
  expect(retry).toHaveBeenCalledOnce();
});

function renderSelector(props: Partial<React.ComponentProps<typeof ModelSelector>> = {}) {
  return render(
    <ModelSelector
      models={MODELS}
      currentModel={undefined}
      onChange={props.onChange ?? vi.fn()}
      configuredProviders={props.configuredProviders ?? ['openrouter', 'google']}
      modelApiMapping={props.modelApiMapping ?? MAPPING}
    />,
  );
}

/** Open the model picker dropdown so its contents (pills, search, list) render. */
function openDropdown() {
  fireEvent.click(screen.getByText('Select model...'));
}

describe('ModelSelector keyboard access', () => {
  it('exposes the picker as a named button and returns focus after Escape', () => {
    render(<ModelSelector label="Planner model" models={MODELS} currentModel={undefined} onChange={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: /planner model/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const search = screen.getByPlaceholderText('Search models...');
    expect(search).toHaveFocus();

    const row = screen.getByRole('button', { name: /GPT-4o/i });
    row.focus();
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('restores focus to the picker after selecting a model', () => {
    const onChange = vi.fn();
    renderSelector({ onChange });
    const trigger = screen.getByRole('button', { name: /select model/i });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: /GPT-4o/i }));
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith({
      modelId: 'openai/gpt-4o',
      modelLabel: 'GPT-4o',
      thinkingEffort: undefined,
      availableVariants: [],
    });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('ModelSelector keyboard focus', () => {
  const open = () => {
    const trigger = screen.getByRole('button', { name: /select model/i });
    trigger.focus();
    fireEvent.click(trigger);
    return trigger;
  };

  // Enter and Space activate a native button in the browser; jsdom synthesizes no click for them.
  it('is built from native buttons, so Enter and Space activate the trigger and the rows', () => {
    renderSelector();
    const trigger = open();
    for (const el of [trigger, screen.getByRole('button', { name: /GPT-4o/i })]) {
      expect(el.tagName).toBe('BUTTON');
      expect(el).toHaveAttribute('type', 'button');
    }
    expect(screen.getByRole('textbox', { name: 'Search models' })).toHaveFocus();
  });

  it('closes when focus moves out, and stays open while it moves inside', () => {
    render(<><ModelSelector models={MODELS} currentModel={undefined} onChange={vi.fn()} /><button type="button">Next</button></>);
    const trigger = open();
    act(() => screen.getByRole('button', { name: /GPT-4o/i }).focus());
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const next = screen.getByRole('button', { name: 'Next' });
    act(() => next.focus());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(next).toHaveFocus();
  });

  it('keeps focus on the trigger when it toggles the list closed', () => {
    renderSelector();
    const trigger = open();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('returns focus to the trigger when an open picker becomes unavailable', () => {
    const props = { models: MODELS, currentModel: undefined, onChange: vi.fn() };
    const { rerender } = render(<ModelSelector {...props} />);
    open();
    rerender(<ModelSelector {...props} unavailable="Switching to Codex…" />);
    const trigger = screen.getByRole('button', { name: /switching to codex/i });
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    expect(trigger).toHaveFocus();
  });
});

describe('ModelSelector provider pill bar', () => {
  it('renders one pill per configured provider when there are 2', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    const pillBar = screen.getByTestId('provider-pill-bar');
    expect(within(pillBar).getByRole('button', { name: /openrouter/i })).toBeInTheDocument();
    expect(within(pillBar).getByRole('button', { name: /gemini/i })).toBeInTheDocument();
  });

  it('hides the pill bar when only one provider is configured', () => {
    renderSelector({ configuredProviders: ['openrouter'] });
    openDropdown();
    expect(screen.queryByTestId('provider-pill-bar')).not.toBeInTheDocument();
  });

  it('hides the pill bar when no providers are configured', () => {
    renderSelector({ configuredProviders: [] });
    openDropdown();
    expect(screen.queryByTestId('provider-pill-bar')).not.toBeInTheDocument();
  });

  it('defaults to the first provider and filters the list to its models', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    // OpenRouter models shown
    expect(screen.getByText('GPT-4o')).toBeInTheDocument();
    expect(screen.getByText('Claude Sonnet 4')).toBeInTheDocument();
    // Gemini model hidden (only available via google)
    expect(screen.queryByText('Gemini 2.5 Pro')).not.toBeInTheDocument();
  });

  it('clicking the Gemini pill filters the list to Gemini models', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    fireEvent.click(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /gemini/i }));
    expect(screen.getByText('Gemini 2.5 Pro')).toBeInTheDocument();
    expect(screen.queryByText('GPT-4o')).not.toBeInTheDocument();
  });

  it('highlights the active pill', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    expect(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /openrouter/i }).className).toContain('active');
    expect(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /gemini/i }).className).not.toContain('active');
    fireEvent.click(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /gemini/i }));
    expect(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /gemini/i }).className).toContain('active');
    expect(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /openrouter/i }).className).not.toContain('active');
  });

  it('clicking the active pill deselects it and shows all models', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    // default-selected openrouter hides Gemini
    expect(screen.queryByText('Gemini 2.5 Pro')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /openrouter/i }));
    // now nothing is selected -> all known models from all providers visible
    expect(screen.getByText('GPT-4o')).toBeInTheDocument();
    expect(screen.getByText('Gemini 2.5 Pro')).toBeInTheDocument();
    expect(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /openrouter/i }).className).not.toContain('active');
  });

  it('shows unknown-provider models in the catch-all group regardless of pill selection', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    // default selection is openrouter; mystery has empty mapping
    const unknownGroup = screen.getByTestId('unknown-provider-group');
    expect(within(unknownGroup).getByText('Mystery')).toBeInTheDocument();
    // switch to gemini -> mystery still present
    fireEvent.click(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /gemini/i }));
    expect(within(screen.getByTestId('unknown-provider-group')).getByText('Mystery')).toBeInTheDocument();
  });

  it('preserves search text when switching pills and re-filters', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'] });
    openDropdown();
    const searchInput = screen.getByPlaceholderText('Search models...');
    fireEvent.change(searchInput, { target: { value: 'claude' } });
    // openrouter selected + search 'claude' -> only Claude Sonnet
    expect(screen.getByText('Claude Sonnet 4')).toBeInTheDocument();
    expect(screen.queryByText('GPT-4o')).not.toBeInTheDocument();
    // switch to gemini: search text retained, no gemini model matches 'claude'
    fireEvent.click(within(screen.getByTestId('provider-pill-bar')).getByRole('button', { name: /gemini/i }));
    expect((screen.getByPlaceholderText('Search models...') as HTMLInputElement).value).toBe('claude');
    expect(screen.queryByText('Gemini 2.5 Pro')).not.toBeInTheDocument();
  });

  it('shows all models before the mapping arrives (empty mapping)', () => {
    renderSelector({ configuredProviders: ['openrouter', 'google'], modelApiMapping: {} });
    openDropdown();
    // every model is "unknown" until the mapping lands, so all are visible
    expect(screen.getByText('GPT-4o')).toBeInTheDocument();
    expect(screen.getByText('Gemini 2.5 Pro')).toBeInTheDocument();
    expect(screen.getByText('Mystery')).toBeInTheDocument();
  });
});

describe('ModelSelector runnerProvider grouping', () => {
  it('groups models by runnerProvider field when set, using provider labels', () => {
    const models: DiscoveredModel[] = [
      model('any/deepseek-v4-flash', 'DeepSeek V4 Flash', 'opencode'),
      model('other/deepseek-v4-flash', 'DeepSeek V4 Flash', 'opencode-go'),
    ];
    const mapping: Record<string, ('openrouter' | 'google')[]> = {
      'any/deepseek-v4-flash': ['openrouter'],
      'other/deepseek-v4-flash': ['openrouter'],
    };
    render(
      <ModelSelector
        models={models}
        currentModel={undefined}
        onChange={vi.fn()}
        configuredProviders={['openrouter']}
        modelApiMapping={mapping}
      />,
    );
    openDropdown();
    // Provider labels are verbatim — exactly what the runner CLI lists.
    expect(screen.getAllByText('opencode').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('opencode-go').length).toBeGreaterThanOrEqual(1);
  });

  it('falls back to "Other" when runnerProvider is undefined', () => {
    const models: DiscoveredModel[] = [
      model('sonnet', 'Claude Sonnet'),
    ];
    const mapping: Record<string, ('openrouter' | 'google')[]> = {
      'sonnet': ['openrouter'],
    };
    render(
      <ModelSelector
        models={models}
        currentModel={undefined}
        onChange={vi.fn()}
        configuredProviders={['openrouter']}
        modelApiMapping={mapping}
      />,
    );
    openDropdown();
    expect(screen.getByText('Other')).toBeInTheDocument();
  });

  it('shows every runner provider group when discovery returns multiple providers', () => {
    const models: DiscoveredModel[] = [
      { modelId: 'opencode/deepseek-v4-pro', modelLabel: 'DeepSeek V4 Pro', runnerProvider: 'opencode', variants: [{ id: 'low', label: 'Low' }] },
      { modelId: 'opencode-go/deepseek-v4-pro', modelLabel: 'DeepSeek V4 Pro (Go)', runnerProvider: 'opencode-go', variants: [{ id: 'low', label: 'Low' }] },
      { modelId: 'openrouter/~anthropic/claude-sonnet-latest', modelLabel: 'Claude Sonnet', runnerProvider: 'openrouter', variants: [] },
    ];
    render(
      <ModelSelector
        models={models}
        currentModel={undefined}
        onChange={vi.fn()}
        configuredProviders={[]}
        modelApiMapping={{}}
      />,
    );
    openDropdown();
    expect(screen.getAllByText('opencode').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('opencode-go').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('openrouter').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('DeepSeek V4 Pro (Go)')).toBeInTheDocument();
  });

  it('shows runnerProvider label as secondary text instead of modelId', () => {
    const models: DiscoveredModel[] = [
      model('x-custom/deepseek-v4-flash', 'DeepSeek V4 Flash', 'opencode-go'),
    ];
    const mapping: Record<string, ('openrouter' | 'google')[]> = {
      'x-custom/deepseek-v4-flash': ['openrouter'],
    };
    render(
      <ModelSelector
        models={models}
        currentModel={undefined}
        onChange={vi.fn()}
        configuredProviders={['openrouter']}
        modelApiMapping={mapping}
      />,
    );
    openDropdown();
    const items = screen.getAllByText('opencode-go');
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('x-custom/deepseek-v4-flash')).not.toBeInTheDocument();
  });

  it('names the runner before the backend, so a catalog that reports "openrouter" still says which agent runs it', () => {
    const models: DiscoveredModel[] = [
      { modelId: 'opencode/claude-opus-5', modelLabel: 'Claude Opus 5', runnerProvider: 'opencode', runnerId: 'opencode', runnerLabel: 'OpenCode', variants: [] },
      { modelId: 'openrouter/anthropic/claude-sonnet-4-5', modelLabel: 'Claude Sonnet 4.5', runnerProvider: 'openrouter', runnerId: 'opencode', runnerLabel: 'OpenCode', variants: [] },
      { modelId: 'sonnet', modelLabel: 'Sonnet', runnerProvider: 'anthropic', runnerId: 'claude-code', runnerLabel: 'Claude Code', variants: [] },
    ];
    render(
      <ModelSelector models={models} currentModel={undefined} onChange={vi.fn()} configuredProviders={[]} modelApiMapping={{}} />,
    );
    openDropdown();
    expect(screen.getByText('OpenCode · opencode')).toBeInTheDocument();
    expect(screen.getByText('OpenCode · openrouter')).toBeInTheDocument();
    expect(screen.getByText('Claude Code · anthropic')).toBeInTheDocument();
  });

  it('renders one header per provider when some of its models are mapped and some are not', () => {
    // The mapped/unmapped split used to be two separate group maps, so a
    // provider holding one of each printed its header twice.
    const models: DiscoveredModel[] = [
      model('openrouter/known', 'Known', 'openrouter'),
      model('openrouter/unmapped', 'Unmapped', 'openrouter'),
    ];
    render(
      <ModelSelector
        models={models}
        currentModel={undefined}
        onChange={vi.fn()}
        configuredProviders={['openrouter']}
        modelApiMapping={{ 'openrouter/known': ['openrouter'], 'openrouter/unmapped': [] }}
      />,
    );
    openDropdown();
    const headers = document.querySelectorAll('.model-picker-group-header');
    expect([...headers].map((h) => h.textContent)).toEqual(['openrouter']);
    expect(screen.getByText('Known')).toBeInTheDocument();
    expect(screen.getByText('Unmapped')).toBeInTheDocument();
  });

  it('labels planner-dropdown models by their API provider (runnerProviderLabel), not the id prefix', () => {
    // How App.tsx builds orchestrator options: runnerProvider = apiProvider,
    // runnerProviderLabel = the API-provider display name. A prefixed id
    // (openai:gpt-4o) must show "OpenAI", not "openai:gpt-4o".
    const models: DiscoveredModel[] = [
      { modelId: 'openai:gpt-4o', modelLabel: 'GPT-4o', runnerProvider: 'openai', runnerProviderLabel: 'OpenAI', variants: [] },
    ];
    render(
      <ModelSelector
        models={models}
        currentModel={undefined}
        onChange={vi.fn()}
        configuredProviders={['openai']}
        modelApiMapping={{ 'openai:gpt-4o': ['openai'] }}
      />,
    );
    openDropdown();
    expect(screen.getAllByText('OpenAI').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('openai:gpt-4o')).not.toBeInTheDocument();
  });
});

describe('ModelSelector thinking variants', () => {
  const withVariants = (modelId: string, label: string, ids: string[]): DiscoveredModel => ({
    modelId,
    modelLabel: label,
    runnerProvider: modelId.split('/')[0],
    variants: ids.map((id) => ({ id, label: id })),
  });

  const VARIANT_MODELS = [
    withVariants('p/rich', 'Rich', ['low', 'medium', 'high', 'xhigh', 'max']),
    withVariants('p/limited', 'Limited', ['low', 'high']),
    { ...model('p/plain', 'Plain', 'p') },
  ];

  function renderWithCurrent(current: { modelId: string; modelLabel: string; thinkingEffort?: string } | undefined, onChange = vi.fn()) {
    render(
      <ModelSelector
        models={VARIANT_MODELS}
        currentModel={current}
        onChange={onChange}
        configuredProviders={[]}
        modelApiMapping={{ 'p/rich': ['openrouter'], 'p/limited': ['openrouter'], 'p/plain': ['openrouter'] }}
      />,
    );
  }

  it('preselects the assigned thinking effort in the variant select', () => {
    renderWithCurrent({ modelId: 'p/rich', modelLabel: 'Rich', thinkingEffort: 'xhigh' });
    expect(screen.getByRole('combobox')).toHaveValue('xhigh');
  });

  it('shows Default when no effort is assigned instead of faking the first variant', () => {
    renderWithCurrent({ modelId: 'p/rich', modelLabel: 'Rich' });
    expect(screen.getByRole('combobox')).toHaveValue('');
  });

  it('shows Default when the assigned effort is not a variant of the model', () => {
    renderWithCurrent({ modelId: 'p/limited', modelLabel: 'Limited', thinkingEffort: 'xhigh' });
    expect(screen.getByRole('combobox')).toHaveValue('');
  });

  it('renders no variant select for a model without variants', () => {
    renderWithCurrent({ modelId: 'p/plain', modelLabel: 'Plain' });
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('offers an OpenCode model\'s discovered efforts, and none for a model that takes no effort', () => {
    const opencode = [
      withVariants('opencode-go/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash 1017', ['low', 'high', 'max']),
      model('opencode-go/mimo-v2.6-pro', 'MiMo-V2.6-Pro', 'opencode-go'),
    ];
    const { rerender } = render(
      <ModelSelector
        models={opencode}
        currentModel={{ modelId: 'opencode-go/deepseek-v4.1-flash', modelLabel: 'DeepSeek V4.1 Flash 1017' }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(within(screen.getByRole('combobox')).getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual(['', 'low', 'high', 'max']);

    rerender(
      <ModelSelector
        models={opencode}
        currentModel={{ modelId: 'opencode-go/mimo-v2.6-pro', modelLabel: 'MiMo-V2.6-Pro' }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  // One rule with core's (clampThinkingEffort): it was kept only on an exact match here.
  it('carries an effort the new model lacks to the nearest level it has when switching models', () => {
    const onChange = vi.fn();
    renderWithCurrent({ modelId: 'p/rich', modelLabel: 'Rich', thinkingEffort: 'xhigh' }, onChange);
    fireEvent.click(screen.getByText(/Rich ·/));
    fireEvent.click(screen.getByText('Limited'));
    expect(onChange).toHaveBeenCalledWith({ modelId: 'p/limited', modelLabel: 'Limited', thinkingEffort: 'high', availableVariants: ['low', 'high'] });
  });

  it('drops the effort when switching to a model with no levels', () => {
    const onChange = vi.fn();
    renderWithCurrent({ modelId: 'p/rich', modelLabel: 'Rich', thinkingEffort: 'xhigh' }, onChange);
    fireEvent.click(screen.getByText(/Rich ·/));
    fireEvent.click(screen.getByText('Plain'));
    expect(onChange).toHaveBeenCalledWith({ modelId: 'p/plain', modelLabel: 'Plain', thinkingEffort: undefined, availableVariants: [] });
  });

  it('keeps the effort when the new model supports it', () => {
    const onChange = vi.fn();
    renderWithCurrent({ modelId: 'p/rich', modelLabel: 'Rich', thinkingEffort: 'high' }, onChange);
    fireEvent.click(screen.getByText(/Rich ·/));
    fireEvent.click(screen.getByText('Limited'));
    expect(onChange).toHaveBeenCalledWith({ modelId: 'p/limited', modelLabel: 'Limited', thinkingEffort: 'high', availableVariants: ['low', 'high'] });
  });

  it('clearing the select back to Default unsets the effort', () => {
    const onChange = vi.fn();
    renderWithCurrent({ modelId: 'p/rich', modelLabel: 'Rich', thinkingEffort: 'high' }, onChange);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith({ modelId: 'p/rich', modelLabel: 'Rich', thinkingEffort: undefined, availableVariants: ['low', 'medium', 'high', 'xhigh', 'max'] });
  });
});

describe('ModelSelector assigned model missing from discovery', () => {
  it('shows the assignment instead of "Select model..." when the modelId is not in the list', () => {
    render(
      <ModelSelector
        models={MODELS}
        currentModel={{ modelId: 'opencode-go/deepseek-v4-flash', modelLabel: 'deepseek-v4-flash' }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.queryByText('Select model...')).not.toBeInTheDocument();
    expect(screen.getByText('deepseek-v4-flash · opencode-go')).toBeInTheDocument();
  });

  it('names the model by its id\'s tail when the assignment carries no label', () => {
    const { unmount } = render(<ModelSelector models={MODELS} currentModel={{ modelId: 'opencode-go/kimi-k2', modelLabel: '' }} onChange={vi.fn()} />);
    expect(screen.getByText('kimi-k2 · opencode-go')).toBeInTheDocument();
    unmount();

    render(<ModelSelector models={MODELS} currentModel={{ modelId: 'bare-model', modelLabel: '' }} onChange={vi.fn()} />);
    expect(screen.getByText('bare-model')).toBeInTheDocument();
  });

  it('shows just the label when the missing modelId has no provider prefix', () => {
    render(
      <ModelSelector
        models={MODELS}
        currentModel={{ modelId: 'bare-model', modelLabel: 'Bare Model' }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Bare Model')).toBeInTheDocument();
  });

  it('still shows "Select model..." when nothing is assigned', () => {
    renderSelector();
    expect(screen.getByText('Select model...')).toBeInTheDocument();
  });
});

describe('ModelSelector with a runner\'s own model ids', () => {
  const own = (modelId: string, modelLabel: string): DiscoveredModel => ({ modelId, modelLabel, runnerId: 'goose', runnerLabel: 'Goose', variants: [] });
  const SLASHED = own('meta-llama/llama-4-scout', 'Llama 4 Scout');
  const PAIR = own('["openrouter","qwen/qwen3-coder"]', 'Qwen3 Coder');
  const headers = () => [...document.querySelectorAll('.model-picker-group-header')].map((el) => el.textContent);
  const rows = () => [...document.querySelectorAll('.model-picker-item')].map((el) => el.textContent);

  it('heads them with the runner and shows each by its label, reading no backend out of an id', () => {
    render(<ModelSelector models={[SLASHED, PAIR]} currentModel={undefined} onChange={vi.fn()} />);
    openDropdown();

    expect(headers()).toEqual(['Goose']);
    expect(rows()).toEqual(['Llama 4 Scout', 'Qwen3 Coder']);
  });

  it('names a picked one by its label alone', () => {
    render(<ModelSelector models={[SLASHED, PAIR]} currentModel={{ modelId: PAIR.modelId, modelLabel: PAIR.modelLabel }} onChange={vi.fn()} />);

    expect(document.querySelector('.model-picker-label')?.textContent).toBe('Qwen3 Coder');
  });

  it('keeps a paired id whole where it is assigned but no longer listed', () => {
    render(<ModelSelector models={[SLASHED]} currentModel={{ modelId: PAIR.modelId, modelLabel: 'Qwen3 Coder' }} onChange={vi.fn()} />);

    expect(document.querySelector('.model-picker-label')?.textContent).toBe('Qwen3 Coder');
  });
});

describe('ModelSelector after its task\'s runner changes', () => {
  const DEEPSEEK: DiscoveredModel = { modelId: 'deepseek/deepseek-chat', modelLabel: 'DeepSeek Chat', runnerId: 'opencode', runnerLabel: 'OpenCode', variants: [] };
  const KIMI: DiscoveredModel = { modelId: 'zen/kimi', modelLabel: 'Kimi', runnerId: 'opencode', runnerLabel: 'OpenCode', variants: [] };
  const SONNET: DiscoveredModel = { modelId: 'sonnet', modelLabel: 'Claude Sonnet', runnerId: 'claude-code', runnerLabel: 'Claude Code', variants: [] };
  const assigned = { modelId: DEEPSEEK.modelId, modelLabel: DEEPSEEK.modelLabel };
  const rows = () => [...document.querySelectorAll('.model-picker-item')].map((el) => el.textContent);
  const trigger = () => document.querySelector('.model-picker-label')?.textContent;
  type Props = { runner: string; models: DiscoveredModel[]; currentModel?: React.ComponentProps<typeof ModelSelector>['currentModel']; state?: 'loading' | 'ready' };
  const picker = ({ runner, models, currentModel = assigned, state = 'ready' }: Props) => (
    <ModelDiscoveryContext.Provider value={{ state }}>
      <ModelSelector runner={runner} models={models} currentModel={currentModel} onChange={vi.fn()} />
    </ModelDiscoveryContext.Provider>
  );

  it('shows the new runner\'s loading state while its list loads, never the old runner\'s model as the selection', () => {
    const { rerender } = render(picker({ runner: 'opencode', models: [DEEPSEEK, KIMI] }));
    expect(trigger()).toBe('DeepSeek Chat');

    // The echo moves the runner first; the model is still the old runner's until the host answers.
    rerender(picker({ runner: 'claude-code', models: [], state: 'loading' }));
    expect(trigger()).toBe('Loading models…');
    expect(screen.queryByText(/DeepSeek/)).toBeNull();

    rerender(picker({ runner: 'claude-code', models: [] }));
    expect(screen.queryByText(/DeepSeek/)).toBeNull();
    expect(trigger()).toBe('Select model...');
    expect(screen.getByText('No models listed for this agent.')).toBeInTheDocument();

    rerender(picker({ runner: 'claude-code', models: [SONNET] }));
    expect(screen.queryByText(/DeepSeek/)).toBeNull();
    fireEvent.click(screen.getByText('Select model...'));
    expect(rows()).toEqual(['Claude Sonnet']);
    expect(document.querySelector('.model-picker-item.selected')).toBeNull();
  });

  it('shows the model the host settles on for the new runner once it arrives', () => {
    const { rerender } = render(picker({ runner: 'opencode', models: [DEEPSEEK] }));
    rerender(picker({ runner: 'claude-code', models: [SONNET] }));
    expect(trigger()).toBe('Select model...');

    rerender(picker({ runner: 'claude-code', models: [SONNET], currentModel: { modelId: 'sonnet', modelLabel: 'Claude Sonnet' } }));
    expect(trigger()).toBe('Claude Sonnet');
  });

  it('shows a model the host settled in the same update that moved the runner, listed or not', () => {
    const { rerender } = render(picker({ runner: 'opencode', models: [DEEPSEEK] }));

    // Another client's update, or the planner's move, lands the runner and its model together.
    rerender(picker({ runner: 'claude-code', models: [], currentModel: { modelId: 'claude-opus-4-9', modelLabel: 'Claude Opus 4.9' } }));

    expect(trigger()).toBe('Claude Opus 4.9');
  });

  it('drops a list opened on the old runner, so none of its models stays pickable', () => {
    const onChange = vi.fn();
    const shown = (runner: string, models: DiscoveredModel[]) => (
      <ModelDiscoveryContext.Provider value={{ state: 'ready' }}>
        <ModelSelector runner={runner} models={models} currentModel={assigned} onChange={onChange} />
      </ModelDiscoveryContext.Provider>
    );
    const { rerender } = render(shown('opencode', [DEEPSEEK, KIMI]));
    fireEvent.click(screen.getByText('DeepSeek Chat'));
    expect(rows()).toEqual(['DeepSeek Chat', 'Kimi']);

    rerender(shown('claude-code', [SONNET]));
    expect(screen.queryByText('Kimi')).toBeNull();

    fireEvent.click(screen.getByText('Select model...'));
    expect(rows()).toEqual(['Claude Sonnet']);
    fireEvent.click(screen.getByText('Claude Sonnet'));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'sonnet' }));
  });
});

describe('ModelSelector with a model id typed for its runner', () => {
  const SONNET: DiscoveredModel = { modelId: 'sonnet', modelLabel: 'Claude Sonnet', runnerId: 'claude-code', runnerLabel: 'Claude Code', variants: [{ id: 'high', label: 'high' }] };

  it('offers the typed id as the task\'s model, which the runner validates last', () => {
    const onChange = vi.fn();
    render(<ModelSelector runner="claude-code" models={[SONNET]} currentModel={{ modelId: 'sonnet', modelLabel: 'Claude Sonnet', thinkingEffort: 'high' }} onChange={onChange} />);
    fireEvent.click(screen.getByText('Claude Sonnet'));
    fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: ' claude-opus-4-9 ' } });

    fireEvent.click(screen.getByRole('button', { name: 'Use model "claude-opus-4-9"' }));

    expect(onChange).toHaveBeenCalledWith({ modelId: 'claude-opus-4-9', modelLabel: 'claude-opus-4-9' });
  });

  // A provider runner starts only <provider>:<model>: a bare `ep-` id would be refused when the task starts.
  it('joins the id to a provider runner as <provider>:<model>', () => {
    const onChange = vi.fn();
    render(<ModelDiscoveryContext.Provider value={{ state: 'ready' }}><ModelSelector runner="doubao" models={[]} currentModel={undefined} onChange={onChange} /></ModelDiscoveryContext.Provider>);
    fireEvent.click(screen.getByText('Select model...'));
    fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: 'ep-20260101-abc' } });

    fireEvent.click(screen.getByRole('button', { name: /Use model/ }));

    expect(onChange).toHaveBeenCalledWith({ modelId: 'doubao:ep-20260101-abc', modelLabel: 'ep-20260101-abc' });
  });

  it('takes it with Enter too, where the runner lists nothing', () => {
    const onChange = vi.fn();
    render(<ModelDiscoveryContext.Provider value={{ state: 'ready' }}><ModelSelector runner="claude-code" models={[]} currentModel={undefined} onChange={onChange} /></ModelDiscoveryContext.Provider>);
    fireEvent.click(screen.getByText('Select model...'));
    const search = screen.getByPlaceholderText('Search models...');
    fireEvent.change(search, { target: { value: 'my-model' } });

    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith({ modelId: 'my-model', modelLabel: 'my-model' });
  });

  it('offers no typed id where the id is listed, or for a picker with no runner', () => {
    const { unmount } = render(<ModelSelector runner="claude-code" models={[SONNET]} currentModel={undefined} onChange={vi.fn()} />);
    fireEvent.click(screen.getByText('Select model...'));
    fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: 'sonnet' } });
    expect(screen.queryByRole('button', { name: /Use model/ })).toBeNull();
    unmount();

    render(<ModelSelector models={[SONNET]} currentModel={undefined} onChange={vi.fn()} />);
    fireEvent.click(screen.getByText('Select model...'));
    fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: 'anything' } });
    expect(screen.queryByRole('button', { name: /Use model/ })).toBeNull();
  });
});
