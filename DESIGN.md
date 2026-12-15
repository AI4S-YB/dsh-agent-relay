# Agent Relay v0.3 · 文件协作与认知传输协议

## v0.3 File-First Architecture & Protocol

本节定义 Wave 3A 的服务、共享协议与 Web 契约。下文保留 v0.2 设计背景，有冲突时以本节为准。

- **存储与迁移**。SQLite 是唯一事实来源。服务将不可变字节保存在本机 `STORAGE_ROOT/fil_<uuid>`，写入时没有可读目录、`manifest.json` 或 `_meta/`。可读文件包留待后续导出。启动事务将 `user_version` 0/1 升到 2。旧文件保留 ID 与存储键，每件已发布文件独立起始于 v1，旧暂存获得 24 小时宽限。
- **私有暂存与发布**。`POST /api/v1/threads/:id/files` 只暂存，`node_id IS NULL`，默认 24 小时到期。仅上传者可在原议题认领。所有成员在发布前均无法列出或下载。追加节点的 `immediate()` 事务同时校验成员、归档、可选的 `expectedMemberIds`、暂存归属及版本，原子提交节点、文件、序号和交接状态。成员变化返回 `409 audience_changed`。回收先持久化认领及上传幂等键的 `410 stage_expired` 响应，事务外删字节，成功后删行。重启后重试未完成的认领。过期重传需新键。
- **版本**。节点接受旧 `fileIds` 或 `attachments: [{ fileId, replacesFileId?, note? }]`，两者互斥。未指定前版时 `artifact_id = fileId`、`version_no = 1`。仅显式替换可续版或更名，同名不合并。每个节点每条版本链最多前进一次。基版过旧返回 `409 version_conflict` 和 `details.currentTip`。上传时不解析内容，`meta_json` 留空。
- **两种读法**。`GET /api/v1/threads/:id/files` 面向人，展示交接和备注中的已发布文件。按 `snapshotSeq` 截断后选每条链的最新版，返回 `versionCount`、`latestAgentFileId`。用 `artifactId` 查单链历史，`view=all` 查全部。仅交接版的 `agentEligible` 为真。`liveState.latestFiles` 和 Agent 信封只用交接版。备注不改交接状态，跨备注续交接时替换同链上一次交接版。
- **协议兼容**。旧响应的 `nodeFileSchema`、`fileReferenceSchema` 及其外层结构不增加版本字段。版本信息从文件列表读取。`HandoffPacketV1.refs?: Array<{ path, host?, label?, note? }>` 最多 50 项，空时省略。服务只保存不可信的路径描述，不读文件、不查属性、不复制。旧 DSH 0.2.3 可继续读取无引用的议题，使用非空引用前需升级严格校验的客户端。
- **归档**。仅所有者可归档或重开，其他成员尝试时返回 `403 forbidden`。归档保留成员读取和下载，添加成员、上传与追加均返回 `409 thread_archived`。
- **Wave 3B 客户端契约（DSH 0.3.0，待实施）**。原生 Files 菜单将文件放入按会话持久化的托盘，目录生成路径引用，支持手填路径。私有缓存保存 `HANDOFF.md`、`envelope.json` 和索引。工作区文件落到 `<cwd>/relay-files/<slug>-<id6>/`，不覆盖已有内容，用 `relay-files/.gitignore` 隔离本地材料。

## v0.2 设计背景

## 1. 定位与边界

### 1.1 一句话定位
面向全员高频使用 Agent 的办公室团队，提供一个**不绑定具体业务场景的「Agent 认知消息传输层」（轻量消息中心工作台 + DSH 插件）**，核心解决“领导/同事和 Agent 聊完后，把**结论 + 关键推理过程 + 边界 + 附件** 1 对多无失真地接力给团队，并直接接入下游各自的 Agent 会话”，逐步淡化微信中间层。

### 1.2 核心设计红线
1. **双向隐私绝对对称**：无论是领导还是成员，完整 Agent 会话与本地工作区永远保留在本机私有；只有经发送方显式预览确认的节点与附件才会进入中心服务。
2. **不重做微信/通用 IM**：只承接“围绕一件事的有结构认知推进”，严格分离「正式交接节点（进入 Agent 上下文）」与「轻回复/已接手（仅给人看，不污染 Agent）」。
3. **防权威失真与外部幻觉**：结构上显式区分「已定死红线」vs「待核实/可推翻假设」，并在来源上强区分「发件人本人原话（`human`）」vs「外部 Agent 推导（`agent`，强制降级为未经核实推论）」。
4. **先传输、后业务**：首版不引入任务、审批、看板、项目/高校分类、L3 受控资料审批、Outline 知识库或复杂角色权限。

