# Wrapper 公共参考与索引资产共享设计（Shared Reference Store）

> 状态：设计草案（待实施）
> 相关文档：[phi-wrapper-technical-design.md](./phi-wrapper-technical-design.md)、[phi-wrapper-authoring-guide.md](./phi-wrapper-authoring-guide.md)

## 1. 背景与现状问题

目前 Phi 尚未落地跨项目/跨运行的公共参考资产库（[phi-wrapper-technical-design.md](./phi-wrapper-technical-design.md) 中规划的 Phi Resource Manager 在 V1 暂未实现）。Wrapper 下载的参考基因组（FASTA/GTF）以及构建的比对/定量索引（STAR、HISAT2、BWA、Bowtie2、Salmon、Kallisto 等）全部随单次执行散落，无法复用：

| 维度 | 本地运行现状 | 远程 / HPC 运行现状 |
| --- | --- | --- |
| **产物位置** | 写入当次 `wrapper_run` 传入的 `params.outdir`（多为当前项目子目录），未传时写入 wrapper 默认相对目录 | `src/main/agent/wrappers/composition/remote-config.ts` 将每次运行隔离在 `<workspaceRoot>/wrappers/runs/<runId>/results`（除非显式传入绝对 `outdir`），其中 `<workspaceRoot>` 为**项目级**目录（`remote-connection-resolver.ts`） |
| **Nextflow `work/`** | 落在组件目录下，启动命令无 `-resume`（`composition/executor.ts`） | 隔离在 `<workspaceRoot>/wrappers/runs/<runId>/work`，同样无 `-resume` |
| **现有全局复用** | 仅 `conda.cacheDir`（`<runtimeRoot>/nextflow-conda`，`conda-profile.ts`）与安装树 `~/.phi/wrappers/tree` | 仅项目内 bundle `<workspaceRoot>/wrappers/bundles/<hash>` 和主机级 `hpc.singularityCacheDir`（`remote-images.ts`） |
| **路径安全边界** | `project-boundary.ts` 仅对 `packages/` 与 `runtime/{envs,bin}` 免审批只读；读取项目外参考目录会被拦截 | `path-mapping.ts` 仅校验项目根，缺少主机级公共资产只读白名单 |

结果是：每次新建项目或更换 `outdir`，Agent 无法发现本机或集群上已有的 GRCh38 FASTA/GTF 与大型索引，只能重复下载并耗费数十分钟重建索引。

---

## 2. 第一性原理设计准则

为避免在真实科研与 HPC 环境中引入数据损坏、静默科学错误或磁盘配额事故，方案遵循四条硬约束：

1. **计算贴近数据（Locality-First），绝不跨网络同步大文件**
   - 参考基因组与索引体积巨大（STAR 索引 ~30 GB，Kraken2 库 70–100 GB，CellRanger/BLAST 数据库可达数百 GB），且二进制索引与 CPU 架构、工具版本强绑定（如 STAR 强校验 `versionGenome`）。
   - **本地产生的资产留在本机公共库，远程主机产生的资产留在该远程主机自己的共享库**，按主机跨项目复用。客户端与远程之间只按需读取/缓存几 KB 的元数据清单，绝不跨网同步几十 GB 的资产本体。

2. **不可变内容/指纹寻址存储 + 同盘原子提交，禁止分析完成后跨盘 `mv`**
   - 直接 `mv` 会破坏当前运行的 `outdir` 路径与下游步骤引用；在 HPC 上项目盘与公共盘常跨挂载点，跨盘 `mv` 会退化为「拷贝 + 删除」，中途中断会留下半截损坏索引；多任务并发构建同一索引也会互相踩脏。
   - **正确做法**：资产一经提交即不可变（`a-w` 只读）。构建在公共库同盘 `.staging/<txId>/` 完成并通过完整性校验后，通过**同盘原子 `rename`** 提交到 `assets/<kind>/<fingerprint>/`，在用户项目 `outdir` 建立指向该资产的只读软链（或直接返回公共路径），配合按指纹加锁避免并发重复构建。

