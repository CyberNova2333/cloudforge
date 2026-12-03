#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesUnder, verifyLocalSite } from './artifact.mjs';
import { sha256 } from './policy.mjs';

const MAX_ARCHIVE_BYTES = 260 * 1024 * 1024;

function tar(args, input) {
  const result = spawnSync('tar', args, {
    input,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error('Public demo archive failed: ' + result.stderr);
  return result.stdout;
}

function lines(text) {
  const result = text.split('\n');
  if (result.at(-1) === '') result.pop();
  return result;
}

export function packageSite(directory, destination, expectedCommit) {
  if (
    typeof expectedCommit !== 'string' ||
    !/^[0-9a-f]{40}$/.test(expectedCommit)
  )
    throw new Error('Packaging requires the exact published source commit.');
  if (lstatSync(directory).isSymbolicLink())
    throw new Error('The public site directory must not be a symbolic link.');
  const root = realpathSync(directory);
  const target = path.join(
    realpathSync(path.dirname(path.resolve(destination))),
    path.basename(destination)
  );
  if (target === root || target.startsWith(root + path.sep))
    throw new Error('The archive must be outside the public site.');
  if (existsSync(target))
    throw new Error('The archive destination already exists.');

  const summary = verifyLocalSite(root, expectedCommit);
  const receiptBytes = readFileSync(path.join(root, 'demo-info.json'));
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  const names = ['demo-info.json', ...receipt.files.map((file) => file.path)]
    .map((name) => './' + name)
    .sort();
  const temporary = mkdtempSync(
    path.join(path.dirname(target), '.cloudforge-pages-package-')
  );
  try {
    const archive = path.join(temporary, 'artifact.tar');
    // Only verified files enter the archive. NUL + verbatim input preserves
    // literal names, including nested .github routes and leading dashes.
    tar(
      [
        '--create',
        '--file',
        archive,
        '--directory',
        root,
        '--hard-dereference',
        '--no-recursion',
        '--null',
        '--verbatim-files-from',
        '--files-from=-',
      ],
      names.join('\0') + '\0'
    );
    const archiveBytes = statSync(archive).size;
    if (archiveBytes <= 0 || archiveBytes > MAX_ARCHIVE_BYTES)
      throw new Error('Excessive public demo archive.');
    const members = lines(
      tar(['--list', '--quoting-style=literal', '--file', archive])
    ).sort();
    if (JSON.stringify(members) !== JSON.stringify(names))
      throw new Error('The archive does not contain the exact verified files.');
    if (
      lines(
        tar([
          '--list',
          '--verbose',
          '--numeric-owner',
          '--quoting-style=literal',
          '--file',
          archive,
        ])
      ).some((line) => !line.startsWith('-'))
    )
      throw new Error('Only regular files may enter the archive.');

    // This is our own bounded archive, never an external archive supplied to
    // this command. Check its full contents again before publishing it.
    const extracted = path.join(temporary, 'extracted');
    mkdirSync(extracted);
    tar([
      '--extract',
      '--file',
      archive,
      '--directory',
      extracted,
      '--no-same-owner',
      '--no-same-permissions',
    ]);
    verifyLocalSite(extracted, expectedCommit);
    if (
      !readFileSync(path.join(extracted, 'demo-info.json')).equals(receiptBytes)
    )
      throw new Error('The archived receipt changed.');
    for (const name of filesUnder(extracted))
      if (lstatSync(path.join(extracted, name)).nlink !== 1)
        throw new Error('Hard links are not allowed in the archive.');

    const archiveSha256 = sha256(readFileSync(archive));
    // Same-filesystem, exclusive publication: an existing destination is never
    // overwritten, including a dangling symlink or a concurrent new file.
    linkSync(archive, target);
    return {
      ...summary,
      archiveFiles: names.length,
      archiveBytes,
      archiveSha256,
      receiptSha256: sha256(receiptBytes),
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function main(args) {
  if (args.length !== 4 || args[2] !== '--expected-commit')
    throw new Error(
      'Usage: package.mjs DIRECTORY OUTPUT.tar --expected-commit SHA'
    );
  console.log(JSON.stringify(packageSite(args[0], args[1], args[3]), null, 2));
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main(process.argv.slice(2));
