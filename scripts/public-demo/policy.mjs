// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import { createHash } from 'node:crypto';

export const SITE_ORIGIN = 'https://cloudforge.cbnv.me';
export const DOCS_BASE = 'https://docs.cbnv.me/cloudforge/';
export const SOURCE_REPOSITORY = 'https://github.com/CyberNova2333/cloudforge';
export const sha256 = (bytes) =>
  createHash('sha256').update(bytes).digest('hex');
export const scriptHash = (text) =>
  "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";
export const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]
  );

export function contentPolicy(inlineScripts = []) {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "script-src 'self'" +
      (inlineScripts.length
        ? ' ' + inlineScripts.map(scriptHash).join(' ')
        : ''),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'none'",
    "form-action 'none'",
    "worker-src 'none'",
  ].join('; ');
}

export function demoHtml(source) {
  const scripts = [
    ...source.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g),
  ].filter((m) => !/\bsrc=/.test(m[0]));
  if (scripts.length !== 1 || !source.includes('src="/src/main.tsx"')) {
    throw new Error(
      'The production HTML entry changed; review the public demo transform.'
    );
  }
  return source
    .replace(
      '<meta charset="UTF-8" />',
      '<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="' +
        escapeHtml(contentPolicy([scripts[0][1]])) +
        '" />\n    <script src="/anti-claude.js" data-anti-claude="1"></script>'
    )
    .replace(
      '<title>CloudForge</title>',
      '<title>CloudForge · Read-only repository demo</title>'
    )
    .replace('src="/src/main.tsx"', 'src="/src/public-demo/main.tsx"');
}

/** Only actual documentation sources generate aliases; the demo homepage stays the homepage. */
export function documentationRoutes(markdownPaths) {
  const records = [];
  for (const file of [...markdownPaths].sort()) {
    if (
      /^diagrams\/[a-z0-9][a-z0-9._/-]*\.html$/.test(file) &&
      !file.includes('..')
    ) {
      records.push({ path: '/' + file, target: DOCS_BASE + file });
      continue;
    }
    if (
      !/^(docs|en|api-reference)\//.test(file) ||
      !file.endsWith('.md') ||
      file.includes('..') ||
      file.includes('\\')
    )
      continue;
    const stem = file.slice(0, -3);
    const index = stem.endsWith('/index');
    const logical = index ? stem.slice(0, -5) : stem;
    const target = DOCS_BASE + logical;
    records.push({ path: '/' + logical + (index ? '' : '/'), target });
    records.push({ path: '/' + stem + '.html', target });
  }
  if (new Set(records.map((r) => r.path)).size !== records.length) {
    throw new Error('Duplicate legacy documentation route.');
  }
  return records;
}

export function redirectHtml(target) {
  const url = new URL(target);
  if (
    url.origin !== new URL(DOCS_BASE).origin ||
    !url.pathname.startsWith('/cloudforge/') ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      'Legacy documentation target must be a fixed central CloudForge page.'
    );
  }
  const encoded = JSON.stringify(target).replace(/</g, '\\u003c');
  const script =
    'const target = new URL(' +
    encoded +
    '); target.search = location.search; target.hash = location.hash; location.replace(target.href);';
  const safe = escapeHtml(target);
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    escapeHtml(contentPolicy([script])) +
    '">' +
    '<script src="/anti-claude.js" data-anti-claude="1"></script>' +
    '<link rel="canonical" href="' +
    safe +
    '"><title>CloudForge documentation moved</title>' +
    '<noscript><meta http-equiv="refresh" content="0;url=' +
    safe +
    '"></noscript></head><body>' +
    '<h1>CloudForge 文档已迁移 / Documentation moved</h1>' +
    '<p><a href="' +
    safe +
    '">打开官方文档 / Open the official documentation</a></p>' +
    '<p>JavaScript preserves the query and fragment. With JavaScript disabled, this link and the refresh use the fixed page address.</p>' +
    '<script>' +
    script +
    '</script></body></html>\n'
  );
}
