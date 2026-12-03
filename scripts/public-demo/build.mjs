#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalizeSite, verifyLocalSite } from './artifact.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--test-build') || args.length > 1)
  throw new Error('Usage: node scripts/public-demo/build.mjs [--test-build]');
const testBuild = args.includes('--test-build');
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD');
function checkSource() {
  if (testBuild) return;
  if (
    !/^[0-9a-f]{40}$/.test(head) ||
    git('rev-parse', 'HEAD') !== head ||
    git('status', '--porcelain', '--untracked-files=all') ||
    (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== head)
  ) {
    throw new Error(
      'Published demos require a clean checkout of the exact source commit. Use --test-build only for local validation.'
    );
  }
}
checkSource();
const dist = path.join(root, 'dist');
mkdirSync(dist, { recursive: true });
const stage = mkdtempSync(path.join(dist, '.public-demo-stage-'));
const destination = path.join(dist, 'public-demo');
const backup = stage + '-previous';
let backedUp = false;
try {
  const build = spawnSync(
    'pnpm',
    ['exec', 'vite', 'build', '--mode', 'public-demo', '--outDir', stage],
    { cwd: root, stdio: 'inherit', timeout: 600000 }
  );
  if (build.error || build.status !== 0)
    throw build.error ?? new Error('Public demo Vite build failed.');
  checkSource();
  finalizeSite(stage, {
    repositoryRoot: root,
    sourceCommit: testBuild ? null : head,
    testBuild,
    builtAt: new Date().toISOString(),
  });
  const summary = verifyLocalSite(stage, testBuild ? undefined : head);
  if (existsSync(destination)) {
    if (
      !lstatSync(destination).isDirectory() ||
      lstatSync(destination).isSymbolicLink()
    )
      throw new Error('Refusing to replace a non-directory public artifact.');
    renameSync(destination, backup);
    backedUp = true;
  }
  try {
    renameSync(stage, destination);
  } catch (error) {
    if (backedUp) renameSync(backup, destination);
    throw error;
  }
  if (backedUp) rmSync(backup, { recursive: true });
  console.log(JSON.stringify({ output: destination, ...summary }, null, 2));
} catch (error) {
  if (existsSync(stage)) rmSync(stage, { recursive: true });
  throw error;
}
