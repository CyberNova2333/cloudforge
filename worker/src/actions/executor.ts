// Modified by CyberNova for the CloudForge fork (forked 2026-10-22). Originally Apache-2.0 (see LICENSES/Apache-2.0.txt).
// Modifications by CyberNova are licensed under AGPL-3.0-only with Additional Terms (see LICENSE-ADDITIONAL_TERMS-zh-CN.md; ref: LICENSE-ADDITIONAL_TERMS-en.md).
import type { WorkflowStepConfig } from 'cloudflare:workers';
import { settleStates } from '../pulls/settle';
import { assertAccessRuntime } from '../access/runtime';
import { and, eq, exists, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { pingingSteps } from '../live/publish';
import { autoMergeForCommit } from '../review/auto-merge';
import {
  absolutePaths,
  cacheConfigured,
  cacheObjectKey,
  cacheUrl,
  enforceCacheLimit,
  findCacheEntry,
  keySegment,
  nodeModulesKey,
  restoreScript,
  RUNNER_NODE_MAJOR,
  saveScript,
} from './cache';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { schema } from '../db/schema';
import { users } from '../db/auth.schema';
import {
  repositories,
  workflowJobs,
  workflowRuns,
  workflowSteps,
  type WorkflowJob,
} from '../db/app.schema';
import { ArtifactsRepoClient } from '../git/remote';
import { GitService } from '../git/service';
import { gitFor, findRepoById } from '../repositories/service';
import {
  ExpressionError,
  HASH_FILES,
  HashFilesNeeded,
  hashFilesKey,
  evaluateCondition,
  interpolate,
  truthy,
  evaluate,
  type JobStatus,
  type Value,
} from './expressions';
import {
  EVENT_PATH,
  WORKSPACE,
  type JobRunnerApi,
  type StepRequest,
} from './job-runner';
import { sha256Hex } from '../git/bytes';
import { mask } from './commands';
import { jobValues, secretMasks } from './secrets';
import { eventPayload } from './event-payload';
import {
  openState,
  persistState,
  sealState,
  StateHydrationError,
  type SealedState,
} from './state';
import { compileActionGlob, instanceTypeFor, postStepIndexes } from './plan';
import {
  artifactNameError,
  artifactObjectKey,
  artifactObjects,
  downloadScript,
  listRunArtifacts,
  uploadScript,
} from './artifacts';
import {
  ActionError,
  actionDir,
  fetchGithubActionYaml,
  fetchScript,
  inputVar,
  nodeScript,
  parseActionYaml,
  parseUses,
  refLabel,
  TOOL_CACHE,
  type ActionMeta,
  type ActionRef,
} from './remote';
import { runnerStarted, runnersStopped } from '../usage/record';
import { markStoppedJob } from './abandon';
import { getSetting, getSettings } from '../instance/settings';
import {
  actionsQueue,
  markStarted,
  queueConfigured,
  releaseSlot,
  slotEventType,
  slotRecheck,
} from './queue';

/** Each post step (cache save) may take this long. */
const POST_STEP_MINUTES = 30;
const ARTIFACTS_UNAVAILABLE =
  "Artifacts aren't set up on this server: they need the Actions cache bucket and R2 API keys (see docs/configuration.md).";
import { githubContext, readWorkflowFiles } from './trigger';
import {
  decideRelevance,
  defaultRelevance,
  parseRelevanceInputs,
  RELEVANCE_ACTION,
  RELEVANCE_VERSION,
  RelevanceInputError,
  relevanceContext,
  relevanceScript,
  type RelevanceInputs,
  type RelevanceModelFor,
} from './relevance';
import {
  parseWorkflow,
  stepDisplayName,
  type JobDef,
  type StepDef,
  type WorkflowDef,
} from './workflow-file';

type Db = DrizzleD1Database<typeof schema>;
type Conclusion = 'success' | 'failure' | 'cancelled' | 'skipped';

/** Subset of WorkflowStep used here; results must be JSON-serializable. */
export interface StepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: WorkflowStepConfig,
    fn: () => Promise<T>
  ): Promise<T>;
  /** Waits for `instance.sendEvent({ type })`; throws when `timeout` passes first. */
  waitForEvent<T = unknown>(
    name: string,
    options: { type: string; timeout?: string }
  ): Promise<{ payload: T }>;
}

export interface ExecutorDeps {
  env: CloudflareBindings;
  db: Db;
  step: StepRunner;
  runner: (jobId: string) => JobRunnerApi;
  /** Wait before restarting an interrupted job, times the attempt that failed. Default 15s. */
  restartDelayMs?: number;
  /** Clef for `cloudforge/relevance`; defaults to Workers AI when the AI binding exists. */
  relevance?: RelevanceModelFor;
}

const DEFAULT_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const NO_RETRY = { retries: { limit: 0, delay: 0 } } as const;
/** How many times a job runs in total when the platform keeps interrupting its runner. */
export const MAX_JOB_ATTEMPTS = 3;

export function logKey(
  repoId: string,
  runId: string,
  jobId: string,
  step: number
) {
  return `actions/${repoId}/${runId}/${jobId}/${step}.log`;
}

/**
 * Each running run's secrets as its logs mask them. Filled by runJob outside durable steps (a step's result is
 * persisted; secrets never are), read by putLog, dropped when the run's jobs are done.
 */
const runMasks = new Map<string, string[]>();
const replayMasks = new WeakMap<string[], Set<string>>();

/** The job's runner, with every step's log also masking the run's secrets. */
function rememberMasks(runId: string, masks: string[], added: string[]) {
  const retained = replayMasks.get(masks) ?? new Set<string>();
  for (const value of added) if (value) retained.add(value);
  replayMasks.set(masks, retained);
  for (const value of added)
    if (value && !masks.includes(value)) masks.push(value);
  runMasks.set(runId, [...new Set([...(runMasks.get(runId) ?? []), ...masks])]);
}

/** Dynamic/request masks and static secrets actually retained in state need replay storage. */
function persistedMasks(masks: string[], state: unknown = {}) {
  const retained = new Set(replayMasks.get(masks));
  const json = JSON.stringify(state);
  for (const value of masks)
    if (value && json.includes(JSON.stringify(value).slice(1, -1)))
      retained.add(value);
  return [...retained];
}

/** Only runner failures can justify the existing interrupted-container restart policy. */
class RunnerInterruptedError extends Error {}

/** Local only: created from the RPC result, never transported as an Error. */
class RunnerAdmissionError extends Error {}

type GuardedRunner = Omit<JobRunnerApi, 'hashFiles'> & {
  hashFiles(patterns: string[], follow: boolean): Promise<string>;
};

async function executionState(
  execute: () => Promise<SealedState>
): Promise<SealedState> {
  try {
    return await execute();
  } catch (error) {
    if (error instanceof RunnerInterruptedError) throw error;
    // Preparation/storage failures are unrelated to the container. Persist the
    // failure so a completed earlier command is never replayed for one of them.
    return { unavailable: true, preparation: true };
  }
}

function maskingRunner(
  base: JobRunnerApi,
  masks: string[],
  runId: string,
  db: Db,
  eventPayload?: string
): GuardedRunner {
  const assertActive = async () => {
    const run = await db
      .select({ status: workflowRuns.status })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, runId))
      .get();
    if (!run || run.status === 'completed')
      throw new Error('The run already completed.');
  };
  return {
    boot: async (instance, maxMs) => {
      await assertActive();
      return base.boot(instance, maxMs);
    },
    destroy: () => base.destroy(),
    hashFiles: async (patterns, follow) => {
      await assertActive();
      const result = await base.hashFiles(patterns, follow);
      if (typeof result !== 'string')
        throw new RunnerAdmissionError(
          'CloudForge runtime admission refused; the command was not started.'
        );
      if (!/^([0-9a-f]{64})?$/.test(result))
        throw new Error('The runner returned an invalid hashFiles() result.');
      return result;
    },
    runStep: async (req) => {
      // Composite subcommands and preparation can await between the outer step
      // guard and this dispatch. Cancellation is not a runner interruption.
      await assertActive();
      // Built-in checkout/cache/artifact credentials are as sensitive as
      // add-mask values, including if command files retain them for replay.
      rememberMasks(runId, masks, req.masks);
      let result: Awaited<ReturnType<JobRunnerApi['runStep']>>;
      try {
        result = await base.runStep({
          ...req,
          masks: [...masks],
          eventPayload,
        });
      } catch (error) {
        throw new RunnerInterruptedError(
          mask(error instanceof Error ? error.message : String(error), [
            ...masks,
            ...req.masks,
          ])
        );
      }
      // Outside the RPC catch: a known refusal is preparation failure, not an
      // unknown runner interruption. executionState persists its failure marker.
      if (result.refused === 'runtime-admission')
        throw new RunnerAdmissionError(
          'CloudForge runtime admission refused; the command was not started.'
        );
      if (result.preparationError === 'event-file')
        throw new Error(
          'Could not prepare the workflow event file; the command was not started.'
        );
      rememberMasks(runId, masks, result.masks ?? []);
      return {
        ...result,
        ...(result.interrupted && {
          interrupted: mask(result.interrupted, masks),
        }),
      };
    },
  };
}

/** Loaded in a durable step, so replays reuse it. */
interface RunContext {
  runId: string;
  repoId: string;
  repoFullName: string;
  artifactsName: string;
  defaultBranch: string;
  status: string;
  event: string;
  eventData: typeof workflowRuns.$inferSelect.eventData;
  ref: string;
  headSha: string;
  runNumber: number;
  actor: string;
  workflowPath: string;
  workflowText: string | null;
  /** Optional for Workflow load steps cached before event snapshots were introduced. */
  eventPayload?: Record<string, Value>;
  serverUrl: string;
  jobs: Pick<
    WorkflowJob,
    'id' | 'jobKey' | 'needs' | 'matrixValues' | 'runsOn'
  >[];
}

async function loadRun(
  env: CloudflareBindings,
  db: Db,
  runId: string
): Promise<RunContext | null> {
  const run = await db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, runId))
    .get();
  if (!run) return null;
  const found = await findRepoById(db, run.repositoryId);
  if (!found) return null;
  const actor = run.actorId
    ? await db
        .select({
          id: users.id,
          username: users.username,
          name: users.name,
          image: users.image,
        })
        .from(users)
        .where(eq(users.id, run.actorId))
        .get()
    : null;
  const jobs = await db
    .select({
      id: workflowJobs.id,
      jobKey: workflowJobs.jobKey,
      needs: workflowJobs.needs,
      matrixValues: workflowJobs.matrixValues,
      runsOn: workflowJobs.runsOn,
    })
    .from(workflowJobs)
    .where(eq(workflowJobs.runId, runId));
  const files = await readWorkflowFiles(gitFor(env, found.repo), run.headSha);
  let payload: Record<string, Value> | undefined;
  if (run.event === 'push' || run.event === 'pull_request')
    try {
      payload = await eventPayload(gitFor(env, found.repo), {
        event: run.event,
        ref: run.ref,
        headSha: run.headSha,
        data: run.eventData,
        serverUrl: env.BASE_URL ?? '',
        repo: found.repo,
        owner: found.namespace,
        sender: actor
          ? { ...actor, username: actor.username ?? actor.name }
          : null,
      });
    } catch {
      // Supplemental metadata must not prevent legacy/minimal event execution.
      console.warn('[actions] supplemental event metadata unavailable');
    }
  return {
    runId,
    repoId: found.repo.id,
    repoFullName: `${found.namespace.username}/${found.repo.name}`,
    artifactsName: found.repo.artifactsName,
    defaultBranch: found.repo.defaultBranch,
    status: run.status,
    event: run.event,
    eventData: run.eventData,
    ref: run.ref,
    headSha: run.headSha,
    runNumber: run.runNumber,
    actor: actor?.username ?? '',
    workflowPath: run.workflowPath,
    workflowText: files.find((f) => f.path === run.workflowPath)?.text ?? null,
    ...(payload && { eventPayload: payload }),
    serverUrl: env.BASE_URL ?? '',
    jobs,
  };
}

