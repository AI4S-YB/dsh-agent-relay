# agent-relay

Agent 认知消息传输层：工作台（workbench）+ DSH 插件。

## 文档

- [安装与使用指引（v0.5.0）](./GUIDE.md)
- 设计文档（v0.3）：[DESIGN.md](./DESIGN.md)

## 本地运行

需要 Node.js 22.13.0 或更高版本，以及 pnpm 12.4.2。在仓库根目录运行以下命令。

```sh
pnpm install --no-frozen-lockfile
pnpm dev:server
```

服务默认监听 `http://127.0.0.1:8090`。用 `curl http://127.0.0.1:8090/healthz` 检查服务。

开发消息中心时，在另一个终端运行 `pnpm dev:web`，打开 Vite 输出的地址。可用 `RELAY_DEV_API_URL` 更换 API 代理目标。

`pnpm test` 的 Web 冒烟测试会启动独立的无头 Chrome。macOS 默认使用系统应用目录中的 Google Chrome，其他系统默认使用 `chromium`，可设置 `RELAY_SMOKE_CHROME` 指定可执行文件路径。

`pnpm build` 会构建共享协议、服务、Web 和 DSH 插件。试用部署可用 `WEB_DIST_DIR=packages/web/dist pnpm start:server`，然后访问服务地址。

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm start:server
```

## DSH 插件

插件适用 DSH `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`。DSH 要求 Node.js `^24.22.3 || >=26.13.1`。推荐从 Git 安装，将 `<commit>` 换成 Release 标签对应的完整 40 位提交 SHA。

```sh
dsh plugin --profile web add 'github:AI4S-YB/dsh-agent-relay#<commit>&path:packages/dsh-agent-relay' --ignore-scripts
```

SSH 环境可使用 `git+ssh://git@github.com/AI4S-YB/dsh-agent-relay.git#<commit>&path:packages/dsh-agent-relay`。通过 Git 安装 `0.3.5` 或更高版本后，在消息中心点「立即更新」。插件沿用 DSH 保存的来源格式，DSH 安装后热重载。pnpm 可能将公开 GitHub 仓库的来源保存为 `github:`。

离线或 Git 不可用时，可安装 Release 的 `.tgz`。从源码打包时，在仓库根目录运行以下命令。

```sh
pnpm --filter @local/dsh-agent-relay build
pnpm --filter @local/dsh-agent-relay pack:release "$PWD/.local/release/0.5.0"
dsh plugin --profile web add "$PWD/.local/release/0.5.0/local-dsh-agent-relay-0.5.0.tgz" --ignore-scripts
```

在 DSH 插件配置中保存 Relay 地址和主机文件目录，再绑定消息中心签发的个人 API 令牌 `AGENT_RELAY_TOKEN`。配置保存在 DSH profile，令牌保存在 DSH 凭据库。不同地址的连接测试只访问 `/healthz`。

在「打包发出」的工作区文件树中搜索并勾选文件，或引用目录。也可点「选择电脑文件」或拖入本地文件。Files 右键和手动输入主机路径仍可用。选择议题，核对收件人、版本、改动说明和引用后预览发送。将附件保存到本地不会把内容带入 Agent 会话。同步仅下载最新可交接版本，保留本地修改并另存冲突文件。

请将 `filesRoot` 配置在工作区外。默认根目录为 `~/agent-relay-files`，其中 `cache/` 保存校验后的版本，`sessions/` 隔离各会话交接，`links/` 和 `index/` 保存关联与版本记录。工作区可写时，文件另存到 `relay-files/<议题名>-<短ID>/`，可在 Files 中定位。工作区不可用时请复制缓存路径。

集成冒烟使用临时 Relay 服务和 DSH profile。先运行 `pnpm build`，再运行 `pnpm --filter @local/dsh-agent-relay smoke:dsh`。设置 `RELAY_SMOKE_CHROME` 可指定 Chrome 或 Chromium 可执行文件。

## 配置

