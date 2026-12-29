import { defineConfig } from '@playwright/test';

/**
 * The offline acceptance test drives one app, one daemon and one repository
 * through a run that builds on each step, so it is one test, in one worker.
 * Joining a held session is a second app with its own repository and two
 * daemons, so it is its own spec in the same project, run after it, as is
 * switching project from a window, which opens several repositories, and the
 * terminal's copy and paste, which drives the system clipboard, its tabs'
 * shells following the panel's size, the disabled Option+Arrow chord, and the
 * status row at each width and zoom, Settings' runner accounts against the real daemon, and Settings opening and switching a runner on a host with a slow agent, a file opened in the program Settings chose, and a pinned session leading the Sessions list across a reload, and a provider's model list that fails and then fills in on its own, and the whole name of every button on a Needs you card, and the plan graph keeping still until a calm moment, and one file in both halves of the split. The first-run specs (firstRun.*.spec.ts)
 * each launch their own app on their own sandbox.
 * The visual tour walks the same run for screenshots and layout checks: its own
 * project, so neither script runs the other's spec.
 */
export default defineConfig({
  testDir: 'e2e',
  // The whole run's temp folder, removed as it ends, whatever its specs left there.
  globalSetup: '../../scripts/test-temp.mjs',
  outputDir: 'test-results',
  fullyParallel: false,
  workers: 1,
  // A retry in CI shows a flake as a flake in the report, rather than as a red build.
  retries: process.env.CI ? 1 : 0,
  timeout: 5 * 60_000,
  expect: { timeout: 30_000 },
  projects: [
    { name: 'acceptance', testMatch: ['acceptance.spec.ts', 'joined.spec.ts', 'switch.spec.ts', 'clipboard.spec.ts', 'terminalSize.spec.ts', 'wordChord.spec.ts', 'startup.spec.ts', 'slowStart.spec.ts', 'loading.spec.ts', 'updateNotice.spec.ts', 'statusRow.spec.ts', 'accounts.spec.ts', 'settings.spec.ts', 'openFilesWith.spec.ts', 'sessionPins.spec.ts', 'modelListing.spec.ts', 'needsYouButtons.spec.ts', 'planGraph.spec.ts', 'splitFile.spec.ts', 'firstRun.*.spec.ts', 'preview.*.spec.ts'] },
    // Every state in two themes and three sizes is one long walk; a retry would repeat it all.
    { name: 'tour', testMatch: 'tour.spec.ts', retries: 0, timeout: 30 * 60_000 },
  ],
  reporter: process.env.CI ? [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]] : 'list',
});
