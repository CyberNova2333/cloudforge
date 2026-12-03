// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
// This module has no network API. Only the fixed public demo dataset can cross this boundary.
import {
  API_BASE,
  HEAD,
  REPOSITORY,
  author,
  commits,
  diffs,
  getContents,
  issues,
  jobsFor,
  labels,
  pulls,
  refs,
  repo,
  runs,
} from './fixtures.ts';

export class ApiError extends Error {
  status: number;
  body: { error: string };
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = { error: message };
  }
}
function refuse(status = 404): never {
  throw new ApiError(
    status === 405
      ? 'This public demo is read-only. No operation was performed.'
      : 'This request is not part of the fixed public demo.',
    status
  );
}
function request(path: string, init?: RequestInit & { json?: unknown }): URL {
  if ((init?.method ?? 'GET').toUpperCase() !== 'GET') refuse(405);
  if (init?.body != null || init?.json !== undefined) refuse(405);
  if (init?.signal?.aborted)
    throw new DOMException('The request was aborted.', 'AbortError');
  const headers = new Headers(init?.headers);
  if (
    headers.has('authorization') ||
    headers.has('cookie') ||
    (init?.credentials && init.credentials !== 'omit')
  )
    refuse(403);
  if (
    typeof path !== 'string' ||
    !path.startsWith('/api/') ||
    path.includes('\\') ||
    path.includes('#') ||
    /[\u0000-\u001f\u007f]/.test(path) ||
    /(^|\/)\.\.?($|\/)/.test(path.split('?')[0]) ||
    path.split('?')[0].includes('%')
  )
    refuse();
  const url = new URL(path, 'https://public-demo.invalid');
  if (
    url.origin !== 'https://public-demo.invalid' ||
    url.username ||
    url.password
  )
    refuse();
  for (const key of url.searchParams.keys())
    if (
      url.searchParams.getAll(key).length !== 1 ||
      (url.searchParams.get(key)?.length ?? 0) > 200
    )
      refuse(400);
  return url;
}
function params(url: URL, allowed: readonly string[]) {
  for (const key of url.searchParams.keys())
    if (!allowed.includes(key)) refuse(400);
  return url.searchParams;
}
function pageOf(p: URLSearchParams): number {
  const text = p.get('page') ?? '1';
  if (!/^[1-9]\d{0,2}$/.test(text)) refuse(400);
  return Number(text);
}
function limitOf(p: URLSearchParams, fallback = 100): number {
  const text = p.get('limit');
  if (text === null) return fallback;
  if (!/^[1-9]\d{0,2}$/.test(text) || Number(text) > 100) refuse(400);
  return Number(text);
}
function matching<
  T extends { number: number; title: string; author: { username: string } },