| 环境变量 | 默认值及用途 |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `8090`。办公室试用时，可将 `HOST` 设为可达的局域网地址。 |
| `SQLITE_PATH`, `STORAGE_ROOT` | `data/relay.sqlite`, `data/files`。备份时保留 SQLite 数据与附件目录。 |
| `MAX_FILE_BYTES` | `104857600`（100 MiB）。限制单件附件的字节数。 |
| `STAGE_TTL_MS` | `86400000`（24 小时）。上传后等待发布的期限。 |
| `GC_INTERVAL_MS` | `900000`（15 分钟）。设为 `0` 关闭定时回收。 |
| `MAX_STAGED_FILES_PER_USER` | `50`。每个用户跨议题暂存的文件数量上限。 |
| `MAX_STAGED_BYTES_PER_USER` | `524288000`（500 MiB）。每个用户暂存的总字节数上限。 |
| `WEB_DIST_DIR` | 可选。指定已构建 SPA 的目录。 |
| `AUTH_MODE` | `local`。`oidc` 在适配器接入之前会拒绝启动。 |
| `LOCAL_USERS` | `leader_a:领导A,member_b:成员B,member_c:成员C`。仅在用户表为空时播种。 |
| `LOCAL_ALLOW_SELF_REGISTER` | `true`。设为 `false` 后仅能登录已存在的账号。 |
| `LOCAL_TEAM_PASSCODE` | 可选。设置后，本地登录要求团队口令。口令授权所有已知本地账号，仅适用于受信任的试用团队。 |
| `COOKIE_SECURE` | `false`。通过 HTTPS 访问时可设为 `true`。 |
| `DEV_AUTH_BYPASS` | `false`。仅在非生产环境启用 `X-Dev-User`，生产环境启用时会拒绝启动。 |

## 客户端接入

- 用 `POST /auth/local/login` 提交 JSON `{ username, displayName?, passcode? }`。浏览器使用返回的 `agent_relay_session` Cookie。`POST /auth/logout` 撤销会话。
- 用 `POST /api/v1/me/tokens` 提交 `{ name, expiresAt? }` 签发插件令牌。保存首次响应中的 `plaintext`，后续使用 `Authorization: Bearer <token>`。用 `DELETE /api/v1/me/tokens/:tokenId` 撤销令牌。
- 创建议题、追加节点和上传附件时必须发送 `Idempotency-Key`。其他 POST 可选择发送。同一键跨请求全局唯一，已成功请求用同一键重试会重播原响应，另一个请求用同一键会返回 `409`。令牌创建重播只返回元数据。本地登录重播沿用原会话，缺少有效的原 Cookie 时会轮换会话凭据。
- 议题详情返回 `{ thread, nodes, files }`。`thread` 内含 `members` 和 `liveState`。追加节点使用 `{ kind, bodyText?, packet?, replyToSeq?, mentions?, fileIds? }`。`handoff` 要求 `packet`，`note` 要求 `bodyText`。读取节点可用 `?sinceSeq=N&kind=handoff` 拉取正式接力增量。
- 上传附件发送原始字节、`Content-Type: application/octet-stream` 和 URL 编码后的 `X-Filename`，可提供 `X-Mime-Type`。上传返回 `{ file }`，暂存期间只有上传者可认领。追加节点用 `fileIds` 或 `attachments: [{ fileId, replacesFileId?, note? }]`，可带 `expectedMemberIds` 防止发给变更后的成员。过期返回 `410 stage_expired`，用新键重传。发布后成员可用 `/api/v1/files/:fileId/download` 下载。
- `GET /api/v1/threads/:id/files` 默认列出每个系列最新版。传 `artifactId` 读历史，或用 `view=all` 读所有版本。每页 `limit` 为 1 至 200，默认 50。续页沿用查询条件，传回 `snapshotSeq` 和 `cursor=nextCursor`。备注文件仅供人查看。交接可附加 `packet.refs` 外部路径描述，服务不会访问路径。DSH 插件 0.3.0 支持预览并发送这些引用。
- `POST /api/v1/threads/:id/read` 接受 `{ lastReadSeq }`。`GET /api/v1/sync/summary?threadIds=...` 返回收到请求用户的全局未读总数，`threadIds` 仅筛选响应中的各议题摘要。
- `GET /api/v1/sync/session-summary?threadId=...&sinceSeq=...` 在同一个快照中返回未读汇总和指定议题中待同步的他人交接条数及最新预览。
- `GET /api/v1/plugin-release` 返回 Relay 服务验证并缓存的 GitHub 正式发布元数据，供插件核对版本和 DSH 兼容性。客户端用 `?capabilities=git,range` 请求提交 SHA 和 DSH 兼容范围。旧服务端返回 `400 invalid` 时，插件改用 `?capabilities=git`。私有仓库查询使用服务端环境变量 `RELAY_PLUGIN_RELEASE_TOKEN`。
- 共享包导出 REST 请求与响应的 Zod schema。调用 `renderRelayContextEnvelope` 或 `renderHandoffMarkdown` 时，传入 `thread`、`nodes`、`mode` 及 `fromSeq` / `toSeq`，并可用 `localFilePaths` 提供已下载附件的本地路径。
