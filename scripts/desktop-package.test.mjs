import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  ICNS_TYPES,
  ICO_SIZES,
  encodeIco,
  encodeIcns,
  downscale,
  encodePng,
  renderIconFiles,
} from '../packages/desktop/scripts/app-icon.mjs';
import {
  appleApiKeyFile,
  builderArgs,
  builderEnv,
  publisherNames,
  releasePlan,
  signingArgs,
  signingManifest,
  withoutSigning,
} from '../packages/desktop/scripts/package.mjs';
import { codeSignTool, failed, redact, sign, signArgs } from '../packages/desktop/scripts/esigner-sign.mjs';
import { DESKTOP_WORKSPACES, buildArgs, buildWorkspaces, installDrift } from '../packages/desktop/scripts/workspace-builds.mjs';
import { useRunTemp } from './test-temp.mjs';

// Run on its own, with no per-run temp folder yet, this file makes one.
useRunTemp();

const MAC_CERT = { CSC_LINK: 'base64p12', CSC_KEY_PASSWORD: 'p12pass' };
const API_KEY = { APPLE_API_KEY: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n', APPLE_API_KEY_ID: 'KEYID123', APPLE_API_ISSUER: 'issuer-uuid' };
const APPLE_ID = { APPLE_ID: 'dev@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'abcd-efgh', APPLE_TEAM_ID: 'TEAM123' };
const AZURE = {
  AZURE_SIGNING_ENDPOINT: 'https://weu.codesigning.azure.net',
  AZURE_SIGNING_ACCOUNT: 'ordewell',
  AZURE_CERTIFICATE_PROFILE: 'public',
  AZURE_TENANT_ID: 'tenant',
  AZURE_CLIENT_ID: 'client',
  AZURE_CLIENT_SECRET: 'secret',
  WIN_PUBLISHER_NAME: 'Ordewell',
};
const WIN_CERT = { WIN_CSC_LINK: 'base64pfx', WIN_CSC_KEY_PASSWORD: 'pfxpass' };
const ESIGNER = { ES_USERNAME: 'esuser', ES_PASSWORD: 'es-pass', ES_CREDENTIAL_ID: 'cred-id', ES_TOTP_SECRET: 'totp-secret' };
const ESIGNER_ROUTE = { ...ESIGNER, WIN_PUBLISHER_NAME: 'Ada Lovelace' };

describe('releasePlan on macOS', () => {
  it('is the ad hoc build, updates off, with no secrets', () => {
    assert.deepEqual(releasePlan({ PATH: 'p' }, 'darwin'), {
      platform: 'darwin', signing: null, notarization: null, publisherNames: [], azure: null, autoUpdate: false, notes: [],
    });
  });

  it('signs with a Developer ID certificate, but keeps updates off until it is also notarized', () => {
    const plan = releasePlan(MAC_CERT, 'darwin');
    assert.equal(plan.signing, 'certificate');
    assert.equal(plan.notarization, null);
    assert.equal(plan.autoUpdate, false);
  });

  it('signs with a keychain identity named by CSC_NAME, for a maintainer building locally', () => {
    assert.equal(releasePlan({ CSC_NAME: 'Developer ID Application: X' }, 'darwin').signing, 'keychain');
  });

  it('notarizes with an App Store Connect API key or an Apple ID, and only then turns updates on', () => {
    const viaKey = releasePlan({ ...MAC_CERT, ...API_KEY }, 'darwin');
    assert.equal(viaKey.notarization, 'api-key');
    assert.equal(viaKey.autoUpdate, true);
    const viaId = releasePlan({ ...MAC_CERT, ...APPLE_ID }, 'darwin');
    assert.equal(viaId.notarization, 'apple-id');
    assert.equal(viaId.autoUpdate, true);
  });

  it('prefers the API key when both notarization credentials are complete, and says so', () => {
    const plan = releasePlan({ ...MAC_CERT, ...API_KEY, ...APPLE_ID }, 'darwin');
    assert.equal(plan.notarization, 'api-key');
    assert.match(plan.notes.join('\n'), /API key/);
  });

  it('refuses half a certificate, half a notarization credential, or notarization without an identity', () => {
    assert.throws(() => releasePlan({ CSC_LINK: 'x' }, 'darwin'), /CSC_KEY_PASSWORD/);
    assert.throws(() => releasePlan({ CSC_KEY_PASSWORD: 'x' }, 'darwin'), /CSC_LINK/);
    assert.throws(() => releasePlan({ ...MAC_CERT, APPLE_API_KEY: 'k' }, 'darwin'), /APPLE_API_KEY_ID.*APPLE_API_ISSUER|APPLE_API_ISSUER.*APPLE_API_KEY_ID/s);
    assert.throws(() => releasePlan({ ...MAC_CERT, APPLE_ID: 'a' }, 'darwin'), /APPLE_APP_SPECIFIC_PASSWORD/);
    assert.throws(() => releasePlan({ ...API_KEY }, 'darwin'), /signing identity/);
  });

  it('lists every problem at once', () => {
    assert.throws(() => releasePlan({ CSC_LINK: 'x', APPLE_ID: 'a' }, 'darwin'), (error) => {
      assert.match(error.message, /CSC_KEY_PASSWORD/);
      assert.match(error.message, /APPLE_TEAM_ID/);
      return true;
    });
  });

  it('ignores the Windows secrets', () => {
    assert.equal(releasePlan({ ...AZURE, ...WIN_CERT }, 'darwin').signing, null);
  });
});

describe('releasePlan on Windows', () => {
  it('is unsigned, updates off, with no secrets, and ignores the macOS certificate', () => {
    const plan = releasePlan(MAC_CERT, 'win32');
    assert.equal(plan.signing, null);
    assert.equal(plan.autoUpdate, false);
  });

  it('signs through Azure Artifact Signing with a publisher name, and turns updates on', () => {
    const plan = releasePlan(AZURE, 'win32');
    assert.equal(plan.signing, 'azure');
    assert.deepEqual(plan.azure, { endpoint: AZURE.AZURE_SIGNING_ENDPOINT, account: 'ordewell', profile: 'public' });
    assert.deepEqual(plan.publisherNames, ['Ordewell']);
    assert.equal(plan.autoUpdate, true);
  });

  it('signs with a certificate file, the publisher name optional because the certificate carries it', () => {
    const plan = releasePlan(WIN_CERT, 'win32');
    assert.equal(plan.signing, 'certificate');
    assert.deepEqual(plan.publisherNames, []);
    assert.equal(plan.autoUpdate, true);
    assert.deepEqual(releasePlan({ ...WIN_CERT, WIN_PUBLISHER_NAME: 'Ordewell' }, 'win32').publisherNames, ['Ordewell']);
  });

  it('prefers Azure when both routes are configured, and says so', () => {
    const plan = releasePlan({ ...AZURE, ...WIN_CERT }, 'win32');
    assert.equal(plan.signing, 'azure');
    assert.match(plan.notes.join('\n'), /Azure/);
  });

  it('refuses an Azure route missing a secret or the publisher name, and half a certificate', () => {
    const noSecret = { ...AZURE };
    delete noSecret.AZURE_CLIENT_SECRET;
    assert.throws(() => releasePlan(noSecret, 'win32'), /AZURE_CLIENT_SECRET/);
    const noName = { ...AZURE };
    delete noName.WIN_PUBLISHER_NAME;
    assert.throws(() => releasePlan(noName, 'win32'), /WIN_PUBLISHER_NAME/);
    assert.throws(() => releasePlan({ AZURE_SIGNING_ENDPOINT: 'e' }, 'win32'), /AZURE_SIGNING_ACCOUNT/);
    assert.throws(() => releasePlan({ WIN_CSC_LINK: 'x' }, 'win32'), /WIN_CSC_KEY_PASSWORD/);
  });

  it('signs through SSL.com eSigner with a publisher name, and turns updates on', () => {
    const plan = releasePlan(ESIGNER_ROUTE, 'win32');
    assert.equal(plan.signing, 'esigner');
    assert.deepEqual(plan.publisherNames, [ESIGNER_ROUTE.WIN_PUBLISHER_NAME]);
    assert.equal(plan.azure, null);
    assert.equal(plan.autoUpdate, true);
  });

  it('refuses eSigner without the publisher name, since electron-updater would then check no update, and half its secrets', () => {
    assert.throws(() => releasePlan(ESIGNER, 'win32'), /SSL\.com eSigner is missing WIN_PUBLISHER_NAME/);
    const noTotp = { ...ESIGNER_ROUTE };
    delete noTotp.ES_TOTP_SECRET;
    assert.throws(() => releasePlan(noTotp, 'win32'), /ES_TOTP_SECRET is missing/);
    assert.throws(() => releasePlan({ ES_USERNAME: 'u' }, 'win32'), /ES_PASSWORD, ES_CREDENTIAL_ID, ES_TOTP_SECRET are missing/);
  });

  it('prefers Azure, then eSigner, then the certificate file, and names every route it passed over', () => {
    const all = releasePlan({ ...AZURE, ...ESIGNER_ROUTE, ...WIN_CERT }, 'win32');
    assert.equal(all.signing, 'azure');
    assert.match(all.notes.join('\n'), /All three .*Azure Artifact Signing, SSL\.com eSigner, the certificate file/);
    const two = releasePlan({ ...ESIGNER_ROUTE, ...WIN_CERT }, 'win32');
    assert.equal(two.signing, 'esigner');
    assert.match(two.notes.join('\n'), /Both .*signing with SSL\.com eSigner/);
  });

  it('builds unsigned with updates off when no route is set, eSigner included', () => {
    assert.deepEqual(releasePlan({ WIN_PUBLISHER_NAME: 'Ordewell' }, 'win32'), {
      platform: 'win32', signing: null, notarization: null, publisherNames: [], azure: null, autoUpdate: false, notes: [],
    });
  });

  it('does not take Azure credentials alone, which a developer machine may hold for other reasons, as a route', () => {
    assert.equal(releasePlan({ AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's' }, 'win32').signing, null);
  });
});

describe('releasePlan on Linux', () => {
  it('is never signed, so neither the AppImage nor the deb updates itself', () => {
    const plan = releasePlan({ ...MAC_CERT, ...API_KEY, ...AZURE, ...WIN_CERT, ...ESIGNER_ROUTE }, 'linux');
    assert.equal(plan.signing, null);
    assert.equal(plan.autoUpdate, false);
  });
});

describe('builderEnv', () => {
  const everything = { PATH: 'p', ...MAC_CERT, CSC_NAME: 'n', ...API_KEY, ...APPLE_ID, APPLE_KEYCHAIN_PROFILE: 'kp', ...AZURE, ...WIN_CERT, ...ESIGNER };
  const signingKeys = (env) => Object.keys(env).filter((key) => /^(CSC_|WIN_CSC_|APPLE_|AZURE_|ES_)/.test(key)).sort();

  it('turns identity discovery off for an unsigned build and passes no signing secret on', () => {
    const env = builderEnv(everything, releasePlan({}, 'darwin'));
    assert.equal(env.PATH, 'p');
    assert.deepEqual(signingKeys(env), ['CSC_IDENTITY_AUTO_DISCOVERY']);
    assert.equal(env.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
  });

  it('passes only the macOS certificate and the chosen notarization credential, the key as a file path', () => {
    const env = builderEnv(everything, releasePlan({ ...MAC_CERT, ...API_KEY }, 'darwin'), { apiKeyPath: '/tmp/k/AuthKey_KEYID123.p8' });
    assert.deepEqual(signingKeys(env), ['APPLE_API_ISSUER', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'CSC_KEY_PASSWORD', 'CSC_LINK']);
    assert.equal(env.APPLE_API_KEY, '/tmp/k/AuthKey_KEYID123.p8');
    const viaId = builderEnv(everything, releasePlan({ ...MAC_CERT, ...APPLE_ID }, 'darwin'));
    assert.deepEqual(signingKeys(viaId), ['APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_ID', 'APPLE_TEAM_ID', 'CSC_KEY_PASSWORD', 'CSC_LINK']);
  });

  it('passes CSC_NAME alone for a keychain identity', () => {
    assert.deepEqual(signingKeys(builderEnv(everything, releasePlan({ CSC_NAME: 'n' }, 'darwin'))), ['CSC_NAME']);
  });

  it('never lets electron-builder fall back from WIN_CSC_LINK to the macOS CSC_LINK on Windows', () => {
    assert.deepEqual(signingKeys(builderEnv(everything, releasePlan(WIN_CERT, 'win32'))), ['WIN_CSC_KEY_PASSWORD', 'WIN_CSC_LINK']);
    assert.deepEqual(signingKeys(builderEnv(everything, releasePlan(AZURE, 'win32'))), ['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID']);
  });

  it('passes the eSigner secrets only to an eSigner build', () => {
    assert.deepEqual(signingKeys(builderEnv(everything, releasePlan(ESIGNER_ROUTE, 'win32'))), ['ES_CREDENTIAL_ID', 'ES_PASSWORD', 'ES_TOTP_SECRET', 'ES_USERNAME']);
    assert.deepEqual(signingKeys(builderEnv(everything, releasePlan({}, 'win32'))), ['CSC_IDENTITY_AUTO_DISCOVERY']);
  });
});

describe('withoutSigning', () => {
  it('drops every signing secret and keeps the rest, for the steps that build rather than sign', () => {
    const env = withoutSigning({ PATH: 'p', ...MAC_CERT, ...API_KEY, ...APPLE_ID, ...AZURE, ...WIN_CERT, ...ESIGNER, CSC_NAME: 'n' });
    assert.deepEqual(env, { PATH: 'p' });
  });
});

describe('signingArgs', () => {
  it('signs ad hoc on macOS without an identity, as before, so the fused binary still launches on arm64', () => {
    assert.deepEqual(signingArgs(releasePlan({}, 'darwin')), ['--config.mac.identity=-', '--config.mac.hardenedRuntime=false']);
  });

  it('adds nothing to an unsigned Windows or Linux build', () => {
    assert.deepEqual(signingArgs(releasePlan({}, 'win32')), []);
    assert.deepEqual(signingArgs(releasePlan({}, 'linux')), []);
  });

  it('forces signing with an identity, and turns notarization on only when it has credentials', () => {
    assert.deepEqual(signingArgs(releasePlan(MAC_CERT, 'darwin')), ['--config.forceCodeSigning=true']);
    assert.deepEqual(signingArgs(releasePlan({ ...MAC_CERT, ...APPLE_ID }, 'darwin')), ['--config.forceCodeSigning=true', '--config.mac.notarize=true']);
  });

  it('configures Azure Artifact Signing with its publisher name', () => {
    assert.deepEqual(signingArgs(releasePlan(AZURE, 'win32')), [
      '--config.forceCodeSigning=true',
      `--config.win.azureSignOptions.endpoint=${AZURE.AZURE_SIGNING_ENDPOINT}`,
      '--config.win.azureSignOptions.codeSigningAccountName=ordewell',
      '--config.win.azureSignOptions.certificateProfileName=public',
      '--config.win.azureSignOptions.publisherName=Ordewell',
    ]);
  });

  it('signs eSigner through the hook, and records the publisher electron-updater checks', () => {
    const args = signingArgs(releasePlan(ESIGNER_ROUTE, 'win32'));
    assert.equal(args[0], '--config.forceCodeSigning=true');
    const hook = args.find((arg) => arg.startsWith('--config.win.signtoolOptions.sign='));
    assert.ok(hook && existsSync(hook.slice(hook.indexOf('=') + 1)), `the hook is not a file: ${hook}`);
    assert.match(hook, /esigner-sign\.mjs$/);
    assert.ok(args.includes(`--config.win.signtoolOptions.publisherName=${ESIGNER_ROUTE.WIN_PUBLISHER_NAME}`));
    assert.ok(!args.some((arg) => Object.values(ESIGNER).some((value) => arg.includes(value))), 'no credential on the command line');
  });

  it('sets the signtool publisher name only when one is given', () => {
    assert.deepEqual(signingArgs(releasePlan(WIN_CERT, 'win32')), ['--config.forceCodeSigning=true']);
    assert.deepEqual(signingArgs(releasePlan({ ...WIN_CERT, WIN_PUBLISHER_NAME: 'Ordewell' }, 'win32')), [
      '--config.forceCodeSigning=true',
      '--config.win.signtoolOptions.publisherName=Ordewell',
    ]);
  });
});

describe('builderArgs', () => {
  it('targets the current OS and never publishes', () => {
    assert.deepEqual(builderArgs([], 'linux'), ['--linux', '--publish', 'never']);
    assert.deepEqual(builderArgs([], 'win32'), ['--win', '--publish', 'never']);
    assert.deepEqual(builderArgs([], 'darwin'), ['--mac', '--publish', 'never', '--config.mac.identity=-', '--config.mac.hardenedRuntime=false']);
  });

  it('applies the plan it is given', () => {
    assert.deepEqual(builderArgs([], 'darwin', releasePlan(MAC_CERT, 'darwin')), ['--mac', '--publish', 'never', '--config.forceCodeSigning=true']);
  });

  it('puts --dir before the rest and lets an explicit OS flag win', () => {
    assert.deepEqual(builderArgs(['--dir'], 'linux'), ['--linux', '--dir', '--publish', 'never']);
    assert.deepEqual(builderArgs(['--mac', '--x64'], 'linux'), ['--publish', 'never', '--mac', '--x64']);
  });

  it('refuses a platform the app is not packaged on', () => {
    assert.throws(() => builderArgs([], 'freebsd'), /not packaged on freebsd/);
  });
});

describe('appleApiKeyFile', () => {
  it('writes the key contents to AuthKey_<id>.p8, readable only by its owner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-key-'));
    const file = appleApiKeyFile(API_KEY.APPLE_API_KEY, 'KEYID123', dir);
    assert.equal(file, join(dir, 'AuthKey_KEYID123.p8'));
    assert.equal(readFileSync(file, 'utf8'), API_KEY.APPLE_API_KEY);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it('takes a value that is not a key as the path to one, and writes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ow-key-'));
    assert.equal(appleApiKeyFile('/keys/AuthKey_X.p8', 'X', dir), '/keys/AuthKey_X.p8');
    assert.equal(existsSync(join(dir, 'AuthKey_X.p8')), false);
  });
});