>(items: T[], query: string): T[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return items.filter((item) =>
    terms.every((word) =>
      `#${item.number} ${item.title} ${item.author.username} ${'name' in item.author ? item.author.name : ''} ${'headRef' in item ? item.headRef : ''} ${'baseRef' in item ? item.baseRef : ''}`
        .toLowerCase()
        .includes(word)
    )
  );
}
function checks(sha: string) {
  if (!commits.some((c) => c.hash === sha)) refuse();
  const list = runs.filter((r) => r.headSha === sha);
  return { state: list[0]?.conclusion ?? null, runs: list, statuses: [] };
}
function read(url: URL): unknown {
  const path = url.pathname;
  if (path === '/api/setup/status') {
    params(url, []);
    return {
      setupRequired: false,
      codeRequired: false,
      appName: 'CloudForge · Read-only demo',
      defaultLanguage: 'auto',
      signup: { enabled: false, domains: [], verification: false },
      passwordReset: false,
    };
  }
  if (path === '/api/repos') {
    params(url, []);
    return [repo];
  }
  if (path === '/api/agents') {
    params(url, []);
    return [];
  }
  if (path === API_BASE) {
    params(url, []);
    return repo;
  }
  if (!path.startsWith(API_BASE + '/')) refuse();
  const suffix = path.slice(API_BASE.length);
  if (suffix === '/contents') {
    const p = params(url, ['refPath']);
    return getContents(p.get('refPath') ?? '') ?? refuse();
  }
  if (suffix === '/tree-commits') {
    const p = params(url, ['ref', 'path']);
    const data = getContents(
      `${p.get('ref') || 'main'}${p.get('path') ? '/' + p.get('path') : ''}`
    );
    if (!data || data.kind !== 'tree') refuse();
    return Object.fromEntries(
      data.entries!.map((e) => [e.path, data.latestCommit])
    );
  }
  if (suffix === '/commits') {
    const p = params(url, ['ref', 'page']);
    const ref = p.get('ref') || 'main';
    if (!refs.includes(ref)) refuse();
    const list = ref === 'feature/labels' ? commits.slice(1) : commits;
    return { commits: pageOf(p) === 1 ? list : [], hasMore: false };
  }
  for (const commit of commits)
    if (suffix === `/commit/${commit.hash}`) {
      params(url, []);
      return { commit, files: diffs };
    }
  if (suffix === '/agents' || suffix === '/queue') {
    params(url, []);
    return [];
  }
  if (suffix === '/labels') {
    params(url, []);
    return labels;
  }
  if (suffix === '/pulls') {
    const p = params(url, ['state', 'limit', 'page', 'q']);
    const state = p.get('state') ?? 'open';
    if (
      ![
        'open',
        'closed',
        'merged',
        'agent_followup',
        'human_review',
        'waiting',
        'ready',
      ].includes(state)
    )
      refuse(400);
    const list = matching(
      pulls.filter((pull) =>
        state === 'closed'
          ? pull.state !== 'open'
          : ['open', 'merged'].includes(state)
            ? pull.state === state
            : pull.state === 'open' && pull.pullState?.state === state
      ),
      p.get('q') ?? ''
    );
    const limit = limitOf(p),
      page = pageOf(p);
    return {
      pulls: list.slice((page - 1) * limit, page * limit),
      openCount: 1,
      closedCount: 1,
      total: list.length,
    };
  }
  if (suffix === '/pulls/tree') {
    params(url, []);
    return {
      targets: [
        {
          branch: 'main',
          landed: [{ number: 1, title: pulls[1].title }],
          nodes: [
            {
              number: 3,
              title: pulls[0].title,
              headRef: 'feature/labels',
              author,
              pullState: pulls[0].pullState,
              parent: null,
              children: [],
              waitsOn: [],
              mustAccountFor: [],
              landedRelations: [],
              cycleWith: [],
              unchecked: [],
              pending: [],
              checking: false,
            },
          ],
        },
      ],
    };
  }
  for (const pull of pulls) {
    if (suffix === `/pulls/${pull.number}`) {
      params(url, []);
      return {
        pull,
        comments: pull.commentCount
          ? [
              {
                id: 'example-comment',
                author,
                body: 'This is a fixed example conversation. Comments and approvals are disabled in the public demo.',
                createdAt: pull.createdAt,
                updatedAt: pull.updatedAt,
              },
            ]
          : [],
        baseSha: commits[1].hash,
        headSha: pull.headSha,
        headBranchExists: pull.state === 'open',
        commitCount: 1,
        mergeable: false,
        rebase: null,
        review: null,
        canMerge: false,
        canApprove: false,
        approvals: [],
        stack: null,
        pullState: pull.pullState ?? null,
        events: [],
        issues: [],
      };
    }
    if (suffix === `/pulls/${pull.number}/commits`) {
      params(url, []);
      return [commits[0]];
    }
    if (suffix === `/pulls/${pull.number}/files`) {
      params(url, []);
      return diffs;
    }
  }
  if (suffix === '/issues') {
    const p = params(url, [
      'state',
      'q',
      'label',
      'assignee',
      'author',
      'page',
      'limit',
    ]);
    const state = p.get('state') ?? 'open';
    if (!['open', 'closed', 'all'].includes(state)) refuse(400);
    let list = issues.filter((i) => state === 'all' || i.state === state);
    const label = p.get('label'),
      assignee = p.get('assignee'),
      by = p.get('author');
    if (label)
      list = list.filter((i) => i.labels.some((l) => l.name === label));
    if (assignee)
      list = list.filter((i) =>
        assignee === 'none'
          ? i.assignees.length === 0
          : i.assignees.some((a) => a.username === assignee)
      );
    if (by) list = list.filter((i) => i.author.username === by);
    list = matching(list, p.get('q') ?? '');
    const page = pageOf(p),
      limit = limitOf(p);
    return {
      issues: list.slice((page - 1) * limit, page * limit),
      openCount: 1,
      closedCount: 1,
      total: list.length,
    };
  }
  for (const issue of issues)
    if (suffix === `/issues/${issue.number}`) {
      params(url, []);
      return {
        issue,
        comments: issue.commentCount
          ? [
              {
                id: 'issue-example-comment',
                author,
                body: 'A fictional discussion example. The source interface is real; this dataset is static.',
                createdAt: issue.createdAt,
                updatedAt: issue.updatedAt,
              },
            ]
          : [],
        events: [],
        pulls: [],
      };
    }
  if (suffix === '/actions/runs') {
    const p = params(url, ['page', 'workflow']);
    const workflow = p.get('workflow');
    if (workflow && workflow !== runs[0].workflowPath) refuse();
    return {
      configured: true,
      totalCount: runs.length,
      workflows: [{ path: runs[0].workflowPath, name: runs[0].name }],
      runs: pageOf(p) === 1 ? runs : [],
    };
  }
  for (const run of runs) {
    if (suffix === `/actions/runs/${run.runNumber}`) {
      params(url, []);
      return { run, jobs: jobsFor(run) };
    }
    if (suffix === `/actions/runs/${run.runNumber}/artifacts`) {
      params(url, []);
      return { artifacts: [] };
    }
  }
  if (suffix === '/agent-runs') {
    const p = params(url, ['pull', 'kind', 'limit']);
    if (!pulls.some((pull) => String(pull.number) === p.get('pull'))) refuse();
    if (
      p.has('kind') &&
      ![
        'review',
        'rebase',
        'conflict_resolution',
        'stack_discovery',
        'sweep',
        'learning',
      ].includes(p.get('kind')!)
    )
      refuse(400);
    limitOf(p);
    return { runs: [], nextCursor: null };
  }
  for (const commit of commits)
    if (suffix === `/commits/${commit.hash}/runs`) {
      params(url, []);
      return checks(commit.hash);
    }
  if (suffix === '/commit-statuses') {
    const p = params(url, ['shas']);
    const shas = (p.get('shas') ?? '').split(',');
    if (
      !shas.length ||
      shas.length > commits.length ||
      new Set(shas).size !== shas.length
    )
      refuse(400);
    return Object.fromEntries(shas.map((sha) => [sha, checks(sha)]));
  }
  refuse();
}
export async function apiFetch<T>(
  path: string,
  init?: RequestInit & { json?: unknown }
): Promise<T> {
  return structuredClone(read(request(path, init))) as T;
}
export async function apiText(path: string): Promise<string> {
  const url = request(path);
  params(url, []);
  for (const run of runs)
    for (const job of jobsFor(run))
      for (const step of job.steps) {
        if (
          url.pathname ===
          `${API_BASE}/actions/runs/${run.runNumber}/jobs/${job.id}/steps/${step.number}/logs`
        )
          return `STATIC DEMONSTRATION DATA\nNo command, Git operation, CI job or AI task was executed.\nExample step: ${step.name}\nExample outcome: ${step.conclusion}\n`;
      }
  refuse();
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
