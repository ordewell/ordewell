import { defineConfig } from 'vitest/config';
import { sharedTest } from '../../vitest.shared';

// Floors for the modules the seam refactors introduced, each at its measured
// value rounded down. The rest of the codebase stays report-only (see ci.yml).
const floor = (lines: number, branches: number, functions: number, statements = lines) => ({
  lines,
  branches,
  functions,
  statements,
  perFile: true,
});

// A shard runs part of the suite, so a floor read off its coverage would be a
// false one. Its blob carries its coverage to `test:coverage:merge`, which
// judges these floors over every shard's at once (ci.yml's coverage-merge).
const shard = process.argv.some((arg) => arg === '--shard' || arg.startsWith('--shard='));

export default defineConfig({
  test: {
    ...sharedTest,
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'lcov'],
      reportsDirectory: 'coverage',
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/__tests__/**', '**/fixtures/**', '**/*.d.ts', 'dist/**'],
      thresholds: shard ? undefined : {
        'src/conversation/labels.ts': floor(100, 100, 100),
        'src/daemonRoutes.ts': floor(100, 100, 100),
        'src/plugins/builtin/cline.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/copilot-cli.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/copilotModels.ts': floor(100, 100, 100),
        'src/plugins/builtin/gemini-cli.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/pi.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/piModels.ts': floor(100, 76, 100),
        'src/plugins/builtin/cursor-agent.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/goose.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/antigravity-cli.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/deepseek-harness.manifest.ts': floor(100, 100, 100),
        'src/plugins/builtin/qwen.manifest.ts': floor(100, 100, 100),
        'src/services/LandingLedger.ts': floor(100, 94, 100),
        'src/services/PlanEditError.ts': floor(100, 100, 100),
        'src/services/PlanEditor.ts': floor(100, 92, 100),
        'src/services/PlannerChangeApplier.ts': floor(100, 100, 100),
        'src/services/inMemoryPlannerChoice.ts': floor(100, 100, 100),
        'src/services/StartLedger.ts': floor(100, 100, 100),
        'src/services/TaskAssignment.ts': floor(100, 97, 100),
        'src/services/TurnGate.ts': floor(100, 98, 100),
        'src/services/signInWait.ts': floor(100, 97, 100),
        'src/services/attemptKind.ts': floor(100, 100, 100),
        'src/services/harness/AcpAdapter.ts': floor(100, 87, 100),
        'src/services/harness/acpKeyRoute.ts': floor(100, 92, 100),
        'src/services/harness/acpModels.ts': floor(96, 82, 100),
        'src/services/harness/acpEvents.ts': floor(100, 100, 100),
        'src/services/harness/acpOptions.ts': floor(100, 100, 100),
        'src/services/harness/acpOrdewell.ts': floor(100, 100, 100),
        'src/services/harness/acpPrivateDir.ts': floor(97, 87, 100),
        'src/services/harness/acpProfiles.ts': floor(100, 100, 100),
        'src/services/harness/acpRoles.ts': floor(100, 100, 100),
        'src/services/harness/acpSchema.ts': floor(100, 100, 100),
        'src/services/harness/claudeOrdewell.ts': floor(100, 83, 100),
        'src/services/harness/clineProfile.ts': floor(100, 100, 100),
        'src/services/harness/codexOrdewell.ts': floor(100, 94, 100),
        'src/services/harness/connectors.ts': floor(100, 87, 100),
        'src/services/harness/copilotProfile.ts': floor(100, 100, 100),
        'src/services/harness/cursorRequests.ts': floor(100, 100, 100),
        'src/services/harness/geminiProfile.ts': floor(100, 100, 100),
        'src/services/harness/cursorProfile.ts': floor(100, 100, 100),
        'src/services/harness/gooseProfile.ts': floor(100, 100, 100),
        'src/services/harness/antigravityProfile.ts': floor(100, 100, 100),
        'src/services/harness/deepseekHarnessProfile.ts': floor(100, 100, 100),
        'src/services/harness/jsonRpc.ts': floor(100, 94, 95),
        'src/services/harness/openCodeTransport.ts': floor(100, 97, 94),
        'src/services/harness/PiAdapter.ts': floor(100, 89, 93),
        'src/services/harness/piExtension.ts': floor(100, 100, 100),
        'src/services/harness/piOrdewell.ts': floor(100, 100, 100),
        'src/services/harness/piRepoConfig.ts': floor(100, 100, 100),
        'src/services/harness/ordewellBinding.ts': floor(80, 78, 100),
        'src/services/harness/qwenProfile.ts': floor(100, 100, 100),
        'src/services/runState.ts': floor(100, 100, 100),
        'src/taskRow/actions.ts': floor(100, 100, 100),
        'src/taskRow/index.ts': floor(100, 100, 100),
        'src/taskRow/logHeader.ts': floor(100, 100, 100),
        'src/taskRow/status.ts': floor(100, 100, 100),
        'src/taskRow/texts.ts': floor(100, 100, 100),
        'src/taskRow/view.ts': floor(100, 100, 100),
        'src/utils/globalEnvFile.ts': floor(100, 100, 100),
        'src/utils/privateTempDir.ts': floor(98, 81, 100),
      },
    },
  },
});
