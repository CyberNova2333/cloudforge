// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
// Original, fictional CloudForge demonstration data. No person, repository, commit or run is real.
import type {
  Commit,
  Contents,
  FileDiff,
  Issue,
  Label,
  Pull,
  RepoDetail,
  User,
  WorkflowJob,
  WorkflowRun,
} from '../lib/api/uiApi.ts';

export const DATASET_VERSION = '2026-12-03.1';
export const REPOSITORY = 'demo/orbit-notes';
export const API_BASE = `/api/repos/${REPOSITORY}`;
export const HEAD = 'a4c9010e76bfc764a11e7542c403cb17253b9201';
export const PREVIOUS = 'b2d3208fb77a8eb9871a48e839068fd7ac4e1310';
export const FIRST = 'c9e61049466aac0249be005a43cc2140c18a1086';
export const CREATED = '2026-11-20T09:00:00.000Z';
export const UPDATED = '2026-11-22T11:30:00.000Z';
export const owner: User = {
  id: 'demo-owner',
  username: 'demo',
  name: 'CloudForge Samples',
  image: null,
};
export const author: User = {
  id: 'demo-maintainer',
  username: 'sample-maintainer',
  name: 'Demo Maintainer',
  image: null,
};
const identity = {
  name: author.name,
  email: 'maintainer@example.invalid',
  user: author,
};
export const commits: Commit[] = [
  {
    hash: HEAD,
    treeHash: 'd'.repeat(40),
    message:
      'feat(notes): add a readable status summary\n\nFictional example commit for the read-only demonstration.',
    author: identity,
    committer: identity,
    parents: [PREVIOUS],
    authoredAt: 1795347000,
    committedAt: 1795347000,
  },
  {
    hash: PREVIOUS,
    treeHash: 'e'.repeat(40),
    message: 'test(notes): cover empty note collections',
    author: identity,
    committer: identity,
    parents: [FIRST],
    authoredAt: 1795257000,
    committedAt: 1795257000,
  },
  {
    hash: FIRST,
    treeHash: 'f'.repeat(40),
    message: 'docs: introduce the Orbit Notes sample',
    author: identity,
    committer: identity,
    parents: [],
    authoredAt: 1795165200,
    committedAt: 1795165200,
  },
];
export const repo: RepoDetail = {
  id: 'public-demo-orbit-notes',
  owner,
  ownerType: 'user',
  visibility: 'public',
  name: 'orbit-notes',
  fullName: REPOSITORY,
  description:
    'A fictional, tiny note service used to explore the real CloudForge interface. 固定原创样例，无后端连接。',
  defaultBranch: 'main',
  protectedBranches: ['main'],
  deleteMergedBranches: false,
  hasIssues: true,
  createdAt: CREATED,
  updatedAt: UPDATED,
  permissions: { read: true, write: false, admin: false },
  cloneUrl: '',
  empty: false,
  branches: [
    { name: 'main', sha: HEAD },
    { name: 'feature/labels', sha: PREVIOUS },
  ],
  openPullCount: 1,
  openIssueCount: 1,
};
export const sampleFiles: Record<string, string> = {
  'README.md':
    '# Orbit Notes\n\n**Fictional sample repository · 固定原创演示仓库**\n\nExplore CloudForge’s actual code, pull request, issue, commit and Actions views. These records are bundled examples, not live activity. No Git push, CI job or AI review runs here.\n\n所有内容均为固定样例；不会登录、连接生产服务或执行 Git、CI、AI 操作。\n\n## A small, readable example\n\n`src/notes.ts` groups notes into open and completed counts. The public demo supports file navigation, code highlighting, diffs, filters and local display preferences.\n\n## Boundaries\n\nCloning, authentication, edits, comments, merges, secrets, uploads and workflow execution are unavailable. Source and deployment documentation are linked from the demo header.\n',
  'package.json':
    '{\n  "name": "orbit-notes-example",\n  "private": true,\n  "type": "module",\n  "scripts": { "test": "node --test src/notes.test.ts" }\n}\n',
  'src/notes.ts':
    'export type Note = { title: string; done: boolean };\n\nexport function summarize(notes: readonly Note[]) {\n  const completed = notes.filter((note) => note.done).length;\n  return { total: notes.length, completed, open: notes.length - completed };\n}\n',
  'src/notes.test.ts':
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { summarize } from "./notes.ts";\n\ntest("empty collections have no open notes", () => {\n  assert.deepEqual(summarize([]), { total: 0, completed: 0, open: 0 });\n});\n',
  '.github/workflows/ci.yml':
    '# Fictional workflow example. Nothing runs in the public demo.\nname: Notes checks\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --test src/notes.test.ts\n',
};
export const labels: (Label & { openIssues: number })[] = [
  {
    id: 'label-docs',
    name: 'documentation',
    color: '0969da',
    description: 'Example documentation work',
    openIssues: 1,
  },
  {
    id: 'label-feature',
    name: 'enhancement',
    color: '8250df',
    description: 'Example enhancement',
    openIssues: 0,
  },
];
const issueBase = {
  author,
  assignees: [],
  closedByPull: null,
  createdAt: CREATED,
  updatedAt: UPDATED,
};
export const issues: Issue[] = [
  {
    ...issueBase,
    id: 'issue-2',
    number: 2,
    title: 'Explain empty collections in the README',
    body: 'This is a fictional issue. Add a short example showing an empty collection and its summary.\n\n此条目仅用于演示阅读与筛选，不能提交评论或修改状态。',
    state: 'open',
    stateReason: null,
    labels: [labels[0]],
    commentCount: 1,
    closedAt: null,
    closedBy: null,
  },
  {
    ...issueBase,
    id: 'issue-4',
    number: 4,
    title: 'Keep the summary output deterministic',
    body: 'Fictional completed issue: keep field ordering predictable for readers.',
    state: 'closed',
    stateReason: 'completed',
    labels: [labels[1]],
    commentCount: 0,
    closedAt: UPDATED,
    closedBy: author,
  },
];
const pullBase = {
  author,
  baseRef: 'main',
  headRef: 'feature/labels',
  headSha: HEAD,
  mergeCommitSha: null,
  mergedBy: null,
  mergedAutomatically: false,
  mergedAt: null,
  closedAt: null,
  createdVia: null,
  sessionLabel: null,
  sessionId: 'example-session',
  request: null,
  createdAt: CREATED,
  updatedAt: UPDATED,
  commentCount: 1,
  versionBump: null,
  releasedIn: null,
  reviewers: [],
};
export const pulls: Pull[] = [
  {
    ...pullBase,
    id: 'pull-3',
    number: 3,
    title: 'Add a readable summary for note collections',
    body: 'Fictional pull request for exploring conversation, commits, changed files and checks.\n\nThe proposed helper reports open and completed counts. No merge, AI review or remote job is performed by this demo.',
    state: 'open',
    pullState: { state: 'human_review', reasons: [] },
    review: null,
  },
  {
    ...pullBase,
    id: 'pull-1',
    number: 1,
    title: 'Introduce the sample note collection',
    body: 'Fictional merged pull request. Its status is part of the fixed sample dataset.',
    state: 'merged',
    headSha: PREVIOUS,
    mergeCommitSha: PREVIOUS,
    mergedBy: author,
    mergedAt: UPDATED,
    commentCount: 0,
    headRef: 'example/initial',
  },
];
export const diffs: FileDiff[] = [
  {
    path: 'src/notes.ts',
    status: 'modified',
    oldHash: '1'.repeat(40),
    newHash: '2'.repeat(40),
    mode: '100644',
    additions: 2,
    deletions: 1,
    binary: false,
    tooLarge: false,
    hunks: [
      {
        oldStart: 2,
        oldLines: 4,
        newStart: 2,
        newLines: 5,
        lines: [
          ' ',
          ' export function summarize(notes: readonly Note[]) {',
          '-  return { total: notes.length };',
          '+  const completed = notes.filter((note) => note.done).length;',
          '+  return { total: notes.length, completed, open: notes.length - completed };',
          ' }',
        ],
      },
    ],
  },
];
const workflowBase = {
  name: 'Example · Notes checks',
  workflowPath: '.github/workflows/ci.yml',
  event: 'push' as const,
  ref: 'refs/heads/main',
  refName: 'main',
  pullRequestNumber: null,
  actor: author,
  status: 'completed' as const,
  errorMessage: null,
  createdAt: CREATED,
  startedAt: CREATED,
  completedAt: '2026-11-20T09:00:12.000Z',
};
export const runs: WorkflowRun[] = [
  {
    ...workflowBase,
    id: 'example-run-7',
    runNumber: 7,
    headSha: HEAD,
    displayTitle: 'Example: note summary checks',
    conclusion: 'success',
  },
  {
    ...workflowBase,
    id: 'example-run-6',
    runNumber: 6,
    headSha: PREVIOUS,
    displayTitle: 'Example: an earlier failing check',
    conclusion: 'failure',
  },
];
export function jobsFor(run: WorkflowRun): WorkflowJob[] {
  return [
    {
      id: 'example-checks',
      jobKey: 'test',
      name: 'Example checks',
      runsOn: 'static-example',
      needs: [],
      queuedAhead: null,
      status: 'completed',
      conclusion: run.conclusion,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      steps: [
        {
          number: 1,
          name: 'Read the example fixture',
          status: 'completed',
          conclusion: 'success',
          startedAt: run.startedAt,
          completedAt: run.completedAt,
        },
        {
          number: 2,
          name: 'Display example results',
          status: 'completed',
          conclusion: run.conclusion,
          startedAt: run.startedAt,
          completedAt: run.completedAt,
        },
      ],
    },
  ];
}
export const refs = ['main', 'feature/labels', HEAD, PREVIOUS, FIRST];
export function fileText(ref: string, file: string): string | undefined {
  const text = Object.prototype.hasOwnProperty.call(sampleFiles, file)
    ? sampleFiles[file]
    : undefined;
  if (text && ref !== 'main' && ref !== HEAD && file === 'src/notes.ts')
    return 'export type Note = { title: string; done: boolean };\n\nexport function summarize(notes: readonly Note[]) {\n  return { total: notes.length };\n}\n';
  return text;
}
export function getContents(refPath: string): Contents | null {
  const ref = refPath
    ? [...refs]
        .sort((a, b) => b.length - a.length)
        .find((r) => refPath === r || refPath.startsWith(r + '/'))
    : 'main';
  if (!ref) return null;
  const path = refPath ? refPath.slice(ref.length).replace(/^\//, '') : '';
  const text = fileText(ref, path);
  const latestCommit =
    commits.find((c) => c.hash === ref) ??
    (ref === 'feature/labels' ? commits[1] : commits[0]);
  const base = { ref, path, commitSha: latestCommit.hash, latestCommit };
  if (text !== undefined)
    return {
      ...base,
      kind: 'blob',
      file: {
        path,
        size: new TextEncoder().encode(text).length,
        binary: false,
        tooLarge: false,
        text,
        lfs: null,
      },
    };
  const prefix = path ? path + '/' : '';
  const children = [
    ...new Set(
      Object.keys(sampleFiles)
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length).split('/')[0])
    ),
  ];
  if (!children.length) return null;
  return {
    ...base,
    kind: 'tree',
    entries: children.sort().map((name) => {
      const entryPath = prefix + name;
      const tree = !Object.prototype.hasOwnProperty.call(
        sampleFiles,
        entryPath
      );
      return {
        name,
        path: entryPath,
        type: tree ? 'tree' : 'blob',
        mode: tree ? '040000' : '100644',
        hash: tree ? 'd'.repeat(40) : '2'.repeat(40),
      };
    }),
    readme:
      path === ''
        ? { path: 'README.md', text: sampleFiles['README.md'] }
        : null,
  };
}
/** Finite static routes; old documentation redirects are collected separately by the packager. */
export function demoRoutes(): string[] {
  const base = '/' + REPOSITORY;
  const paths = [
    '/',
    '/demo',
    base,
    `${base}/commits`,
    `${base}/pulls`,
    `${base}/issues`,
    `${base}/actions`,
    '/demo-unavailable',
  ];
  const directories = ['', 'src', '.github', '.github/workflows'];
  for (const ref of refs) {
    for (const dir of directories)
      paths.push(`${base}/tree/${ref}${dir ? '/' + dir : ''}`);
    for (const file of Object.keys(sampleFiles))
      paths.push(`${base}/blob/${ref}/${file}`);
    paths.push(`${base}/commits/${ref}`);
  }
  for (const commit of commits) paths.push(`${base}/commit/${commit.hash}`);
  for (const pull of pulls)
    for (const tab of ['', '/commits', '/files', '/checks'])
      paths.push(`${base}/pull/${pull.number}${tab}`);
  for (const issue of issues) paths.push(`${base}/issues/${issue.number}`);
  for (const run of runs)
    paths.push(
      `${base}/actions/runs/${run.runNumber}`,
      `${base}/actions/runs/${run.runNumber}/job/example-checks`
    );
  return [...new Set(paths)].sort();
}
