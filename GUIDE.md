# Agent Relay v0.5.0 使用指引

用 Web 消息中心和 DSH 插件 `@local/dsh-agent-relay@0.5.0`，把最新文件、结论、红线、已排除方案和精选过程原话交给同事及其 Agent，保留原话与版本来历，让各自的完整会话保持私有。

## 一、核心概念（30 秒看懂）

- **议题（Thread）**是同一件工作的协作空间。议题里的每次更新称为节点。**交接节点**可同步给 Agent，**轻回复**及其附件仅供成员查看。
- **先看当前文件，再看结论。** 文件从 v1 到 v2 再到 v3，每一版都要显式选择替换目标。两个同名文件可以各自是 v1。同步遇到本地修改时保留原文件，将新版另存。
- **外部路径引用（`refs`）**适合 GB 或 TB 级目录。交接只传路径和可选的主机、标签、备注。接收方用自己的权限访问原位置，Relay 不会复制或上传目录内容。

## 二、安装与首次配置

插件适用 **DSH `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`**，DSH 要求 **Node.js `^24.22.3 || >=26.13.1`**。

1. **签发个人令牌。** 打开 `http://<relay-host>:8090`，将 `<relay-host>` 换成团队提供的主机名或地址。用自己的账号登录，打开「插件 Token」，填写「新 Token 名称」，点击「生成 Token」和「复制 Token」。明文只在创建时展示。
2. **安装或升级插件。** 推荐从 Git 安装。将 `<commit>` 换成目标 Release 标签对应的完整 40 位提交 SHA。初次或手动安装后，重启 DSH Web 并刷新浏览器。

   ```sh
   dsh plugin --profile web add 'github:AI4S-YB/dsh-agent-relay#<commit>&path:packages/dsh-agent-relay' --ignore-scripts
   ```

   使用 SSH 时，将源换成 `git+ssh://git@github.com/AI4S-YB/dsh-agent-relay.git#<commit>&path:packages/dsh-agent-relay`。一键更新沿用 DSH 保存的 Git 来源格式。已装 `.tgz` 的用户可先运行 `dsh plugin --profile web remove @local/dsh-agent-relay`，再执行 Git 安装命令。

   离线安装或 Git 不可用时，下载 Release 的 `.tgz` 并用实际绝对路径安装。

   ```sh
   dsh plugin --profile web add /path/to/local-dsh-agent-relay-0.5.0.tgz --ignore-scripts
   ```

   维护者在仓库根目录用 pnpm `12.4.2` 安装依赖、构建和打包。

   ```sh
   pnpm install --no-frozen-lockfile
   pnpm --filter @local/dsh-agent-relay build
   pnpm --filter @local/dsh-agent-relay pack:release "$PWD/.local/release/0.5.0"
   ```

   在仓库根目录运行下面的命令，即可试用源码打出的包。

   ```sh
   dsh plugin --profile web add "$PWD/.local/release/0.5.0/local-dsh-agent-relay-0.5.0.tgz" --ignore-scripts
   ```

3. **配置地址并绑定令牌。** 在 DSH 的 Relay 插件配置中填写「服务地址」和「主机文件目录」（`filesRoot`，默认 `~/agent-relay-files`，须在工作区外）。先点「测试连接」确认服务可达，再点「保存配置」。将个人令牌粘贴到 `AGENT_RELAY_TOKEN`，点「验证并绑定令牌」。测试未保存的新地址时只检查 `/healthz`，绑定成功后可确认连接账号。令牌由 DSH 凭据库保存。

从 `0.3.3` 起，打开内嵌消息中心时会检查插件更新。通过 Git 安装 `0.3.5` 或更高版本后，面板顶部出现兼容新版时可点「立即更新」，由 DSH 安装并热重载。若面板提示重启，请重启 DSH。发布说明和 `.tgz` 下载仍可使用。`0.3.4` 及更早版本需先手动升级。