3. **确定性科学指纹（Canonical Fingerprint），严防静默错复用**
   - 同为「GRCh38 STAR 索引」，不同注释版本（GENCODE v44 vs Ensembl 110）、不同 `sjdbOverhang`（99 vs 149）、`primary_assembly` vs 含 `alt contigs`、不同 STAR 版本均不等价甚至不兼容。
   - 可复用资产本质上是确定性纯函数 `Asset = f(CanonicalInputs, SemanticParams, ToolVersion)` 的缓存（Memoization），只纳入影响科学语义的输入与参数，**自动剔除** `cpus`、`memory`、`time`、`outdir` 等运行期参数。

4. **宿主轻量探针 + 用户一次确认 + Host Profile 持久化，绝不硬编码远程 `~/.phi/resources`**
   - 高校/研究所 HPC 的 `$HOME` 通常配额极小（5–50 GB）且常为慢速 NFS，直接写 `~/.phi/resources` 会迅速打满 `$HOME` 导致 SSH、conda、Slurm 全线故障；同时不同集群还区分个人大盘、课题组共享盘、定时清理的 `$SCRATCH` 与管理员维护的只读参考库。
   - 也不应放任 Agent 用 `bash` 在集群上递归 `find`（会触碰越界权限并可能打爆 Lustre/GPFS 元数据服务器）。
   - 应由 Phi 宿主侧 O(1) 轻量探针采集存储事实，在设置页或**首次触发可共享资产构建时**向用户推荐候选位置与共享模式，用户确认一次后持久化到该主机的 Host Profile，后续静默生效。

---

## 3. 主机级存储与权限模型

### 3.1 主机配置结构

每台执行目标（`local` 或远程 `hostProfileId`）独立维护一份共享资源库配置（与 `remote-environment-store.ts` 同级持久化在本地 `~/.phi/`）：

```ts
export type ResourceSharingMode = 'user' | 'group' | 'disabled'

export interface HostResourceStoreConfig {
  /** Phi 托管的可写公共参考库根目录；sharingMode === 'disabled' 时可为空。 */
  writableRoot?: string
  /**
   * - 'user'（默认）：仅当前用户跨项目复用，目录 0700 / 资产 0500。
   * - 'group'：课题组共享盘复用，保留目录 setgid，资产 g+rX,a-w，禁止强加 umask 077。
   * - 'disabled'：关闭跨项目共享，所有产物仅保留在当前项目内。
   */
  sharingMode: ResourceSharingMode
  /** 集群/主机上已有的只读外部参考库（如 /shared/igenomes、/refdata），Phi 仅扫描索引、绝不写入。 */
  readOnlyRoots: string[]
  /** 用户确认该配置的时间戳与最近一次探针校验摘要。 */
  confirmedAt?: string
}
```

- **本地默认值**：`writableRoot` 默认为 `<agentDir>/resources`（通常 `~/.phi/resources`），允许用户在设置中改到外接盘或大容量分区。
- **远程策略**：**不默认盲写 `~/.phi/resources`**；必须基于存储探针结果，由用户从候选盘（如已配 `runtimeRoot/resources`、`$WORK`、`$DATA`、`$PROJECT` 或仅在空间充足时的 `~/.phi/resources`）中确认一次后启用。

### 3.2 目录布局与并发一致性

本地和远程的 `writableRoot` 采用完全一致的布局：

```text
<writableRoot>/
├── assets/
│   └── <kind>/
│       └── <fingerprint>/          # 不可变只读目录（rename 原子提交后去写权限）
│           ├── asset.json          # 真相源（Source of Truth）：完整溯源与文件清单
│           └── payload/            # 实际参考/索引文件
├── .staging/
│   └── <txId>/                     # 同盘构建/提升临时区（超时孤儿可安全清扫）
├── .locks/
│   └── <fingerprint>.lock/         # 原子 mkdir 锁目录（含 owner/pid/host/heartbeat）
└── registry.json                   # 轻量加速索引（纯缓存，可随时从 assets/*/*/asset.json 重建）
```