describe('signingManifest', () => {
  it('records what the build was, for the package check to hold the artifacts to', () => {
    assert.deepEqual(signingManifest(releasePlan({}, 'darwin')), { platform: 'darwin', signing: null, notarized: false, autoUpdate: false, publisherNames: [] });
    assert.deepEqual(signingManifest(releasePlan({ ...MAC_CERT, ...API_KEY }, 'darwin')), { platform: 'darwin', signing: 'certificate', notarized: true, autoUpdate: true, publisherNames: [] });
    assert.deepEqual(signingManifest(releasePlan(AZURE, 'win32')), { platform: 'win32', signing: 'azure', notarized: false, autoUpdate: true, publisherNames: ['Ordewell'] });
  });
});

describe('the eSigner signing hook', () => {
  const toolDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'codesigntool-'));
    mkdirSync(join(dir, 'jdk-11.0.2', 'bin'), { recursive: true });
    mkdirSync(join(dir, 'jar'));
    writeFileSync(join(dir, 'jar', 'code_sign_tool-1.3.2.jar'), '');
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'run.log'), 'log');
    return dir;
  };

  it('finds the java and jar CodeSignTool unpacks, and says how to fix a missing one', () => {
    const dir = toolDir();
    const { java, jar } = codeSignTool(dir);
    assert.equal(jar, join(dir, 'jar', 'code_sign_tool-1.3.2.jar'));
    assert.match(java, /jdk-11\.0\.2[\\/]bin[\\/]java/);
    assert.throws(() => codeSignTool(undefined), /CODE_SIGN_TOOL_PATH/);
    assert.throws(() => codeSignTool(mkdtempSync(join(tmpdir(), 'empty-'))), /code_sign_tool-\*\.jar/);
  });

  it('signs the file in place with every credential, and no prompt', () => {
    const args = signArgs('/t/jar/cst.jar', 'C:\\out\\Ordewell.exe', ESIGNER);
    assert.deepEqual(args, [
      '-jar', '/t/jar/cst.jar', 'sign',
      '-username=esuser', '-password=es-pass', '-credential_id=cred-id', '-totp_secret=totp-secret',
      '-input_file_path=C:\\out\\Ordewell.exe', '-override=true',
    ]);
  });

  it('cuts every credential out of what it shows', () => {
    assert.equal(redact('user esuser pass es-pass totp totp-secret id cred-id', ESIGNER), 'user <ES_USERNAME> pass <ES_PASSWORD> totp <ES_TOTP_SECRET> id <ES_CREDENTIAL_ID>');
  });

  it('counts an exit 0 that reports an error as a failure, as SSL.com\'s own action does', () => {
    assert.equal(failed({ status: 0, stdout: 'Code signed successfully: x.exe', stderr: '' }), false);
    assert.equal(failed({ status: 0, stdout: 'Error: invalid credentials', stderr: '' }), true);
    assert.equal(failed({ status: 0, stdout: '', stderr: 'java.lang.NullPointerException' }), true);
    assert.equal(failed({ status: 1, stdout: '', stderr: '' }), true);
    assert.equal(failed({ status: null, error: new Error('ETIMEDOUT') }), true);
  });

  it('runs CodeSignTool with no shell, prints its output without a credential, and removes its logs', async (t) => {
    const dir = toolDir();
    const calls = [];
    const logged = [];
    t.mock.method(console, 'log', (line) => logged.push(line));
    await sign({ path: 'app.exe' }, {
      env: { ...ESIGNER, CODE_SIGN_TOOL_PATH: dir },
      run: (file, args, options) => { calls.push({ file, args, options }); return { status: 0, stdout: 'signed for esuser with es-pass', stderr: '' }; },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.cwd, dir);
    assert.equal(calls[0].options.shell, undefined);
    assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.deepEqual(logged, ['signed for <ES_USERNAME> with <ES_PASSWORD>']);
    assert.equal(existsSync(join(dir, 'logs')), false);
  });

  it('signs once per file: the SHA-1 round electron-builder offers by default is skipped', async () => {
    const calls = [];
    const run = (file, args) => { calls.push(args); return { status: 0, stdout: '', stderr: '' }; };
    const env = { ...ESIGNER, CODE_SIGN_TOOL_PATH: toolDir() };
    await sign({ path: 'app.exe', hash: 'sha1' }, { env, run });
    assert.equal(calls.length, 0);
    await sign({ path: 'app.exe', hash: 'sha256' }, { env, run });
    assert.equal(calls.length, 1);
  });

  it('fails the build, naming no credential, when CodeSignTool does', async (t) => {
    const dir = toolDir();
    t.mock.method(console, 'log', () => {});
    await assert.rejects(
      sign({ path: 'app.exe' }, { env: { ...ESIGNER, CODE_SIGN_TOOL_PATH: dir }, run: () => ({ status: 0, stdout: 'Error: es-pass rejected', stderr: '' }) }),
      (error) => /could not sign app\.exe/.test(error.message) && !error.message.includes('es-pass'),
    );
  });
});