interface JobOutcome {
  key: string;
  result: Conclusion;
  outputs: Record<string, string>;
  /** Why the job could not start its runner, for the run's error. */
  error?: string;
}

interface StepState {
  outcome: Conclusion;
  conclusion: Conclusion;
  outputs: Record<string, string>;
}

/** Runs one workflow run to completion (ActionsRun Workflow). */
export async function executeRun(
  deps: ExecutorDeps,
  runId: string
): Promise<Conclusion | null> {
  const { env, db } = deps;
  // Direct callers and Workflow replay both read the current floor before cached steps.
  await assertAccessRuntime(env.DB);
  let { step } = deps;
  const ctx = await step.do('load', () => loadRun(env, db, runId));
  if (!ctx || ctx.status === 'completed') return null;
  step = pingingSteps(env, step, ctx.repoId);
  deps = { ...deps, step };

  let wf: WorkflowDef;
  try {
    if (ctx.workflowText === null)
      throw new Error(`${ctx.workflowPath} no longer exists at ${ctx.headSha}`);
    wf = parseWorkflow(ctx.workflowText);
  } catch (e) {
    await step.do('fail-run', async () => {
      await finishRun(
        db,
        runId,
        'failure',
        e instanceof Error ? e.message : String(e)
      );
      return true;
    });
    await step.do('states', async () => {
      await settleStates(env, db, ctx.repoId);
      return true;
    });
    return 'failure';
  }

  await step.do('start-run', async () => {
    await db
      .update(workflowRuns)
      .set({ status: 'in_progress', startedAt: new Date() })
      .where(
        and(eq(workflowRuns.id, runId), ne(workflowRuns.status, 'completed'))
      );
    return true;
  });

  const github = githubContext(
    ctx.repoFullName,
    {
      event: ctx.event,
      ref: ctx.ref,
      headSha: ctx.headSha,
      runNumber: ctx.runNumber,
      id: ctx.runId,
    },
    {
      actor: ctx.actor,
      workflow: wf.name ?? ctx.workflowPath,
      serverUrl: ctx.serverUrl,
      ...ctx.eventData,
      event: ctx.eventPayload,
    }
  ) as Record<string, Value>;

  const defs = new Map(wf.jobs.map((j) => [j.key, j]));
  const outcomes = new Map<string, JobOutcome[]>();
  const pending = new Set(ctx.jobs.map((j) => j.id));
  const keyCount = new Map<string, number>();
  for (const j of ctx.jobs)
    keyCount.set(j.jobKey, (keyCount.get(j.jobKey) ?? 0) + 1);
  const finishedKey = (k: string) =>
    (outcomes.get(k)?.length ?? 0) === (keyCount.get(k) ?? 0);

  // Waves: run every job whose `needs` have finished, in parallel.
  while (pending.size) {
    const ready = ctx.jobs.filter(
      (j) => pending.has(j.id) && j.needs.every(finishedKey)
    );
    if (!ready.length) break; // unreachable: cycles are rejected when parsing
    const results = await Promise.all(
      ready.map((j) => {
        const def = defs.get(j.jobKey);
        return def
          ? runJob(deps, ctx, wf, def, j, github, outcomes)
          : skipJob(deps, j.id, `job:${j.id}`).then(() => ({
              key: j.jobKey,
              result: 'skipped' as const,
              outputs: {},
            }));
      })
    );
    for (const [i, r] of results.entries()) {
      pending.delete(ready[i].id);
      outcomes.set(r.key, [...(outcomes.get(r.key) ?? []), r]);
    }
  }
  runMasks.delete(runId);

  const all = [...outcomes.values()].flat().map((o) => o.result);
  const conclusion: Conclusion = all.includes('failure')
    ? 'failure'
    : all.includes('cancelled')
      ? 'cancelled'
      : 'success';
  const error = [...outcomes.values()].flat().find((o) => o.error)?.error;
  await step.do('finish-run', async () => {
    await finishRun(db, runId, conclusion, error ?? null);
    return true;
  });
  // Passing checks may unblock auto-merge of a PR at this commit.
  if (conclusion === 'success')
    await step.do('auto-merge', async () => {
      await autoMergeForCommit(env, db, ctx.repoId, ctx.headSha).catch((e) =>
        console.error('[actions] auto-merge failed', runId, e)
      );
      return true;
    });
  await step.do('states', async () => {
    await settleStates(env, db, ctx.repoId);
    return true;
  });
  return conclusion;
}

async function finishRun(
  db: Db,
  runId: string,
  conclusion: Conclusion,
  error: string | null
) {
  await db
    .update(workflowRuns)
    .set({
      status: 'completed',
      conclusion,
      errorMessage: error,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(workflowRuns.id, runId),
        inArray(workflowRuns.status, ['queued', 'in_progress'])
      )
    );
}

function needsContext(def: JobDef, outcomes: Map<string, JobOutcome[]>) {
  const needs: Record<string, Value> = {};
  let status: JobStatus = 'success';
  for (const key of def.needs) {
    const list = outcomes.get(key) ?? [];
    const result: Conclusion = list.some((o) => o.result === 'failure')
      ? 'failure'
      : list.some((o) => o.result === 'cancelled')
        ? 'cancelled'
        : list.every((o) => o.result === 'skipped')
          ? 'skipped'
          : 'success';
    if (result === 'failure') status = 'failure';
    else if (result === 'cancelled' && status !== 'failure')
      status = 'cancelled';
    needs[key] = {
      result,
      outputs: Object.assign({}, ...list.map((o) => o.outputs)),
    };
  }
  // A skipped dependency blocks success() jobs, like GitHub.
  const anySkipped = def.needs.some((k) =>
    (outcomes.get(k) ?? []).every((o) => o.result === 'skipped')
  );
  return { needs, status, anySkipped };
}

async function skipJob(deps: ExecutorDeps, jobId: string, name: string) {
  await deps.step.do(`${name}:skip`, async () => {
    const now = new Date();
    await deps.db
      .update(workflowJobs)
      .set({ status: 'completed', conclusion: 'skipped', completedAt: now })
      .where(and(eq(workflowJobs.id, jobId), activeRunForJob(deps.db, jobId)));
    await deps.db
      .update(workflowSteps)
      .set({ status: 'completed', conclusion: 'skipped', completedAt: now })
      .where(
        and(eq(workflowSteps.jobId, jobId), activeRunForJob(deps.db, jobId))
      );
    return true;
  });
}

/**
 * Waits durably for one of the instance's job slots (ActionsQueue) before a container starts.
 * The grant arrives as a Workflow event; a lost or early event is caught by the next recheck
 * (5, 10, 20, then every 30 minutes), when the queue is asked again. Returns false when the run
 * was cancelled while waiting. If the queue can't be reached after its retries, the job runs
 * without a queue slot only after an atomic D1 capacity reservation. Normal grants reserve in
 * D1 too, so jobs on either side of an outage share the same global and repository limits.
 */
async function waitForSlot(
  deps: ExecutorDeps,
  ctx: RunContext,
  def: JobDef,
  job: RunContext['jobs'][number],
  prefix: string
): Promise<boolean> {
  const { env, db, step } = deps;
  await assertAccessRuntime(env.DB);
  if (!queueConfigured(env)) return true;
  // The slot covers the steps and the cache saves after them.
  const maxMinutes =
    def.timeoutMinutes + POST_STEP_MINUTES * postStepIndexes(def.steps).length;
  const ask = async () => {
    const run = await db
      .select({ status: workflowRuns.status })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, ctx.runId))
      .get();
    if (!run || run.status === 'completed')
      return { cancelled: true, granted: false, ahead: 0 };
    const limits = await getSettings(db, env, [
      'actions.max_concurrent_jobs',
      'actions.max_concurrent_jobs_per_repo',
    ]);
    const s = await actionsQueue(env).acquire({
      jobId: job.id,
      runId: ctx.runId,
      maxMinutes,
      limit: limits['actions.max_concurrent_jobs'],
      repositoryId: ctx.repoId,
      repoLimit: limits['actions.max_concurrent_jobs_per_repo'],
    });
    return { cancelled: false, granted: s.granted, ahead: s.ahead };
  };
  const config: WorkflowStepConfig = {
    retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' },
    timeout: '1 minute',
  };
  try {
    let state = await step.do(`${prefix}:queue`, config, ask);
    for (let i = 1; !state.cancelled && !state.granted; i++) {
      try {
        await step.waitForEvent(`${prefix}:queue:wait:${i}`, {
          type: slotEventType(job.id),
          timeout: slotRecheck(i),
        });
      } catch {
        // Timed out: ask again (this also picks up a grant whose event was lost).
      }
      state = await step.do(`${prefix}:queue:${i}`, config, ask);
    }
    if (state.cancelled) return false;
  } catch (e) {
    // A rejected queue RPC may be a runtime fence, not an outage. Re-read D1 rather
    // than relying on an error class surviving the Durable Object RPC boundary.
    await assertAccessRuntime(env.DB);
    console.warn(
      '[actions] job queue unavailable; reserving capacity in D1',
      job.id,
      e
    );
    return reserveCapacity(deps, ctx, job, `${prefix}:queue-down`);
  }
  return reserveCapacity(deps, ctx, job, `${prefix}:capacity`);
}

/** Minutes between a queue-less job's checks: 5, 10, 20, then every 30. */
const QUEUE_DOWN_RECHECK_MINUTES = [5, 10, 20, 30];

/**
 * Count and reserve in one D1 statement, before booting. Reading the count and later marking the
 * job running lets every parallel waiter see the same free slot. A reservation is idempotent on
 * durable-step replay; it is released on completion, cancellation or before a runner restart.
 */
