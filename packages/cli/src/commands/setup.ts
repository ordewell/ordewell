import { existsSync } from 'fs';
import { writePrivateFile } from '@ordewell/core';
import { findEnvFile } from '../utils/env';
import { flag } from '../utils';
import { plannerIdChoice } from '../runnerNames';

export function handleSetup(subArgs: string[]): void {
  const chosenModel = flag(subArgs, '--model');
  const force = subArgs.includes('--force');

  const envFile = findEnvFile();
  if (existsSync(envFile) && !force) {
    console.log(`Found existing .env at ${envFile}`);
    console.log('Use --force to overwrite.');
    process.exit(0);
  }

  let content = `# Written by: ordewell setup

`;

  if (chosenModel) {
    content += `ORCHESTRATOR_MODEL=${chosenModel}\n`;
  }

  // The variable the key came from is the variable it is stored under: a bare
  // OPENAI_API_KEY resolves to the openai provider, but not when it has been
  // relabelled as an OpenRouter key.
  const apiKey = process.env.OPENROUTER_API_KEY
    ? { name: 'OPENROUTER_API_KEY', value: process.env.OPENROUTER_API_KEY }
    : process.env.OPENAI_API_KEY
      ? { name: 'OPENAI_API_KEY', value: process.env.OPENAI_API_KEY }
      : undefined;
  const geminiKey = process.env.GEMINI_API_KEY;

  if (apiKey) {
    content += `${apiKey.name}=${apiKey.value}\n`;
  } else if (geminiKey) {
    content += `GEMINI_API_KEY=${geminiKey}\n`;
  } else {
    content += `# OPENROUTER_API_KEY=sk-or-your-key-here\n# GEMINI_API_KEY=your-key-here\n`;
  }

  content += `
# Uncomment to set the planner model and API endpoint
# ORCHESTRATOR_MODEL=deepseek/deepseek-v4-flash
# OPENROUTER_BASE_URL=https://openrouter.ai/api/v1

# Custom OpenAI-compatible endpoint
# OPENAI_COMPATIBLE_BASE_URL=http://localhost:11434/v1
# OPENAI_COMPATIBLE_API_KEY=your-key-here

# Or plan with an installed coding agent, on its own subscription, with no
# API key. The model is one of its own.
# AI_PROVIDER=${plannerIdChoice()}
# ORCHESTRATOR_MODEL=haiku
# ORDEWELL_PLANNER_EFFORT=low

# Or a named provider:
# AI_PROVIDER=openai|anthropic|mistral|xai|groq|deepseek|together|fireworks|perplexity|cerebras|deepinfra|cohere|novita|zhipu|kimi|doubao|qwen|hunyuan|baichuan|minimax|yi|stepfun|siliconflow
# OPENAI_API_KEY=sk-...
# ANTHROPIC_API_KEY=sk-...
# MISTRAL_API_KEY=...
# TOGETHER_API_KEY=...
# FIREWORKS_API_KEY=...
# PERPLEXITY_API_KEY=...
# CEREBRAS_API_KEY=...
# DEEPINFRA_API_KEY=...
# COHERE_API_KEY=...
# NOVITA_API_KEY=...
# ZHIPU_API_KEY=...
# MOONSHOT_API_KEY=...
# ARK_API_KEY=...
# DASHSCOPE_API_KEY=...
# HUNYUAN_API_KEY=...
# BAICHUAN_API_KEY=...
# MINIMAX_API_KEY=...
# YI_API_KEY=...
# STEPFUN_API_KEY=...
# SILICONFLOW_API_KEY=...
`;

  writePrivateFile(envFile, content);
  console.log(`Wrote: ${envFile}`);
  console.log('Edit it, then run: ordewell');
}