describe('the icon encoders', () => {
  const pixels = (size) => new Float32Array(size * size * 4).fill(255);
  const sizes = [...new Set([...ICNS_TYPES.map(([, s]) => s), ...ICO_SIZES])];
  const pngs = new Map(sizes.map((size) => [size, encodePng(pixels(size), size)]));

  it('writes a PNG whose header carries its size', () => {
    const png = pngs.get(32);
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal(png.readUInt32BE(16), 32);
    assert.equal(png.readUInt32BE(20), 32);
  });

  it('writes an ICNS whose declared length is the file and whose entries are the listed types', () => {
    const icns = encodeIcns(pngs);
    assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
    assert.equal(icns.readUInt32BE(4), icns.length);
    const types = [];
    for (let offset = 8; offset < icns.length; offset += icns.readUInt32BE(offset + 4)) types.push(icns.subarray(offset, offset + 4).toString('ascii'));
    assert.deepEqual(types, ICNS_TYPES.map(([type]) => type));
  });

  it('writes an ICO whose directory points at each PNG, 256 stored as 0', () => {
    const ico = encodeIco(pngs);
    assert.equal(ico.readUInt16LE(2), 1);
    assert.equal(ico.readUInt16LE(4), ICO_SIZES.length);
    ICO_SIZES.forEach((size, i) => {
      const entry = 6 + 16 * i;
      assert.equal(ico[entry], size === 256 ? 0 : size);
      const offset = ico.readUInt32LE(entry + 12);
      assert.equal(ico.subarray(offset, offset + 4).toString('latin1'), '\x89PNG');
      assert.equal(ico.readUInt32LE(entry + 8), pngs.get(size).length);
    });
  });
});