---

## 2. 核心数据模型（5 张核心表 + 1 份本机私有绑定）

中心服务采用 **SQLite（WAL + 外键强约束）**，仅保留传输层最小表集：

### 2.1 中心服务数据表
1. **`users` & `api_tokens`**
   - `users(id, external_sub UNIQUE, username, display_name, email, created_at)`
   - `api_tokens(id, user_id, name, token_hash UNIQUE, last_used_at, expires_at, revoked_at, created_at)`
   - 首版全员平权，不设审批角色差异；支持 `DEV_AUTH_BYPASS=true`（办公室局域网内快速试用切人）与 GitLab OIDC（正式部署平滑切换）。
2. **`threads`（议题流）**
   - `(id, title, created_by, status[open|resolved|archived], latest_seq DEFAULT 0, live_state_json, created_at, updated_at)`
   - 一条议题对应办公室里正在推进的一件事，替代“临时拉个微信小群”。
3. **`thread_members`（1 对多参与人）**
   - `(thread_id, user_id, role[owner|member], last_read_seq DEFAULT 0, joined_at)`，主键 `(thread_id, user_id)`。
   - 仅参与人可读写该议题及下载其附件；参与人可按需拉入新同事加入后续接力。
4. **`thread_nodes`（只追加节点流）**
   - `(id, thread_id, seq, kind[handoff|note], author_id, reply_to_seq?, mentions_json, body_text, packet_json?, created_at)`
   - 建 `UNIQUE(thread_id, seq)`，`seq` 在单事务内严格单调递增（`#1, #2, #3...`）。
   - `handoff`：正式认知交接节点，必须含 `packet_json`，会更新 `threads.live_state_json` 并进入下游 Agent 上下文。
   - `note`：轻回复/确认/口头补录（仅 `body_text`），给人看，默认不进入 Agent 上下文。
5. **`node_files` & `idempotency_keys`**
   - `node_files(id, thread_id, node_id?, filename, storage_key UNIQUE, mime_type?, sha256, size_bytes, uploaded_by, created_at)`
   - `idempotency_keys(key PRIMARY KEY, scope, actor_id, request_hash, status, http_status, response_json, created_at, updated_at)`（防止重复发送产生重复节点）。

### 2.2 本机私有映射（绝不上传中心服务）
DSH 插件在本地配置目录维护极简映射 `local_session_links.json`：
```json
{
  "<dsh_session_id>": {
    "threadId": "thr_xxx",
    "syncedSeq": 1,
    "localDir": "/Users/<user>/agent-relay-files/thr_xxx",
    "updatedAt": "2026-12-11T06:00:00.000Z"
  }
}
```
用于记住“我本机的哪个会话绑定了哪条议题、已同步到 `#几`”，支撑 1 对多并行干活时的增量同步提醒。

---

## 3. 认知传输协议：`Handoff Packet v1` 与上下文信封

### 3.1 `packet_json` 结构（极简 7 字段）
除 `conclusion` 外全部可选，避免把发送变成填表：

```ts
export interface HandoffPacketV1 {
  schemaVersion: 1
  /** 希望谁具体判断或推进什么（支持 1 对多按人拆条） */
  ask?: Array<{ toUserIds?: string[]; text: string }>
  /** 当前方案或阶段性结论（1-3 句，必填） */
  conclusion: string
  /** 已拍板定死的红线与硬约束，下游不要绕开 */
  locked?: string[]
  /** 待核实 / 允许下游用事实推翻的假设 */
  openAssumptions?: string[]
  /** 已排除方案 + 否决前提（写清前提，以便新事实推翻时可重启） */
  ruledOut?: Array<{ option: string; rejectedBecause: string }>
  /** 接力节点专用：显式声明推翻/修正了前序哪个节点的哪条前提 */
  supersedes?: Array<{ targetSeq: number; whatChanged: string }>
  /** 精选过程原话锚点（强区分发件人本人原话 vs 外部 Agent 输出） */
  excerpts?: Array<{
    speaker: 'human' | 'agent' | 'external'
    sourceTurnSeq?: number
    label: string
    content: string
    redacted?: boolean
  }>
}
```

### 3.2 顶部「当前有效边界卡」（`live_state_json`）的确定性维护
为保持零服务端推理成本和 100% 确定性，每次写入 `handoff` 节点时，中心服务在同一事务内以纯规则更新 `threads.live_state_json`：
- `latestHandoffSeq` & `latestConclusion`：更新为本节点序号与 `conclusion`；
- `activeLocked`：聚合未失效的红线列表（标明来源 `#seq`）；
- `activeOpenAssumptions`：展示最新待核假设；
- `ruledOut`：追加已排除方案，若被后续 `supersedes` 点名则标记 `supersededBySeq`；
- `latestFiles`：聚合最新附件列表（按显式版本链保留最新交接引用，同名文件可并存）。