async function reserveCapacity(
  deps: ExecutorDeps,
  ctx: RunContext,
  job: RunContext['jobs'][number],
  prefix: string
): Promise<boolean> {
  const { db, env, step } = deps;
  for (let i = 1; ; i++) {
    // Outside step.do: cached grants and resumed capacity waits must revalidate.
    await assertAccessRuntime(env.DB);
    const state = await step.do(`${prefix}:${i}`, async () => {
      const limits = await getSettings(db, env, [
        'actions.max_concurrent_jobs',
        'actions.max_concurrent_jobs_per_repo',
      ]);
      const repoLimit = limits['actions.max_concurrent_jobs_per_repo'];
      const reserved = await db
        .update(workflowJobs)
        .set({ status: 'in_progress' })
        .where(
          and(
            eq(workflowJobs.id, job.id),
            activeRunForJob(db, job.id),
            or(
              eq(workflowJobs.status, 'in_progress'),
              and(
                eq(workflowJobs.status, 'queued'),
                sql`(SELECT count(*) FROM workflow_jobs j WHERE j.status = 'in_progress') < ${limits['actions.max_concurrent_jobs']}`,
                repoLimit === null
                  ? undefined
                  : sql`(
                SELECT count(*) FROM workflow_jobs j
                JOIN workflow_runs r ON r.id = j.run_id
                WHERE j.status = 'in_progress' AND r.repository_id = ${ctx.repoId}
              ) < ${repoLimit}`
              )
            )
          )
        )
        .returning({ id: workflowJobs.id });
      if (reserved.length) return { cancelled: false, start: true };
      const current = await db
        .select({ status: workflowJobs.status, runStatus: workflowRuns.status })
        .from(workflowJobs)
        .innerJoin(workflowRuns, eq(workflowRuns.id, workflowJobs.runId))
        .where(eq(workflowJobs.id, job.id))
        .get();
      // A fallback holder may have died before the queue ever saw an entry. Once the
      // queue is reachable, its bounded D1 sweep can stop that run and free capacity.
      if (
        current &&
        current.status !== 'completed' &&
        current.runStatus !== 'completed'
      ) {
        try {
          await actionsQueue(env).reclaim();
        } catch {
          /* Queue still unavailable. */
        }
      }
      return {
        cancelled:
          !current ||
          current.status === 'completed' ||
          current.runStatus === 'completed',
        start: false,
      };
    });
    if (state.cancelled) return false;
    if (state.start) {
      await assertAccessRuntime(env.DB);
      return true;
    }
    const minutes =
      QUEUE_DOWN_RECHECK_MINUTES[
        Math.min(i, QUEUE_DOWN_RECHECK_MINUTES.length) - 1
      ];
    try {
      // A durable wait: nothing sends this event.
      await step.waitForEvent(`${prefix}:wait:${i}`, {
        type: `capacity-${job.id}`,
        timeout: `${minutes} minutes`,
      });
    } catch {
      // Timed out: try another atomic reservation.
    }
  }
}

/** Cancellation is terminal even if Workflow termination or container shutdown fails. */
function activeRunForJob(db: Db, jobId: string) {
  return exists(
    db
      .select({ id: workflowJobs.id })
      .from(workflowJobs)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowJobs.runId))
      .where(
        and(eq(workflowJobs.id, jobId), ne(workflowRuns.status, 'completed'))
      )
  );
}

async function setStep(
  db: Db,
  jobId: string,
  number: number,
  patch: Partial<typeof workflowSteps.$inferInsert>
) {
  const identity = and(
    eq(workflowSteps.jobId, jobId),
    eq(workflowSteps.number, number)
  );
  const changed = await db
    .update(workflowSteps)
    .set(patch)
    .where(and(identity, activeRunForJob(db, jobId)))
    .returning({ number: workflowSteps.number });
  // A late diagnostic is still useful; it must not rewrite the terminal status.
  if (!changed.length && patch.logR2Key)
    await db
      .update(workflowSteps)
      .set({ logR2Key: patch.logR2Key })
      .where(and(identity, isNull(workflowSteps.logR2Key)));
  return changed.length > 0;
}

async function runJob(
  deps: ExecutorDeps,
  ctx: RunContext,
  wf: WorkflowDef,
  def: JobDef,
  job: RunContext['jobs'][number],
  github: Record<string, Value>,
  outcomes: Map<string, JobOutcome[]>
): Promise<JobOutcome> {
  const { db, step, env } = deps;
  const name = `job:${job.id}`;
  const matrix = (job.matrixValues ?? {}) as Record<string, Value>;
  const {
    needs,
    status: needsStatus,
    anySkipped,
  } = needsContext(def, outcomes);
  // Secrets and variables, read again on every replay and never returned from a durable step.
  const values = await jobValues(env, db, ctx.repoId);
  const masks = secretMasks(values.secrets);
  if (masks.length)
    runMasks.set(
      ctx.runId,
      [...new Set([...(runMasks.get(ctx.runId) ?? []), ...masks])].sort(
        (a, b) => b.length - a.length
      )
    );
  const valuesNote = values.notes.map((n) => `Warning: ${n}\n`).join('');
  const exprCtx = (
    extra: Record<string, Value> = {}
  ): Record<string, Value> => ({
    github: { ...github, job: def.key },
    matrix,
    needs,
    strategy: {},
    runner: {
      os: 'Linux',
      arch: 'X64',
      name: 'CloudForge',
      temp: '/tmp',
      tool_cache: '/opt/hostedtoolcache',
    },
    inputs: {},
    secrets: values.secrets,
    vars: values.vars,
    env: {},
    ...extra,
  });

  // Job-level `if:` sees the dependencies' combined status.
  let runIt: boolean;
  try {
    const status: JobStatus =
      anySkipped && needsStatus === 'success' ? 'cancelled' : needsStatus;
    runIt = evaluateCondition(def.if, exprCtx(), { status });
    if (anySkipped && def.if === undefined) runIt = false;
  } catch {
    runIt = false;
  }
  if (!runIt) {
    await skipJob(deps, job.id, name);
    return { key: def.key, result: 'skipped', outputs: {} };
  }

  const runner = maskingRunner(
    deps.runner(job.id),
    masks,
    ctx.runId,
    db,
    JSON.stringify(github.event ?? {})
  );
  const posts = postStepIndexes(def.steps);
  const lastStep = def.steps.length + 2 + posts.length;

  // A job whose runner the platform interrupts (a deploy restarts Durable Objects and drops the
  // connection to the container) runs again from the start in a fresh container. A step that
  // fails on its own is never retried.
  let attempt = 1;
  let restartNote: string | null = null;
  let attemptState: AttemptState;
  for (;;) {
    const prefix = attempt === 1 ? name : `${name}:attempt:${attempt}`;
    if (!(await waitForSlot(deps, ctx, def, job, prefix)))
      return { key: def.key, result: 'cancelled', outputs: {} };
    attemptState = await runAttempt(
      deps,
      ctx,
      wf,
      def,
      job,
      runner,
      masks,
      exprCtx,
      prefix,
      `${restartNote ?? ''}${valuesNote}` || null,
      attempt === MAX_JOB_ATTEMPTS ? attempt : null
    );
    if (!attemptState.interrupted) break;
    const stopped = attemptState.interrupted;
    const next = await step.do(
      `${prefix}:restart`,
      { retries: { limit: 2, delay: '5 seconds' }, timeout: '5 minutes' },
      async () => {
        const run = await db
          .select({ status: workflowRuns.status })
          .from(workflowRuns)
          .where(eq(workflowRuns.id, ctx.runId))
          .get();
        // A cancellation fences the run before stopping its containers. A failed
        // destroy must retry this cleanup step while D1 and queue capacity stay held.
        await runner.destroy();
        await runnersStopped(db, [job.id]);
        if (!run || run.status === 'completed') {
          await markStoppedJob(db, job.id, 'cancelled');
          await releaseSlot(env, job.id);
          return 'cancelled' as const;
        }
        // The container is gone: the restart queues again, and meanwhile someone else may use the slot.
        await db
          .update(workflowJobs)
          .set({ status: 'queued', startedAt: null })
          .where(and(eq(workflowJobs.id, job.id), activeRunForJob(db, job.id)));
        await releaseSlot(env, job.id);
        const wait = (deps.restartDelayMs ?? 15_000) * attempt;
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        await db
          .update(workflowSteps)
          .set({
            status: 'queued',
            conclusion: null,
            startedAt: null,
            completedAt: null,
            logR2Key: null,
          })
          .where(
            and(eq(workflowSteps.jobId, job.id), activeRunForJob(db, job.id))
          );
        return 'restart' as const;
      }
    );
    if (next === 'cancelled')
      return { key: def.key, result: 'cancelled', outputs: {} };
    attempt++;
    restartNote = [
      `Restarted after the runner was interrupted (attempt ${attempt} of ${MAX_JOB_ATTEMPTS}).`,
      `Step ${stopped.number} (${stopped.name}) was interrupted: ${stopped.message}`,
      'The job runs again from the start in a new container.',
      '',
    ].join('\n');
  }
  const { steps, caches, actionPosts, setupError } = attemptState;
  let { jobStatus } = attemptState;
  let stateError = attemptState.stateError;

  // ── Post steps, in reverse: a JavaScript action's post entry point, or saving a cache (on success only) ──
  for (const [k, i] of posts.entries()) {
    const number = def.steps.length + 2 + k;
    // State can carry credentials and cleanup inputs. Do not execute more commands when its recovery failed.
    if (stateError) {
      await step.do(`${name}:post:${number}:state-unavailable`, async () => {
        await setStep(db, job.id, number, {
          status: 'completed',
          conclusion: 'skipped',
          completedAt: new Date(),
        });
        return true;
      });
      continue;
    }
    const usesAction = def.steps[i].uses?.split('@')[0];
    if (usesAction !== 'actions/cache' && usesAction !== 'actions/setup-node') {
      try {
        const failed = await runActionPost(
          deps,
          ctx,
          job.id,
          name,
          number,
          runner,
          actionPosts.get(i),
          jobStatus,
          exprCtx({ steps }),
          masks
        );
        if (failed) jobStatus = 'failure';
      } catch (error) {
        if (!(error instanceof StateHydrationError)) throw error;
        stateError = error.message;
        jobStatus = 'failure';
      }
      continue;
    }
    const state = caches.get(i);
    await step
      .do(
        `${name}:post:${number}`,
        { ...NO_RETRY, timeout: `${POST_STEP_MINUTES} minutes` },
        async () => {
          const now = new Date();
          if (
            !(await setStep(db, job.id, number, {
              status: 'in_progress',
              startedAt: now,
            }))
          )
            return { unavailable: true, preparation: true } as const;
          let log: string;
          let ran = true;
          let admissionRefused = false;
          if (jobStatus !== 'success') {
            log = 'The job failed, so the cache is not saved.';
            ran = false;
          } else if (!state) {
            log = 'Nothing to save: the cache step did not run.';
            ran = false;
          } else if (state.exact) {
            log = `Cache hit on ${state.key}; nothing to save.`;
            ran = false;
          } else {
            try {
              const objectKey = cacheObjectKey(ctx.repoId, ctx.ref, state.key);
              const url = await cacheUrl(env, objectKey, 'PUT');
              const r = await runner.runStep({
                number,
                argv: [...SHELLS.bash, saveScript(state.paths, state.key)],
                cwd: WORKSPACE,
                env: { CACHE_URL: url, PATH: DEFAULT_PATH, HOME: '/root' },
                timeoutMs: 25 * 60_000,
                masks: [url],
              });
              log = r.log;
              if (r.exitCode !== 0)
                log +=
                  '\nWarning: the cache could not be saved; the job is unaffected.';
              else await enforceCacheLimit(env, ctx.repoId);
            } catch (e) {
              admissionRefused = e instanceof RunnerAdmissionError;
              log =
                e instanceof RunnerAdmissionError
                  ? `Error: ${e.message}`
                  : `Warning: the cache could not be saved: ${e instanceof Error ? e.message : String(e)}`;
            }
          }
          return persistState(async () => {
            await putLog(env, ctx, job.id, number, log);
            // Cache upload is best effort; inability to retain masks still fails closed.
            await setStep(db, job.id, number, {
              status: 'completed',
              conclusion: admissionRefused
                ? 'failure'
                : ran
                  ? 'success'
                  : 'skipped',
              completedAt: new Date(),
              logR2Key: logKey(ctx.repoId, ctx.runId, job.id, number),
            });
            if (admissionRefused)
              return { unavailable: true, preparation: true } as const;
            return sealState(
              env,
              ctx.repoId,
              ctx.runId,
              `${name}:post:${number}`,
              { masks: persistedMasks(masks) }
            );
          });
        }
      )
      .then(async (saved) => {
        const state = await openState<{ masks: string[] }>(
          env,
          ctx.repoId,
          ctx.runId,
          `${name}:post:${number}`,
          saved
        );
        rememberMasks(ctx.runId, masks, state.masks);
      })
      .catch((error: unknown) => {
        if (error instanceof StateHydrationError) {
          stateError = error.message;
          jobStatus = 'failure';
          return;
        }
        // Interrupted mid-save: the job already finished, so record the miss and move on.
        return step.do(`${name}:post:${number}:interrupted`, async () => {
          await putLog(
            env,
            ctx,
            job.id,
            number,
            'Warning: the runner was interrupted while saving the cache; the job is unaffected.'
          );
          await setStep(db, job.id, number, {
            status: 'completed',
            conclusion: 'skipped',
            completedAt: new Date(),
            logR2Key: logKey(ctx.repoId, ctx.runId, job.id, number),
          });
          return true;
        });
      });
  }

  // ── Complete job ──
  const completed = await step.do(`${name}:complete`, async () => {
    // Retrying this durable cleanup cannot replay completed commands. Until
    // destruction succeeds the job remains in progress and keeps its reservation.
    await runner.destroy();
    await runnersStopped(db, [job.id]);
    const outputs: Record<string, string> = {};
    const withheld: string[] = [];
    for (const [k, v] of Object.entries(stateError ? {} : def.outputs)) {
      try {
        outputs[k] = interpolate(v, exprCtx({ steps }));
      } catch {
        outputs[k] = '';
      }
      // As on GitHub: an output that may carry a secret doesn't reach other jobs.
      if (masks.some((m) => m && outputs[k].includes(m))) {
        outputs[k] = '';
        withheld.push(k);
      }
    }
    const jobContinue =
      typeof def.continueOnError === 'string'
        ? safeTruthy(def.continueOnError, exprCtx())
        : def.continueOnError;
    const result: Conclusion =
      stateError || (jobStatus === 'failure' && !jobContinue)
        ? 'failure'
        : 'success';
    const now = new Date();
    const saved = await persistState(async () => {
      await putLog(
        env,
        ctx,
        job.id,
        lastStep,
        [
          ...(stateError
            ? [`Error: ${stateError}`, 'Completed commands were not retried.']
            : []),
          ...withheld.map(
            (k) =>
              `Warning: skipped the job output ${k}: it may contain a secret.`
          ),
          'Cleaning up: the runner was stopped and its disk discarded.',
        ].join('\n')
      );
      await setStep(db, job.id, lastStep, {
        status: 'completed',
        conclusion: 'success',
        startedAt: now,
        completedAt: now,
        logR2Key: logKey(ctx.repoId, ctx.runId, job.id, lastStep),
      });
      await db
        .update(workflowJobs)
        .set({
          status: 'completed',
          conclusion: jobStatus === 'failure' ? 'failure' : 'success',
          completedAt: now,
        })
        .where(and(eq(workflowJobs.id, job.id), activeRunForJob(db, job.id)));
      return sealState(env, ctx.repoId, ctx.runId, `${name}:complete`, {
        key: def.key,
        result,
        outputs,
        ...(stateError
          ? { error: stateError }
          : setupError && {
              error: `Job "${def.key}" could not start its runner: ${setupError}`,
            }),
      } satisfies JobOutcome);
    });
    // persistState turns log/state storage errors into durable markers. In that case
    // the normal completion write may not have run, so clear D1 capacity before release too.
    if ('unavailable' in saved)
      await db
        .update(workflowJobs)
        .set({
          status: 'completed',
          conclusion: 'failure',
          completedAt: now,
        })
        .where(and(eq(workflowJobs.id, job.id), activeRunForJob(db, job.id)));
    // Cancellation may fence the run while a command or its cleanup was in flight.
    // Its normal writes deliberately refuse to revive the run; now that this
    // container is confirmed stopped, finish this job without touching other jobs.
    const run = await db
      .select({
        status: workflowRuns.status,
        conclusion: workflowRuns.conclusion,
      })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, ctx.runId))
      .get();
    if (!run || run.status === 'completed')
      await markStoppedJob(db, job.id, run?.conclusion ?? 'cancelled');
    // Publish the D1 completion before waking the next queue holder.
    await releaseSlot(env, job.id);
    return saved;
  });
  try {
    return await openState<JobOutcome>(
      env,
      ctx.repoId,
      ctx.runId,
      `${name}:complete`,
      completed
    );
  } catch (error) {
    if (!(error instanceof StateHydrationError)) throw error;
    await step.do(`${name}:state-unavailable`, async () => {
      await db
        .update(workflowJobs)
        .set({
          status: 'completed',
          conclusion: 'failure',
          completedAt: new Date(),
        })
        .where(and(eq(workflowJobs.id, job.id), activeRunForJob(db, job.id)));
      await putLog(
        env,
        ctx,
        job.id,
        lastStep,
        `Error: ${error.message}\nCompleted commands were not retried.`
      ).catch(() => {}); // An R2 outage must not prevent the durable failure record.
      await setStep(db, job.id, lastStep, {
        status: 'completed',
        conclusion: 'failure',
        completedAt: new Date(),
      });
      return true;
    });
    return {
      key: def.key,
      result: 'failure',
      outputs: {},
      error: error.message,
    };
  }
}

