// Modified by CyberNova for the CloudForge fork (forked 2026-10-22). Originally Apache-2.0 (see LICENSES/Apache-2.0.txt).
// Modifications by CyberNova are licensed under AGPL-3.0-only with Additional Terms (see LICENSE-ADDITIONAL_TERMS-zh-CN.md; ref: LICENSE-ADDITIONAL_TERMS-en.md).
import { interpolate, type Value } from './expressions';
import {
  MAX_MATRIX_JOBS,
  MAX_RUN_JOBS,
  WorkflowFileError,
  stepDisplayName,
  type BranchFilter,
  type JobDef,
  type MatrixDef,
  type WorkflowDef,
  type StepDef,
} from './workflow-file';
import { parseUses } from './remote';
import { compileGlob } from '../shared/glob';
import { SIZES, type InstanceType } from './runner-sizes';

// ── filters ──────────────────────────────────────────────────────────────────

/** Compiles a GitHub filter glob (`*`, `**`, `**\/`, `?`, `+`, `[…]`) into a linear-time predicate. */
export function compileActionGlob(pattern: string): (value: string) => boolean {
  return compileGlob(pattern, {
    questionMark: true,
    characterClasses: true,
    plusQuantifier: true,
  });
}

/** Pre-compiles ordered include/`!`exclude patterns: the last matching pattern decides. */
export function compilePatternList(
  patterns: string[]
): (value: string) => boolean {
  const compiled = patterns.map((p) => {
    const negated = p.startsWith('!');
    return {
      negated,
      match: compileActionGlob(negated ? p.slice(1) : p),
    };
  });
  return (value: string) => {
    for (let i = compiled.length - 1; i >= 0; i--) {
      if (compiled[i].match(value)) return !compiled[i].negated;
    }
    return false;
  };
}

/** Ordered include/`!`exclude patterns: the last pattern that matches decides. */
export function matchesPatterns(value: string, patterns: string[]): boolean {
  return compilePatternList(patterns)(value);
}

function pathsMatch(f: BranchFilter, changed: string[] | null): boolean {
  // Unknown change set (a new branch): run, as GitHub does when it cannot diff.
  if (changed === null) return true;
  if (f.paths) {
    const matches = compilePatternList(f.paths);
    return changed.some(matches);
  }
  if (f.pathsIgnore) {
    const matches = compilePatternList(f.pathsIgnore);
    return changed.some((p) => !matches(p));
  }
  return true;
}

/** Does a push to `ref` (refs/heads/… or refs/tags/…) trigger this filter? */
export function pushMatches(
  f: BranchFilter,
  ref: string,
  changed: string[] | null
): boolean {
  if (ref.startsWith('refs/heads/')) {
    const branch = ref.slice('refs/heads/'.length);
    // Only tag filters configured ⇒ branch pushes do not trigger.
    if (!f.branches && !f.branchesIgnore && (f.tags || f.tagsIgnore))
      return false;
    if (f.branches && !matchesPatterns(branch, f.branches)) return false;
    if (f.branchesIgnore && matchesPatterns(branch, f.branchesIgnore))
      return false;
    return pathsMatch(f, changed);
  }
  if (ref.startsWith('refs/tags/')) {
    const tag = ref.slice('refs/tags/'.length);
    if (!f.tags && !f.tagsIgnore && (f.branches || f.branchesIgnore))
      return false;
    if (f.tags && !matchesPatterns(tag, f.tags)) return false;
    if (f.tagsIgnore && matchesPatterns(tag, f.tagsIgnore)) return false;
    // Path filters do not apply to tag pushes.
    return true;
  }
  return false;
}

/** Does a pull request into `baseBranch` trigger this filter? */
export function pullRequestMatches(
  f: BranchFilter,
  baseBranch: string,
  changed: string[] | null
): boolean {
  if (f.branches && !matchesPatterns(baseBranch, f.branches)) return false;
  if (f.branchesIgnore && matchesPatterns(baseBranch, f.branchesIgnore))
    return false;
  return pathsMatch(f, changed);
}

// ── runners ──────────────────────────────────────────────────────────────────

export { SIZES, type InstanceType };