发布 v0.5.0 前，先将生产 Relay 服务升级到 v0.5.0。维护者将同次打包产出的 `.tgz` 和 `dsh-agent-relay-update.json` 上传到 GitHub Release 草稿，再发布为正式版。标签使用 `v` 加插件版本，例如 `v0.5.0`。Relay 服务每小时查询一次最新正式版，核对标签、包名和 GitHub 提供的 SHA-256，并读取标签指向的提交。发布后固定标签和资产。私有仓库在 Relay 服务端设置只读 `RELAY_PLUGIN_RELEASE_TOKEN`，下载者使用自己的 GitHub 仓库权限。插件优先按清单中的 `dshRange` 判断兼容性。旧清单只有 `dshVersion` 时，插件按精确版本匹配。

安装前可用 `shasum -a 256 /path/to/local-dsh-agent-relay-0.5.0.tgz` 核对下载文件的摘要，期望值见同一 Release 的版本清单。

<details>
<summary>管理员的 Docker 部署和数据备份速查</summary>

1. 在仓库根目录构建镜像。镜像标签与仓库 Compose 模板一致，DSH 插件独立安装。

   ```sh
   docker build -t agent-relay:0.5.0 .
   ```

2. 将 Compose 模板另存为 `deploy/compose.local.yaml`。按部署机器修改端口绑定地址和网络子网，确保挂载目录 `deploy/data/` 可由容器的 `1000:1000` 写入。启动服务，检查 `/healthz` 是否返回 `{"ok":true}`。将示例中的 `<relay-host>` 换成实际可访问地址。

   ```sh
   docker compose -f deploy/compose.local.yaml up -d
   curl -f 'http://<relay-host>:8090/healthz'
   ```

3. 备份时先停服务，再将挂载目录中的 `relay.sqlite` 和 `files/` 一并复制。若仍有 `relay.sqlite-wal` 或 `relay.sqlite-shm`，一并保留。完成后恢复服务。

滚动更新时先升级 Relay 服务，再升级 DSH 插件。旧插件仍可访问旧摘要接口，升级插件后才启用修正过的增量提示。新版插件连到旧服务时，仍可查看未读和手动同步。

升级期间，`0.3.2` 用户可在完整 Web 打开议题以清除未读。发轻回复会保留此前未读。

[Dockerfile](./Dockerfile) · [Compose 模板](./deploy/compose.yaml)

</details>

## 三、日常使用（A 发起，B 续版，C 接力）

打开前台的议题详情会标记本次显示的内容为已读。其他成员的轻回复计入消息中心未读，其他成员待同步的交接才会触发会话增量提醒。同步进度按会话记录。

消息中心默认显示进行中的议题，按最近更新排序。可按标题搜索，或切换到已结束、已归档和全部状态。每批显示 30 条。

议题发起人可在详情的「管理议题」中结束、归档或重新开启议题。结束后议题移出默认列表，成员仍可补充。归档后内容只读，成员可查看历史、下载附件或同步已有交接。重新开启后可继续写入。

### 1. A 在右栏发起或续版

1. 点左下角的收件箱图标或左侧栏的「消息中心」，在右栏打开「打包发出」。图标角标显示未读议题数。展开「工作区文件」搜索并勾选文件，目录点「+ 引用」只发路径。也可在 DSH 的 Files 右键加入文件或引用目录。电脑上的文件可点「选择电脑文件」多选，或直接拖入待发区。选取后文件会暂存到 DSH 主机，发送成功、移除、清空草稿或暂存满 30 分钟后清理。
2. 选择「新建议题」并邀请同事，或选择「追加到议题」。在「待发附件」核对大小，插件单次打包总量上限为 **100 MiB**。选「新文件」或「替换 文件名 vN」，填「改动说明」。
3. 写清结论和要同事处理的事项。按需展开「原话摘录」挑选原话，或在「工具反馈」挑选输出。发送前可删节敏感内容。在「边界和修订（可选）」补充红线、已排除方案及原因，或注明修订了哪条旧结论。
4. 点「预览交接」，核对收件人、附件版本、摘录和引用，再点「确认发送」。

### 2. A 也可以用提示词发起交接

