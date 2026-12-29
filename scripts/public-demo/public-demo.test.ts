// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { apiFetch, apiText, ApiError } from '../../src/public-demo/transport';
import {
  API_BASE,
  HEAD,
  commits,
  demoRoutes,
  jobsFor,
  runs,
} from '../../src/public-demo/fixtures';
import {
  contentPolicy,
  demoHtml,
  documentationRoutes,
  redirectHtml,
  scriptHash,
  sha256,
} from './policy.mjs';
import {
  ROBOTS_TXT,
  filesUnder,
  finalizeSite,
  routeFile,
  validateReceipt,
  verifyLocalSite,
} from './artifact.mjs';
import { packageSite } from './package.mjs';

import {
  main as verifyOnline,
  publicDemoOrigin,
  verifyReceiptBytes,
} from './verify.mjs';

afterEach(() => vi.unstubAllGlobals());

describe('公开演示的本地读取边界', () => {
  it('仅返回独立副本与真实只读权限，不触发网络、凭据或后台执行', async () => {
    const forbidden = vi.fn(() => {
      throw new Error('No network API is permitted.');
    });
    for (const name of ['fetch', 'WebSocket', 'EventSource', 'Worker'])
      vi.stubGlobal(name, forbidden);
    const first = await apiFetch<any>(API_BASE);
    expect(first.permissions).toEqual({
      read: true,
      write: false,
      admin: false,
    });
    first.permissions.admin = true;
    first.name = 'changed';
    expect(await apiFetch<any>(API_BASE)).toMatchObject({
      name: 'orbit-notes',
      permissions: { admin: false },
    });
    expect(await apiFetch('/api/repos')).toHaveLength(1);
    expect(await apiFetch('/api/agents')).toEqual([]);
    expect(await apiFetch('/api/setup/status')).toMatchObject({
      setupRequired: false,
      signup: { enabled: false },
    });
    expect(forbidden).not.toHaveBeenCalled();
  });
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])(
    '拒绝 %s，即使目标是允许的读取路径',
    async (method) => {
      await expect(apiFetch(API_BASE, { method })).rejects.toMatchObject({
        status: 405,
      });
    }
  );
  it.each([
    { body: 'x' },
    { json: {} },
    { credentials: 'include' },
    { headers: { Authorization: 'fixture-only' } },
    { headers: { Cookie: 'fixture-only' } },
  ])('拒绝正文或凭据 %j', async (init) => {
    await expect(
      apiFetch(API_BASE, init as RequestInit)
    ).rejects.toBeInstanceOf(ApiError);
  });
  it.each([
    'https://example.invalid/api/repos',
    '/api/re\tpos',
    '/api/re\npos',
    '//example.invalid/api/repos',
    '/api/auth/session',
    '/api/admin',
    '/api/repos/other/repository',
    API_BASE + '/unknown',
    API_BASE + '/contents/../settings',
    API_BASE + '/%63ontents',
    API_BASE + '/contents?refPath=main/../../secret',
    API_BASE + '/contents?refPath=main/missing',
    API_BASE + '/contents?refPath=main/constructor',
    API_BASE + '/contents?refPath=main/__proto__',
    API_BASE + '/contents?refPath=main&refPath=main',
    API_BASE + '/contents?next=https://example.invalid',
    API_BASE + '/contents#fragment',
    API_BASE + '/pulls/999',
    API_BASE + '/actions/runs/999',
    API_BASE + '/commit/' + 'f'.repeat(40),
    API_BASE + '/issues?page=0',
    API_BASE + '/issues?limit=999',
    API_BASE + '/issues?state=unknown',
    API_BASE + '/agent-runs?pull=3&kind=arbitrary',
    API_BASE + '/commit-statuses?shas=' + HEAD + ',' + HEAD,
  ])('未知或歧义输入不返回有效数据：%s', async (url) => {
    await expect(apiFetch(url)).rejects.toBeInstanceOf(ApiError);
  });
  it('取消信号仍被尊重', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      apiFetch(API_BASE, { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('支持真实组件的分支、文件、搜索、状态和有界分页', async () => {
    expect(await apiFetch(API_BASE + '/contents')).toMatchObject({
      kind: 'tree',
      ref: 'main',
    });
    expect(
      await apiFetch(
        API_BASE + '/contents?refPath=feature%2Flabels%2Fsrc%2Fnotes.ts'
      )
    ).toMatchObject({
      kind: 'blob',
      ref: 'feature/labels',
      path: 'src/notes.ts',
    });
    expect(await apiFetch(API_BASE + '/commits?ref=main&page=2')).toEqual({
      commits: [],
      hasMore: false,
    });
    expect(
      await apiFetch<any>(API_BASE + '/issues?state=all&q=nonexistent')
    ).toMatchObject({ issues: [], total: 0 });
    expect(await apiFetch<any>(API_BASE + '/pulls?state=closed')).toMatchObject(
      { total: 1 }
    );
    expect(await apiFetch<any>(API_BASE + '/pulls/3')).toMatchObject({
      canMerge: false,
      canApprove: false,
    });
    expect(await apiFetch<any>(API_BASE + '/pulls/3/files')).toHaveLength(1);
    expect(
      await apiFetch<any>(API_BASE + '/pulls?state=open&q=%233')
    ).toMatchObject({ total: 1 });
    expect(
      await apiFetch<any>(API_BASE + '/pulls?state=open&q=feature%2Flabels')
    ).toMatchObject({ total: 1 });
    expect(
      await apiFetch<any>(API_BASE + '/commits/' + HEAD + '/runs')
    ).toMatchObject({ state: 'success' });
    expect(
      await apiFetch(API_BASE + '/agent-runs?pull=3&kind=review&limit=5')
    ).toEqual({ runs: [], nextCursor: null });
  });
  it('文本日志也仅来自精确样例，未知路径不会退回 fetch', async () => {
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    const run = runs[0],
      job = jobsFor(run)[0],
      step = job.steps[0];
    const url =
      API_BASE +
      '/actions/runs/' +
      run.runNumber +
      '/jobs/' +
      job.id +
      '/steps/' +
      step.number +
      '/logs';
    expect(await apiText(url)).toContain(
      'No command, Git operation, CI job or AI task was executed.'
    );
    await expect(apiText(url + '?raw=1')).rejects.toBeInstanceOf(ApiError);
    await expect(
      apiText(url.replace('/steps/1/', '/steps/999/'))
    ).rejects.toBeInstanceOf(ApiError);
    await expect(apiText('/api/auth/session')).rejects.toBeInstanceOf(ApiError);
    expect(network).not.toHaveBeenCalled();
  });
});

describe('静态产物与旧文档兼容边界', () => {
  it('复用原主题脚本字节的 CSP 哈希，禁止三类网络/提交/Worker 能力', () => {
    const source = readFileSync('index.html', 'utf8');
    const script = source.match(/<script>([\s\S]*?)<\/script>/)![1];
    const html = demoHtml(source).replaceAll('&#39;', "'");
    expect(html).toContain(script);
    expect(html).toContain(scriptHash(script));
    expect(html).toContain('/src/public-demo/main.tsx');
    expect(html).not.toContain('src="/src/main.tsx"');
    for (const directive of [
      "connect-src 'none'",
      "form-action 'none'",
      "worker-src 'none'",
    ])
      expect(html).toContain(directive);
    expect(() =>
      demoHtml(source.replace('<script>', '<script src="/unexpected.js">'))
    ).toThrow();
  });
  it('仅实际文档清单产生确定别名；根首页不被重定向', () => {
    const routes = documentationRoutes([
      'index.md',
      'docs/index.md',
      'docs/configuration.md',
      'en/index.md',
      'en/docs/configuration.md',
      '../private.md',
    ]);
    expect(routes).toHaveLength(8);
    expect(routes).toContainEqual({
      path: '/en/',
      target: 'https://docs.cbnv.me/cloudforge/en/',
    });
    expect(routes).toContainEqual({
      path: '/docs/configuration.html',
      target: 'https://docs.cbnv.me/cloudforge/docs/configuration',
    });
    expect(routes.some((r) => r.path === '/')).toBe(false);
    expect(
      documentationRoutes(['diagrams/cloudforge-architecture.html'])
    ).toEqual([
      {
        path: '/diagrams/cloudforge-architecture.html',
        target:
          'https://docs.cbnv.me/cloudforge/diagrams/cloudforge-architecture.html',
      },
    ]);
    expect(documentationRoutes(['diagrams/../private.html'])).toEqual([]);
    expect(new Set(demoRoutes()).size).toBe(demoRoutes().length);
    for (const route of demoRoutes())
      expect(route).not.toMatch(/^\/(?:docs|en|api-reference)(?:\/|$)/);
    expect(routeFile('/docs/')).toBe(routeFile('/docs/index.html'));
  });
  it('query/hash 仅赋给固定中央目标；恶意 next 不改变 origin 或路径', () => {
    const target = 'https://docs.cbnv.me/cloudforge/en/docs/configuration';
    const html = redirectHtml(target);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
    const replace = vi.fn();
    vm.runInNewContext(script, {
      URL,
      location: {
        search: '?next=https%3A%2F%2Fevil.invalid%2F&mode=demo',
        hash: '#configuration',
        replace,
      },
    });
    const url = new URL(replace.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe(target);
    expect(url.search).toBe('?next=https%3A%2F%2Fevil.invalid%2F&mode=demo');
    expect(url.hash).toBe('#configuration');
    expect(html).toContain('<link rel="canonical" href="' + target + '">');
    expect(html).toContain(
      '<noscript><meta http-equiv="refresh" content="0;url=' + target
    );
    expect(html).toContain('<a href="' + target + '">');
    expect(html.replaceAll('&#39;', "'")).toContain(scriptHash(script));
    expect(() => redirectHtml('https://evil.invalid/cloudforge/en/')).toThrow();
  });
  it.each([
    '/../secret',
    '/docs/../../secret',
    '/docs/%2e%2e/secret',
    '/docs\\secret',
    '/docs/?next=secret',
  ])('拒绝不安全输出路由：%s', (route) => {
    expect(() => routeFile(route)).toThrow();
  });
  it('回执拒绝字符串强转、假 source 身份和缺页，不把测试构建当发布版本', () => {
    const receipt = {
      schema: 1,
      project: 'cloudforge',
      mode: 'read-only',
      testBuild: true,
      sourceCommit: null,
      builtAt: '2026-12-03T00:00:00.000Z',
      files: [{ path: 'index.html', bytes: 0, sha256: 'a'.repeat(64) }],
    };
    expect(() => validateReceipt(receipt, 'b'.repeat(40))).toThrow();
    expect(() =>
      validateReceipt({
        ...receipt,
        testBuild: false,
        sourceCommit: ['b'.repeat(40)],
      })
    ).toThrow();
    expect(() =>
      validateReceipt({
        ...receipt,
        files: [{ path: '../private', bytes: 0, sha256: 'a'.repeat(64) }],
      })
    ).toThrow();
  });
});

describe('完整静态包的回执校验', () => {
  function fixture(published = false) {
    const directory = mkdtempSync(
      path.join(tmpdir(), 'cloudforge-public-artifact-')
    );
    mkdirSync(path.join(directory, 'assets'));
    writeFileSync(
      path.join(directory, 'assets/main.js'),
      '// synthetic bundled fixture\n'
    );
    writeFileSync(
      path.join(directory, 'index.html'),
      demoHtml(readFileSync('index.html', 'utf8')).replace(
        '/src/public-demo/main.tsx',
        '/assets/main.js'
      )
    );
    const receipt = finalizeSite(directory, {
      repositoryRoot: process.cwd(),
      sourceCommit: published ? 'b'.repeat(40) : null,
      testBuild: !published,
      builtAt: '2026-12-03T00:00:00.000Z',
    });
    return { directory, receipt };
  }

  it('Pages 归档保留全部 .github 浏览页，并将源硬链接写成独立普通文件', () => {
    const { directory, receipt } = fixture(true);
    const output = mkdtempSync(
      path.join(tmpdir(), 'cloudforge-pages-package-')
    );
    try {
      for (const name of ['--checkpoint=1', 'assets/literal name.txt']) {
        const body = Buffer.from('literal manifest filename\n');
        writeFileSync(path.join(directory, name), body);
        receipt.files.push({
          path: name,
          bytes: body.length,
          sha256: sha256(body),
        });
      }
      writeFileSync(
        path.join(directory, 'demo-info.json'),
        JSON.stringify(receipt, null, 2) + '\n'
      );
      const workflow = routeFile(
        '/demo/orbit-notes/blob/main/.github/workflows/ci.yml'
      );
      const linked = routeFile('/demo/orbit-notes/blob/main/src/notes.ts');
      unlinkSync(path.join(directory, linked));
      linkSync(
        path.join(directory, 'index.html'),
        path.join(directory, linked)
      );
      expect(lstatSync(path.join(directory, linked)).nlink).toBeGreaterThan(1);

      // Reproduce the official wrapper's directory exclusion against a
      // complete, verified site; that archive must fail the existing verifier.
      const oldArchive = path.join(output, 'excluded.tar');
      execFileSync('tar', [
        '--create',
        '--file',
        oldArchive,
        '--directory',
        directory,
        '--hard-dereference',
        '--exclude=.git',
        '--exclude=.github',
        '.',
      ]);
      const oldExtracted = path.join(output, 'excluded');
      mkdirSync(oldExtracted);
      execFileSync('tar', [
        '--extract',
        '--file',
        oldArchive,
        '--directory',
        oldExtracted,
      ]);
      expect(() => verifyLocalSite(oldExtracted, 'b'.repeat(40))).toThrow(
        'Unlisted files'
      );
      expect(existsSync(path.join(oldExtracted, workflow))).toBe(false);

      const archive = path.join(output, 'artifact.tar');
      expect(packageSite(directory, archive, 'b'.repeat(40))).toMatchObject({
        sourceCommit: 'b'.repeat(40),
        testBuild: false,
        files: receipt.files.length,
        archiveFiles: receipt.files.length + 1,
      });
      const extracted = path.join(output, 'complete');
      mkdirSync(extracted);
      execFileSync('tar', [
        '--extract',
        '--file',
        archive,
        '--directory',
        extracted,
      ]);
      expect(verifyLocalSite(extracted, 'b'.repeat(40)).files).toBe(
        receipt.files.length
      );
      expect(readFileSync(path.join(extracted, workflow))).toEqual(
        readFileSync(path.join(directory, 'index.html'))
      );
      for (const name of ['--checkpoint=1', 'assets/literal name.txt'])
        expect(readFileSync(path.join(extracted, name), 'utf8')).toBe(
          'literal manifest filename\n'
        );
      expect(lstatSync(path.join(extracted, linked)).nlink).toBe(1);
      expect(lstatSync(path.join(extracted, 'index.html')).nlink).toBe(1);
      expect(readFileSync(path.join(extracted, 'demo-info.json'))).toEqual(
        readFileSync(path.join(directory, 'demo-info.json'))
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(output, { recursive: true, force: true });
    }
  });

  it('打包拒绝错误身份、未列文件、篡改与符号链接；失败不发布目标', () => {
    const { directory } = fixture(true);
    const output = mkdtempSync(
      path.join(tmpdir(), 'cloudforge-pages-rejected-')
    );
    const archive = path.join(output, 'artifact.tar');
    const asset = path.join(directory, 'assets/main.js');
    const original = readFileSync(asset);
    try {
      expect(() => packageSite(directory, archive, 'c'.repeat(40))).toThrow(
        'requested published commit'
      );
      expect(existsSync(archive)).toBe(false);
      writeFileSync(path.join(directory, 'unlisted.txt'), 'unlisted');
      expect(() => packageSite(directory, archive, 'b'.repeat(40))).toThrow(
        'Unlisted files'
      );
      unlinkSync(path.join(directory, 'unlisted.txt'));
      writeFileSync(asset, 'changed');
      expect(() => packageSite(directory, archive, 'b'.repeat(40))).toThrow(
        'Asset mismatch'
      );
      unlinkSync(asset);
      symlinkSync(path.join(directory, 'index.html'), asset);
      expect(() => packageSite(directory, archive, 'b'.repeat(40))).toThrow(
        'Symbolic links'
      );
      unlinkSync(asset);
      writeFileSync(asset, original);
      expect(existsSync(archive)).toBe(false);
      expect(() =>
        packageSite(
          directory,
          path.join(directory, 'artifact.tar'),
          'b'.repeat(40)
        )
      ).toThrow('outside the public site');
      expect(existsSync(path.join(directory, 'artifact.tar'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(output, { recursive: true, force: true });
    }
  });

  it('打包不覆盖已有文件或悬空链接，保留原目标和完整源码包', () => {
    const { directory } = fixture(true);
    const output = mkdtempSync(
      path.join(tmpdir(), 'cloudforge-pages-exclusive-')
    );
    const archive = path.join(output, 'artifact.tar');
    try {
      writeFileSync(archive, 'existing artifact');
      expect(() => packageSite(directory, archive, 'b'.repeat(40))).toThrow(
        'already exists'
      );
      expect(readFileSync(archive, 'utf8')).toBe('existing artifact');
      unlinkSync(archive);
      const missing = path.join(output, 'missing');
      symlinkSync(missing, archive);
      expect(() => packageSite(directory, archive, 'b'.repeat(40))).toThrow();
      expect(lstatSync(archive).isSymbolicLink()).toBe(true);
      expect(existsSync(missing)).toBe(false);
      expect(verifyLocalSite(directory, 'b'.repeat(40)).testBuild).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(output, { recursive: true, force: true });
    }
  });

  it('接纳完整测试包；逐字节差异和未列入清单的文件都会失败', () => {
    const { directory, receipt } = fixture();
    try {
      expect(verifyLocalSite(directory)).toMatchObject({
        testBuild: true,
        sourceCommit: null,
        routes: demoRoutes().length,
      });
      expect(receipt.documentationRedirects).toContainEqual({
        path: '/docs/',
        target: 'https://docs.cbnv.me/cloudforge/docs/',
      });
      writeFileSync(path.join(directory, 'assets/main.js'), '// changed\n');
      expect(() => verifyLocalSite(directory)).toThrow('Asset mismatch');
      writeFileSync(
        path.join(directory, 'unexpected.txt'),
        'not in the approved package'
      );
      expect(() => verifyLocalSite(directory)).toThrow('Unlisted files');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('从有效回执逐项拒绝不匹配提交、错误类型、缺失许可和未知数据集', () => {
    const { directory, receipt } = fixture();
    try {
      expect(validateReceipt(receipt).files).toBeGreaterThan(100);
      expect(() => validateReceipt(receipt, 'b'.repeat(40))).toThrow(
        'requested published commit'
      );
      expect(() =>
        validateReceipt({
          ...receipt,
          testBuild: false,
          sourceCommit: ['b'.repeat(40)],
        })
      ).toThrow('source identity');
      expect(() =>
        validateReceipt({ ...receipt, datasetVersion: 'future-unknown' })
      ).toThrow('Invalid public demo receipt');
      expect(() =>
        validateReceipt({
          ...receipt,
          files: receipt.files.filter((f) => f.path !== 'licenses/LICENSE'),
        })
      ).toThrow('Missing public license');
      expect(() =>
        validateReceipt({
          ...receipt,
          files: [
            { ...receipt.files[0], path: '../private' },
            ...receipt.files.slice(1),
          ],
        })
      ).toThrow('Invalid public asset record');
      expect(() =>
        validateReceipt({ ...receipt, builtAt: '2026-02-31T00:00:00.000Z' })
      ).toThrow('Invalid public demo receipt');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('线上校验先核对固定域名与外部可信回执摘要，再接受发布身份', async () => {
    expect(publicDemoOrigin('https://cloudforge.cbnv.me/').origin).toBe(
      'https://cloudforge.cbnv.me'
    );
    for (const url of [
      'https://example.invalid/',
      'http://cloudforge.cbnv.me/',
      'https://cloudforge.cbnv.me/sub/',
      'https://cloudforge.cbnv.me/?bust=1',
      'https://user@cloudforge.cbnv.me/',
    ])
      expect(() => publicDemoOrigin(url)).toThrow('fixed HTTPS');
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    await expect(
      verifyOnline([
        '--url',
        'https://example.invalid/',
        '--expected-commit',
        'b'.repeat(40),
        '--expected-receipt-sha',
        'a'.repeat(64),
      ])
    ).rejects.toThrow('fixed HTTPS');
    await expect(
      verifyOnline([
        '--url',
        'https://cloudforge.cbnv.me/',
        '--expected-commit',
        'b'.repeat(40),
      ])
    ).rejects.toThrow('CI artifact receipt');
    expect(network).not.toHaveBeenCalled();
    const { directory, receipt } = fixture(true);
    try {
      const bytes = Buffer.from(JSON.stringify(receipt));
      expect(
        verifyReceiptBytes(bytes, 'b'.repeat(40), sha256(bytes)).receipt
      ).toMatchObject({ testBuild: false, sourceCommit: 'b'.repeat(40) });
      expect(() =>
        verifyReceiptBytes(
          Buffer.concat([bytes, Buffer.from('\n')]),
          'b'.repeat(40),
          sha256(bytes)
        )
      ).toThrow('trusted CI artifact');
      expect(() =>
        verifyReceiptBytes(
          Buffer.from('not JSON'),
          'b'.repeat(40),
          sha256(bytes)
        )
      ).toThrow('trusted CI artifact');
      expect(() =>
        verifyReceiptBytes(bytes, 'b'.repeat(40), undefined)
      ).toThrow('CI artifact receipt SHA-256');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('生成并校验禁止 Anthropic/Claude 爬虫的 robots.txt，拒绝缺失或被篡改内容', () => {
    const { directory, receipt } = fixture(true);
    try {
      const robots = readFileSync(path.join(directory, 'robots.txt'), 'utf8');
      expect(robots).toBe(ROBOTS_TXT);
      expect(robots.trimEnd().split('\n\n')).toEqual([
        'User-agent: ClaudeBot\nDisallow: /',
        'User-agent: Claude-SearchBot\nDisallow: /',
        'User-agent: Claude-User\nDisallow: /',
        'User-agent: Claude-Web\nDisallow: /',
        'User-agent: anthropic-ai\nDisallow: /',
        'User-agent: *\nAllow: /',
      ]);
      expect(verifyLocalSite(directory, 'b'.repeat(40)).sourceCommit).toBe(
        'b'.repeat(40)
      );
      expect(() =>
        validateReceipt(
          {
            ...receipt,
            files: receipt.files.filter((file) => file.path !== 'robots.txt'),
          },
          'b'.repeat(40)
        )
      ).toThrow('Incomplete or excessive public artifact.');
      const tampered = Buffer.from('User-agent: *\nAllow: /\n');
      writeFileSync(path.join(directory, 'robots.txt'), tampered);
      const updated = {
        ...receipt,
        files: receipt.files.map((file) =>
          file.path === 'robots.txt'
            ? {
                path: 'robots.txt',
                bytes: tampered.length,
                sha256: sha256(tampered),
              }
            : file
        ),
      };
      writeFileSync(
        path.join(directory, 'demo-info.json'),
        JSON.stringify(updated, null, 2) + '\n'
      );
      expect(() => verifyLocalSite(directory, 'b'.repeat(40))).toThrow(
        'Unexpected robots.txt content.'
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
