import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import type { HandoffArtifact, HandoffDigest, HandoffEvidence } from '../models/Handoff';
import { augmentedPath } from '../utils/shellPath';
import { cleanEnv, defaultExecFile, isAncestor, type GitInvoker } from './gitExec';

const INVOKER: GitInvoker = { exec: defaultExecFile, resolvePath: () => augmentedPath() };

/**
 * The commits among `artifacts` that are work beside what the checkout at
 * `workspace` holds: one that is not there names nothing, and one its branch
 * already has was not done for this task (ADR-0055 D6).
 */
export async function commitsBeside(artifacts: readonly HandoffArtifact[], workspace: string): Promise<HandoffArtifact[]> {
  const { artifacts: read = [] } = resolveHandoffReferences({ summary: '', findings: [], findingCount: 0, artifacts: [...artifacts] }, workspace);
  const beside: HandoffArtifact[] = [];
  for (const ref of read) {
    if (ref.kind !== 'commit' || ref.resolved !== true) continue;
    if (await isAncestor(INVOKER, path.resolve(workspace, ref.repo ?? '.'), ref.sha, 'HEAD') === 'no') beside.push(ref);
  }
  return beside;
}

/** Resolve claims at the read, never on acceptance or in the saved handoff (ADR-0047). */
export function resolveHandoffReferences<H extends HandoffDigest>(handoff: H, workspace: string): H {
  const checked = new Map<string, HandoffEvidence>();
  const contained = (candidate: string): string | undefined => {
    try {
      const root = fs.realpathSync(workspace);
      const resolved = fs.realpathSync(path.resolve(root, candidate));
      const relative = path.relative(root, resolved);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? resolved : undefined;
    } catch {
      return undefined;
    }
  };
  const resolve = (ref: HandoffEvidence): HandoffEvidence => {
    if (ref.kind !== 'file' && ref.kind !== 'commit') return ref;
    const key = JSON.stringify(ref);
    const known = checked.get(key);
    if (known) return known;
    let resolved = false;
    if (ref.kind === 'file') {
      const file = contained(ref.path);
      if (file) {
        try { resolved = fs.statSync(file).isFile(); } catch { /* The tree may go between resolving and checking. */ }
      }
    } else if (/^[0-9a-fA-F]{4,64}$/.test(ref.sha)) {
      const repo = contained(ref.repo ?? '.');
      // A group root is not a repository; do not let git discover an ancestor outside it.
      if (repo && fs.existsSync(path.join(repo, '.git'))) {
        const result = spawnSync('git', ['--no-optional-locks', '--no-replace-objects', 'cat-file', '-t', ref.sha], {
          cwd: repo, encoding: 'utf8', timeout: 1000,
          env: { ...cleanEnv(), GIT_NO_LAZY_FETCH: '1' }, windowsHide: true,
        });
        resolved = result.status === 0 && result.stdout.trim() === 'commit';
      }
    }
    const result = { ...ref, resolved };
    checked.set(key, result);
    return result;
  };
  return {
    ...handoff,
    findings: handoff.findings.map((f) => ({ ...f, ...(f.evidence ? { evidence: f.evidence.map(resolve) } : {}) })),
    // A saved patch is Ordewell's own record, not a claim about a tree (ADR-0050).
    ...(handoff.artifacts ? { artifacts: handoff.artifacts.map((a): HandoffArtifact => (a.kind === 'patch' ? a : resolve(a))) } : {}),
  };
}
