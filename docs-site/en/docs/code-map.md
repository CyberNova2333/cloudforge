# Code Map & Contributor Verification Workflow

See the full Chinese directory-by-directory map in `repo-docs/code-map.md` and evidence ledger in `repo-docs/references/source-evidence.md`. Below is the structural summary for contributors.

## Domain Directory Layout

| Area                           | Path                                                                                                                                                       | Responsibility                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Worker Entry & Cron**        | `worker/src/index.ts`, `worker/src/cron.ts`                                                                                                                | Hono OpenAPI gateway, Git/LFS dispatch, Workflow/DO exports, cron schedules (`*/5 * * * *`, `30 2 * * *`, `17 4 * * *`)                |
| **Git & LFS**                  | `worker/src/git/`, `worker/src/lfs/`                                                                                                                       | Smart HTTP, pack/pktline, `decidePush`, `push_events` outbox, R2 presigned Batch API                                                   |
| **Reviews, Agents & Learning** | `worker/src/review/`, `worker/src/agents/`, `worker/src/learn/`                                                                                            | `reviewVerdict`, `AgentReviewer` DO (`engine: pi`), `AGENT.md` sync, `agent_lessons` feedback loop                                     |
| **Stacking & Merge**           | `worker/src/stack/`, `worker/src/merge/`, `worker/src/pulls/`, `worker/src/releases/`                                                                      | DAG lineage & `reconcile`, `landPull` CAS rebase+FF, `landing-recovery`, `close-recovery`, `vX.Y.Z` releases                           |
| **Actions CI**                 | `worker/src/actions/`                                                                                                                                      | YAML parser, `ActionsRun`, `JobRunner` Containers, `ActionsQueue`, `secrets`, `cloudforge/relevance@v1`                                |
| **Collaboration & Auth**       | `worker/src/issues/`, `worker/src/notifications/`, `worker/src/webhooks/`, `worker/src/auth/`, `worker/src/oidc/`, `worker/src/access/`, `worker/src/mcp/` | Shared `#N` issues, mention inbox/emails, HMAC webhooks, D1 session & MFA policies, OIDC SSO, `access_runtime_state`, OAuth 2.1 `/mcp` |
| **Frontend SPA**               | `src/`                                                                                                                                                     | React 18, Primer CSS, TanStack Query, `src/locales/zh/` i18n dictionaries                                                              |
| **Tooling & DB**               | `scripts/cloudforge/`, `scripts/database/`, `scripts/githooks/`, `scripts/agents/`, `migrations/`                                                          | Installer CLI (`@cybernova2333/cloudforge`), Drizzle migration generator (67 SQL files), Chinese commit/hook rules                     |

## Contributor Verification Commands

Every backend test belongs in `worker/src/__tests__/<domain>/` and must be registered in `.github/workflows/ci.yml` (enforced by `ci-workflow.test.ts`):

```bash
pnpm typecheck
pnpm test                 # Runs Node Vitest (scripts/cloudforge/vitest.config.ts) then workerd D1 tests
pnpm agents:sync --check  # Verifies CLAUDE.md and .agents/skills/ stay synced with AGENTS.md
pnpm format:check         # Checks Prettier rules matching .husky/pre-commit lint-staged
```

Commits must use Chinese Conventional Commits subjects (e.g., `docs(docs): ...`), include a `文档:` body line, and carry a `Co-authored-by:` trailer (`scripts/githooks/rules.mjs`).

## Read-only public demo

`src/public-demo/main.tsx` and `DemoApp.tsx` compose existing repository components, the original theme and a finite route set. They do not mount production sign-in or administration. `fixtures.ts` holds original fictional data. `transport.ts` accepts exact GET paths and supported query parameters, returns independent copies, and rejects writes, credentials, unknown records and ambiguous requests. Repository capabilities are read=true, write/admin=false; unknown routes are rejected before mounting repository pages.

Only Vite’s `public-demo` mode installs `scripts/public-demo/vite-plugin.ts`, which replaces the exact API, authentication and live-update modules. Default production builds retain their plugins and behavior. `PublicDemoContext` defaults to false and controls presentation only. Production `apiText` preserves the former native Actions-log request, relative URL, credentials=include, empty text for non-success responses and exception propagation. Both JSON and text reads in the demo use the fixed local whitelist.

`scripts/public-demo/build.mjs` builds a complete temporary site; `artifact.mjs` checks finite routes, public assets, licenses and every file’s size/SHA-256 before replacing the output. Releases require a clean checkout and exact sourceCommit. `--test-build` explicitly records testBuild=true and sourceCommit=null. The original theme script’s bytes determine its CSP hash; connect-src, form-action and worker-src are none. Existing ELK exclusion and license banners remain enabled, with no added dependencies.

`scripts/public-demo/package.mjs` remains an offline packager that reuses full receipt verification to build and self-verify a NUL/verbatim GNU tar archive (including nested `.github` pages and existing 16 MiB / 250 MiB / 260 MiB limits). Because GitHub Pages `deploy-pages` rejected that custom tar archive (`deployment_failed`), `public-demo.yml` uploads `dist/public-demo` directly with the pinned official `actions/upload-pages-artifact` action (`include-hidden-files: true`, preserving `.nojekyll`, `CNAME`, and `robots.txt`), which unconditionally excludes `.git` and `.github` when creating the Pages tar (omitting the 15 nested `.github` example-code routes).

Known old documentation routes are generated separately by `policy.mjs` from actual documentation sources. A fixed central target receives the original query/fragment. Without JavaScript, canonical, a clickable fallback and a fixed refresh remain available, without dynamic suffix preservation. The main-only manual `public-demo.yml` workflow requires the existing production build, type, notices and full test gates before deploying the Pages artifact. The documentation snapshot workflow is unchanged.

`scripts/public-demo/public-demo.test.ts` runs in the existing Node test collection of `pnpm test`. `src/lib/api/uiApi.test.ts` checks unchanged production log behavior. Browser and deployment evidence are recorded separately; passing unit tests or reading a receipt alone does not prove deployment success.

The central documentation theme’s `i18n.ts` selects a preferred language only at the project’s neutral root. Explicit language/deep URLs take priority, and Layout/enhanceApp pass the actual base. The menu hook adds a missing query only to the exact same-origin, same-project language counterpart, preserving its fragment, prior asynchronous hooks and one history entry. Fourteen regression cases run in the existing `docs:build` gate; other browser storage and publication permissions stay unchanged.

Online `verify.mjs` accepts only the fixed public demo origin and authenticates the raw receipt against an externally supplied SHA-256 from the exact CI artifact before checking source identity and every manifest asset (note: against GitHub Pages deployments uploaded via `actions/upload-pages-artifact`, strict `verify.mjs --url` is expected to hit HTTP 404 on the 15 excluded `.github` routes; full-manifest verification runs locally via `pnpm public-demo:verify` / offline `package.mjs`, while live Pages checks verify `demo-info.json` SHA-256, `robots.txt`, and non-`.github` assets). Manual dispatch compares source_sha with current main both before build and before deployment; CI emits that artifact’s receipt digest rather than trusting a live site’s self-reported identity.
