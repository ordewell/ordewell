// Mirrors packages/cli-alias/bin/node-guard.js, which guards the `ordewell`
// alias. Imported first by main.ts so an old Node gets one clear message
// instead of whatever error the next import throws.
const MIN_MAJOR = 20;
const MIN_MINOR = 3;

export function unsupportedNodeMessage(version: string, platform: string = process.platform): string | null {
  const [major, minor] = version.split('.').map((n) => parseInt(n, 10));
  if (Number.isNaN(major)) return null;
  if (major > MIN_MAJOR || (major === MIN_MAJOR && (minor || 0) >= MIN_MINOR)) return null;
  if (platform === 'win32') {
    return (
      `Ordewell needs Node 20.3 or newer; you have ${version}. ` +
      'Update Node (winget install OpenJS.NodeJS.LTS, or https://nodejs.org), or get the desktop app from https://ordewell.ai/download'
    );
  }
  return (
    `Ordewell needs Node 20.3 or newer; you have ${version}. ` +
    'Update Node, or use the standalone installer: curl -fsSL https://ordewell.ai/install.sh | sh, ' +
    'or the desktop app from https://ordewell.ai/download'
  );
}

export function enforceNodeVersion(version: string): void {
  const message = unsupportedNodeMessage(version);
  if (message === null) return;
  console.error(message);
  process.exit(1);
}

enforceNodeVersion(process.versions.node);