interface AttemptState {
  jobStatus: JobStatus;
  steps: Record<string, Value>;
  /** What each caching step restored, for its post step. */
  caches: Map<number, CacheState>;
  /** Each JavaScript action's post entry point, with what its main step saved to $GITHUB_STATE. */
  actionPosts: Map<number, ActionPost>;
  /** Why Set up job failed, when the runner never started. */
  setupError?: string;
  /** A completed command's result cannot be restored; fail without restarting its side effects. */
  stateError?: string;
  /** The step whose runner went away, when this attempt should be restarted. */
  interrupted?: { number: number; name: string; message: string };
}

/**
 * Sets up the runner and runs the job's steps once. Returns early with `interrupted` when the
 * platform stops the runner under a step, unless `final` is set: then that step fails with the
 * reason and the remaining steps are skipped.
 */
async function runAttempt(
  deps: ExecutorDeps,
  ctx: RunContext,
  wf: WorkflowDef,
  def: JobDef,
  job: RunContext['jobs'][number],
  runner: GuardedRunner,
  masks: string[],
  exprCtx: (extra?: Record<string, Value>) => Record<string, Value>,
  name: string,
  restartNote: string | null,
  final: number | null
): Promise<AttemptState> {
  const { db, step, env } = deps;
  const jobTimeoutMs = def.timeoutMinutes * 60_000;
  const deadline = Date.now() + jobTimeoutMs;
  const caches = new Map<number, CacheState>();
  const actionPosts = new Map<number, ActionPost>();
  // ── Set up job ──
  // The slot's reclaim deadline counts from the container's start, not the grant. Its own step,
  // so a failed mark is retried without booting twice, and a final failure never fails the job.
  if (queueConfigured(env))
    await step
      .do(
        `${name}:queue:started`,
        {
          retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' },
          timeout: '1 minute',
        },
        async () => {
          await markStarted(env, job.id);
          return true;
        }
      )
      .catch((err) =>
        console.warn('[actions] could not mark slot started', job.id, err)
      );
  const setupResult = await step
    .do(
      `${name}:setup`,
      {
        retries: { limit: 2, delay: '10 seconds', backoff: 'constant' },
        timeout: '10 minutes',
      },
      async () => {
        const now = new Date();
        await db
          .update(workflowJobs)
          .set({ status: 'in_progress', startedAt: now })
          .where(and(eq(workflowJobs.id, job.id), activeRunForJob(db, job.id)));
        if (
          !(await setStep(db, job.id, 1, {
            status: 'in_progress',
            startedAt: now,
          }))
        )
          return { ok: false, error: 'The run already completed.' };
        let log: string;
        let ok = true;
        let error: string | undefined;
        try {
          const size = instanceTypeFor(job.runsOn);
          // Usage & cost: the container is billed from boot until destroy.
          await runnerStarted(db, {
            id: `${job.id}:${/:attempt:(\d+)$/.exec(name)?.[1] ?? '1'}`,
            jobId: job.id,
            repositoryId: ctx.repoId,
            instanceType: size,
            deadlineAt: new Date(Date.now() + jobTimeoutMs + 10 * 60_000),
          });
          const { ms } = await runner.boot(size, jobTimeoutMs);
          log = [
            ...(restartNote ? [restartNote] : []),
            `Runner: CloudForge Actions (${size})`,
            `Labels: ${job.runsOn}`,
            `Image: Debian (trixie) with Node.js, git, and build tools`,
            `Started in ${(ms / 1000).toFixed(1)}s`,
          ].join('\n');
        } catch (e) {
          ok = false;
          error = e instanceof Error ? e.message : String(e);
          log = `${restartNote ?? ''}Could not start the runner: ${error}`;
        }
        await putLog(env, ctx, job.id, 1, log);
        await setStep(db, job.id, 1, {
          status: 'completed',
          conclusion: ok ? 'success' : 'failure',
          completedAt: new Date(),
          logR2Key: logKey(ctx.repoId, ctx.runId, job.id, 1),
        });
        return { ok, error };
      }
    )
    .catch((e: unknown) => ({
      // The step itself failed (it timed out, or the database or log store was unavailable):
      // nothing was logged, so the next step records why.
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      unlogged: true,
    }));
  // A run replayed from before this step returned an object recorded a bare boolean.
  const setup: { ok: boolean; error?: string; unlogged?: boolean } =
    typeof setupResult === 'boolean' ? { ok: setupResult } : setupResult;
  if (setup.unlogged)
    await step.do(`${name}:setup:failed`, async () => {
      await putLog(
        env,
        ctx,
        job.id,
        1,
        `${restartNote ?? ''}Could not start the runner: ${setup.error}`
      );
      await setStep(db, job.id, 1, {
        status: 'completed',
        conclusion: 'failure',
        completedAt: new Date(),
        logR2Key: logKey(ctx.repoId, ctx.runId, job.id, 1),
      });
      return true;
    });

  let jobStatus: JobStatus = setup.ok ? 'success' : 'failure';
  let stateError: string | undefined;
  let runnerGone: string | null = setup.ok ? null : 'The runner did not start.';
  const steps: Record<string, Value> = {};
  let envAdds: Record<string, string> = {};
  let pathAdds: string[] = [];

  for (const [i, s] of def.steps.entries()) {
    const number = i + 2;
    const hashed: Record<string, Value> = {};
    const stepCtx = () => {
      // env layers: workflow → job → GITHUB_ENV → step; each sees the ones before.
      let envCtx: Record<string, string> = {};
      const layer = (vars: Record<string, string>) => {
        const next = { ...envCtx };
        for (const [k, v] of Object.entries(vars))
          next[k] = interpolate(
            v,
            exprCtx({ env: envCtx, steps, [HASH_FILES]: hashed })
          );
        envCtx = next;
      };
      layer(wf.env);
      layer(def.env);
      envCtx = { ...envCtx, ...envAdds };
      layer(s.env);
      return {
        env: envCtx,
        ctx: exprCtx({
          env: envCtx,
          steps,
          job: { status: jobStatus },
          [HASH_FILES]: hashed,
        }),
      };
    };

    let run = false;
    let prepared: {
      env: Record<string, string>;
      ctx: Record<string, Value>;
    } | null = null;
    let prepError: string | null = null;
    let hashAdmissionRefused = false;
    if (!runnerGone)
      try {
        await resolveHashFiles(
          hashed,
          () => {
            const p = stepCtx();
            if (!evaluateCondition(s.if, p.ctx, { status: jobStatus })) return;
            for (const template of stepTemplates(s))
              interpolate(template, p.ctx);
          },
          async (patterns, follow) => {
            const result = await step.do(
              `${name}:step:${number}:hashFiles:${await sha256Hex(hashFilesKey(patterns, follow))}`,
              { ...NO_RETRY, timeout: '3 minutes' },
              async () => {
                try {
                  return await runner.hashFiles(patterns, follow);
                } catch (error) {
                  // Persist terminal control flow as data; Workflow/RPC error prototypes do not survive replay.
                  if (error instanceof RunnerAdmissionError)
                    return { refused: 'runtime-admission' } as const;
                  throw error;
                }
              }
            );
            if (typeof result !== 'string')
              throw new RunnerAdmissionError(
                'CloudForge runtime admission refused; the command was not started.'
              );
            return result;
          }
        );
      } catch (error) {
        hashAdmissionRefused = error instanceof RunnerAdmissionError;
        prepError = mask(
          error instanceof Error ? error.message : String(error),
          masks
        );
      }
    try {
      if (prepError) throw new Error(prepError);
      prepared = stepCtx();
      run = evaluateCondition(s.if, prepared.ctx, { status: jobStatus });
    } catch (e) {
      prepError = e instanceof Error ? e.message : String(e);
      // A terminal refusal must be recorded even if an earlier command has already failed.
      run = hashAdmissionRefused || jobStatus === 'success';
    }
    if (Date.now() > deadline && run) {
      prepError = `The job exceeded its timeout of ${def.timeoutMinutes} minutes.`;
    }

    if (runnerGone) run = false;

    let shownName: { name: string } | null = null;
    if (prepared && s.name?.includes('${{'))
      try {
        // Names are stored in D1 and visible independently of the masked job log.
        shownName = { name: mask(interpolate(s.name, prepared.ctx), masks) };
      } catch {
        // Keep the planned name when its expression is unavailable.
      }

    if (!run) {
      await step.do(`${name}:step:${number}:skip`, async () => {
        const now = new Date();
        await setStep(db, job.id, number, {
          status: 'completed',
          conclusion: 'skipped',
          completedAt: now,
          ...shownName,
        });
        return true;
      });
      if (s.id)
        steps[s.id] = {
          outcome: 'skipped',
          conclusion: 'skipped',
          outputs: {},
        };
      continue;
    }

    const result = await step
      .do(
        `${name}:step:${number}`,
        {
          ...NO_RETRY,
          timeout: `${Math.min(s.timeoutMinutes ?? def.timeoutMinutes, def.timeoutMinutes) + 5} minutes`,
        },
        async () =>
          executionState(async () => {
            if (hashAdmissionRefused)
              throw new RunnerAdmissionError(
                'CloudForge runtime admission refused; the command was not started.'
              );
            if (
              !(await setStep(db, job.id, number, {
                status: 'in_progress',
                startedAt: new Date(),
                ...shownName,
              }))
            )
              return { unavailable: true, preparation: true } as const;
            let exitCode = 1;
            let log = '';
            let out: {
              outputs: Record<string, string>;
              envAdds: Record<string, string>;
              pathAdds: string[];
            } = {
              outputs: {},
              envAdds: {},
              pathAdds: [],
            };
            let cache: CacheState | null = null;
            let post: ActionPost | null = null;
            if (prepError || !prepared) {
              log = `Error: ${prepError}`;
            } else {
              const cmd = await buildCommand(env, ctx, wf, def, s, prepared, {
                number,
                jobId: job.id,
                envAdds,
                pathAdds,
                remainingMs: deadline - Date.now(),
                db,
                relevance: deps.relevance ?? defaultRelevance(env),
              });
              if ('error' in cmd) log = `Error: ${cmd.error}`;
              else if ('composite' in cmd) {
                const r = await runComposite(
                  env,
                  ctx,
                  wf,
                  def,
                  prepared,
                  {
                    number,
                    jobId: job.id,
                    envAdds,
                    pathAdds,
                    remainingMs: deadline - Date.now(),
                    db,
                    relevance: deps.relevance ?? defaultRelevance(env),
                  },
                  runner,
                  cmd.composite
                );
                exitCode = r.exitCode;
                log = r.log;
                out = {
                  outputs: r.outputs,
                  envAdds: r.envAdds,
                  pathAdds: r.pathAdds,
                };
              } else {
                cache = cmd.cache ?? null;
                const r = await runner.runStep(cmd.request);
                if (cmd.post) post = { ...cmd.post, state: r.state ?? {} };
                if (r.interrupted)
                  throw new RunnerInterruptedError(r.interrupted);
                exitCode = r.exitCode;
                log = (cmd.preamble ? cmd.preamble + '\n' : '') + r.log;
                if (exitCode !== 0)
                  log += `\nError: Process completed with exit code ${exitCode}.`;
                out = {
                  outputs: r.outputs,
                  envAdds: r.envAdds,
                  pathAdds: r.pathAdds,
                };
              }
            }
            const outcome: Conclusion = exitCode === 0 ? 'success' : 'failure';
            return persistState(async () => {
              await putLog(env, ctx, job.id, number, log);
              const state = { outcome, ...out, cache, post };
              return sealState(
                env,
                ctx.repoId,
                ctx.runId,
                `${name}:step:${number}`,
                { ...state, masks: persistedMasks(masks, state) }
              );
            });
          })
      )
      .then((saved) =>
        openState<{
          outcome: Conclusion;
          outputs: Record<string, string>;
          envAdds: Record<string, string>;
          pathAdds: string[];
          cache: CacheState | null;
          post: ActionPost | null;
          masks: string[];
        }>(env, ctx.repoId, ctx.runId, `${name}:step:${number}`, saved)
      )
      .catch((e: unknown) => ({
        outcome: 'failure' as Conclusion,
        outputs: {},
        envAdds: {},
        pathAdds: [],
        cache: null,
        post: null,
        masks: [] as string[],
        crash: e instanceof Error ? e.message : String(e),
        hydrationFailure: e instanceof StateHydrationError,
      }));
    rememberMasks(ctx.runId, masks, result.masks);
    if ('crash' in result && !result.hydrationFailure && final === null)
      return {
        jobStatus,
        steps,
        caches,
        actionPosts,
        interrupted: {
          number,
          name: stepDisplayName(s),
          message: result.crash,
        },
      };
    if ('crash' in result) runnerGone = result.crash;
    if ('crash' in result && result.hydrationFailure) stateError = result.crash;
    if (result.cache && result.outcome === 'success')
      caches.set(i, result.cache);
    if (result.post) actionPosts.set(i, result.post);

    const continueOnError =
      typeof s.continueOnError === 'string'
        ? safeTruthy(s.continueOnError, prepared?.ctx ?? exprCtx())
        : s.continueOnError;
    const conclusion: Conclusion =
      !stateError && result.outcome === 'failure' && continueOnError
        ? 'success'
        : result.outcome;
    await step.do(`${name}:step:${number}:done`, async () => {
      if ('crash' in result)
        await putLog(
          env,
          ctx,
          job.id,
          number,
          `Error: ${result.crash}` +
            (final && !result.hydrationFailure
              ? `\nThe runner was interrupted on all ${final} attempts, so the job was not restarted again.`
              : '')
        ).catch(() => {}); // Diagnostics are best effort after an execution/state failure.
      await setStep(db, job.id, number, {
        status: 'completed',
        conclusion,
        completedAt: new Date(),
        logR2Key: logKey(ctx.repoId, ctx.runId, job.id, number),
      });
      return true;
    });
    if (s.id)
      steps[s.id] = {
        outcome: result.outcome,
        conclusion,
        outputs: result.outputs,
      };
    envAdds = { ...envAdds, ...result.envAdds };
    pathAdds = [...result.pathAdds, ...pathAdds];
    if (conclusion === 'failure') jobStatus = 'failure';
  }
  return {
    jobStatus,
    steps,
    caches,
    actionPosts,
    setupError: setup.error,
    stateError,
  };
}

