#!/usr/bin/env node
// Usage: report.mjs <orders.json>
import fs from 'node:fs';
import { renderText, totals } from '../src/report.mjs';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('usage: report.mjs <orders.json>');
  process.exit(2);
}
console.log(renderText(totals(JSON.parse(fs.readFileSync(file, 'utf8')))));
