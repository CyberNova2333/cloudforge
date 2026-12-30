// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DATASET_VERSION, demoRoutes } from '../../src/public-demo/fixtures.ts';
import {
  SOURCE_REPOSITORY,
  SITE_ORIGIN,
  contentPolicy,
  documentationRoutes,
  escapeHtml,
  redirectHtml,
  sha256,
} from './policy.mjs';

export const STATIC_FILES = [
  'cloudforge-mark.svg',
  'favicon.png',
  'apple-touch-icon.png',
  'fonts/ibm-plex-sans-latin-400.woff2',
  'fonts/ibm-plex-sans-latin-500.woff2',
  'fonts/ibm-plex-sans-latin-700.woff2',
  'licenses/IBM-Plex-Sans-OFL.txt',
  'licenses/OFL-1.1.txt',
  'licenses/animejs-MIT.txt',
  'anti-claude.js',
];
export const LICENSE_FILES = [
  'LICENSE',
  'LICENSE-ADDITIONAL_TERMS-zh-CN.md',
  'LICENSE-ADDITIONAL_TERMS-en.md',
  'LICENSES/Apache-2.0.txt',
  'THIRD_PARTY_NOTICES.md',
  'ASSETS_LICENSES.md',
];
export const BLOCKED_CRAWLERS = Object.freeze([
  'ClaudeBot',
  'Claude-SearchBot',
  'Claude-User',
  'Claude-Web',
  'anthropic-ai',
]);
export const ROBOTS_TXT =
  BLOCKED_CRAWLERS.map((agent) => `User-agent: ${agent}\nDisallow: /\n`).join(
    '\n'
  ) + '\nUser-agent: *\nAllow: /\n';

export function filesUnder(directory, relative = '') {
  const result = [];
  for (const entry of readdirSync(path.join(directory, relative), {
    withFileTypes: true,
  })) {
    const name = path.posix.join(relative, entry.name);
    if (entry.isSymbolicLink())
      throw new Error(
        'Symbolic links are not allowed in the public artifact: ' + name
      );
    if (entry.isDirectory()) result.push(...filesUnder(directory, name));
    else if (entry.isFile()) result.push(name);
    else
      throw new Error(
        'Only regular files may enter the public artifact: ' + name
      );
  }
  return result.sort();
}

export function routeFile(route) {
  if (
    typeof route !== 'string' ||
    !route.startsWith('/') ||
    route.startsWith('//') ||
    route.includes('..') ||
    route.includes('\\') ||
    route.includes('?') ||
    route.includes('#') ||
    route.includes('%')
  ) {
    throw new Error('Unsafe static route.');
  }
  return route.endsWith('.html')
    ? route.slice(1)
    : path.posix.join(route.slice(1), 'index.html');
}

function writeNew(root, relative, body) {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body, { flag: 'wx' });
}