关键防坑设计（尤其面向课题组多人共享与 NFS/Lustre）：
- **真相源分离**：以每个不可变目录内的 `asset.json` 为唯一真相源，顶层 `registry.json` 只是可重建缓存。多人同时提交不同索引、或管理员手动清理某个旧目录时，只需扫描两层目录 `assets/*/*/asset.json` 即可自愈，不会因单文件损坏拖垮全库。
- **跨网络文件系统并发锁**：NFS/Lustre 上 `flock` 行为不完全一致，统一使用同盘原子 `mkdir .locks/<fingerprint>.lock` + 租约心跳（stale lock 自动回收）实现 single-flight 去重，避免两个会话同时构建同一份 30 GB 索引。
- **组共享权限**：`sharingMode === 'group'` 时，提交阶段保持父目录组归属（兼容 `setgid`），显式设置 `chmod -R a-w,g+rX`，**严禁沿用探针脚本中的 `umask 077`**，确保同组其他成员可读且无法误改。

---

## 4. 集群存储探针与「推荐 → 确认」闭环

### 4.1 O(1) 轻量存储探针

复用现有主机能力探针框架（`src/main/agent/workspace-host/probe-script.ts` 与 `runtime-root-check-script.ts`），新增一次非递归、1 秒内完成的存储拓扑探测，仅采集以下硬事实：

1. **候选可写目录探测**：
   - 采样源：已配置的远程 `runtimeRoot`、`singularityCacheDir` 所在挂载点、当前远程项目 `workspaceRoot` 的上级锚点、常见集群环境变量（`$WORK`、`$DATA`、`$PROJECT`、`$PROJECTS`、`$GROUP_HOME`、`$STORAGE`、`$SCRATCH`）与 `$HOME`。
   - 对每个去重后的候选路径执行 `df -PTk` + 可写/配额探测（沿用 `edquot` / `no-space` / `read-only` 分类），返回：
     - 可用空间（GiB/TiB）
     - 文件系统类型（`lustre` / `gpfs` / `nfs` / `beegfs` / `ceph` 标记为集群共享文件系统；`ext4` / `xfs` 提示可能为单机/登录节点本地盘）
     - 易失性风险标记（变量名或路径含 `scratch` / `tmp` 时标明「可能定期自动清理，不推荐作长期参考库」）
     - 组共享特征（是否存在 `setgid` 位或非个人独占组可写权限）
2. **已有只读参考库浅层探测**：
   - O(1) 检查 `$IGENOMES_BASE`、`$REFDATA`、`$GENOMES`、`/shared/igenomes`、`/data/igenomes`、`/cvmfs` 等常见路径及项目同级 `references/` 是否存在且可读，绝不递归遍历子目录树。

### 4.2 双入口一次确认

1. **设置页入口（主动配置）**：在 SSH 主机配置 / 远程 Wrapper 配置界面提供「探测并配置公共参考库」，展示候选盘容量、FS 类型与风险标签，支持一键采用推荐路径、自定义路径、切换个人/组共享、以及追加只读参考根。
2. **首次使用懒触发（零提前打扰）**：
   - 普通脚本或非参考类分析不弹窗；
   - 当某台未配置 `HostResourceStoreConfig` 的主机**首次**执行声明了 `sharedAsset` 的 Wrapper（或 Agent 调用参考资产查询）时，自动运行一次存储探针，并由 Agent 通过 `ask_user_question`（或 UI 确认卡）向用户呈现 2–3 个清晰选项（含剩余空间、文件系统类型、风险提示及可选的组共享开关/只读库挂接）。
   - 用户确认一次即持久化到 `hostProfileId`，该主机上的所有项目与后续会话均静默生效。

---

## 5. Wrapper Manifest 契约与科学指纹

### 5.1 `wrapper.yaml` 声明边界

所有 Wrapper 产出按第一性原理严格二分：
- **样本绑定产出**（BAM、VCF、counts 矩阵、QC 报告、差异表达结果）：永远私有，归属当前项目，不标注 `sharedAsset`。
- **公共先验资产**（参考基因组与注释下载、比对/定量索引构建、公共分类/注释数据库准备）：不依赖实验样本，由 `wrapper.yaml`（`src/main/agent/wrappers/composition/manifest.ts`）显式声明。

新增两个向后兼容的可选字段（未声明的现有 Wrapper 行为 100% 不变）：

```yaml
# 1) 生产者（Producer）示例：star/genomegenerate
outputs:
  index:
    type: directory
    path: star_index
    primary: true
    sharedAsset:
      kind: star_index
      # 仅声明决定输出科学语义的输入与选项参数；cpus/memory/time/outdir 自动排除
      keyParams: [fasta, gtf, sjdb_overhang, genome_sa_index_nbases]
      # 可选：用于展示与检索的语义标签映射
      labelParams: [species, assembly, release]

# 2) 消费者（Consumer）示例：star/align
params:
  index:
    kind: input
    type: directory
    required: true
    assetKind: star_index
```