describe('the icon downscaler', () => {
  // 1024 is not a multiple of 24 or 48, the sizes the taskbar and Start search read.
  for (const size of [16, 24, 32, 48, 64]) {
    it(`keeps an opaque master opaque at ${size}px, with no NaN`, () => {
      const master = new Float32Array(1024 * 1024 * 4).fill(255);
      const out = downscale(master, size);
      assert.equal(out.length, size * size * 4);
      assert.ok(out.every((v) => v === 255), 'every channel is the average of 255s');
    });
  }

  it('averages each output pixel over the integer source range it covers', () => {
    // Left half of the master is 0, right half is 100: at 24px the split falls
    // exactly on the edge between output columns 11 and 12, so neither blends.
    const master = new Float32Array(1024 * 1024 * 4);
    for (let y = 0; y < 1024; y++) for (let x = 512; x < 1024; x++) master[(y * 1024 + x) * 4] = 100;
    const out = downscale(master, 24);
    assert.equal(out[(0 * 24 + 11) * 4], 0);
    assert.equal(out[(0 * 24 + 12) * 4], 100);
  });
});

describe('the committed icons', () => {
  const build = fileURLToPath(new URL('../packages/desktop/build/', import.meta.url));
  const rendered = renderIconFiles();

  /** A PNG's size and its filtered scanlines: independent of how zlib happened to compress them. */
  const decode = (png) => {
    const idat = [];
    for (let offset = 8; offset < png.length; offset += 12 + png.readUInt32BE(offset)) {
      if (png.subarray(offset + 4, offset + 8).toString('ascii') === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + png.readUInt32BE(offset)));
    }
    return { size: png.readUInt32BE(16), raw: inflateSync(Buffer.concat(idat)) };
  };
  const icoFrames = (ico) => {
    const frames = new Map();
    for (let i = 0; i < ico.readUInt16LE(4); i++) {
      const entry = 6 + 16 * i;
      const offset = ico.readUInt32LE(entry + 12);
      const png = ico.subarray(offset, offset + ico.readUInt32LE(entry + 8));
      frames.set(decode(png).size, png);
    }
    return frames;
  };
  const opaquePixels = ({ size, raw }) => {
    let count = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (raw[y * (1 + size * 4) + 1 + x * 4 + 3] === 255) count++;
    return count;
  };

  it('has an icon.ico whose every frame is what the generator draws now, opaque logo pixels included', () => {
    const frames = icoFrames(readFileSync(join(build, 'icon.ico')));
    assert.deepEqual([...frames.keys()], ICO_SIZES);
    const expected = icoFrames(rendered.get('icon.ico'));
    for (const [size, png] of frames) {
      const frame = decode(png);
      assert.ok(frame.raw.equals(decode(expected.get(size)).raw), `${size}px frame is stale: run node packages/desktop/scripts/app-icon.mjs`);
      assert.ok(opaquePixels(frame) > size * size * 0.4, `${size}px frame is mostly transparent`);
    }
  });

  it('has every build/icons PNG, and icon.png, as the generator draws it now', () => {
    for (const [name, data] of rendered) {
      if (name !== 'icon.png' && !name.startsWith('icons/')) continue;
      const committed = decode(readFileSync(join(build, name)));
      assert.ok(committed.raw.equals(decode(data).raw), `${name} is stale: run node packages/desktop/scripts/app-icon.mjs`);
      assert.ok(opaquePixels(committed) > committed.size * committed.size * 0.4, `${name} is mostly transparent`);
    }
  });
});