function safeTruthy(expr: string, ctx: Record<string, Value>) {
  try {
    const m = /^\$\{\{([\s\S]*)\}\}$/.exec(expr.trim());
    return truthy(evaluate(m ? m[1] : expr, ctx));
  } catch {
    return false;
  }
}

/** Bound container work per step while allowing dependent/nested expressions to resolve in order. */
async function resolveHashFiles(
  table: Record<string, Value>,
  evaluateAll: () => void,
  compute: (patterns: string[], follow: boolean) => Promise<string>
): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      evaluateAll();
      return;
    } catch (error) {
      if (!(error instanceof HashFilesNeeded)) return;
      if (i >= 32)
        throw new ExpressionError(
          'A step may use at most 32 distinct hashFiles() calls.'
        );
      const key = hashFilesKey(error.patterns, error.follow);
      if (Object.hasOwn(table, key)) throw error;
      table[key] = await compute(error.patterns, error.follow);
    }
  }
}

function stepTemplates(s: StepDef): string[] {
  return [
    s.name,
    s.run,
    s.workingDirectory,
    typeof s.continueOnError === 'string' ? s.continueOnError : undefined,
    ...Object.values(s.with),
  ].filter((s): s is string => typeof s === 'string' && s.includes('${{'));
}

async function putLog(
  env: CloudflareBindings,
  ctx: RunContext,
  jobId: string,
  number: number,
  text: string
) {
  await env.ACTIONS_LOGS.put(
    logKey(ctx.repoId, ctx.runId, jobId, number),
    mask(text, runMasks.get(ctx.runId) ?? []),
    {
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    }
  );
}