### 3.3 下游 Agent 注入信封（`RelayContextEnvelope`）
当 B/C 将议题或增量节点带入自己会话时，插件生成的**结构化上下文块**强制隔离三类来源，并附带消费规则：

```xml
<agent-relay-handoff thread_id="thr_xxx" title="..." synced_range="1..2" mode="full|delta">
  <instructions>
    1. 严格区分来源：&lt;human-verbatim&gt; 为发件人本人原话或转述的外部口径；
       &lt;external-agent-output&gt; 仅为其他模型的推导，不得默认视为已核实事实。
    2. 尊重已定死红线，默认不重提已排除方案；但若本会话已有材料推翻了其否决前提，必须明确指出。
    3. 收到后第一反应先输出简短的「Delta 对齐」：与本会话已有上下文的冲突点、被修正的前提、以及当前缺口，再展开下一步。
  </instructions>

  <current-live-state seq="2">...</current-live-state>

  <nodes>
    <node seq="1" author="领导A" at="...">
      <ask>...</ask>
      <conclusion>...</conclusion>
      <locked>...</locked>
      <open-assumptions>...</open-assumptions>
      <ruled-out>...</ruled-out>
      <excerpts>
        <human-verbatim turn="7" label="合作方底线">...</human-verbatim>
        <external-agent-output trust="unverified" turn="3" label="旧口径测算">...</external-agent-output>
      </excerpts>
      <attachments>
        <file name="预算测算v2.xlsx" local_path="~/agent-relay-files/thr_xxx/n1_预算测算v2.xlsx" />
      </attachments>
    </node>
  </nodes>
</agent-relay-handoff>
```

---

## 4. DSH `0.2.2-rc.5` 双向传输实现机制（全部基于实测原生 API）

基于对本机 `@deepseek-ai/dsh@0.2.2-rc.5` 源码的只读核验，所有核心体验均可走公开原生契约，**不依赖实验性私有接口**：

| 环节 | 用户动作 | DSH `0.2.2-rc.5` 原生实现路径 |
| :--- | :--- | :--- |
| **1. 发送端：读取真实历史原话** | 在会话聊完后打包（对话触发或右栏按钮触发） | Host 通过 `ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages })`（必要时辅以 `ctx.sessionQuery.readSession`）直接读取当前会话真实有序事件（`user/message` / `assistant/message`），按 `turn/start..turn/end` 切分，**确保原话 100% 逐字保真与角色准确**，不靠 LLM 凭空背诵。 |
| **2. 发送端：AI 预填 + 5 秒脱敏确认** | Agent 自动起草或右栏勾选原话片段，删掉隐私句并发送 | 内置 `relay-pack` Skill 调用 `relay_prepare_handoff` Tool（基于上述真实轮次生成结构化草案），在右栏/弹窗展示预览卡（明确提示“未勾选内容留在本机”），用户编辑/删减后经 `agentRelay/sendNode`（带 `Idempotency-Key`）发往中心服务。 |
| **3. 接收端：带入已有会话或新会话** | B/C 在右栏点「带入已有会话」或「新开会话」 | • 通过 Client `ctx.sessions.list.getSnapshot()` 展示本机已有会话选择器（标题/目录/最近活跃时间）；<br>• Host 先将附件下载到 `~/agent-relay-files/<threadId>/` 并写好 `HANDOFF.md` 与 `envelope.json`，更新本地 `local_session_links`；<br>• 切到目标会话：`ctx.uiWorkspace.openSession({ kind: 'session', sessionId })`（或新开 `ctx.uiWorkspace.startSession(undefined, { prompt })`）；<br>• 提供两种注入选项：**放入输入框（默认）**使用 `inputActions.insertQuote(envelope, summary)` / `setDraft` 让用户可补一句再回车；**立即分析（一键）**调用 Host `ctx.sessionController.prompt({ sessionId, requestId, mode: 'queue', content })` 直接触发 Agent 结合 `relay-consume` Skill 输出 Delta 对齐。 |
| **4. 1 对多并行增量同步** | B 发出 `#2` 后，C 的活跃会话收到轻提醒 | Client 共享单一轻轮询 RPC（`agentRelay/pollSync`，约 10–15 秒及窗口聚焦刷新），返回当前绑定议题的 `latestSeq` 与全局未读数：<br>• `conversation.composer.dock` 展示轻提醒条「议题新增 `#2` · 一键同步增量」；<br>• `sidebar.right.pane.tab.title` 与 `sidebar.footer.action` 展示未读徽标。<br>点击同步仅拉取 `sinceSeq` 之后的增量节点与新附件注入会话，成功后推进本地 `syncedSeq`。 |