用自然语言说明收件人、交接内容和可分享的文件。内置 `relay-pack` Skill 指导 Agent 调用工具起草。发送前 DSH 会强制弹出原生审批框，核对后批准才会发送。

- **新建议题带文件**　「新建『交付清单复核』，邀请 `xiao_lin`。附件只上传 `/work/project/checklist.xlsx`。总结当前结论、已定红线和已排除方案，只摘录确认结论的原话。提交前让我审批。」
- **追加进展附路径引用**　「给『交付清单复核』追加：首轮检查完成，请 `xiao_lin` 复核缺项。将 `/work/project/data` 作为外部路径引用，备注『需有共享目录权限』。提交前让我审批。」
- **拉取最新进展对齐**　「把『交付清单复核』的最新进展增量同步到当前会话。先指出与当前方案冲突的地方、修订的前提和缺口，再给下一步。」如果标题重复，提供 Web 议题里的「复制议题 ID」所得值。

发送新版时，Agent 需要旧版 `fileId`。会话里没有该 ID 时，可在提示词中提供，或回右栏选替换目标。右键加入的附件托盘只在右栏可见，用提示词打包时请点明每个要上传的文件路径。

### 3. B 接收文件并决定是否带入 Agent

- **只取文件。** 在议题顶部「当前文件」、展开的「历史（N 版）」和节点流附件，都可点「下载」交给浏览器下载到本机。要在 DSH 工作区编辑，点「保存到工作区」（节点附件按钮叫「保存」）。文件落在 `<cwd>/relay-files/` 后，点「在 Files 中打开」。工作区不可写时可复制私有缓存路径。这些文件操作不会把资料发给 Agent。
- **直接带入并对齐。** 点「带入当前会话并对齐」，将完整交接排入当前会话。Agent 按 `relay-consume` 的指引先做 Delta 对齐，即指出当前会话的冲突、已修订前提和缺口。同步只下载各系列最新可交接版本，历史版可按需保存。
- **先看输入内容。** 点「放入输入框」，插件在成功插入后推进同步序号。需要 Agent 处理时，再手动发送。
- **换会话或追进展。** 展开「其他会话（切换 / 新开）」，点「带入并切换到已有会话」或「新开会话带入」。会话已关联议题且有新交接时，提醒横条上的「一键同步增量（立即对齐）」只带入上次同步之后的交接进展。 点「关闭」可收起本次提示，未读数和同步进度会保留。同一标签页刷新后仍保持收起，收到新的待同步交接时会再次提醒。

### 4. B 回传 v2，C 同步新版

1. B 编辑从 v1 保存的 `<cwd>/relay-files/.../<原名>`，把该文件重新加入待发附件并选原议题。托盘按路径记录识别「已在本地修改」，预选替换旧版。核对替换目标，填写改动说明并预览发送。也可从「当前文件」点「发新版」。
2. 若同事先发了新版，旧替换目标会触发 `409 version_conflict`。核对最新版与自己的改动，再点「基于最新 vN 重新预览为 vN+1」或「改为独立新文件重新预览」，重新确认发送。
3. C 收到增量提醒后同步。如果 C 已在本地修改同一文件，同步会保留编辑过的原文件，并另存一份新版，例如 `checklist (v2 来自 小林).xlsx`。以同步结果显示的路径为准。

### 5. 用 Web 消息中心管理议题

- **全屏查看和增补成员。** 浏览器直接打开 Relay 地址，在独立页面查看当前文件和「议题演进流」。议题顶部点「添加成员」，选择同事后点「确认添加」。
- **发仅供人看的回复。** 在议题底部选「轻回复（仅人看）」，写完点「发送回复」。需要让 Agent 同步附件时，改用「文件交接」。
- **归档和重开。** 议题所有者可在顶部状态下拉框选「已归档」，重开时选「进行中」。归档后仍可查看和下载。
- **管理插件令牌。** 打开「插件 Token」查看「现有 Token」。要停用某一枚，点「撤销」和「确认撤销」。需要重新连接的 DSH 使用新令牌绑定。