/** Shells a `run:` step can use, as argv prefixes; the script is the last argument. */
const SHELLS: Record<string, string[]> = {
  bash: ['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c'],
  sh: ['sh', '-e', '-c'],
  python: ['python3', '-c'],
  node: ['node', '-e'],
};

function resolveDir(dir: string | undefined): string {
  if (!dir) return WORKSPACE;
  return dir.startsWith('/')
    ? dir
    : `${WORKSPACE}/${dir.replace(/^\.\/?/, '')}`;
}

async function buildCommand(
  env: CloudflareBindings,
  ctx: RunContext,
  wf: WorkflowDef,
  def: JobDef,
  s: StepDef,
  prepared: { env: Record<string, string>; ctx: Record<string, Value> },
  state: {
    number: number;
    /** The job's workflow_jobs id (artifact keys). */
    jobId: string;
    envAdds: Record<string, string>;
    pathAdds: string[];
    remainingMs: number;
    db: Db;
    relevance: RelevanceModelFor;
  }
): Promise<
  | {
      request: StepRequest;
      preamble?: string;
      cache?: CacheState;
      post?: ActionPost;
    }
  | { composite: CompositeCall }
  | { error: string }
> {
  const timeoutMs = Math.max(
    1000,
    Math.min(
      state.remainingMs,
      (s.timeoutMinutes ?? def.timeoutMinutes) * 60_000
    )
  );
  const g = prepared.ctx.github as Record<string, Value>;
  const baseEnv: Record<string, string> = {
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    CLOUDFORGE_ACTIONS: 'true',
    HOME: '/root',
    GITHUB_WORKSPACE: WORKSPACE,
    GITHUB_SHA: ctx.headSha,
    GITHUB_REF: ctx.ref,
    GITHUB_REF_NAME: String(g.ref_name),
    GITHUB_REF_TYPE: String(g.ref_type),
    GITHUB_REPOSITORY: ctx.repoFullName,
    GITHUB_REPOSITORY_OWNER: ctx.repoFullName.split('/')[0],
    GITHUB_ACTOR: ctx.actor,
    GITHUB_EVENT_NAME: ctx.event,
    GITHUB_BASE_REF: String(g.base_ref),
    GITHUB_HEAD_REF: String(g.head_ref),
    GITHUB_RUN_ID: ctx.runId,
    GITHUB_RUN_NUMBER: String(ctx.runNumber),
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_JOB: def.key,
    GITHUB_WORKFLOW: wf.name ?? ctx.workflowPath,
    GITHUB_SERVER_URL: ctx.serverUrl,
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    RUNNER_TEMP: '/tmp',
    PATH: [...state.pathAdds, DEFAULT_PATH].join(':'),
  };
  const stepEnv = {
    ...baseEnv,
    ...prepared.env,
    GITHUB_EVENT_PATH: EVENT_PATH,
  };

  try {
    if (s.run !== undefined) {
      const shell = s.shell ?? def.shell ?? wf.shell ?? 'bash';
      const argv = SHELLS[shell];
      if (!argv)
        return {
          error: `shell: ${shell} is not supported. Use bash, sh, python, or node.`,
        };
      const script = interpolate(s.run, prepared.ctx);
      return {
        request: {
          number: state.number,
          argv: [...argv, script],
          cwd: resolveDir(
            s.workingDirectory ?? def.workingDirectory ?? wf.workingDirectory
          ),
          env: stepEnv,
          timeoutMs,
          masks: [],
        },
      };
    }

    const uses = s.uses!;
    const [action] = uses.split('@');
    const withArgs: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.with))
      withArgs[k] = interpolate(v, prepared.ctx);

    if (action === 'actions/checkout') {
      if (withArgs.repository && withArgs.repository !== ctx.repoFullName)
        return {
          error: 'actions/checkout can only check out this repository.',
        };
      const client = new ArtifactsRepoClient(env.ARTIFACTS, ctx.artifactsName);
      const [remote, token] = await Promise.all([
        client.remote(),
        client.token('read', { fresh: true }),
      ]);
      const depth = Number(withArgs['fetch-depth'] ?? '1');
      const target = withArgs.ref || ctx.headSha;
      const dest = resolveDir(withArgs.path);
      const branch = ctx.ref.startsWith('refs/heads/')
        ? ctx.ref.slice('refs/heads/'.length)
        : '';
      const fetchSpec =
        depth === 0
          ? `"+refs/heads/*:refs/remotes/origin/*" "+refs/tags/*:refs/tags/*"`
          : `"$TARGET"`;
      const script = [
        `mkdir -p "$DEST" && cd "$DEST"`,
        `git init -q . && git config --global --add safe.directory "$DEST"`,
        `git remote add origin "$PUBLIC_URL" 2>/dev/null || git remote set-url origin "$PUBLIC_URL"`,
        `echo "Fetching $GITHUB_REPOSITORY at $TARGET"`,
        `git -c http.extraHeader="Authorization: Bearer $CLOUDFORGE_TOKEN" fetch -q --no-tags ${depth > 0 ? `--depth ${depth}` : ''} "$REMOTE" ${fetchSpec}`,
        depth === 0
          ? `git checkout -q --force "$TARGET"`
          : `git checkout -q --force FETCH_HEAD`,
        branch && !withArgs.ref ? `git checkout -q -B "$BRANCH"` : '',
        `git log -1 --format='HEAD is now at %h %s'`,
      ]
        .filter(Boolean)
        .join('\n');
      return {
        request: {
          number: state.number,
          argv: [...SHELLS.bash, script],
          cwd: '/',
          env: {
            ...stepEnv,
            CLOUDFORGE_TOKEN: token,
            REMOTE: remote,
            PUBLIC_URL: `${ctx.serverUrl}/${ctx.repoFullName}.git`,
            TARGET: target,
            DEST: dest,
            BRANCH: branch,
          },
          timeoutMs,
          masks: [token],
        },
      };
    }

    if (action === 'actions/setup-node') {
      // Uses the image's preinstalled Node.js; no per-job download.
      const requested = (withArgs['node-version'] ?? '').replace(/^v/, '');
      const lines = [
        'echo "Using the preinstalled Node.js $(node -v), npm $(npm -v)"',
        ...(requested
          ? [
              `case "$(node -v)" in v${requested.replace(/[^0-9.]/g, '').replace(/\.x$/, '')}*) ;; *) echo ${quoteSh(`Note: node-version ${requested} was requested; CloudForge runners provide the preinstalled Node.js instead.`)} ;; esac`,
            ]
          : []),
      ];
      let cache: CacheState | undefined;
      const env2: Record<string, string> = { ...stepEnv };
      const masks: string[] = [];
      const manager = withArgs.cache?.trim();
      if (manager) {
        const restore = await prepareRestore(env, ctx, {
          paths: [`${WORKSPACE}/node_modules`],
          key: async () => {
            const k = await nodeModulesKey(
              gitForRun(env, ctx),
              ctx.headSha,
              manager,
              RUNNER_NODE_MAJOR,
              withArgs['cache-dependency-path']
            );
            return 'error' in k ? k : { key: k.key };
          },
          restoreKeys: [],
          label: 'node_modules',
        });
        lines.push(restore.script);
        if (restore.url) {
          env2.CACHE_URL = restore.url;
          masks.push(restore.url);
        }
        cache = restore.state ?? undefined;
      }
      return {
        request: {
          number: state.number,
          argv: [...SHELLS.bash, lines.join('\n')],
          cwd: WORKSPACE,
          env: env2,
          timeoutMs,
          masks,
        },
        cache,
      };
    }

    if (action === 'actions/cache') {
      const paths = absolutePaths((withArgs.path ?? '').split('\n'), WORKSPACE);
      const key = withArgs.key?.trim();
      if (!paths.length || !key)
        return { error: 'actions/cache needs `path` and `key`.' };
      const restore = await prepareRestore(env, ctx, {
        paths,
        key: async () => ({ key }),
        restoreKeys: (withArgs['restore-keys'] ?? '')
          .split('\n')
          .map((k) => k.trim())
          .filter(Boolean),
        label: key,
      });
      return {
        request: {
          number: state.number,
          argv: [...SHELLS.bash, restore.script],
          cwd: WORKSPACE,
          env: restore.url ? { ...stepEnv, CACHE_URL: restore.url } : stepEnv,
          timeoutMs,
          masks: restore.url ? [restore.url] : [],
        },
        cache: restore.state ?? undefined,
      };
    }

    if (action === 'actions/upload-artifact') {
      if (!cacheConfigured(env)) return { error: ARTIFACTS_UNAVAILABLE };
      const name = withArgs.name?.trim() || 'artifact';
      const bad = artifactNameError(name);
      if (bad) return { error: bad };
      const paths = (withArgs.path ?? '')
        .split('\n')
        .map((p) => p.trim())
        .filter(Boolean);
      if (!paths.length)
        return { error: 'actions/upload-artifact needs `path`.' };
      const ifNoFiles = withArgs['if-no-files-found']?.trim() || 'warn';
      if (!['warn', 'error', 'ignore'].includes(ifNoFiles))
        return {
          error: `if-no-files-found must be warn, error or ignore, not '${ifNoFiles}'.`,
        };
      const level = withArgs['compression-level']?.trim() || '6';
      if (!/^[0-9]$/.test(level))
        return { error: 'compression-level must be a number from 0 to 9.' };
      const objectKey = artifactObjectKey(
        ctx.repoId,
        ctx.runId,
        name,
        state.jobId,
        state.number
      );
      // This step's own earlier upload (a restarted job) is simply replaced; another step's needs overwrite.
      const others = (
        await artifactObjects(env, ctx.repoId, ctx.runId, name)
      ).filter((k) => k !== objectKey);
      if (others.length) {
        if (withArgs.overwrite?.trim() !== 'true')
          return {
            error: `An artifact named '${name}' was already uploaded in this run. Use another name, or set \`overwrite: true\` to replace it.`,
          };
        await env.ACTIONS_CACHE.delete(others);
      }
      const url = await cacheUrl(env, objectKey, 'PUT');
      return {
        request: {
          number: state.number,
          argv: [
            ...SHELLS.bash,
            uploadScript({
              id: keySegment(name),
              url: `${ctx.serverUrl}/api/repos/${ctx.repoFullName}/actions/runs/${ctx.runNumber}/artifacts/${encodeURIComponent(name)}/zip`,
              retentionDays: withArgs['retention-days']?.trim(),
            }),
          ],
          cwd: WORKSPACE,
          env: {
            ...stepEnv,
            ARTIFACT_URL: url,
            ARTIFACT_NAME: name,
            ARTIFACT_PATHS: paths.join('\n'),
            ARTIFACT_IF_NO_FILES: ifNoFiles,
            ARTIFACT_LEVEL: level,
            ARTIFACT_HIDDEN: String(
              withArgs['include-hidden-files']?.trim() === 'true'
            ),
          },
          timeoutMs,
          masks: [url],
        },
      };
    }

    if (action === 'actions/download-artifact') {
      if (!cacheConfigured(env)) return { error: ARTIFACTS_UNAVAILABLE };
      const runIdArg = withArgs['run-id']?.trim();
      const repoArg = withArgs.repository?.trim();
      if (
        (runIdArg && runIdArg !== ctx.runId) ||
        (repoArg && repoArg !== ctx.repoFullName)
      )
        return {
          error:
            'actions/download-artifact can only download artifacts uploaded earlier in this run.',
        };
      const all = await listRunArtifacts(env, ctx.repoId, ctx.runId);
      const pathArg = withArgs.path?.trim();
      const dest = (
        (pathArg && absolutePaths([pathArg], WORKSPACE)[0]) ||
        WORKSPACE
      ).replace(/(.)\/+$/, '$1');
      const name = withArgs.name?.trim();
      let picked: { a: (typeof all)[number]; dir: string }[];
      if (name) {
        const a = all.find((x) => x.name === name);
        if (!a)
          return {
            error: `Artifact '${name}' was not found in this run. ${
              all.length
                ? `It has: ${all.map((x) => x.name).join(', ')}.`
                : 'It has no artifacts yet (upload-artifact in a job this one `needs`).'
            }`,
          };
        picked = [{ a, dir: dest }];
      } else {
        const ids = (withArgs['artifact-ids'] ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        const pattern = withArgs.pattern?.trim();
        const matchesPattern = pattern ? compileActionGlob(pattern) : null;
        const merge = withArgs['merge-multiple']?.trim() === 'true';
        picked = all
          .filter(
            (a) =>
              (!ids.length || ids.includes(a.id)) &&
              (!matchesPattern || matchesPattern(a.name))
          )
          .map((a) => ({ a, dir: merge ? dest : `${dest}/${a.name}` }));
      }
      const urls = await Promise.all(
        picked.map((p) => cacheUrl(env, p.a.objectKey, 'GET'))
      );
      return {
        request: {
          number: state.number,
          argv: [
            ...SHELLS.bash,
            downloadScript(
              picked.map((p) => ({ name: p.a.name, dir: p.dir })),
              dest
            ),
          ],
          cwd: WORKSPACE,
          env: {
            ...stepEnv,
            ...Object.fromEntries(urls.map((u, i) => [`ARTIFACT_URL_${i}`, u])),
          },
          timeoutMs,
          masks: urls,
        },
      };
    }

    if (action === RELEVANCE_ACTION) {
      if (uses !== `${RELEVANCE_ACTION}@${RELEVANCE_VERSION}`)
        return { error: `Use ${RELEVANCE_ACTION}@${RELEVANCE_VERSION}.` };
      let inputs: RelevanceInputs;
      try {
        inputs = parseRelevanceInputs(withArgs);
      } catch (e) {
        if (e instanceof RelevanceInputError)
          return { error: `${RELEVANCE_ACTION}: ${e.message}` };
        throw e;
      }
      // Decided here, in the Worker (the change, the review, Clef); the runner prints it.
      const rc = await relevanceContext(env, state.db, ctx);
      const decision = await decideRelevance(
        inputs,
        rc,
        state.relevance({
          repositoryId: ctx.repoId,
          pullRequestId: rc.pullRequestId,
        })
      );
      return {
        request: {
          number: state.number,
          argv: [...SHELLS.bash, relevanceScript(decision)],
          cwd: WORKSPACE,
          env: stepEnv,
          timeoutMs,
          masks: [],
        },
      };
    }

    // Not built in: a JavaScript or composite action from GitHub or the repository (remote.ts).
    let remote: ActionRef | null;
    try {
      remote = parseUses(uses);
    } catch (e) {
      if (e instanceof ActionError) return { error: e.message };
      throw e;
    }
    if (!remote)
      return { error: `\`uses: ${uses}\` needs a version, like ${action}@v1.` };
    let meta: ActionMeta;
    try {
      meta = await actionMeta(env, ctx, remote);
    } catch (e) {
      if (e instanceof ActionError) return { error: e.message };
      throw e;
    }
    const inputs = actionInputs(meta, withArgs, prepared.ctx);
    if (meta.using === 'composite')
      return { composite: { ref: remote, meta, inputs } };
    const actionEnv: Record<string, string> = {
      ...stepEnv,
      ...Object.fromEntries(
        Object.entries(inputs).map(([k, v]) => [inputVar(k), v])
      ),
      GITHUB_ACTION:
        s.id ?? `__${refLabel(remote).replace(/[^A-Za-z0-9]+/g, '_')}`,
      GITHUB_ACTION_PATH: actionDir(remote, WORKSPACE),
      GITHUB_ACTION_REPOSITORY:
        remote.kind === 'github'
          ? `${remote.owner}/${remote.repo}`
          : ctx.repoFullName,
      GITHUB_ACTION_REF: remote.kind === 'github' ? remote.ref : '',
      RUNNER_TOOL_CACHE: TOOL_CACHE,
    };
    const entries = [...(meta.pre ? [meta.pre] : []), meta.main];
    const r = remote;
    return {
      request: {
        number: state.number,
        argv: [
          ...SHELLS.bash,
          entries.map((e) => nodeScript(r, WORKSPACE, e)).join('\n'),
        ],
        cwd: WORKSPACE,
        env: actionEnv,
        timeoutMs,
        masks: [],
      },
      ...(meta.post && {
        post: {
          argv: [...SHELLS.bash, nodeScript(r, WORKSPACE, meta.post)],
          cwd: WORKSPACE,
          env: actionEnv,
          postIf: meta.postIf,
          label: refLabel(r),
          state: {},
        },
      }),
    };
  } catch (e) {
    if (e instanceof ExpressionError) return { error: e.message };
    throw e;
  }
}