describe('WIN_PUBLISHER_NAME with several names', () => {
  it('splits on | and trims every entry, dropping empty ones', () => {
    assert.deepEqual(publisherNames('Ordewell'), ['Ordewell']);
    assert.deepEqual(publisherNames('Ada Lovelace|Acme, Inc.'), ['Ada Lovelace', 'Acme, Inc.']);
    assert.deepEqual(publisherNames('  Ada Lovelace | Acme, Inc. |'), ['Ada Lovelace', 'Acme, Inc.']);
    assert.deepEqual(publisherNames('||  | A ||B'), ['A', 'B']);
    assert.deepEqual(publisherNames('Ada;Lovelace, Jr'), ['Ada;Lovelace, Jr'], 'a comma or a semicolon belongs to a name');
    assert.deepEqual(publisherNames(undefined), []);
    assert.deepEqual(publisherNames(' | '), []);
  });

  it('plans the names as a list, only for a signed build', () => {
    assert.deepEqual(releasePlan({ ...AZURE, WIN_PUBLISHER_NAME: ' Ada Lovelace | Acme, Inc. |' }, 'win32').publisherNames, ['Ada Lovelace', 'Acme, Inc.']);
    assert.deepEqual(releasePlan({ ...WIN_CERT, WIN_PUBLISHER_NAME: 'Ordewell' }, 'win32').publisherNames, ['Ordewell']);
    assert.deepEqual(releasePlan(WIN_CERT, 'win32').publisherNames, []);
    // A name with nothing to sign never turns anything on.
    const unsigned = releasePlan({ WIN_PUBLISHER_NAME: 'A|B' }, 'win32');
    assert.deepEqual([unsigned.publisherNames, unsigned.signing, unsigned.autoUpdate], [[], null, false]);
    assert.equal(releasePlan({ WIN_PUBLISHER_NAME: 'A|B' }, 'linux').autoUpdate, false);
  });

  it('refuses a variable that holds no name, on every route', () => {
    for (const env of [{ ...AZURE, WIN_PUBLISHER_NAME: ' | ' }, { ...ESIGNER, WIN_PUBLISHER_NAME: '|' }, { ...WIN_CERT, WIN_PUBLISHER_NAME: ' ' }]) {
      assert.throws(() => releasePlan(env, 'win32'), /WIN_PUBLISHER_NAME holds no name/);
    }
    assert.throws(() => releasePlan({ ...ESIGNER, WIN_PUBLISHER_NAME: ' | ' }, 'win32'), /holds no name/);
  });

  it('records the names in the signing manifest', () => {
    const manifest = signingManifest(releasePlan({ ...ESIGNER, WIN_PUBLISHER_NAME: 'A | B' }, 'win32'));
    assert.deepEqual(manifest.publisherNames, ['A', 'B']);
    assert.deepEqual(signingManifest(releasePlan({}, 'darwin')).publisherNames, []);
  });

  it('repeats the flag for several names, and sends Azure\'s list through the publish config', () => {
    const several = { WIN_PUBLISHER_NAME: ' Ada Lovelace | Acme, Inc. |' };
    assert.deepEqual(signingArgs(releasePlan({ ...WIN_CERT, ...several }, 'win32')), [
      '--config.forceCodeSigning=true',
      '--config.win.signtoolOptions.publisherName=Ada Lovelace',
      '--config.win.signtoolOptions.publisherName=Acme, Inc.',
    ]);
    const azure = signingArgs(releasePlan({ ...AZURE, ...several }, 'win32'));
    assert.ok(azure.includes('--config.win.azureSignOptions.publisherName=Ada Lovelace'));
    assert.deepEqual(azure.filter((arg) => arg.startsWith('--config.publish.')), [
      '--config.publish.publisherName=Ada Lovelace',
      '--config.publish.publisherName=Acme, Inc.',
    ]);
    assert.ok(!signingArgs(releasePlan(AZURE, 'win32')).some((arg) => arg.startsWith('--config.publish.')), 'one name leaves the publish config alone');
  });
});

