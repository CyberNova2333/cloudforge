// SPDX-License-Identifier: AGPL-3.0-only
// CloudForge Additional Terms apply; see LICENSE-ADDITIONAL_TERMS-zh-CN.md (English reference: LICENSE-ADDITIONAL_TERMS-en.md).
import path from 'node:path';
import type { Plugin } from 'vite';
import { demoHtml } from './policy.mjs';

const substitutions = new Map([
  ['src/lib/api/api.ts', 'src/public-demo/transport.ts'],
  ['src/lib/auth/auth.ts', 'src/public-demo/auth.ts'],
  ['src/lib/api/live.tsx', 'src/public-demo/live.tsx'],
]);

/** Resolve exact modules only. Production builds never install this plugin. */
export function publicDemoPlugin(): Plugin {
  let root = process.cwd();
  return {
    name: 'cloudforge:public-demo-boundary',
    enforce: 'pre',
    configResolved(config) {
      root = config.root;
    },
    resolveId(source, importer) {
      let absolute: string | undefined;
      if (source.startsWith('@/'))
        absolute = path.resolve(root, 'src', source.slice(2));
      else if (path.isAbsolute(source)) absolute = source;
      else if (source.startsWith('.') && importer)
        absolute = path.resolve(path.dirname(importer.split('?')[0]), source);
      if (!absolute) return null;
      const candidate = path.relative(root, absolute).split(path.sep).join('/');
      for (const [original, replacement] of substitutions) {
        if (
          candidate === original ||
          candidate === original.replace(/\.tsx?$/, '')
        ) {
          return path.resolve(root, replacement);
        }
      }
      return null;
    },
    transformIndexHtml: { order: 'pre', handler: demoHtml },
    generateBundle(_options, bundle) {
      const forbidden = [
        ...substitutions.keys(),
        'src/lib/auth/recentAuthentication.ts',
        'src/lib/auth/authClient.ts',
      ];
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue;
        for (const id of item.moduleIds) {
          const relative = path
            .relative(root, id.split('?')[0])
            .split(path.sep)
            .join('/');
          if (
            forbidden.includes(relative) ||
            relative.startsWith('worker/') ||
            /(?:^|\/)elkjs(?:\/|$)/.test(id)
          ) {
            this.error(
              'A production-only module entered the public demo: ' + relative
            );
          }
        }
      }
    },
  };
}
