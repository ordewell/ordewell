// Reruns the failed jobs of a run that failed only because GitHub had no runner
// for them (.github/workflows/rerun-unstarted.yml). It follows one run through
// its attempts: judge, wait, rerun, wait for the end, judge again.
//
//   RUN_ID=<id> node scripts/rerun-unstarted.mjs
//
// Reads GITHUB_REPOSITORY and GH_TOKEN. A run may be a stranger's pull request,
// so its names are data: they reach gh as arguments, never a shell, and the log
// only through `plain`. Whatever cannot be read, or is not clearly a job that
// never started, is left alone.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** What GitHub writes on a job it found no runner for. */
export const NO_RUNNER = 'The job was not acquired by Runner of type hosted even after multiple attempts';

/** Minutes to wait before each rerun. Its length is the most reruns a run gets. */
export const WAITS = [5, 10, 20, 40, 60];

/** The workflows this may rerun, by file: a run's display name is whatever its commit says. */
export const WORKFLOWS = ['ci.yml', 'cli-build.yml', 'desktop-build.yml', 'release.yml', 'app-store-update.yml'].map((file) => `.github/workflows/${file}`);

/** ci.yml's gate, which fails because another job did. */
const GATE = 'Required checks';

/** A job's name in a called workflow is `caller / job`, and a matrix leg's ends in `(…)`. */
const lastName = (job) => String(job.name).split(' / ').at(-1);
const jobKey = (job) => lastName(job).replace(/ \(.*$/s, '').replaceAll(' ', '-');

/** `notes` are the failure annotations on a job. It never started: no runner, no step, and GitHub says why. */
export function neverStarted(job, notes) {
  return job.conclusion === 'cancelled' && !job.runner_id && Array.isArray(job.steps) && job.steps.length === 0
    && notes.some((note) => note.includes(NO_RUNNER));
}

/**
 * The gate failed for nothing but jobs that never started: each reason it gives
 * is `<job>: abandoned` or `<job>: cancelled` for one of `unstarted`.
 */
function gateEchoes(job, notes, unstarted) {
  if (lastName(job) !== GATE || job.conclusion !== 'failure') return false;
  const reasons = notes.filter((note) => !/^Process completed with exit code \d+\.$/.test(note));
  const keys = new Set(unstarted.map(jobKey));
  return reasons.length > 0 && reasons.every((reason) => {
    const [, key] = /^([\w-]+): (?:abandoned|cancelled)$/.exec(reason) ?? [];
    return keys.has(key);
  });
}

/**
 * Whether to rerun `run`, given its latest attempt's `jobs` and each one's
 * failure annotations (`notesOf`). `rerun` is true only when every job that did
 * not pass never started, bar the gate that says so.
 */
export function judge(run, jobs, notesOf) {
  const no = (why) => ({ rerun: false, why });
  if (!WORKFLOWS.includes(run.path)) return no('not a workflow this may rerun');
  if (run.event === 'merge_group') return no('the merge queue has already dropped it');
  if (run.status !== 'completed') return no('it is running');
  if (!['failure', 'cancelled'].includes(run.conclusion)) return no(`it ended as ${run.conclusion}`);
  const bad = jobs.filter((job) => !['success', 'skipped'].includes(job.conclusion));
  const unstarted = bad.filter((job) => neverStarted(job, notesOf(job)));
  if (!unstarted.length) return no('no job of it was left without a runner');
  const real = bad.filter((job) => !unstarted.includes(job) && !gateEchoes(job, notesOf(job), unstarted));
  if (real.length) return no(`it has a failure of its own: ${real.map((job) => job.name).join(', ')}`);
  const names = unstarted.map((job) => job.name);
  if (!Number.isInteger(run.run_attempt) || run.run_attempt > WAITS.length) return { ...no(`GitHub had no runner for ${names.join(', ')} in ${run.run_attempt} attempts`), gaveUp: true };
  return { rerun: true, names, wait: WAITS[run.run_attempt - 1] };
}

/** Text from a run, fit for a log: no line of it can read as a workflow command or as Markdown. */
export const plain = (text) => String(text).replace(/[^\w .,:()/-]/g, '?').replace(/::/g, ':?').slice(0, 500);

/**
 * Follow run `id` until it passes, fails for a reason of its own or runs out of
 * attempts. `github` reads and reruns; `wait` takes minutes; `say` logs. Returns
 * how many times it reran the run, and whether it gave up on it.
 */
export async function follow(id, { github, wait, say }) {
  for (let reruns = 0; ; reruns++) {
    const run = github.run(id);
    const jobs = run.status === 'completed' ? github.jobs(id, run.run_attempt) : [];
    const verdict = judge(run, jobs, (job) => github.notes(job.id));
    if (!verdict.rerun) {
      const gaveUp = verdict.gaveUp === true;
      say(gaveUp ? `Gave up: ${verdict.why}. Rerun its failed jobs by hand later.` : `Left alone: ${verdict.why}.`, gaveUp);
      return { reruns, gaveUp };
    }
    say(`Attempt ${run.run_attempt}: GitHub had no runner for ${verdict.names.join(', ')}. Rerunning in ${verdict.wait} minutes.`);
    // In short waits, so that a run nobody needs any more frees this runner soon.
    for (let left = verdict.wait; left > 0; left -= 5) {
      await wait(Math.min(left, 5));
      // Whoever reran it meanwhile has it, and that attempt's end starts a watcher of its own.
      const now = github.run(id);
      if (now.status !== 'completed' || now.run_attempt !== run.run_attempt) {
        say('Left alone: someone reran it meanwhile.');
        return { reruns, gaveUp: false };
      }
      // A pull request's runs share a concurrency group, so rerunning one that a
      // newer run replaced would cancel that newer run.
      if (run.event === 'pull_request' && !github.isNewest(run)) {
        say('Left alone: its pull request is closed, or has a newer commit or run.');
        return { reruns, gaveUp: false };
      }
    }
    github.rerunFailed(id);
    say(`Rerun ${reruns + 1} asked for.`);
    let after;
    do {
      await wait(2);
      after = github.run(id);
    } while (after.status !== 'completed' || after.run_attempt === run.run_attempt);
  }
}

const ghApi = (...args) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });

/** GitHub's API through gh. A read that fails is tried again; a rerun is asked for once. */
export function api(repository, gh = ghApi) {
  const read = (path, ...fields) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return JSON.parse(gh('--method', 'GET', `repos/${repository}/${path}`, ...fields.flatMap((field) => ['-f', field])));
      } catch (error) {
        if (attempt === 4) throw new Error(`could not read ${path}: ${String(error.stderr ?? '').trim() || error.message}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 10_000);
      }
    }
  };
  return {
    run: (id) => read(`actions/runs/${id}`),
    jobs(id, attempt) {
      const jobs = [];
      for (let page = 1; ; page++) {
        const { total_count: total, jobs: some } = read(`actions/runs/${id}/attempts/${attempt}/jobs`, 'per_page=100', `page=${page}`);
        jobs.push(...some);
        if (jobs.length >= total) return jobs;
        // Half a list could hide a real failure.
        if (!some.length) throw new Error(`GitHub listed ${jobs.length} of ${total} jobs`);
      }
    },
    notes: (job) => read(`check-runs/${job}/annotations`, 'per_page=100')
      .filter((note) => note.annotation_level === 'failure').map((note) => String(note.message)),
    /** Its commit heads an open pull request, and no later run of its workflow is for that commit: a label or a reopening starts one. */
    isNewest(run) {
      const owner = run.head_repository?.owner?.login;
      if (!owner || !run.head_branch) return false;
      if (!read('pulls', 'state=open', 'per_page=100', `head=${owner}:${run.head_branch}`).some((pull) => pull.head.sha === run.head_sha)) return false;
      // A run that skipped every job, as another label's does, replaced nothing.
      return !read(`actions/workflows/${run.workflow_id}/runs`, 'event=pull_request', 'per_page=100', `head_sha=${run.head_sha}`).workflow_runs
        .some((other) => other.run_number > run.run_number && other.conclusion !== 'skipped');
    },
    rerunFailed: (id) => gh('--method', 'POST', `repos/${repository}/actions/runs/${id}/rerun-failed-jobs`),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, RUN_ID } = process.env;
  if (!/^\d+$/.test(RUN_ID ?? '')) throw new Error('RUN_ID is not a run\'s number');
  const { gaveUp } = await follow(RUN_ID, {
    github: api(GITHUB_REPOSITORY),
    wait: (minutes) => sleep(minutes * 60_000),
    say(message, warn = false) {
      const line = plain(message);
      console.log(warn ? `::warning::${line}` : line);
      if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${line}\n\n`);
    },
  });
  // Red, so that a run left waiting for a person is seen, a release above all.
  if (gaveUp) process.exitCode = 1;
}
