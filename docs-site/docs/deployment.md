# 多模式部署与运维指南

CloudForge 提供四种常见落地与运行方式：零克隆的 npm 安装器 CLI、源码克隆后运行 `pnpm cloudforge`、手写 `wrangler.jsonc` 手动部署，以及本地全栈开发模式。所有生产部署均严格落在你自己的 Cloudflare 账户中，仓库源码、Secrets 与 AI 配额不经过第三方托管方。

## 模式一：官方安装器 CLI（推荐生产方式）

安装器位于 `scripts/cloudforge/`，打包发布为 `@cybernova2333/cloudforge`。它会交互式校验 Cloudflare 账号与 API 权限、自动创建 D1 / R2 / Artifacts 资源、生成配置、执行 `migrations/` 下的 67 个迁移并部署 Worker，同时把安装记录保存在本机（而非写入共享代码仓库）。

```bash
# 1. 全新安装一个 CloudForge 实例（无需先 clone 代码仓库）
pnpm dlx @cybernova2333/cloudforge install

# 2. 如果你已经 clone 了仓库，可在仓库根目录执行等价入口：
pnpm cloudforge install
```

部署完成后，访问实例首页会自动重定向至一次性初始化页面 `/setup`，使用 CLI 创建或配置的首位管理员凭证创建站点管理员账号，随后即可在 **站点管理 → Setup** 检查绑定状态与待修补项。

### 常用维护与恢复子命令

| 命令                                                | 作用说明                                                                       | 典型使用时机                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------- |
| `pnpm dlx @cybernova2333/cloudforge status`         | 查看已记录安装的目标账号、Worker 与线上迁移/状态诊断                           | 检查当前运行版本或确认实例归属         |
| `pnpm dlx @cybernova2333/cloudforge upgrade`        | 对比目标协议与迁移指纹，先跑只读预检，再按确认计划升级 D1 与 Worker            | 拉取新版本或恢复中断的升级             |
| `pnpm dlx @cybernova2333/cloudforge adopt`          | 接管此前手动部署、未通过安装器建立本地状态文件的已有实例                       | 从手工 `wrangler.jsonc` 迁移到统一运维 |
| `pnpm dlx @cybernova2333/cloudforge reset-password` | 离线重置指定成员密码与清理会话（需显式确认目标，不弱化 MFA 策略）              | 管理员或成员遗失本地密码时             |
| `pnpm dlx @cybernova2333/cloudforge reset-mfa`      | 离线预览并清除指定成员的双因子绑定与恢复码（保留完整审计与策略边界）           | 最后管理员设备遗失时救急恢复           |
| `pnpm cloudforge access-preflight`                  | 只读检查 D1 兼容结构（`legacy` / `compat-v1` / `runtime-bridge-v1`）与阻塞异常 | 准备未来多团队权限迁移前核查数据一致性 |
| `pnpm cloudforge access-drain-status`               | 只读观察六类 D1 在途任务（Actions/Runner/Agent/push_events 等）计数与样本      | 发布切换或排空窗口前确认当前任务存量   |

::: warning 发布刚出新版本时
若 `pnpm dlx` 命中本地旧缓存，请附加 `--prefer-online` 参数再执行；所有在线操作均支持 `--name <实例名>` 区分多实例。
:::

## 模式二：手动配置 `wrangler.jsonc` 与 Cloudflare 权限要求

如果你希望纳入团队自建流水线手动执行 `wrangler`，请从根目录复制 `wrangler.jsonc.example` 为 `wrangler.jsonc`，手动创建 D1、三个 R2 存储桶与 Artifacts 命名空间，并执行：

```bash
pnpm build
pnpm exec wrangler d1 migrations apply <你的D1库名> --remote
pnpm exec wrangler deploy
```

无论使用安装器还是自定义 `CLOUDFLARE_API_TOKEN` 流水线，Cloudflare API Token 都必须具备与资源对应的一组账号及区域权限（具体权限清单维护在 `docs/setup.md`）：

- **Account 级权限**：Workers Scripts（Edit）、Workers Tail（Read）、Workers R2 Storage（Edit）、D1（Edit）、Containers（Edit）、Workers AI（Read）、AI Gateway（Read/Edit，若启用网关）、Cloudflare Artifacts（Edit）、Workers Observability / Analytics（Read，若开启成本统计）。
- **Workers Builds / Email / Zone 级权限（按需）**：若配置自定义域名需要对应 Zone 的 Workers Routes（Edit）与 DNS（Edit）；若开启邀请与通知邮件需要 Email Sending 授权；若使用 Cloudflare R2 预签名接口需要绑定 S3 兼容密钥（`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`）。