// builder-util's log writes to process.stdout, where node:test reads this
// file's messages, and a stray line there crashes the run (test-stdout.test.mjs).
// Swapped by hand, not with t.mock.property, which Node 22 lacks before 22.20
// while the repository supports Node from 20.3.
function silenceBuilderLog(t, require) {
  const { log } = createRequire(require.resolve('app-builder-lib/package.json'))('builder-util');
  const { stream } = log;
  log.stream = { write: () => true };
  t.after(() => { log.stream = stream; });
}

// The flags above only matter if electron-builder reads them as intended, so
// they go through its own CLI parsing, config merge and schema validation, and
// out comes the list its updater config would carry (PublishManager takes
// publish.publisherName first, else the signing manager's computed name).
describe('the publisher names electron-builder derives from the flags', () => {
  const require = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
  const desktop = fileURLToPath(new URL('../packages/desktop/', import.meta.url));
  const asList = (value) => (value == null ? null : [value].flat());

  async function derived(t, env) {
    silenceBuilderLog(t, require);
    const { configureBuildCommand, createYargs, normalizeOptions } = require('electron-builder/out/builder.js');
    const { getConfig, validateConfiguration } = require('app-builder-lib/out/util/config/config.js');
    const argv = configureBuildCommand(createYargs()).parse(builderArgs(['--win', '--dir'], 'win32', releasePlan(env, 'win32')));
    const config = await getConfig(desktop, null, normalizeOptions(argv).config);
    await validateConfiguration(config, { isEnabled: false, add() {} });
    const { azureSignOptions, signtoolOptions } = config.win ?? {};
    return asList(config.publish.publisherName) ?? asList((azureSignOptions ?? signtoolOptions)?.publisherName);
  }

  for (const [route, env] of [['Azure', AZURE], ['eSigner', ESIGNER], ['a certificate file', WIN_CERT]]) {
    it(`reads one name on ${route} as it always has`, async (t) => {
      assert.deepEqual(await derived(t, { ...env, WIN_PUBLISHER_NAME: 'Ordewell' }), ['Ordewell']);
    });

    it(`reads a list of names on ${route}`, async (t) => {
      assert.deepEqual(await derived(t, { ...env, WIN_PUBLISHER_NAME: ' Ada Lovelace | Acme, Inc. |' }), ['Ada Lovelace', 'Acme, Inc.']);
    });
  }

  it('derives no name from a certificate file without the variable', async (t) => {
    assert.equal(await derived(t, WIN_CERT), null);
  });
});

