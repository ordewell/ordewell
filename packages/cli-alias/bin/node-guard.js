// Runs before @ordewell/cli is required, and must parse on any Node: ES5 only
// (no optional chaining, no const/arrow needed). The same check lives in
// packages/cli/src/nodeGuard.ts for the `@ordewell/cli` bin.
'use strict';

var MIN_MAJOR = 20;
var MIN_MINOR = 3;

function unsupportedNodeMessage(version, platform) {
  var parts = String(version).split('.');
  var major = parseInt(parts[0], 10);
  var minor = parseInt(parts[1], 10) || 0;
  if (isNaN(major)) return null;
  if (major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR)) return null;
  if ((platform || process.platform) === 'win32') {
    return (
      'Ordewell needs Node 20.3 or newer; you have ' + version + '. ' +
      'Update Node (winget install OpenJS.NodeJS.LTS, or https://nodejs.org), or get the desktop app from https://ordewell.ai/download'
    );
  }
  return (
    'Ordewell needs Node 20.3 or newer; you have ' + version + '. ' +
    'Update Node, or use the standalone installer: curl -fsSL https://ordewell.ai/install.sh | sh, ' +
    'or the desktop app from https://ordewell.ai/download'
  );
}

function enforceNodeVersion(version) {
  var message = unsupportedNodeMessage(version);
  if (message === null) return;
  console.error(message);
  process.exit(1);
}

module.exports = { unsupportedNodeMessage: unsupportedNodeMessage, enforceNodeVersion: enforceNodeVersion };