// ── cache ────────────────────────────────────────────────────────────────────

/** A caching step's restore; its post step saves under `key` unless `exact`. */
export type CacheState = { key: string; paths: string[]; exact: boolean };

const quoteSh = (t: string) => `'${t.replace(/'/g, `'\\''`)}'`;

function gitForRun(env: CloudflareBindings, ctx: RunContext) {
  return new GitService(
    new ArtifactsRepoClient(env.ARTIFACTS, ctx.artifactsName)
  );
}

/**
 * Restore script, its pre-signed URL, and post-step state.
 * Misses never fail the step; `cache-hit` is always set.
 */
async function prepareRestore(
  env: CloudflareBindings,
  ctx: RunContext,
  opts: {
    paths: string[];
    key: () => Promise<{ key: string } | { error: string }>;
    restoreKeys: string[];
    label: string;
  }
): Promise<{ script: string; url: string | null; state: CacheState | null }> {
  const say = (t: string, hit = false) =>
    `echo ${quoteSh(t)}\necho "cache-hit=${hit}" >> "$GITHUB_OUTPUT"`;
  if (!cacheConfigured(env))
    return {
      script: say(
        "The Actions cache isn't set up on this server; continuing without it."
      ),
      url: null,
      state: null,
    };
  const k = await opts.key();
  if ('error' in k) return { script: say(k.error), url: null, state: null };
  const refs = [ctx.ref, `refs/heads/${ctx.defaultBranch}`];
  const found = await findCacheEntry(
    env,
    ctx.repoId,
    refs,
    k.key,
    opts.restoreKeys
  );
  const state: CacheState = {
    key: k.key,
    paths: opts.paths,
    exact: !!found?.exact,
  };
  if (!found)
    return { script: say(`Cache not found for ${k.key}`), url: null, state };
  const url = await cacheUrl(env, found.objectKey, 'GET');
  return {
    script:
      restoreScript(
        opts.paths,
        `${found.key} (${Math.round(found.size / 1048576)} MB)`
      ) + `\necho "cache-hit=${found.exact}" >> "$GITHUB_OUTPUT"`,
    url,
    state,
  };
}

// ── Actions that aren't built in (remote.ts) ─────────────────────────────────

/** A JavaScript action's post entry point, prepared with its main step; `state` is what main saved. */
export interface ActionPost {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  postIf: string;
  label: string;
  state: Record<string, string>;
}

/** A composite action to run as one step. */
interface CompositeCall {
  ref: ActionRef;
  meta: Extract<ActionMeta, { using: 'composite' }>;
  inputs: Record<string, string>;
}

/** Where a JavaScript action finds the event payload ($GITHUB_EVENT_PATH). */

/** action.yml of an action, read once per isolate for a while (a tag like @v4 can move, so not forever). */
const metaCache = new Map<string, { at: number; meta: Promise<ActionMeta> }>();
const META_TTL_MS = 10 * 60_000;

/** Forgets the action.yml files read so far (tests). */
export function clearActionMetaCache() {
  metaCache.clear();
}

async function actionMeta(
  env: CloudflareBindings,
  ctx: RunContext,
  r: ActionRef
): Promise<ActionMeta> {
  const key =
    r.kind === 'github'
      ? refLabel(r)
      : `${ctx.artifactsName}:${ctx.headSha}:./${r.path}`;
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit.meta;
  const meta = (async () =>
    parseActionYaml(
      r.kind === 'github'
        ? await fetchGithubActionYaml(r)
        : await localActionYaml(env, ctx, r.path),
      refLabel(r)
    ))();
  metaCache.set(key, { at: Date.now(), meta });
  meta.catch(() => metaCache.delete(key));
  return meta;
}

/** A local action's action.yml, at the commit the run is for. */
async function localActionYaml(
  env: CloudflareBindings,
  ctx: RunContext,
  path: string
): Promise<string> {
  const git = gitForRun(env, ctx);
  for (const file of ['action.yml', 'action.yaml']) {
    const e = await git.entryAt(ctx.headSha, `${path}/${file}`);
    if (e?.type !== 'blob') continue;
    const bytes = await git.blob(e.entry.hash);
    if (bytes) return new TextDecoder().decode(bytes);
  }
  throw new ActionError(
    `./${path} has no action.yml at ${ctx.headSha.slice(0, 7)}.`
  );
}

/** Every input the action declares (`with:` value, else its default, else ''), plus any extra `with:` keys. */
function actionInputs(
  meta: ActionMeta,
  withArgs: Record<string, string>,
  ctx: Record<string, Value>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, inp] of Object.entries(meta.inputs)) {
    if (k in withArgs) out[k] = withArgs[k];
    else if (inp.default !== undefined) {
      try {
        out[k] = interpolate(inp.default, ctx);
      } catch {
        out[k] = '';
      }
    } else out[k] = '';
  }
  for (const [k, v] of Object.entries(withArgs)) if (!(k in out)) out[k] = v;
  return out;
}

const MAX_COMPOSITE_DEPTH = 5;

/**
 * Runs a composite action's steps in order as the one step that uses it. Each step's `if`, `env` and
 * expressions see the action's `inputs`, its own earlier `steps`, and `github.action_path`; what they add to
 * $GITHUB_ENV / $GITHUB_PATH reaches the steps after them and the rest of the job. The action's outputs are
 * evaluated from its steps at the end. Nested actions (JavaScript or composite) run the same way; a nested
 * JavaScript action's post phase, and a nested cache's save, are not run (noted in the log).
 */
async function runComposite(
  env: CloudflareBindings,
  ctx: RunContext,
  wf: WorkflowDef,
  def: JobDef,
  prepared: { env: Record<string, string>; ctx: Record<string, Value> },
  state: Parameters<typeof buildCommand>[6],
  runner: GuardedRunner,
  call: CompositeCall,
  depth = 0
): Promise<{
  exitCode: number;
  log: string;
  outputs: Record<string, string>;
  envAdds: Record<string, string>;
  pathAdds: string[];
}> {
  const logs: string[] = [];
  let envAdds: Record<string, string> = {};
  let pathAdds: string[] = [];
  const done = (exitCode: number, outputs: Record<string, string> = {}) => ({
    exitCode,
    log: logs.join('\n'),
    outputs,
    envAdds,
    pathAdds,
  });
  if (depth >= MAX_COMPOSITE_DEPTH) {
    logs.push(
      `Error: composite actions are nested more than ${MAX_COMPOSITE_DEPTH} levels deep.`
    );
    return done(1);
  }
  const started = Date.now();
  const dir = actionDir(call.ref, WORKSPACE);
  // Its files first: steps often run scripts from github.action_path.
  if (call.ref.kind === 'github') {
    const r = await runner.runStep({
      number: state.number,
      argv: [...SHELLS.bash, `set -e\n${fetchScript(call.ref, WORKSPACE)}`],
      cwd: '/',
      env: { PATH: DEFAULT_PATH, HOME: '/root' },
      timeoutMs: Math.max(60_000, Math.min(state.remainingMs, 10 * 60_000)),
      masks: [],
    });
    if (r.interrupted) throw new RunnerInterruptedError(r.interrupted);
    if (r.log.trim()) logs.push(r.log);
    if (r.exitCode !== 0) {
      logs.push(`Error: could not download ${refLabel(call.ref)}.`);
      return done(r.exitCode);
    }
  }
  const steps: Record<string, Value> = {};
  let status: JobStatus = 'success';
  const outer = prepared.ctx;
  const github = {
    ...(outer.github as Record<string, Value>),
    action_path: dir,
  };
  for (const sub of call.meta.steps) {
    const hashed: Record<string, Value> = {};
    const base = {
      ...outer,
      github,
      inputs: call.inputs,
      steps,
      job: { status },
      [HASH_FILES]: hashed,
    };
    let subEnv: Record<string, string> = { ...prepared.env, ...envAdds };
    let run: boolean;
    let error: string | null = null;
    try {
      await resolveHashFiles(
        hashed,
        () => {
          let env = subEnv;
          for (const [key, value] of Object.entries(sub.env))
            env = { ...env, [key]: interpolate(value, { ...base, env }) };
          const ctx = { ...base, env };
          if (!evaluateCondition(sub.if, ctx, { status })) return;
          for (const template of stepTemplates(sub)) interpolate(template, ctx);
        },
        (patterns, follow) => runner.hashFiles(patterns, follow)
      );
      for (const [k, v] of Object.entries(sub.env))
        subEnv = { ...subEnv, [k]: interpolate(v, { ...base, env: subEnv }) };
      run = evaluateCondition(sub.if, { ...base, env: subEnv }, { status });
    } catch (e) {
      if (e instanceof RunnerAdmissionError) throw e;
      error = e instanceof Error ? e.message : String(e);
      run = status === 'success';
    }
    if (!run) {
      if (sub.id)
        steps[sub.id] = {
          outcome: 'skipped',
          conclusion: 'skipped',
          outputs: {},
        };
      continue;
    }
    const subCtx = { ...base, env: subEnv };
    let label = stepDisplayName(sub);
    try {
      if (sub.name) label = interpolate(sub.name, subCtx);
    } catch {
      // Shown as written.
    }
    logs.push(`▸ ${label}`);
    let exitCode = 1;
    let outputs: Record<string, string> = {};
    if (error) logs.push(`Error: ${error}`);
    else {
      const cmd = await buildCommand(
        env,
        ctx,
        wf,
        def,
        // A composite's run steps name their shell; bash when they don't. Its env is folded in above.
        {
          ...sub,
          env: {},
          shell: sub.run !== undefined ? (sub.shell ?? 'bash') : sub.shell,
        },
        { env: { ...subEnv, GITHUB_ACTION_PATH: dir }, ctx: subCtx },
        {
          ...state,
          envAdds: { ...state.envAdds, ...envAdds },
          pathAdds: [...pathAdds, ...state.pathAdds],
          remainingMs: state.remainingMs - (Date.now() - started),
        }
      );
      if ('error' in cmd) logs.push(`Error: ${cmd.error}`);
      else if ('composite' in cmd) {
        const r = await runComposite(
          env,
          ctx,
          wf,
          def,
          { env: subEnv, ctx: subCtx },
          {
            ...state,
            envAdds: { ...state.envAdds, ...envAdds },
            pathAdds: [...pathAdds, ...state.pathAdds],
            remainingMs: state.remainingMs - (Date.now() - started),
          },
          runner,
          cmd.composite,
          depth + 1
        );
        exitCode = r.exitCode;
        outputs = r.outputs;
        logs.push(r.log);
        envAdds = { ...envAdds, ...r.envAdds };
        pathAdds = [...r.pathAdds, ...pathAdds];
      } else {
        const r = await runner.runStep(cmd.request);
        if (r.interrupted) throw new RunnerInterruptedError(r.interrupted);
        exitCode = r.exitCode;
        outputs = r.outputs;
        logs.push((cmd.preamble ? `${cmd.preamble}\n` : '') + r.log);
        if (exitCode !== 0)
          logs.push(`Error: Process completed with exit code ${exitCode}.`);
        if (cmd.post)
          logs.push(
            `Note: the post phase of ${cmd.post.label} is not run inside a composite action.`
          );
        if (cmd.cache)
          logs.push(
            'Note: a cache inside a composite action is restored but not saved.'
          );
        envAdds = { ...envAdds, ...r.envAdds };
        pathAdds = [...r.pathAdds, ...pathAdds];
      }
    }
    const outcome: Conclusion = exitCode === 0 ? 'success' : 'failure';
    const coe =
      typeof sub.continueOnError === 'string'
        ? safeTruthy(sub.continueOnError, subCtx)
        : sub.continueOnError;
    const conclusion: Conclusion =
      outcome === 'failure' && coe ? 'success' : outcome;
    if (sub.id) steps[sub.id] = { outcome, conclusion, outputs };
    if (conclusion === 'failure') status = 'failure';
  }
  const outputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(call.meta.outputs)) {
    try {
      outputs[k] = interpolate(v, {
        ...outer,
        github,
        inputs: call.inputs,
        steps,
      });
    } catch {
      outputs[k] = '';
    }
  }
  return done(status === 'success' ? 0 : 1, outputs);
}

/**
 * A JavaScript action's Post step: its post entry point, with what main saved to $GITHUB_STATE as STATE_*, when
 * `post-if` holds (always() by default). Skipped when the action has no post entry point or its main step didn't
 * run. Returns whether it failed (which fails the job, as on GitHub).
 */
async function runActionPost(
  deps: ExecutorDeps,
  ctx: RunContext,
  jobId: string,
  name: string,
  number: number,
  runner: JobRunnerApi,
  post: ActionPost | undefined,
  jobStatus: JobStatus,
  exprCtx: Record<string, Value>,
  masks: string[]
): Promise<boolean> {
  const { db, step, env } = deps;
  return step
    .do(
      `${name}:post:${number}`,
      { ...NO_RETRY, timeout: `${POST_STEP_MINUTES} minutes` },
      async () => {
        if (
          !(await setStep(db, jobId, number, {
            status: 'in_progress',
            startedAt: new Date(),
          }))
        )
          return { unavailable: true, preparation: true } as const;
        let log: string;
        let conclusion: Conclusion = 'skipped';
        let run = false;
        let admissionRefused = false;
        if (!post) log = 'Nothing to run: this action has no post step.';
        else {
          try {
            run = evaluateCondition(post.postIf, exprCtx, {
              status: jobStatus,
            });
            log = run ? '' : `Skipped: post-if (${post.postIf}) is false.`;
          } catch (e) {
            log = `Error: post-if: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
        if (post && run) {
          let r: Awaited<ReturnType<JobRunnerApi['runStep']>> | undefined;
          try {
            r = await runner.runStep({
              number,
              argv: post.argv,
              cwd: post.cwd,
              env: {
                ...post.env,
                ...Object.fromEntries(
                  Object.entries(post.state).map(([k, v]) => [`STATE_${k}`, v])
                ),
              },
              timeoutMs: POST_STEP_MINUTES * 60_000,
              masks: [],
            });
          } catch (error) {
            if (!(error instanceof RunnerAdmissionError)) throw error;
            admissionRefused = true;
            log = `Error: ${error.message}`;
            conclusion = 'failure';
          }
          if (r) {
            log = `Post job cleanup for ${post.label}\n${r.log}`;
            conclusion = r.exitCode === 0 ? 'success' : 'failure';
            if (r.exitCode !== 0)
              log += `\nError: Process completed with exit code ${r.exitCode}.`;
          }
        }
        return persistState(async () => {
          await putLog(env, ctx, jobId, number, log);
          await setStep(db, jobId, number, {
            status: 'completed',
            conclusion,
            completedAt: new Date(),
            logR2Key: logKey(ctx.repoId, ctx.runId, jobId, number),
          });
          if (admissionRefused)
            return { unavailable: true, preparation: true } as const;
          return sealState(
            env,
            ctx.repoId,
            ctx.runId,
            `${name}:post:${number}`,
            {
              failed: conclusion === 'failure',
              masks: persistedMasks(masks),
            }
          );
        });
      }
    )
    .then(async (saved) => {
      const result = await openState<{ failed: boolean; masks: string[] }>(
        env,
        ctx.repoId,
        ctx.runId,
        `${name}:post:${number}`,
        saved
      );
      rememberMasks(ctx.runId, masks, result.masks);
      return result.failed;
    })
    .catch((error: unknown) => {
      if (error instanceof StateHydrationError) throw error;
      return step.do(`${name}:post:${number}:interrupted`, async () => {
        await putLog(
          env,
          ctx,
          jobId,
          number,
          'Warning: the runner was interrupted during the post step.'
        );
        await setStep(db, jobId, number, {
          status: 'completed',
          conclusion: 'skipped',
          completedAt: new Date(),
          logR2Key: logKey(ctx.repoId, ctx.runId, jobId, number),
        });
        return false;
      });
    });
}