## 四、常用命令与工具速查

### DSH 斜杠命令

| 命令 | 用途 |
| --- | --- |
| `/relay-status` | 查看连接账号、当前会话关联的议题和已同步序号。 |
| `/relay-sync [议题 ID]` | 增量同步并在当前会话排队对齐。可直接写议题 ID，无需方括号。省略时用会话已关联的议题。 |

### 内置 Skills 与 Agent 工具

| 名称 | 用途 |
| --- | --- |
| `relay-pack` | 指导 Agent 核对收件人、挑选摘录并起草交接。 |
| `relay-consume` | 指导 Agent 核对版本与红线，结合当前会话做 Delta 对齐。 |
| `relay_list_threads` | 列出进行中的议题及同事，便于核对 ID。 |
| `relay_read_recent_turns` | 读取当前会话的近期原话、轮次序号、发言者及可用的工具输出。 |
| `relay_send_handoff` | 经 DSH 审批后新建议题或追加交接。 |
| `relay_pull_thread` | 将议题同步给当前会话，下载可交接附件并返回交接 XML。默认增量，也可拉取完整交接。 |

### 常用 CLI

| 用途 | 命令 |
| --- | --- |
| 构建、检查、打包 | `pnpm --filter @local/dsh-agent-relay build`、`pnpm --filter @local/dsh-agent-relay pack:release "$PWD/.local/release/0.5.0"` |
| 离线安装 | `dsh plugin --profile web add /path/to/local-dsh-agent-relay-0.5.0.tgz --ignore-scripts` |
| 查看 DSH 和插件版本 | `dsh --version`、`dsh plugin --profile web list @local/dsh-agent-relay` |
| 检查服务 | `curl -f 'http://<relay-host>:8090/healthz'` |
| 本地研发 | `pnpm typecheck`、`pnpm build`、`pnpm test`。构建后可运行 `pnpm --filter @local/dsh-agent-relay smoke:dsh`。 |

## 五、本地文件落盘与常见排障

| 位置 | 内容 |
| --- | --- |
| `<工作区>/relay-files/<议题>-<短ID>/` | 可直接编辑的附件。`relay-files/` 下自动生成内容为 `*` 的 `.gitignore`（已有文件保留）。 |
| `~/agent-relay-files/`（默认 `filesRoot`） | `cache/` 存经校验的文件版本。`sessions/` 按会话和议题保存 `HANDOFF.md`、`envelope.json`。`links/` 存会话关联和同步位置，`index/` 存本地路径与版本的对应记录。 |

1. **升级后界面仍是旧版。** 用速查表的插件版本命令确认 `web` profile 已安装目标版本，再重启 DSH Web 并刷新浏览器。
2. **文件没有预览器，找不到右键菜单。** 在「工作区文件」直接搜索 `.h5ad` 等文件并勾选。没有本地工作区时，可选择电脑文件，或展开「手动输入主机路径」，填写 DSH 主机的绝对路径。
3. **附件能打开，但 Agent 看不到。** 检查版本是否标着「仅人看」。轻回复附件可手动下载或保存。要让 Agent 同步，请把相应文件通过交接节点发布，再带入会话。若有较早的可交接版本，同步会使用该版本。
4. **macOS 上的 Chrome 打开内网消息中心报 `ERR_ADDRESS_UNREACHABLE`。** 若服务在其他浏览器或机器上可达，检查 macOS「系统设置」中的「隐私与安全性」，在「本地网络」里允许 Chrome 访问。重新打开 Chrome 再试。
5. **`private_root_in_workspace`。** 私有文件目录位于当前工作区内。把「主机文件目录」设到工作区外，保存配置后重试同步。如果当前工作区就是主目录，请另选外部目录或换到项目子目录工作区。
6. **`stage_expired` 或 `version_conflict`。** `410 stage_expired` 表示暂存附件已过期，重新预览并上传。`409 version_conflict` 表示待替换的版本已有后继，先核对最新版，再选择基于最新版续版或发布为独立文件。
