// Reads every case and prints each one the parser gets wrong. Exits 1 while any is.
import fs from 'node:fs';
import { parseDuration } from '../src/duration.mjs';

const cases = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
let wrong = 0;
for (const { input, seconds } of cases) {
  let got;
  try {
    got = parseDuration(input);
  } catch (error) {
    got = `threw ${error.message}`;
  }
  if (got === seconds) continue;
  wrong++;
  console.log(`${JSON.stringify(input)}: expected ${seconds}, got ${got}`);
}
console.log(`${cases.length - wrong} of ${cases.length} cases pass`);
process.exitCode = wrong ? 1 : 0;