export function finalizeSite(
  stage,
  { repositoryRoot, sourceCommit, testBuild, builtAt }
) {
  if (
    typeof testBuild !== 'boolean' ||
    (testBuild ? sourceCommit !== null : !/^[0-9a-f]{40}$/.test(sourceCommit))
  ) {
    throw new Error(
      'A release requires the exact source commit; a local test build must have no commit claim.'
    );
  }
  const html = readFileSync(path.join(stage, 'index.html'), 'utf8');
  if (
    !html.includes('connect-src &#39;none&#39;') &&
    !html.includes("connect-src 'none'")
  ) {
    throw new Error(
      'The public entry did not receive its closed network policy.'
    );
  }
  for (const name of STATIC_FILES) {
    const source = path.join(repositoryRoot, 'public', name);
    if (!lstatSync(source).isFile())
      throw new Error('Public allowlist entry is not a regular file: ' + name);
    const target = path.join(stage, name);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(source, target, { errorOnExist: true, force: false });
  }
  for (const name of LICENSE_FILES) {
    const source = path.join(repositoryRoot, name);
    if (!lstatSync(source).isFile())
      throw new Error('License source is not a regular file: ' + name);
    writeNew(stage, 'licenses/' + name, readFileSync(source));
  }
  const routes = demoRoutes();
  for (const route of routes)
    if (route !== '/') writeNew(stage, routeFile(route), html);
  writeNew(stage, '404.html', html);
  const markdown = ['docs', 'en', 'api-reference'].flatMap((folder) =>
    filesUnder(path.join(repositoryRoot, 'docs-site', folder))
      .filter((name) => name.endsWith('.md'))
      .map((name) => folder + '/' + name)
  );
  const diagrams = filesUnder(
    path.join(repositoryRoot, 'docs-site/public/diagrams')
  )
    .filter((name) => name.endsWith('.html'))
    .map((name) => 'diagrams/' + name);
  const redirects = documentationRoutes([...markdown, ...diagrams]);
  const writtenRedirects = new Map();
  for (const record of redirects) {
    const file = routeFile(record.path);
    if (writtenRedirects.has(file)) {
      if (writtenRedirects.get(file) !== record.target)
        throw new Error('Conflicting documentation aliases.');
      continue; // /docs/ and /docs/index.html intentionally share the same physical shell.
    }
    writeNew(stage, file, redirectHtml(record.target));
    writtenRedirects.set(file, record.target);
  }
  const sourceUrl = sourceCommit
    ? SOURCE_REPOSITORY + '/tree/' + sourceCommit
    : SOURCE_REPOSITORY;
  const sourceArchive = sourceCommit
    ? SOURCE_REPOSITORY + '/archive/' + sourceCommit + '.tar.gz'
    : null;
  const licenseLinks = [
    ...STATIC_FILES.filter((n) => n.startsWith('licenses/')),
    ...LICENSE_FILES.map((n) => 'licenses/' + n),
  ];
  const licensePage =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    escapeHtml(contentPolicy()) +
    '"><script src="/anti-claude.js" data-anti-claude="1"></script><title>CloudForge source and licenses</title>' +
    '<style>body{font-family:system-ui;max-width:80ch;margin:2rem auto;padding:0 1rem;line-height:1.6;color-scheme:light dark}li{margin:.5rem 0}code{overflow-wrap:anywhere}</style></head><body>' +
    '<h1>CloudForge 源码与许可 / Source and licenses</h1><p>CloudForge is licensed under AGPL-3.0-only with the repository’s Additional Terms. Upstream notices and third-party licenses remain applicable.</p>' +
    '<p>' +
    (testBuild
      ? 'Local test build: no published source commit is claimed.'
      : 'Published source commit: <code>' + sourceCommit + '</code>') +
    '</p>' +
    '<p><a href="' +
    escapeHtml(sourceUrl) +
    '">Browse corresponding source</a>' +
    (sourceArchive
      ? ' · <a href="' +
        escapeHtml(sourceArchive) +
        '">Download corresponding source</a>'
      : '') +
    '</p>' +
    '<ul>' +
    licenseLinks
      .map(
        (name) =>
          '<li><a href="/' +
          escapeHtml(name) +
          '">' +
          escapeHtml(name) +
          '</a></li>'
      )
      .join('') +
    '</ul><p>All example repository content and records are original, fictional fixtures. This demo executes no repository or CI operation.</p><p><a href="/">返回演示 / Back to demo</a></p></body></html>\n';
  writeNew(stage, 'licenses/index.html', licensePage);
  writeNew(stage, 'CNAME', new URL(SITE_ORIGIN).hostname + '\n');
  writeNew(stage, '.nojekyll', '');
  writeNew(stage, 'robots.txt', ROBOTS_TXT);
  const files = filesUnder(stage).map((name) => {
    const bytes = readFileSync(path.join(stage, name));
    return { path: name, bytes: bytes.length, sha256: sha256(bytes) };
  });
  const receipt = {
    schema: 1,
    project: 'cloudforge',
    mode: 'read-only',
    datasetVersion: DATASET_VERSION,
    sourceCommit,
    sourceUrl,
    sourceArchive,
    testBuild,
    builtAt,
    capabilities: {
      authentication: false,
      backend: false,
      writes: false,
      git: false,
      workflowExecution: false,
      aiExecution: false,
    },
    routes,
    documentationRedirects: redirects,
    files,
  };
  writeNew(stage, 'demo-info.json', JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

export function validateReceipt(receipt, expectedCommit) {
  if (
    !receipt ||
    receipt.schema !== 1 ||
    receipt.project !== 'cloudforge' ||
    receipt.mode !== 'read-only' ||
    receipt.datasetVersion !== DATASET_VERSION ||
    typeof receipt.testBuild !== 'boolean' ||
    !Array.isArray(receipt.files) ||
    !receipt.files.length ||
    receipt.files.length > 2000 ||
    typeof receipt.builtAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(receipt.builtAt) ||
    !Number.isFinite(Date.parse(receipt.builtAt)) ||
    new Date(receipt.builtAt).toISOString() !== receipt.builtAt
  ) {
    throw new Error('Invalid public demo receipt.');
  }
  if (
    receipt.testBuild
      ? receipt.sourceCommit !== null
      : typeof receipt.sourceCommit !== 'string' ||
        !/^[0-9a-f]{40}$/.test(receipt.sourceCommit)
  ) {
    throw new Error('Invalid source identity.');
  }
  if (
    expectedCommit &&
    (receipt.testBuild || receipt.sourceCommit !== expectedCommit)
  )
    throw new Error('The public demo is not the requested published commit.');
  const expectedUrl = receipt.sourceCommit
    ? SOURCE_REPOSITORY + '/tree/' + receipt.sourceCommit
    : SOURCE_REPOSITORY;
  if (
    receipt.sourceUrl !== expectedUrl ||
    receipt.sourceArchive !==
      (receipt.sourceCommit
        ? SOURCE_REPOSITORY + '/archive/' + receipt.sourceCommit + '.tar.gz'
        : null)
  )
    throw new Error('Invalid source offer.');
  const expectedCapabilities = {
    authentication: false,
    backend: false,
    writes: false,
    git: false,
    workflowExecution: false,
    aiExecution: false,
  };
  if (
    JSON.stringify(receipt.capabilities) !==
    JSON.stringify(expectedCapabilities)
  )
    throw new Error('Unexpected demo capabilities.');
  const names = new Set();
  let total = 0;
  for (const file of receipt.files) {
    if (
      !file ||
      typeof file.path !== 'string' ||
      !file.path ||
      file.path.startsWith('/') ||
      file.path
        .split('/')
        .some((part) => !part || part === '.' || part === '..') ||
      /[\\?#%\x00-\x1f]/.test(file.path) ||
      file.path === 'demo-info.json' ||
      names.has(file.path) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      file.bytes > 16 * 1024 * 1024 ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256)
    )
      throw new Error('Invalid public asset record.');
    names.add(file.path);
    total += file.bytes;
  }
  if (
    total > 250 * 1024 * 1024 ||
    !names.has('index.html') ||
    !names.has('404.html') ||
    !names.has('licenses/index.html') ||
    !names.has('CNAME') ||
    !names.has('.nojekyll') ||
    !names.has('robots.txt')
  )
    throw new Error('Incomplete or excessive public artifact.');
  for (const name of [
    ...STATIC_FILES,
    ...LICENSE_FILES.map((file) => 'licenses/' + file),
  ]) {
    if (!names.has(name))
      throw new Error('Missing public license or static asset: ' + name);
  }
  if (
    !Array.isArray(receipt.routes) ||
    JSON.stringify(receipt.routes) !== JSON.stringify(demoRoutes())
  )
    throw new Error('Unexpected demo route inventory.');
  for (const route of receipt.routes)
    if (!names.has(routeFile(route)))
      throw new Error('Missing demo route: ' + route);
  if (
    !Array.isArray(receipt.documentationRedirects) ||
    receipt.documentationRedirects.length > 200
  )
    throw new Error('Invalid documentation inventory.');
  for (const redirect of receipt.documentationRedirects) {
    if (!names.has(routeFile(redirect.path)))
      throw new Error('Missing documentation compatibility page.');
    redirectHtml(redirect.target);
  }
  return { files: receipt.files.length, bytes: total };
}

export function verifyLocalSite(directory, expectedCommit) {
  const receipt = JSON.parse(
    readFileSync(path.join(directory, 'demo-info.json'), 'utf8')
  );
  const summary = validateReceipt(receipt, expectedCommit);
  const actual = filesUnder(directory).filter(
    (name) => name !== 'demo-info.json'
  );
  if (
    JSON.stringify(actual) !==
    JSON.stringify(receipt.files.map((f) => f.path).sort())
  )
    throw new Error('Unlisted files entered the public artifact.');
  for (const file of receipt.files) {
    const bytes = readFileSync(path.join(directory, file.path));
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256)
      throw new Error('Asset mismatch: ' + file.path);
  }
  for (const redirect of receipt.documentationRedirects) {
    if (
      readFileSync(path.join(directory, routeFile(redirect.path)), 'utf8') !==
      redirectHtml(redirect.target)
    )
      throw new Error('Changed documentation compatibility shell.');
  }
  const entry = readFileSync(path.join(directory, 'index.html'), 'utf8');
  for (const directive of [
    "connect-src 'none'",
    "form-action 'none'",
    "worker-src 'none'",
  ]) {
    if (!entry.replaceAll('&#39;', "'").includes(directive))
      throw new Error('Missing CSP boundary: ' + directive);
  }
  for (const route of receipt.routes)
    if (readFileSync(path.join(directory, routeFile(route)), 'utf8') !== entry)
      throw new Error('A demo route differs from the checked entry.');
  if (
    readFileSync(path.join(directory, 'CNAME'), 'utf8') !==
    new URL(SITE_ORIGIN).hostname + '\n'
  )
    throw new Error('Unexpected public demo hostname.');
  if (readFileSync(path.join(directory, 'robots.txt'), 'utf8') !== ROBOTS_TXT)
    throw new Error('Unexpected robots.txt content.');
  return {
    ...summary,
    sourceCommit: receipt.sourceCommit,
    testBuild: receipt.testBuild,
    routes: receipt.routes.length,
    documentationRedirects: receipt.documentationRedirects.length,
  };
}
