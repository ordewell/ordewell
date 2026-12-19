#!/usr/bin/env node
// Runs protocol/vectors/noise/ against the built core in this runtime, and
// with --electron in the repo's Electron as Node (ELECTRON_RUN_AS_NODE=1).
// Electron's node:crypto is BoringSSL, which lacks some ciphers OpenSSL has
// (electron/electron#24024), and the daemon runs in Electron's utility
// process, so a primitive missing there fails this rather than a phone.
//
//   node scripts/noise-vectors.mjs             # this Node
//   node scripts/noise-vectors.mjs --electron  # packages/desktop's Electron
//
// Needs core's dist (npm run build:core); --electron needs Electron's binary,
// which `npm ci` downloads unless ELECTRON_SKIP_BINARY_DOWNLOAD is set.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VECTORS = join(ROOT, 'protocol', 'vectors', 'noise');
const CORE_TESTING = join(ROOT, 'packages', 'core', 'dist', 'testing.js');

function runtime() {
  const { electron, node, openssl } = process.versions;
  // Electron's Node reports OpenSSL 0.0.0: its crypto is BoringSSL.
  const crypto = electron && openssl === '0.0.0' ? 'BoringSSL' : `OpenSSL ${openssl}`;
  return [electron && `Electron ${electron}`, `Node ${node}`, crypto].filter(Boolean).join(', ');
}

function check() {
  if (process.argv.includes('--expect-electron') && !process.versions.electron) {
    console.error('Not running inside Electron: process.versions.electron is unset.');
    return 1;
  }
  if (!existsSync(CORE_TESTING)) {
    console.error(`No ${CORE_TESTING}: run npm run build:core first.`);
    return 1;
  }
  const { checkPublishedNoiseVector, checkOrdewellNoiseTranscript, checkOrdewellNoiseRefusal } = createRequire(import.meta.url)(CORE_TESTING);
  const read = (name) => JSON.parse(readFileSync(join(VECTORS, name), 'utf8'));
  const published = read('published.json');
  const ordewell = read('ordewell.json');
  const results = [
    ...published.vectors.map((v) => [`${v.source}: ${v.protocol_name}`, checkPublishedNoiseVector(v)]),
    ...ordewell.transcripts.map((t) => [`ordewell: ${t.name}`, checkOrdewellNoiseTranscript(t)]),
    ...ordewell.refusals.map((r) => [`ordewell refuses ${r.name}`, checkOrdewellNoiseRefusal(r, ordewell.transcripts)]),
  ];
  let failed = 0;
  for (const [name, problems] of results) {
    if (problems.length === 0) continue;
    failed += 1;
    console.error(`FAIL ${name}\n  ${problems.join('\n  ')}`);
  }
  console.log(`${results.length - failed} of ${results.length} Noise vectors pass under ${runtime()}.`);
  return failed === 0 ? 0 : 1;
}

function inElectron() {
  let binary;
  try {
    // The electron package's main export is the path to its binary, and throws when it was never downloaded.
    binary = createRequire(join(ROOT, 'packages', 'desktop', 'package.json'))('electron');
  } catch (err) {
    console.error(`No Electron binary to run the vectors in: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const child = spawnSync(binary, [fileURLToPath(import.meta.url), '--expect-electron'], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (child.error) {
    console.error(`Electron did not start: ${child.error.message}`);
    return 1;
  }
  if (child.status !== 0) console.error(`Electron exited ${child.status ?? child.signal}.`);
  return child.status === 0 ? 0 : 1;
}

process.exitCode = process.argv.includes('--electron') ? inElectron() : check();
