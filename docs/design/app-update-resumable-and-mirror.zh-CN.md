# Phi 应用更新断点续传、自动重试与官网镜像分发方案

- **状态**：部分已实施（2026-12-11 核对 `main` `3e10f308`：Phase 1 核心代码与 `.github/workflows/sync-mirror.yml` 已于 `9f6b41a5` 落地；**待补齐** `tests/app-updater.test.ts` 与 `tests/app-update-check.test.ts` 自动化单测及 §5.2–§5.3 实机/镜像基建验收）
- **日期**：2026-12-10
- **适用范围**：Phi 桌面端应用更新模块（`src/main/app-update*`、`src/shared/appUpdateTypes.ts`、`src/renderer/src/**`）、GitHub Release 发布流水线（`.github/workflows/release.yml`）及官网 `phi.omicsagent.cn`（`phi-site`）下载分发

## 1. 问题现状与根因定位

在桌面端执行应用内更新（如 `v0.2.13 → v0.2.14`）时，国内或代理网络下频繁出现下载极慢、进度停滞并最终报错 `net::ERR_HTTP2_PROTOCOL_ERROR` 的现象。结合当前代码库实现，根因由以下四个机制叠加导致：

1. **下载源写死 GitHub Releases，无镜像与回退机制**
   - `src/main/app-update-check.ts` 硬编码了 `RELEASES_PAGE_URL`、`RELEASE_DOWNLOAD_PREFIX`（`https://github.com/dxsbiocc/phi/releases/download/`）和 `LATEST_RELEASE_API`。
   - `src/main/app-updater.ts` 的 `fetchChecksumForAsset` 和 `performAssetDownload` 强校验 `url.startsWith(RELEASE_DOWNLOAD_PREFIX)`，导致任何镜像 URL 均被视为不可信而直接拒绝。
   - `src/renderer/src/features/settings/components/AppUpdateSection.tsx` 与 `src/main/agent/app-settings.ts` 均无更新源配置项。
2. **大体积安装包在 Chromium HTTP/2 跨境/代理链路上极易断流**
   - macOS 自动更新包（`phi-<version>-arm64-mac.zip`）内含 `phi-kernel`、`micromamba`、`bun` 运行时，体积较大。
   - `src/main/ipc/app-ipc.ts` 通过 `desktopFetch()` 调用 Electron 的 `net.fetch`（Chromium 网络栈）。请求从 `github.com` 302 跳转至 `objects.githubusercontent.com` 后，在跨境链路或本地代理（Clash / Surge 等）下维持长时间 HTTP/2 大流极易触发流重置，Chromium 直接抛出 `net::ERR_HTTP2_PROTOCOL_ERROR`。
3. **无断点续传，异常时直接删除 `.part` 临时文件**
   - `src/main/app-updater.ts` 的 `performAssetDownload` 在 `catch` 块中无条件执行 `await rm(partPath, { force: true })`。
   - `downloadAndVerifyInstaller` 每次下载前先清空 `partPath`，且不发送 `Range` 请求头。网络越慢、耗时越长，断流概率越高，一断即归零重来，形成死循环。
4. **无自动重试与可恢复状态提示**
   - 单次流读取异常立刻将下载状态机置为 `stage: 'error'`，中断下载并要求用户手动点击 `Retry download`。
   - 官网 `phi.omicsagent.cn`（`phi-site`）如直接跳转 GitHub Releases，同样将国内新用户的首次安装暴露在跨境直连风险之下。

## 2. 第一性原理设计与边界约束

### 2.1 核心架构原则

将桌面端更新与分发拆解为三个彼此正交的层面，打破“只能直连 GitHub 才安全”的耦合：

1. **信任层（Authenticity）与传输通道解耦**
   - 安全边界来自**密码学校验**（整包 SHA-256 + 清单来源受控 / 未来 Ed25519 签名），而非安装包下载域名。
   - 只要校验值可信，安装包字节流可以从任意官方 CDN、对象存储或用户自定义镜像拉取，甚至允许跨源续传同一个 `.part` 文件。
2. **控制面（Discovery，< 10 KB）与数据面（Binary Delivery，百 MB 级）分离**
   - 控制面负责发现最新版本、更新日志、文件名、体积与校验和，追求低延迟、防限流。
   - 数据面负责大文件传输，追求就近 CDN、HTTP `Range` 断点续传与故障自动切换。