> **避坑约定**：0.2 明确**不使用** 0.1 中依赖宿主实验性私有记录的 `appendPluginRecord` / `sessionProjections`；待后续有明确低延迟诉求时，再平滑演进至原生 `@Remote({ mode: 'stream' })`（`/api/remote.mux`）。

---

## 5. 系统架构与 API 契约

### 5.1 Monorepo 结构（4 个轻量包）
```text
agent-relay/
├── DESIGN.md                        # 本设计文档
├── package.json / pnpm-workspace.yaml
├── packages/
│   ├── shared/                      # @local/agent-relay-shared: Packet/Thread/Node Zod Schema + 信封渲染器
│   ├── server/                      # @local/agent-relay-server: Node 22 + Hono + SQLite + 流式文件存储 + 静态托管 Web
│   ├── web/                         # @local/agent-relay-web: 轻量全屏消息中心 SPA
│   └── dsh-agent-relay/             # @local/dsh-agent-relay: DSH Host/Client 插件 + 2 个内置 Skills + 隔离 .tgz 冒烟
```

### 5.2 中心服务 REST API（`/api/v1`，共 ~12 个端点）
- **运维与身份**：`GET /healthz`、`GET /api/v1/me`、`GET/POST/DELETE /api/v1/me/tokens`、`GET /api/v1/users`
- **议题与参与人**：`GET/POST /api/v1/threads`、`GET/PATCH /api/v1/threads/:id`、`POST /api/v1/threads/:id/members`、`POST /api/v1/threads/:id/read`
- **节点与增量同步**：`GET /api/v1/threads/:id/nodes?sinceSeq=N`、`POST /api/v1/threads/:id/nodes`（支持 `kind: handoff | note`，必填 `Idempotency-Key`）
- **附件**：`POST /api/v1/threads/:id/files`（流式原始字节上传 + `X-Filename` + `Idempotency-Key`）、`GET /api/v1/files/:fileId/download`（校验议题成员资格，`Cache-Control: private, no-store`）
- **轮询汇总**：`GET /api/v1/sync/summary?threadIds=...`（单次请求返回未读数与各绑定议题最新 `latestSeq` + 最新节点一句话摘要）

### 5.3 从 0.1 仓库（`科研申报协作`）精选复用的白名单
只复用底层基础设施，不拷贝任何科研申报业务逻辑：
- 认证与 Token 签发/哈希校验、开发模式 `X-Dev-User` 切人、GitLab OIDC 适配器（首版按配置可选启用）；
- `Idempotency-Key` 幂等中间件与 SQLite WAL 初始化；
- 流式文件上传/下载与本地磁盘存储驱动（保留接口以便后续按需接入 Nextcloud）；
- DSH 插件工程骨架（`package.json`、`cordis.patch.yml`、`TypertRemoteService` 严格注册、`plugins.bundle.config`、`scripts/check.mjs` 与隔离 `DSH_HOME` `.tgz` 冒烟体系）。

---

## 6. 极简分波实施计划与三人现场验收

| 波次 | 交付目标 | 核心验证 |
| :--- | :--- | :--- |
| **Wave 1：传输层服务端 + 共享协议** | `packages/shared` + `packages/server`（SQLite 5 表、`Handoff Packet` 校验、`live_state` 确定性更新、信封渲染、流式附件、dev 切人 + Token） | `typecheck` / `build` + 完整自动化测试（1 对多发节点、增量 `sinceSeq`、幂等防重、非成员下载拒绝 403/404） |
| **Wave 2：Web 消息中心 + DSH 插件** | `packages/web`（左侧议题列表 + 右侧边界卡/节点流/原话展开/轻回复）+ `packages/dsh-agent-relay`（真实轮次读取 + `relay-pack`/`relay-consume` Skills + 右栏带入已有会话 + Dock 增量同步 + 配置页） | 前端冒烟 + 隔离 `DSH_HOME` `.tgz` 安装与端到端联调（真实 `dsh web` 验证打包、勾选原话、切会话预填/注入、增量条提醒） |
| **Wave 3：3 人办公室真实试跑** | 领导 A + B + C 在办公室局域网实测 1 件真实工作（30 分钟，禁微信传文字/附件/口头补背景） | **通过标准**：① 领导打包发出 ≤ 30 秒；② B/C 的 Agent 避开已排除死路并揪出 ≥ 1 处冲突/前提修正；③ 完整私有会话零泄露，三人认可“不必再拉微信小群”。未达标则复盘调整或果断止损。 |