常见首批标注对象：
- 下载类：`reference_genome_fetch`（`kind: reference_genome`）
- 索引类：`star/genomegenerate`、`hisat2/build`、`bwa/index`、`bowtie2/build`、`salmon/index`、`kallisto/index`、`samtools/faidx`、`gatk4/createsequencedictionary`

### 5.2 指纹（Canonical Fingerprint）计算规则

对任意 `sharedAsset` 输出，指纹由以下四部分归一化 JSON 计算 SHA-256（取稳定前缀如 24 位 hex）构成：

1. `schemaVersion`: 固定版本号（如 `v1`）
2. `wrapperId` + `assetKind`: 例如 `nf-core/modules/star-genomegenerate` + `star_index`
3. `toolVersionFingerprint`: 由 Phi 运行时自动提取，不依赖作者手写：
   - Docker / Singularity 模式：从模块 `container` 指令解析容器镜像 tag / digest
   - Conda 模式：对模块 `environment.yml` 内容做 SHA-256
   - 目标平台：`platform.os + platform.arch`（来自本地或远程 capability profile）
4. `canonicalKeyParams`: 仅遍历 `keyParams` 中列出的参数：
   - 标量参数（字符串/数字/布尔）：取规范化后的值（含默认值，避免「显式传默认值」与「省略参数」算出不同指纹）
   - 文件/目录输入参数：
     - 若路径落在 `<writableRoot>/assets/...` 内，直接使用上游 `asset.json` 的 `assetId`（实现**上游 FASTA/GTF → 下游 STAR index 的链式溯源**，零大文件重算开销）；
     - 否则对文件计算内容指纹（小文件完整 SHA-256；超大参考文件使用 `size + 头/中/尾采样 SHA-256` 或完整 SHA-256 缓存）。

---

## 6. 端到端执行、复用与安全配套

### 6.1 两条互补的复用路径

1. **路径 A：规划期显式绕过（`resource_search` 只读工具）**
   - 提供轻量只读工具 `resource_search(kind?, query?)`，同时加入本地与 RPC 的 Planning 只读工具白名单（`plan-review-mode.ts`、`rpc-prompt-policy.ts`）。
   - Agent 在制定 RNA-seq / WGS 计划或直接分析前先查当前目标主机的 `writableRoot` 与 `readOnlyRoots`：若已有匹配的参考基因组与索引，**直接在计划中跳过下载与建索引步骤**，将只读资产路径作为下游 Wrapper 输入。
2. **路径 B：执行期透明短路与原子提交（`job-manager.ts` 兜底）**
   - 即便 Agent 未提前查询而直接调用 `wrapper_run` 运行带 `sharedAsset` 的 Wrapper，`job-manager.ts` 在启动 Nextflow 前执行：
     1. 确认目标主机已完成 `HostResourceStoreConfig`（未配置则按第 4.2 节触发一次确认；若为 `disabled` 则走原有项目内运行路径）。
     2. 计算 `fingerprint` 并查询 `<writableRoot>/assets/<kind>/<fingerprint>/asset.json` 且做存在性/关键文件校验：
        - **命中**：0 秒短路完成，不启动 Nextflow；在 `WrapperRun` 记录中标注 `reusedFromAssetId`，按需在调用方 `outdir` 建立指向 `payload/` 的只读软链，返回实际资产路径。
        - **未命中**：申请 `.locks/<fingerprint>.lock` → 将 Nextflow 输出定向到同盘 `.staging/<txId>/`（或完成后同盘复制校验）→ 运行成功并通过 manifest 输出断言后写入 `asset.json` → 设置只读权限 → 同盘原子 `rename` 到 `assets/<kind>/<fingerprint>/` → 更新 `registry.json` → 在项目 `outdir` 建立只读软链指向公共资产 → 释放锁。

### 6.2 必须同步落地的底层配套