3. **官网首装与客户端内更新共用同一镜像基建**
   - GitHub Releases 保持为唯一构建真理源（Source of Truth）。
   - 发布正式版本时，CI 自动将同一批产物同步到官网绑定的对象存储 + CDN（例如 `dl.omicsagent.cn`），同时服务 `phi.omicsagent.cn` 网页直链下载和 Phi 客户端默认更新源。

### 2.2 明确的非目标与防误改护栏（Guardrails）

为避免实现过程中范围膨胀或引入回归风险，明确以下红线：

- **禁止**绕过或削弱现有的 SHA-256 安装前校验（`performInstall` 中的二次 `computeFileSha256` 校验必须保持不变）。
- **禁止**修改 macOS / Windows / Linux 的实际安装替换机制（`src/main/app-updater-macos.ts` 及 `executeVerifiedInstall` 逻辑不在本次改动范围内）。
- **禁止**将百 MB 级安装包提交进 `phi-site` Git 仓库或静态站点构建产物目录。
- **禁止**在未经用户明确要求的情况下，擅自改动 `phi-packages` 插件注册表（`src/main/agent/packages/official-registry.ts`）或无关模块；本方案预留复用能力，但 Phase 1 仅聚焦应用更新。
- **禁止**内置不稳定的第三方 GitHub 代理作为硬编码默认源；内置源仅限**官方自控镜像**与 **GitHub Releases**，第三方地址仅允许由用户通过“自定义镜像”显式填写。

## 3. 分阶段修复方案

方案拆分为两个解耦阶段：**Phase 1（客户端核心能力，零外部基建依赖，优先落地）** 与 **Phase 2（官方对象存储/CDN 与 `phi-site` 官网直链联动）**。

### Phase 1：客户端断点续传 + 自动重试 + 镜像源架构

#### 3.1 HTTP `Range` 断点续传与 `.part` 持久化

改动核心文件：`src/main/app-updater.ts`

1. **元数据伴随文件（`.part.meta.json`）**
   - 存放于 `<updatesDir>/<version>/<assetName>.part.meta.json`，记录 `version`、`assetName`、`expectedSha256`、`totalBytes`、`etag`。
   - 每次开始下载前检查已有 `.part` 与 `.part.meta.json`：
     - 若 `version`、`assetName`、`expectedSha256` 完全一致且 `.part` 存在且 `0 < size <= totalBytes`，进入续传模式（`resumeOffset = stat.size`）。
     - 若元数据缺失、损坏或与当前 `expectedSha256` 不一致，删除旧 `.part` 和 `.part.meta.json`，从 0 开始。
     - 若 `resumeOffset === totalBytes`（上次刚好写完最后一块前断流），跳过网络请求，直接进入整包 SHA-256 校验。
2. **`Range` 请求与响应状态码处理**
   - 当 `resumeOffset > 0` 时，附加请求头：`Range: bytes=${resumeOffset}-`；若元数据含 `etag` 且当前源与上次源一致，可附加 `If-Range: ${etag}`。
   - **状态码分支**：
     - `206 Partial Content`：校验 `Content-Range` 起始偏移量等于 `resumeOffset`（不匹配则安全回退到从 0 重下），以 `createWriteStream(partPath, { flags: 'a' })` 追加写入，进度初始值直接从 `resumeOffset` 延续。
     - `200 OK`（源站不支持 Range 或资源已更新）：截断覆盖写入（`flags: 'w'`），进度归零重新下载。
     - `416 Range Not Satisfiable`：若本地 `.part` 大小等于 `totalBytes`，直接进入校验；否则删除 `.part` 并立即从 0 重下一次。
3. **异常与取消时的文件保留策略**
   - **可恢复网络错误 / 用户点击取消下载**：**保留** `.part` 与 `.part.meta.json`，下次点击下载或重试时直接接着下。
   - **整包 SHA-256 校验失败 / 检测到版本过期（`pruneSiblingVersionDirs`）**：**删除** `.part` 与 `.part.meta.json`，防止坏数据残留。