/**
 * `runs-on` → container instance type. GitHub's Linux labels get `standard-2` (12 GB disk: a cold
 * JS install can need 6+ GB); `[cloudforge-]standard-N` picks a size explicitly.
 */
export function instanceTypeFor(runsOn: string): InstanceType {
  const labels = runsOn.split(',').map((l) => l.trim().toLowerCase());
  for (const l of labels) {
    const size = l.replace(/^cloudforge-/, '');
    if ((SIZES as readonly string[]).includes(size))
      return size as InstanceType;
  }
  if (labels.some((l) => /^(windows|macos)/.test(l)))
    throw new WorkflowFileError(
      `runs-on: ${runsOn} is not available. CloudForge Actions runs Linux jobs only (use ubuntu-latest).`
    );
  return 'standard-2';
}

// ── jobs ─────────────────────────────────────────────────────────────────────

export interface PlannedStep {
  number: number;
  name: string;
}

export interface PlannedJob {
  key: string;
  name: string;
  runsOn: string;
  needs: string[];
  matrix: Record<string, Value> | null;
  steps: PlannedStep[];
}

/** Matrix values compare like GitHub's: by content, so objects and lists match field by field. */
const sameValue = (a: Value, b: Value) =>
  JSON.stringify(a) === JSON.stringify(b);

/** A combination an `exclude` entry names: every key it gives matches (objects partially, as on GitHub). */
function excludes(entry: Value, value: Value): boolean {
  if (
    entry &&
    value &&
    typeof entry === 'object' &&
    typeof value === 'object' &&
    !Array.isArray(entry) &&
    !Array.isArray(value)
  )
    return Object.entries(entry).every(
      ([k, v]) => k in value && excludes(v, value[k])
    );
  return sameValue(entry, value);
}

/**
 * GitHub's matrix expansion: the cross product of the axes (in declaration order), minus the combinations an
 * `exclude` entry matches; then each `include` entry is merged into every combination whose original axis values
 * it doesn't contradict (values an earlier include added may be overwritten), or, when it fits none, added as a
 * job of its own.
 */
export function expandMatrix(m: MatrixDef): Record<string, Value>[] {
  const keys = Object.keys(m.axes);
  // Bound work before allocating. Exclusions do not make an enormous intermediate
  // product safe: users can express sparse matrices directly with include.
  let product = keys.length ? 1 : 0;
  const planningLimit = m.exclude.length ? 1024 : MAX_MATRIX_JOBS;
  for (const k of keys) {
    if (product > planningLimit / m.axes[k].length)
      throw new WorkflowFileError(
        `strategy.matrix expands to ${product * m.axes[k].length} jobs before exclude; the planning limit is ${planningLimit}. Use include for a sparse matrix`
      );
    product *= m.axes[k].length;
  }
  if (m.include.length > MAX_MATRIX_JOBS)
    throw new WorkflowFileError(
      `strategy.matrix.include exceeds the ${MAX_MATRIX_JOBS} entry limit`
    );
  let combos: Record<string, Value>[] = keys.length ? [{}] : [];
  for (const k of keys)
    combos = combos.flatMap((c) => m.axes[k].map((v) => ({ ...c, [k]: v })));
  combos = combos.filter(
    (c) =>
      !m.exclude.some((e) =>
        Object.entries(e).every(([k, v]) => excludes(v, c[k]))
      )
  );
  const extra: Record<string, Value>[] = [];
  for (const inc of m.include) {
    let fitted = false;
    for (const c of combos)
      if (
        Object.entries(inc).every(
          ([k, v]) => !keys.includes(k) || sameValue(c[k], v)
        )
      ) {
        Object.assign(c, inc);
        fitted = true;
      }
    if (!fitted) extra.push({ ...inc });
  }
  return [...combos, ...extra];
}

/** How a matrix value reads in a job's name: `test (20, ubuntu-latest)`. */
const matrixLabel = (v: Value) =>
  v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v);

function safeInterpolate(text: string, ctx: Record<string, Value>): string {
  try {
    return interpolate(text, ctx);
  } catch {
    return text;
  }
}

/** Expands jobs by matrix; adds "Set up job"/"Complete job" so step numbers match GitHub. */
/**
 * A run's jobs, matrices expanded. `maxRunner` is the largest runner the instance allows
 * (`actions.max_runner_size`): a job asking for a larger one makes the workflow invalid, as does a run of more
 * than MAX_RUN_JOBS jobs.
 */