1. **项目边界只读豁免**（`src/main/agent/engine/phi-extension/lib/project-boundary.ts` + `src/main/agent/wrappers/path-mapping.ts`）
   - 参照现有 `managedRuntimeSubdirs`（`envs`/`bin`）与 `packages/` 的放行模式，将当前目标主机的 `<writableRoot>/assets` 与 `readOnlyRoots` 纳入**免审批只读白名单**：
     - 允许 `wrapper_run` 输入校验、`read`/`glob`/`grep` 及脚本只读访问；
     - **严禁任何 Agent 或 `bash` 工具写入/删除/修改**公共资产目录（写入权仅归 Phi 宿主进程的原子提交器）。
2. **容器只读卷自动挂载**（`composition/executor.ts`、`composition/remote-config.ts`）
   - 当下游 Wrapper（如 `star/align`）通过软链或直接路径消费公共资产时，Docker（`-v`）与 Singularity（`-B`）必须将 `<writableRoot>/assets`（及命中的 `readOnlyRoots`）以 `:ro` 挂载进容器内相同路径，避免容器内解析软链时因宿主机目标路径未挂载而报 `FileNotFoundError`。

---

## 7. 分期实施路线与验收边界

对齐内测阶段「小步、可验证增量」原则，建议分 3 期落地，不一次性构建重型全局资源管理系统：

### Phase 1：核心复用闭环（最高价值）
- `wrapper.yaml` schema 与解析器新增 `sharedAsset` / `assetKind` 可选字段（向后兼容）。
- 落地 `HostResourceStoreConfig` 存储与本地/远程 `assets/<kind>/<fingerprint>/` 原子提交、锁、短路复用逻辑。
- 落地 O(1) 远程存储探针脚本 + 首次构建可共享资产时的推荐确认闭环。
- 同步放行 `project-boundary.ts`、`path-mapping.ts` 只读白名单，以及 Docker/Singularity `:ro` 挂载。
- 为首批核心参考/索引类 Wrapper 补齐 `sharedAsset` 标注。

### Phase 2：Agent 规划期主动感知
- 新增只读工具 `resource_search`，接入本地与 RPC 规划只读白名单及系统提示词最小指引。
- Agent 在制定计划或直接执行前优先检索当前主机已有参考与索引，直接省去不必要的下载/建索引步骤。
- 支持将远程轻量 `registry.json` 摘要缓存到本地以减少重复 SSH 往返（运行前仍校验远程真实存在性）。

### Phase 3：可视化治理与集群外部库对接
- 设置页/资源页展示本地与各远程主机的共享资产列表、磁盘占用、来源溯源、最后复用时间，支持一键清理无用旧索引。
- 支持在 Host Profile 中登记并浅层索引集群已有只读参考目录（如 `/shared/igenomes`）。

### 明确非目标（Out of Scope）
- 不做本地 ↔ 远程或跨集群之间的大体积参考/索引自动同步。
- 不自动递归扫描整个集群文件系统来「猜」参考基因组。
- 不对样本级分析产物（BAM/VCF/counts/DE 报告）做跨项目共享。
- Phase 1 不做自动后台 LRU 淘汰（避免误删用户耗时数小时构建的索引；删除动作必须由用户显式触发）。

### 关键验收标准
- **同机跨项目复用**：项目 A 跑完 `reference_genome_fetch` + `star/genomegenerate` 后，项目 B 以相同参数触发时 0 秒命中复用，且 `WrapperRun` 完整记录 `reusedFromAssetId` 与溯源。
- **科学指纹隔离**：仅改变 `cpus`/`memory`/`outdir` 必须命中复用；改变 `gtf` 版本、`sjdb_overhang` 或容器版本必须产生不同指纹并重新构建，绝不误复用。
- **故障与并发安全**：构建中途取消/断网/失败不得在 `assets/` 中留下残缺条目；并发启动两个同指纹构建不会互相写坏。
- **容器与边界一致**：通过软链或直接路径消费公共资产时，本地 Docker/Conda 与远程 Singularity/Docker/Slurm 均能正常读取，且 Agent `write`/`edit`/`bash` 试图修改 `assets/` 时被硬拦截。
- **异构集群适配**：远程探针能准确区分大盘、`$HOME` 小配额、易失 `$SCRATCH` 与组共享目录；`group` 模式下提交的资产保持组可读且只读防改。