4. **整包校验**
   - 续传模式下不能依赖单次流式 `createHash`（前半段未经过本次流）。流写入关闭后，统一调用 `computeFileSha256(partPath)` 对完整文件计算 SHA-256 并与 `targetSha256` 比对，通过后原子 `rename(partPath, finalPath)` 并清理 `.part.meta.json`。

#### 3.2 自动重试、错误分类与 HTTP/2 断流规避

改动核心文件：`src/main/app-updater.ts`、`src/shared/appUpdateTypes.ts`

1. **错误分类器（`classifyDownloadError`）**
   - **可重试错误（`retryable`）**：
     - Chromium/网络错误码：`ERR_HTTP2_PROTOCOL_ERROR`、`ERR_CONNECTION_RESET`、`ERR_CONNECTION_CLOSED`、`ERR_TIMED_OUT`、`ERR_NETWORK_CHANGED`、`ERR_INCOMPLETE_CHUNKED_ENCODING`
     - Node 网络错误码：`ECONNRESET`、`ETIMEDOUT`、`EPIPE`、`ECONNABORTED`、`UND_ERR_SOCKET`、`UND_ERR_BODY_TIMEOUT`
     - HTTP 状态码：`408`、`429`、`500`、`502`、`503`、`504`
     - 流读取无响应超时（如连续 20s 未收到任何 chunk，触发单次请求 Abort 并转入续传重试，避免界面假死）
   - **不可重试错误（`fatal`）**：
     - 用户主动取消（外层 `controller.signal.aborted`）
     - HTTP `401`、`403`、`404`（该源不存在该文件时直接切换下一候选源，不在同源空转重试）
     - 本地文件系统错误（`ENOSPC`、`EACCES`、`EPERM`）
     - 完整文件 SHA-256 不匹配（删 `.part` 后可尝试切换下一候选源重下 1 次，若仍不匹配则报错终止）
2. **两级重试策略**
   - **L1 源内退避续传**：单源遇到 `retryable` 错误时，最多自动重试 3 次，退避延迟为 `1000ms → 3000ms → 6000ms`（可注入测试定时器以保证单测毫秒级完成）。期间维持 `stage: 'downloading'`，向 UI 同步 `retryAttempt`、`maxRetries`、`activeSource`。
   - **L2 跨源无缝续传**：单源耗尽重试（或遇到 `404`）后，自动切换候选列表中的下一个源，**直接复用当前 `.part` 的 `resumeOffset` 继续 `Range` 下载**，不丢弃已下载进度。
3. **HTTP/2 断流降级策略**
   - 当某次下载明确触发 `ERR_HTTP2_PROTOCOL_ERROR` 且当前为 Chromium `net.fetch` 时：
     - 优先切换至官方镜像源（国内直连节点避开代理 HTTP/2 链路）；
     - 若仅剩 GitHub 单源或用户强制直连，支持注入备选 `fallbackFetch`（如 Node 原生 HTTP/1.1 请求通道），绕过代理 HTTP/2 连接复用 bug。

#### 3.3 镜像源配置、信任模型与设置页 UI

1. **更新源模式定义**
   - 在 `PhiAppSettings` 中新增：
     - `appUpdateSource`: `'auto' | 'official-mirror' | 'github' | 'custom'`（默认 `'auto'`）
     - `appUpdateCustomMirrorUrl`: `string`（可选，仅 `custom` 模式生效，校验必须为合法 `https://` URL，禁止内嵌凭据）
   - **候选源解析顺序**：
     - `'auto'`：官方镜像已启用时为 `[official-mirror, github]`；未启用时退化为 `[github]`。
     - `'official-mirror'`：仅 `[official-mirror]`。
     - `'github'`：仅 `[github]`。
     - `'custom'`：`[custom, github]`（自定义源失败自动回退 GitHub）。
2. **信任与校验模型（关键安全要求）**
   - **短期**：`SHA256SUMS.txt` **只允许从受控白名单源拉取**（`https://github.com/dxsbiocc/phi/releases/download/` 或官方自控域名 `https://dl.omicsagent.cn/phi/releases/`），严禁从未知自定义镜像单方面信任校验和。安装包实体文件可从任意已配置源下载，最终严格比对 SHA-256。
   - **长期**：复用 `src/main/agent/packages/trusted-keys.ts` 的 Ed25519 公钥机制，在 `release.yml` 签发 `SHA256SUMS.txt.sig`，客户端验签后再校验安装包，实现完全零域名信任。