// The deb's New Window Action names its executable outright, since
// electron-builder fills in only the main entry's Exec: the path it names has
// to be the one electron-builder installs the deb's executable at.
describe('the deb launcher entry', () => {
  const require = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
  const desktop = fileURLToPath(new URL('../packages/desktop/', import.meta.url));

  it('opens New Window with the executable the deb installs', async (t) => {
    silenceBuilderLog(t, require);
    const { getConfig, validateConfiguration } = require('app-builder-lib/out/util/config/config.js');
    const { installPrefix } = require('app-builder-lib/out/targets/LinuxTargetHelper.js');
    const config = await getConfig(desktop, null, null);
    await validateConfiguration(config, { isEnabled: false, add() {} });
    const { entry, desktopActions } = config.linux.desktop;
    assert.equal(entry.Actions, 'new-window;');
    assert.deepEqual(desktopActions['new-window'], {
      Name: 'New Window',
      Exec: `${installPrefix}/${config.productName}/${config.linux.executableName} --new-window`,
    });
  });
});

// A dist/ from an older checkout under a current app is what made the
// Explorer refuse a workspace folder: the daemon was web's old dist.
describe('the workspaces desktop:dev and desktop:package rebuild', () => {
  const manifest = (dir) => JSON.parse(readFileSync(new URL(`../${dir}/package.json`, import.meta.url), 'utf8'));
  const desktopScript = (name) => readFileSync(new URL(`../packages/desktop/scripts/${name}`, import.meta.url), 'utf8');

  it('are every @ordewell package the desktop app depends on', () => {
    const { dependencies, devDependencies } = manifest('packages/desktop');
    const ordewell = Object.keys({ ...dependencies, ...devDependencies }).filter((name) => name.startsWith('@ordewell/'));
    assert.deepEqual(DESKTOP_WORKSPACES.map((name) => `@ordewell/${name}`).sort(), ordewell.sort());
    for (const name of DESKTOP_WORKSPACES) assert.equal(manifest(`packages/${name}`).name, `@ordewell/${name}`);
  });

  it('build in the order of the root build', () => {
    const root = manifest('.').scripts.build.split(' && ');
    const positions = DESKTOP_WORKSPACES.map((name) => root.indexOf(`npm run build -w packages/${name}`));
    assert.ok(positions.every((at) => at >= 0), `${root.join('\n')} builds each of ${DESKTOP_WORKSPACES}`);
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  });

  // By path, npm would look for packages/desktop/packages/core when run as desktop's script.
  it('name each workspace so npm finds it from any directory', () => {
    for (const name of DESKTOP_WORKSPACES) assert.deepEqual(buildArgs(name), ['run', 'build', '-w', `@ordewell/${name}`]);
  });

  it('builds each in turn, with the environment given', () => {
    const calls = [];
    const env = { CSC_LINK: undefined };
    assert.equal(buildWorkspaces((args, given) => { calls.push([args, given]); return 0; }, env), null);
    assert.deepEqual(calls, DESKTOP_WORKSPACES.map((name) => [buildArgs(name), env]));
  });

  it('stops at the first build that fails and names it', () => {
    const calls = [];
    const failed = buildWorkspaces((args) => { calls.push(args.at(-1)); return args.at(-1) === '@ordewell/ui' ? 2 : 0; });
    assert.deepEqual(calls, ['@ordewell/core', '@ordewell/ui']);
    assert.match(failed, /^Building @ordewell\/ui failed \(`npm run build -w @ordewell\/ui` exited with 2\)/);
  });

  for (const script of ['dev.mjs', 'package.mjs']) {
    it(`run in ${script} before main, the preload or the renderer is built`, () => {
      const source = desktopScript(script);
      const builds = source.indexOf('buildWorkspaces(');
      assert.ok(builds > 0, `${script} calls buildWorkspaces`);
      assert.ok(builds < source.indexOf('tsup/dist/cli-default.js'), `${script} builds the workspaces before tsup`);
      assert.doesNotMatch(source, /existsSync\([^)]*dist/, `${script} does not settle for a dist/ that exists`);
    });
  }

  // A checkout that added lucide-react to ui failed ui's build with "Cannot find
  // module", reported as a build to fix, when `npm install` was the answer.
  describe('refuse an install that package-lock.json has moved past', () => {
    const write = (file, value) => {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify(value));
    };
    const fixture = (installed) => {
      const root = mkdtempSync(join(tmpdir(), 'ordewell-drift-'));
      const workspaces = [...DESKTOP_WORKSPACES, 'desktop'].map((name) => `packages/${name}`);
      write(join(root, 'package.json'), { devDependencies: { tsup: '^8.0.0' } });
      for (const dir of workspaces) write(join(root, dir, 'package.json'), {});
      write(join(root, 'packages/ui/package.json'), { dependencies: { icons: '^1.0.0', '@ordewell/core': '*', 'native-x64': '*' } });
      write(join(root, 'packages/web/package.json'), { dependencies: { hono: '^4.0.0' } });
      write(join(root, 'package-lock.json'), {
        packages: {
          'node_modules/tsup': { version: '8.5.1' },
          'node_modules/icons': { version: '1.69.0' },
          'node_modules/@ordewell/core': { resolved: 'packages/core', link: true },
          'node_modules/native-x64': { version: '1.0.0', optional: true },
          'node_modules/hono': { version: '4.0.0' },
          'packages/web/node_modules/hono': { version: '4.2.0' },
        },
      });
      for (const [key, version] of Object.entries(installed)) write(join(root, ...key.split('/'), 'package.json'), { version });
      return root;
    };
    const current = { 'node_modules/tsup': '8.5.1', 'node_modules/icons': '1.69.0', 'packages/web/node_modules/hono': '4.2.0' };

    it('passes an install that matches, skipping workspace links and optional packages', () => {
      assert.deepEqual(installDrift(fixture(current)), []);
    });

    it('names a dependency that is missing, or installed at another version', () => {
      const root = fixture({ ...current, 'node_modules/icons': undefined, 'packages/web/node_modules/hono': '4.1.0' });
      assert.deepEqual(installDrift(root).sort(), ['hono (wants 4.2.0, has 4.1.0)', 'icons (wants 1.69.0, has none)']);
    });

    it('stops before any build and says to run npm install', () => {
      const calls = [];
      const failed = buildWorkspaces((args) => { calls.push(args); return 0; }, {}, fixture({ 'node_modules/tsup': '8.5.1' }));
      assert.deepEqual(calls, []);
      assert.match(failed, /icons \(wants 1\.69\.0, has none\).*Run `npm install` from the repository root/);
    });

    it('says the same when nothing is installed at all', () => {
      const root = mkdtempSync(join(tmpdir(), 'ordewell-drift-'));
      assert.match(buildWorkspaces(() => 0, {}, root), /node_modules \(none installed\).*npm install/);
    });
  });

  it('see no signing secret when packaging', () => {
    assert.match(desktopScript('package.mjs'), /buildWorkspaces\(undefined, Object\.fromEntries\(SIGNING_VARIABLES\.map\(\(name\) => \[name, undefined\]\)\)\)/);
  });
});

