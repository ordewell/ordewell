// Which model works, and whose key pays for it. The free one needs none; any
// other is `provider/model`, as OpenCode names it, on a key of the person's own.
import { pathToFileURL } from 'node:url';

/** Its provider says it keeps nothing and trains on nothing (opencode.ai/docs/zen, read December 2026). */
export const FREE_MODEL = 'opencode/deepseek-v4.1-flash-free';

/** The variable OpenCode reads each provider's key from. */
export const KEY_VARIABLES = {
  anthropic: 'ANTHROPIC_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  groq: 'GROQ_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  openai: 'OPENAI_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
};

const MODEL = /^[a-z0-9-]+(\/[A-Za-z0-9._:@~-]+)+$/;

/** Why this model cannot be used with what the repository holds, for a person, or an empty string. */
export function modelProblem(model, hasKey) {
  if (!MODEL.test(model)) return 'The variable `ORDEWELL_MODEL` has to be `provider/model`, for example `openrouter/deepseek/deepseek-v4.1`.';
  const provider = model.split('/')[0];
  if (!Object.hasOwn(KEY_VARIABLES, provider)) return `\`ORDEWELL_MODEL\` names a provider that is not supported here. These are: ${Object.keys(KEY_VARIABLES).join(', ')}.`;
  if (model === FREE_MODEL) return hasKey ? 'There is a secret `ORDEWELL_KEY` but no variable `ORDEWELL_MODEL` that says which model it is for.' : '';
  return hasKey ? '' : `\`ORDEWELL_MODEL\` is \`${model}\`, which needs your key in the secret \`ORDEWELL_KEY\`.`;
}

// `node model.mjs <model>` prints the variable's name, for agent.sh.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) console.log(KEY_VARIABLES[(process.argv[2] ?? '').split('/')[0]] ?? '');