3. **UI 交互与状态透出**
   - **设置页（`AppUpdateSection.tsx`）**：新增“更新下载源”下拉选择器（自动 / 官方加速镜像 / GitHub 直连 / 自定义镜像），选择自定义时展开 URL 输入框并做即时格式校验。
   - **更新弹窗（`AppUpdateDialog.tsx`）**：下载中展示当前源标签与进度；自动重试期间在进度条下方提示“连接波动，正在续传重试 (1/3)...”而不闪烁红框；存在可续传 `.part` 时按钮文案提示可继续下载。

### Phase 2：官方对象存储/CDN 与 `phi.omicsagent.cn`（`phi-site`）直链下载

#### 3.4 对象存储托管选型建议

不将安装包放进 `phi-site` 仓库，采用独立对象存储绑定子域名（建议 `dl.omicsagent.cn`）：

- **国内优先（推荐）**：阿里云 OSS / 腾讯云 COS + CDN，绑定已备案子域名 `dl.omicsagent.cn`，配合带宽封顶告警与单 IP 限频防刷。
- **零流量费备选**：Cloudflare R2 + 自定义域名 `dl.omicsagent.cn`，出站流量免费、原生支持 HTTP `Range`，适合冷启动零成本验证。

#### 3.5 统一目录结构与 `latest.json` 规范

- 目录布局与 GitHub Releases 一一对应：`https://dl.omicsagent.cn/phi/releases/v<version>/<asset>`，根目录放置 `latest.json`。
- 缓存策略：`latest.json` 设 `Cache-Control: public, max-age=60`；版本目录下二进制文件设 `Cache-Control: public, max-age=31536000, immutable`。

#### 3.6 CI 自动同步与 `phi-site` 官网对接

1. **发布流水线同步**：新增 `.github/workflows/sync-release-mirror.yml`，监听 `on: release: types: [published]`（不同步 draft 草稿）。触发后从 GitHub Release 拉取全量资产，校验 `SHA256SUMS.txt`，上传至对象存储 `phi/releases/<tag>/`，最后原子更新 `latest.json`。
2. **官网 `phi.omicsagent.cn` 对接**：下载区读取 `https://dl.omicsagent.cn/phi/releases/latest.json`，点击 macOS / Windows / Linux 按钮直接拉取 `dl.omicsagent.cn` 直链安装包，下方保留“从 GitHub Releases 下载（海外备用）”与 SHA-256 校验值入口。

## 4. 计划改动文件清单（Phase 1）

实施 Phase 1 时，改动严格限定在以下 12 个文件内（超出须先确认）：

| 文件路径 | 改动内容 |
| :--- | :--- |
| `src/shared/appUpdateTypes.ts` | 扩展 `AppUpdateDownloadState`（重试计数、当前源标识、是否续传）与 `AppUpdateSourceMode` |
| `src/shared/appSettingsTypes.ts` | 新增 `appUpdateSource`、`appUpdateCustomMirrorUrl` 字段及默认值 |
| `src/main/agent/app-settings.ts` | 持久化读写与校验 `appUpdateSource`、`appUpdateCustomMirrorUrl` |
| `src/main/app-update-check.ts` | 支持受控镜像源列表解析、可选从官方镜像拉取元数据并回退 GitHub |
| `src/main/app-updater.ts` | 实现 `.part` + `.part.meta.json` `Range` 断点续传、空闲超时、错误分类、源内退避重试、跨源无缝续传与整包 SHA-256 校验 |
| `src/main/ipc/app-ipc.ts` | 将用户更新源设置注入 `createAppUpdateManager`，放行官方镜像域名打开策略 |
| `src/renderer/src/lib/appUpdateCopy.ts` | 补充断点续传、重试中、镜像源选项及错误本地化文案 |
| `src/renderer/src/features/settings/components/AppUpdateSection.tsx` | 增加更新下载源切换与自定义镜像 URL 输入及校验 |
| `src/renderer/src/components/AppUpdateDialog.tsx` | 展示当前下载源、自动重试状态提示及续传按钮文案 |
| `tests/app-updater.test.ts` | 补充断点续传、状态码分支、自动重试、跨源续传、校验失败清理等单元测试 |
| `tests/app-update-check.test.ts` | 补充多源检查与受控校验和白名单测试 |
| `tests/app-update-background-ux.test.ts` | 补充设置页更新源切换与重试状态 UI 测试 |

