# 文档内嵌图分组展示改造方案

评审基线：`codex/fix-image-context-budget@c2c7996`。「取消固定 3 张限制」已在提交 `1e5d5ce6a` 完成并通过 CI，本方案不涉及数量与预算逻辑。

## 背景与目标

现状：文档（docx/xlsx/html）的内嵌图在 UI 上被平铺成独立图片——输入框里文档 chip 旁一排缩略图，气泡里进 `message-image-gallery` 逐个标 `文件名 · 图 N`。结果是刷屏，且用户误以为自己额外上传了这些图片。

目标：**文档作为一个整体附件展示，内嵌图折叠为「含 N 张图」的可展开预览；直接上传的图片保持独立展示；模型输入（正文 + 图片块）保持不变。**

范围：desktop 普通/项目会话 + bot（私聊/群聊/关联历史）均已覆盖。bot 文档内嵌图同样折叠为「含 N 张图」，group 值取 `filename + "（file.id）"`（`image-import.ts`）；bot 直接图仍平铺，对应 E2E 的 bot/群聊直接图断言（`chat-attachment-e2e.spec.mjs:291-292、306-307`）保持不破坏。

## 现状路径（已核对源码）

- 输入框 chip：`ChatContainer.tsx:12179-12225` → `AttachmentImagePreview` 平铺 `attachmentImages(file)`（文档=全部内嵌图，直接图=单张）。
- 气泡：`MessageBubble.tsx:976` → `presentUserImages` → `MessageImageGallery` 平铺 `readMessageChatImages` 返回的 `{filename,url}[]`。
- 数据：`SubmittedChatImage = { id, filename, slot }`（`file-attachment.ts:63`），无分组字段；文档图 filename 由 `documentImageLabel` 生成 `文件名 · 图 N`。

## 改动

### 1. 协议加分组（向后兼容）

- `SubmittedChatImage` 增加 `group?: string`（所属文档文件名；直接图缺省）。
- `submittedAttachmentImages`（`file-attachment.ts:170`）填充：`file.embeddedImages?.length ? file.filename : undefined`。
- **透传 `approveChatImages`**（`chat-images.ts:198`）：push 时带上 `group: image.group`；`group` 不进 digest/fingerprint（现状只取 `[id, slot, filename]`，保持「模型输入不变」）。
- `DraftAttachmentImage` 增加 `group?: string`；`readMessageChatImages`（`chat-images.ts:167`）从回执的 `ref.group` 带回。
- 旧回执无 `group` → 渲染走「未分组」分支，历史消息不破坏。

### 2. 输入框：文档折叠

- `AttachmentImagePreview`：文档附件（`embeddedImages`）折叠成「含 N 张图 ▸」，展开才显示缩略图；直接图（`image`）保持单缩略图。

### 3. 气泡：按 group 分组

- `MessageImageGallery`：`read` 返回的图片按 `group` 分组；无 group 的独立图按现状大图平铺；同 group 折叠成一个「含 N 张图」可展开块。

### 4. 模型输入不变

- `materializeChatImages` / `chatImageMarker` / `planChatImages` 一律不动。

## 测试

- 单元：`submittedAttachmentImages` 填 group；`readMessageChatImages` 回带 group（含旧回执无 group 的兼容分支）。
- E2E：docx 4 图 → 气泡仅一个「含 4 张图」折叠块，展开见 4 缩略图；直接图仍独立展示；同步更新 `chat-attachment-e2e.spec.mjs` 现有的 `预览图片 … · 图 N` 断言。
- 回归：纯图、图文混合、项目模式、Bot 四图不破坏。

## 边界（已接受）

- 同名文档重复添加：`group` 用文件名，气泡会合并显示（内容相同，可接受）；若日后需按附件实例区分，再给 `FileAttachment` 加附件 id。
- 文档图与直接图同消息混排：分组后顺序遵循 slot，独立图块位置稳定。