## 模式三：本地全栈开发（`pnpm dev`）

本地开发无需连接生产库，通过本地 Vite + Miniflare 模拟 D1 并按开发环境变量连接云端辅助服务：

```bash
# 1. 安装工作区依赖（Node >= 22.18, pnpm 12.6.0）
pnpm install --frozen-lockfile

# 2. 复制本地环境变量与配置模板
cp wrangler.jsonc.example wrangler.jsonc
cp .dev.vars.example .dev.vars

# 3. 写入本地 D1 迁移并启动全栈开发服务（默认 http://localhost:8080）
pnpm db:migrate:local
pnpm dev

# 4. 可选：灌入带 PR 堆叠、审查意见与工作流历史的演示数据
pnpm seed:demo
```

::: tip 开发内存提示
本地 `pnpm dev` 同时加载前端编译与本地 `workerd` 沙箱，`scripts/development/dev.mjs` 默认以安全内存上限拉起进程；请勿随意忽略 `.dev.vars` 中的 `BETTER_AUTH_SECRET`（至少 32 字节）与 `SECRETS_ENCRYPTION_KEY`。
:::

## 公开只读演示的维护

[cloudforge.cbnv.me](https://cloudforge.cbnv.me/) 使用随包发布的原创虚构样例，不连接 Cloudflare 后端或凭据，独立于上述真实实例部署模式。权威文档入口为[中央文档站](https://docs.cbnv.me/cloudforge/)。

在仓库根目录安装锁定依赖后，可构建本地测试包：

```sh
pnpm public-demo:build --test-build
pnpm public-demo:verify
```

本地测试包明确记录 testBuild=true、sourceCommit=null。正式构建去掉 `--test-build`，并要求干净 checkout。手动 `public-demo.yml` 工作流仅在 main 执行，先完成原生产构建、类型、许可与全部测试，再构建、本地校验并部署 Pages 产物，不部署 Worker，也不需要生产 Secrets。

由于 GitHub Pages 的 `deploy-pages` 会拒绝 `scripts/public-demo/package.mjs` 生成的自定义 tar（返回 `deployment_failed`），`public-demo.yml` 使用固定版本的官方 `actions/upload-pages-artifact`（开启 `include-hidden-files: true` 以保留 `.nojekyll`，并随站下发 `robots.txt` 与 `CNAME`）上传 `dist/public-demo`。该官方动作在打包阶段无条件执行 `tar --exclude=.git --exclude=.github`，因此示例仓中 15 个嵌套 `.github` 静态演示路由不会进入上传的 Pages tar。`scripts/public-demo/package.mjs` 仍保留作为离线完整 tar 归档工具（校验成员、16 MiB 单文件 / 250 MiB 正文 / 260 MiB tar 限额并拒绝 testBuild 包）。

手动发布填写完整的 `source_sha`；构建前和部署前都核对它仍为当前 main。工作流摘要输出本次上传产物的 `demo-info.json` SHA-256。严格清单校验由本地 `pnpm public-demo:verify`（以及离线 `package.mjs`）完成；因 `demo-info.json` 保留完整本地清单，而官方 `actions/upload-pages-artifact` 排除了上述 15 个嵌套 `.github` 路径，直接对 GitHub Pages 线上地址运行下述严格命令时，会在首个被排除的 `.github` 路由上按预期遇到 HTTP 404（线上 GitHub Pages 抽验需直接核对 `demo-info.json` 原始字节 SHA-256、`robots.txt` 与非 `.github` 资产，且不能使用线上自报值或另一次本机构建的时变回执）：

```sh
pnpm public-demo:verify --url https://cloudforge.cbnv.me/ --expected-commit <本次源码SHA> --expected-receipt-sha <本次CI回执SHA256>
```

产物附带精确源码入口、许可声明和逐文件哈希。已知历史文档 URL（含架构图）分别跳向固定中央页面，并保留 canonical 与可点击后备链接；JavaScript 保留 query/hash，无 JavaScript 的刷新使用固定目标。未知演示路径保持不可用。既有文档快照发布独立保留。