## 5. 验收标准（Acceptance Criteria）

### 5.1 自动化测试验收（Phase 1 必须 100% 通过）

1. **断点续传测试（`tests/app-updater.test.ts`）**
   - [ ] 下载到 40% 时模拟抛出 `net::ERR_HTTP2_PROTOCOL_ERROR`，`.part` 与 `.part.meta.json` 保留且字节数不归零。
   - [ ] 自动重试时请求头携带 `Range: bytes=<offset>-`，返回 `206 Partial Content` 后追加写入并完成整包 SHA-256 校验。
   - [ ] 服务端返回 `200 OK`（不支持 Range）时正确截断重写并完成校验。
   - [ ] 服务端返回 `416` 且本地长度等于总大小时直接进入校验；长度不等时清空 `.part` 重下。
   - [ ] 用户主动取消后 `.part` 保留；再次下载能从上次进度继续。
   - [ ] 续传拼接后若整包 SHA-256 不匹配，删除 `.part` 与 `.part.meta.json`，严禁进入 `downloaded` 状态。
   - [ ] 发布新版本或校验和变化时，自动清理旧 `.part`，不错误续传旧版本。
2. **自动重试与跨源回退测试（`tests/app-updater.test.ts`）**
   - [ ] 连续 2 次抛出 `ERR_HTTP2_PROTOCOL_ERROR` / `ECONNRESET` 后第 3 次成功，期间不进入 `stage: 'error'`，状态流转包含重试计数并最终达到 `downloaded`。
   - [ ] 源 A 下载 30% 后耗尽重试，自动切换源 B 并携带 `Range` 从 30% 继续下载直至校验通过。
   - [ ] 遇到 `404` 立即切换下一候选源，不在同源空转；遇到 `ENOSPC` 等不可重试错误立刻终止并报错。
   - [ ] 流空闲超时触发中止并转入续传重试，不永久卡死。
3. **安全与配置测试（`tests/app-update-check.test.ts` & `app-settings` 测试）**
   - [ ] 自定义镜像拒绝非 `https://`、带凭据或非法格式的 URL。
   - [ ] 即使配置了自定义镜像，`SHA256SUMS.txt` 仍仅从受控白名单源获取。
   - [ ] 设置页切换 `appUpdateSource` 后持久化到 `~/.phi/settings.json`，重启后生效。
4. **工程门禁**
   - [ ] `bun run typecheck` 通过（0 error）。
   - [ ] `bun run lint` 通过（0 error）。
   - [ ] `tests/app-updater.test.ts`、`tests/app-update-check.test.ts`、`tests/app-update-background-ux.test.ts` 全部通过。

### 5.2 真实环境手工验收（Phase 1）

- [ ] 下载到 20%–50% 时手动断网或重启代理：界面显示“正在重试”而非红框报错；恢复网络后从原进度继续下载并校验通过。
- [ ] 在设置页切换更新源（自动 / GitHub 直连 / 自定义镜像），确认实际请求命中对应源。

### 5.3 官网与镜像基建验收（Phase 2）

- [ ] GitHub 点击 Publish Release 后，同步工作流自动将全平台包、`SHA256SUMS.txt`、`latest.json` 上传至 `dl.omicsagent.cn`，且所有文件 SHA-256 与 GitHub Release 逐字节一致。
- [ ] `curl -I -H "Range: bytes=0-1023" https://dl.omicsagent.cn/phi/releases/v<ver>/<asset>` 返回 `206 Partial Content` 及正确 `Content-Range`。
- [ ] 国内无代理打开 `phi.omicsagent.cn`，点击各平台下载按钮直接拉取安装包，不跳转 GitHub。
- [ ] Phi 默认 `auto` 模式优先命中 `dl.omicsagent.cn`；屏蔽该域名后自动无缝回退至 GitHub Releases 完成续传更新。