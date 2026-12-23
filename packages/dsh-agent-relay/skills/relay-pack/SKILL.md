---
name: relay-pack
description: 当用户要求把当前讨论、决策或后续事项交接给同事时使用。
---

1. 先调用 `relay_list_tasks`，选择当前账号可见任务的 `taskId`。新建议题必须提供 `taskId`；`discussionMode` 可选，默认 `private`，也可选择 `open`。
2. 调用 `relay_list_threads` 核对议题和收件人 ID。检查议题的 `status`、`discussionMode`、`canReply`、`canAppendHandoff`、`memberIds`、`viewerIds` 和可见任务。`canAppendHandoff: false` 的议题只能查看、同步和下载。
3. 仅在需要摘录时使用 `relay_read_recent_turns`。可将 `toolResults` 中的关键命令或脚本输出作为 `external` 摘录，排除模型思考和凭据。询问用户无法确定的接收范围。
4. 起草 `HandoffPacketV1`：用 `conclusion` 概括结论，用 `ask` 记录对同事的请求。将已锁定的红线写入 `locked`，将待核实的前提写入 `openAssumptions`。为 `ruledOut` 的每项写明 `rejectedBecause`，用 `supersedes.targetSeq` 和 `whatChanged` 指明修订。
5. 将读到的 `turnSeq` 填入摘录的 `sourceTurnSeq`。分别标记 `human`、`agent` 或 `external`，保留原话空格和换行。删节私密内容时标记 `redacted: true`，避免发送凭据、私聊及无关资料。
6. 在 Files 右键加入附件，或在打包页按路径添加。工具草稿用 `attachments: [{ path, replacesFileId?, note? }]`，仅上传明确获准的文件。发新版时填写上一版的文件 ID 和改动说明。目录只用 `packet.refs: [{ path, host?, label?, note? }]`，不读取或递归上传。
7. 调用 `relay_send_handoff` 前核对任务、成员、任务只读可见者、模式、路径、替换目标和摘录，等待用户审批。开放议题的任务可见者首次回复会自动加入直属成员。
8. 收到 `audience_changed` 时保留草稿，重新调用 `relay_list_threads` 核对最新成员、任务范围和版本保护后再预览。版本冲突时先核对最新版，再重新预览。
