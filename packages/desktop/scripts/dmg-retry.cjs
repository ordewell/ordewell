// Preloaded into electron-builder (package.mjs, `node --require`): builds a disk
// image again when macOS would not eject the one it was built on.
//
// dmgbuild makes the image on a mounted volume and ejects it, and on GitHub's
// Intel runners something can hold that volume longer than dmgbuild's own five
// detach attempts. electron-builder 26 has no setting for them and no hook
// around the image, and running it again would pack and sign the app again. So
// the one command that failed is run again, where electron-builder runs it:
// builder-util's `exec`, which dmg-builder looks up at each call. Every other
// command, and every other failure, goes through untouched.
'use strict';

const { createRequire } = require('node:module');
const { basename } = require('node:path');

/** The one fault retried: the line dmgbuild raises, as macOS words it. */
const EJECT_BUSY = /DMGError: Unable to detach device cleanly: hdiutil: couldn't eject [^\n]*Resource busy/;

/** Times the image is built before the failure stands. */
const TRIES = 3;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `exec`, building the image again when dmgbuild could only not eject it. */
function retryingEjectBusy(exec, { sleep = pause, delay = (attempt) => attempt * 15_000, log = console.warn } = {}) {
  return async function (file, ...rest) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await exec.call(this, file, ...rest);
      } catch (error) {
        if (basename(file) !== 'dmgbuild' || attempt === TRIES || !EJECT_BUSY.test(String(error?.message))) throw error;
        const wait = delay(attempt);
        log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}dmgbuild could not eject its disk image, "Resource busy" (try ${attempt} of ${TRIES}); building the image again in ${Math.round(wait / 1000)}s.`);
        await sleep(wait);
      }
    }
  };
}

/** The builder-util that electron-builder's dmg-builder loads, with its `exec` wrapped. */
function install() {
  const builder = createRequire(require.resolve('electron-builder/package.json'));
  const builderUtil = createRequire(builder.resolve('dmg-builder'))('builder-util');
  builderUtil.exec = retryingEjectBusy(builderUtil.exec);
}

module.exports = { retryingEjectBusy };
install();
