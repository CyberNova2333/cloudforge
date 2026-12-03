#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReceipt, verifyLocalSite } from './artifact.mjs';
import { sha256, SITE_ORIGIN } from './policy.mjs';

export function publicDemoOrigin(value) {
  const base = new URL(value);
  if (
    base.origin !== SITE_ORIGIN ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new Error('Use the fixed HTTPS CloudForge demo origin.');
  return base;
}

export function verifyReceiptBytes(bytes, expectedCommit, expectedReceiptSha) {
  if (
    typeof expectedReceiptSha !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expectedReceiptSha)
  )
    throw new Error(
      'An online verification requires the CI artifact receipt SHA-256.'
    );
  if (sha256(bytes) !== expectedReceiptSha)
    throw new Error(
      'Public demo receipt differs from the trusted CI artifact.'
    );
  const receipt = JSON.parse(bytes.toString('utf8'));
  return { receipt, summary: validateReceipt(receipt, expectedCommit) };
}

export async function main(args) {
  args = [...args];
  function option(name) {
    const at = args.indexOf(name);
    if (at < 0) return undefined;
    const value = args.splice(at, 2)[1];
    if (!value || args.includes(name))
      throw new Error('Missing or repeated option: ' + name);
    return value;
  }
  const expected = option('--expected-commit');
  const expectedReceiptSha = option('--expected-receipt-sha');
  if (expected !== undefined && !/^[0-9a-f]{40}$/.test(expected))
    throw new Error('Expected commit must be a complete SHA.');
  if (args[0] !== '--url') {
    if (args.length > 1 || expectedReceiptSha !== undefined)
      throw new Error(
        'Usage: verify.mjs [directory] [--expected-commit SHA], or --url URL --expected-commit SHA --expected-receipt-sha SHA256'
      );
    console.log(
      JSON.stringify(
        verifyLocalSite(args[0] ?? 'dist/public-demo', expected),
        null,
        2
      )
    );
    return;
  }
  if (args.length !== 2 || !expected || !expectedReceiptSha)
    throw new Error(
      'An online verification requires a URL, source commit and CI artifact receipt SHA-256.'
    );
  if (!/^[0-9a-f]{64}$/.test(expectedReceiptSha))
    throw new Error('Expected receipt SHA-256 must be a complete digest.');
  const base = publicDemoOrigin(args[1]);
  async function read(relative, limit) {
    const response = await fetch(new URL(relative, base), {
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(relative + ': HTTP ' + response.status);
    if (Number(response.headers.get('content-length') ?? 0) > limit)
      throw new Error(relative + ': excessive length.');
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new Error(relative + ': excessive body.');
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel();
    }
    return Buffer.concat(chunks);
  }
  const receiptBytes = await read('demo-info.json', 1024 * 1024);
  const { receipt, summary } = verifyReceiptBytes(
    receiptBytes,
    expected,
    expectedReceiptSha
  );
  for (let i = 0; i < receipt.files.length; i += 4) {
    await Promise.all(
      receipt.files.slice(i, i + 4).map(async (file) => {
        const bytes = await read(file.path, Math.max(file.bytes, 1));
        if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256)
          throw new Error('Online asset mismatch: ' + file.path);
      })
    );
  }
  console.log(
    JSON.stringify(
      {
        origin: base.origin,
        sourceCommit: receipt.sourceCommit,
        testBuild: receipt.testBuild,
        receiptSha256: sha256(receiptBytes),
        ...summary,
      },
      null,
      2
    )
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main(process.argv.slice(2));
