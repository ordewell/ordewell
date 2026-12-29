// Takes the person's own key out of what an agents' job hands on. An agent that
// only lists its environment has written it into the conversation.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [folder] = process.argv.slice(2);
const key = (process.env.MODEL_KEY ?? '').trim();
// A shorter one is no key, and would be found in ordinary words.
if (key.length >= 8) {
  for (const name of readdirSync(folder)) {
    // Packed; agent.sh has looked into it.
    if (name === 'result.bundle') continue;
    const file = join(folder, name);
    // Byte for byte, whatever the file holds.
    const text = readFileSync(file, 'latin1');
    if (text.includes(key)) writeFileSync(file, text.replaceAll(key, '<your key>'), 'latin1');
  }
}