export function planJobs(
  wf: WorkflowDef,
  github: Record<string, Value>,
  opts: { maxRunner?: InstanceType } = {}
): PlannedJob[] {
  const out: PlannedJob[] = [];
  for (const job of wf.jobs) {
    const combos = job.matrix ? expandMatrix(job.matrix) : [null];
    if (!combos.length)
      throw new WorkflowFileError(
        `jobs.${job.key}.strategy.matrix: exclude leaves no jobs to run`
      );
    if (combos.length > MAX_MATRIX_JOBS)
      throw new WorkflowFileError(
        `jobs.${job.key}.strategy.matrix expands to ${combos.length} jobs; the limit is ${MAX_MATRIX_JOBS}`
      );
    if (out.length + combos.length > MAX_RUN_JOBS)
      throw new WorkflowFileError(
        `The workflow has more than ${MAX_RUN_JOBS} jobs (matrices expanded); the limit is ${MAX_RUN_JOBS} per run`
      );
    for (const combo of combos)
      out.push(planJob(job, combo, github, opts.maxRunner));
  }
  return out;
}

function planJob(
  job: JobDef,
  combo: Record<string, Value> | null,
  github: Record<string, Value>,
  maxRunner: InstanceType | undefined
): PlannedJob {
  const ctx: Record<string, Value> = {
    github,
    matrix: combo ?? {},
    env: {},
    needs: {},
  };
  const base = job.name ? safeInterpolate(job.name, ctx) : job.key;
  const name =
    combo && !(job.name && job.name.includes('${{'))
      ? `${base} (${Object.values(combo).map(matrixLabel).join(', ')})`
      : base;
  // `runs-on` may be an expression (github and matrix contexts, as on GitHub); the evaluated
  // labels are stored, so the executor sizes the runner from them.
  let runsOn: string;
  try {
    runsOn = interpolate(job.runsOn, ctx);
  } catch (e) {
    throw new WorkflowFileError(
      `jobs.${job.key}.runs-on: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  const size = instanceTypeFor(runsOn);
  if (maxRunner && SIZES.indexOf(size) > SIZES.indexOf(maxRunner))
    throw new WorkflowFileError(
      `jobs.${job.key}.runs-on: ${size} is larger than this instance allows (${maxRunner}, Site admin → Settings → Largest runner)`
    );
  const posts = postStepIndexes(job.steps);
  const steps: PlannedStep[] = [
    { number: 1, name: 'Set up job' },
    ...job.steps.map((s, i) => ({
      number: i + 2,
      name: s.name ? safeInterpolate(s.name, ctx) : stepDisplayName(s),
    })),
    ...posts.map((i, k) => ({
      number: job.steps.length + 2 + k,
      name: `Post ${job.steps[i].name ? safeInterpolate(job.steps[i].name!, ctx) : stepDisplayName(job.steps[i])}`,
    })),
    { number: job.steps.length + 2 + posts.length, name: 'Complete job' },
  ];
  return {
    key: job.key,
    name,
    runsOn,
    needs: job.needs,
    matrix: combo,
    steps,
  };
}

/**
 * Whether a step has a "Post" phase: cache save, or an action's own post entry point. Whether an action
 * has one is only known from its action.yml, which planning never fetches, so every GitHub or local action gets
 * the slot and the executor skips it when there is nothing to run.
 * The trigger and the executor both call this, so the planned steps always match the ones run.
 */
export function hasPostStep(s: StepDef): boolean {
  const action = s.uses?.split('@')[0];
  if (
    action === 'actions/cache' ||
    (action === 'actions/setup-node' && Boolean(s.with.cache?.trim()))
  )
    return true;
  if (!s.uses) return false;
  try {
    return parseUses(s.uses) !== null;
  } catch {
    return false;
  }
}

/** Indexes of steps with a post phase, in run order (last first). */
export function postStepIndexes(steps: StepDef[]): number[] {
  return steps
    .map((s, i) => (hasPostStep(s) ? i : -1))
    .filter((i) => i >= 0)
    .reverse();
}