// The Intel runner's dmgbuild built the image and then could not eject it
// (runs 52654188974 and 52802399217): the app was packed, and the job was lost.
describe('a disk image macOS would not eject', () => {
  const hook = fileURLToPath(new URL('../packages/desktop/scripts/dmg-retry.cjs', import.meta.url));
  const { retryingEjectBusy } = createRequire(import.meta.url)(hook);
  const busy = 'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: couldn\'t eject "disk4" - Resource busy';

  /** An exec that fails with each of `failures` in turn, then succeeds, and what was done about it. */
  const attempt = async (failures, file = '/cache/dmgbuild') => {
    const done = { runs: 0, pauses: [], log: [] };
    const exec = retryingEjectBusy(async () => {
      const failure = failures[done.runs++];
      if (failure) throw new Error(failure);
      return 'built';
    }, { sleep: async (ms) => done.pauses.push(ms), log: (line) => done.log.push(line) });
    done.result = await exec(file, ['-s', 'settings.json']).catch((error) => error.message);
    return done;
  };

  it('is built again after a pause, and the log says why', async () => {
    const { result, runs, pauses, log } = await attempt([`Exit code: 1. Traceback\n${busy}\n`]);
    assert.deepEqual([result, runs, pauses], ['built', 2, [15_000]]);
    assert.equal(log.length, 1);
    assert.match(log[0], /could not eject its disk image, "Resource busy" \(try 1 of 3\); building the image again in 15s/);
  });

  it('fails with its own error after three tries', async () => {
    const { result, runs, pauses } = await attempt([busy, busy, busy, busy]);
    assert.deepEqual([result, runs, pauses], [busy, 3, [15_000, 30_000]]);
  });

  it('leaves every other failure, and every other command, to fail at once', async () => {
    for (const [failure, file] of [
      ['dmgbuild.core.DMGError: Unable to create disk image: hdiutil: create failed - Resource busy'],
      ['dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: detach failed - No such file or directory'],
      ['dmgbuild.core.DMGError: Unable to convert: hdiutil: convert failed - Resource temporarily unavailable'],
      [busy, '/usr/bin/codesign'],
    ]) {
      const { result, runs, log } = await attempt([failure], file);
      assert.deepEqual([result, runs, log], [failure, 1, []], failure);
    }
  });

  it('does not let a later, different failure pass as the busy one', async () => {
    const { result, runs } = await attempt([busy, 'No space left on device', busy]);
    assert.deepEqual([result, runs], ['No space left on device', 2]);
  });

  // Through the installed dmg-builder: an electron-builder that runs dmgbuild
  // some other way would otherwise drop the retry without a word.
  it('is what electron-builder gets when package.mjs preloads it', { skip: process.platform === 'win32' ? 'the stand-in dmgbuild is a shell script' : false }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'ordewell-dmg-'));
    const dmgbuild = join(dir, 'dmgbuild');
    const runs = join(dir, 'runs');
    writeFileSync(dmgbuild, `#!/bin/sh\necho run >> '${runs}'\n[ "$(wc -l < '${runs}')" -gt 1 ] && exit 0\ncat >&2 <<'END'\n${busy}\nEND\nexit 1\n`, { mode: 0o755 });
    const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder/package.json'));
    const runner = join(dir, 'runner.cjs');
    writeFileSync(runner, `
      const real = setTimeout;
      globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 15000 ? 0 : ms, ...rest);
      const dir = ${JSON.stringify(dir)};
      require(${JSON.stringify(builder.resolve('dmg-builder'))}).customizeDmg({
        appPath: dir, artifactPath: dir + '/out.dmg', volumeName: 'Ordewell', specification: {}, licenseData: null,
        packager: { getResource: async () => null, getTempFile: async (suffix) => dir + '/settings' + suffix, info: { getWorkspaceRoot: async () => dir }, packagerOptions: {} },
      }).then((built) => console.log('built ' + built));
    `);
    const result = spawnSync(process.execPath, ['--require', hook, runner], { encoding: 'utf8', env: { ...process.env, CUSTOM_DMGBUILD_PATH: dmgbuild } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /built true/);
    assert.match(result.stderr, /building the image again/);
    assert.equal(readFileSync(runs, 'utf8'), 'run\nrun\n');
    assert.match(readFileSync(new URL('../packages/desktop/scripts/package.mjs', import.meta.url), 'utf8'), /\['--require', DMG_RETRY, builderCli, \.\.\.args\]/);
  });
});
