# Deployment Modes & Operations

You can deploy CloudForge via the zero-clone npm installer CLI, from a local clone with `pnpm cloudforge`, via manual `wrangler.jsonc` commands, or locally using `pnpm dev`.

## 1. Official Installer CLI (Recommended)

The CLI in `scripts/cloudforge/` (published as `@cybernova2333/cloudforge`) inspects Cloudflare credentials, provisions D1, R2 buckets, and Artifacts namespaces, applies all 67 D1 migrations in `migrations/`, deploys the Worker, and keeps local installation state outside your repository.

```bash
# Fresh production install into your own Cloudflare account
pnpm dlx @cybernova2333/cloudforge install

# Equivalent inside a cloned repository
pnpm cloudforge install
```

Visit your instance root after deploy to complete first-run setup at `/setup` and review **Site admin → Setup**.

### Operations & Recovery Subcommands

| Command                                             | Purpose                                                                                       |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `pnpm dlx @cybernova2333/cloudforge status`         | Show tracked installation metadata, Worker status, and D1 migration state                     |
| `pnpm dlx @cybernova2333/cloudforge upgrade`        | Verify schema/trigger preflight, run pending D1 migrations, and deploy updated Worker         |
| `pnpm dlx @cybernova2333/cloudforge adopt`          | Adopt an existing manually deployed instance into CLI management                              |
| `pnpm dlx @cybernova2333/cloudforge reset-password` | Offline password reset and session revocation (requires explicit target & confirmation)       |
| `pnpm dlx @cybernova2333/cloudforge reset-mfa`      | Offline TOTP & recovery-code reset without relaxing instance MFA policy                       |
| `pnpm cloudforge access-preflight`                  | Read-only check of D1 schema state (`legacy` / `compat-v1` / `runtime-bridge-v1`)             |
| `pnpm cloudforge access-drain-status`               | Read-only inspection of in-flight D1 tasks across Actions, Runners, Agents, and `push_events` |

::: info Fresh Releases
Append `--prefer-online` to `pnpm dlx` right after publishing a new package version, and pass `--name <instance>` when managing multiple instances.
:::

## 2. Manual `wrangler.jsonc` & Token Permissions

Copy `wrangler.jsonc.example` to `wrangler.jsonc`, create the D1 database, three R2 buckets, and Artifacts namespace, then run:

```bash
pnpm build
pnpm exec wrangler d1 migrations apply <your-d1-db> --remote
pnpm exec wrangler deploy
```

Any `CLOUDFLARE_API_TOKEN` used by the installer or CI must include account scopes documented in `docs/setup.md`: Workers Scripts (Edit), Workers Tail (Read), R2 Storage (Edit), D1 (Edit), Containers (Edit), Workers AI (Read), Cloudflare Artifacts (Edit), AI Gateway (as needed), Workers Observability/Analytics (Read for usage metrics), plus Zone DNS/Workers Routes and Email Sending when configuring custom domains and email delivery.

## 3. Local Development (`pnpm dev`)

```bash
pnpm install --frozen-lockfile
cp wrangler.jsonc.example wrangler.jsonc
cp .dev.vars.example .dev.vars
pnpm db:migrate:local
pnpm dev             # Starts Vite + local workerd at http://localhost:8080
pnpm seed:demo       # Optional: seeds sample PRs, stacks, review findings, and runs
```

## Public read-only demo maintenance

The public site at [cloudforge.cbnv.me](https://cloudforge.cbnv.me/) uses fictional, bundled examples and no Cloudflare backend or credentials. It is separate from the instance deployment modes above. Its authoritative documentation is [the central documentation site](https://docs.cbnv.me/cloudforge/en/).

From the repository root, after installing locked dependencies:

```sh
pnpm public-demo:build --test-build
pnpm public-demo:verify
```

This local output records testBuild=true and sourceCommit=null. A release omits `--test-build` and requires a clean checkout. The manual `public-demo.yml` workflow only runs on main and executes the original production build, typecheck, notices check and complete test suite before packaging and deploying the full site. It does not deploy the Worker or require production secrets.

Pages packaging uses `scripts/public-demo/package.mjs` to create an uncompressed `artifact.tar` from the verified file list, including `demo-info.json` and every `.github` example-code route. It checks archive membership, extracts its own archive into a fresh directory, and verifies every size/hash and the receipt again. Only regular files are allowed, and existing destinations cannot be overwritten. The pinned official `upload-artifact` action uploads this tar. Existing 16 MiB per-file and 250 MiB total-content limits remain, plus a 260 MiB tar limit. Packaging requires the exact published source SHA and rejects local testBuild output.

Manual dispatch requires the complete `source_sha`. Both the build and deployment verify that it remains the current main commit. The workflow summary records the SHA-256 of the uploaded artifact’s `demo-info.json`. Obtain that digest from this exact CI artifact or its trusted build output, never from the live site itself or a different local build with a different timestamp:

```sh
pnpm public-demo:verify --url https://cloudforge.cbnv.me/ --expected-commit <SOURCE_SHA> --expected-receipt-sha <CI_RECEIPT_SHA256>
```

The artifact includes exact source links, license notices and file hashes. Known legacy documentation URLs, including the architecture diagram, redirect to fixed central pages with canonical and clickable fallbacks. JavaScript preserves query/hash; the no-JavaScript refresh uses the fixed target. Unknown demo paths stay unavailable. The existing documentation snapshot publication remains independent.
