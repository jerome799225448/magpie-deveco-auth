# 更新日志

本仓库采用语义化版本号约定：
- **小更新 / 修复**：推进修订号（`0.x.x`，例如 `0.1.2` → `0.1.3`）
- **大更新 / 架构级改动**：推进次版本号（`0.x.0`，例如 `0.1.x` → `0.2.0`）

> 每次向 GitHub 推送修复或功能更新前，都会同步推进版本号并更新本文件。

---

## [0.1.10] - 2026-12-23

### 体验优化
- **更换为 DevEco Code CLI 像素条纹 `D` 官方图标**：将 `magpie.icon` 更换为轻量矢量 SVG（`data:image/svg+xml;base64,...`，仅 ~450 字符），体积大幅减小且与官方终端/Harness 图标保持一致。

---

## [0.1.9] - 2026-12-23

### 体验优化
- **更换官方新版图标**：将 `magpie.icon` 替换为 `@deveco/deveco-code` 新版三层渐变像素 `C` 官方图标（`128×128` PNG Data URI）。
- **精简插件卡片简介**：优化 `package.json` 中的 `description` 与 `magpie.summary`（同步更新 GitHub 仓库简介与 `README.md` 首行），确保在 magpie 插件市场卡片两行预览内完整展示全部核心功能，不出现关键信息被截断。

---

## [0.1.8] - 2026-12-23

### 同步 DevEco Code v0.3.1 (2026-12-21) & 修复风控/403 分类（Issue #5）
- **同步官方 v0.3.1 客户端标识与请求头**：
  - 将 `CLIENT_VERSION` 由 `0.3.1-stable` 更新为 `0.3.1`（对齐 `User-Agent: deveco/0.3.1`、`x-deveco-client: deveco-code@0.3.1` 与 `modelConfig` 的 `pluginVersion=CLI.0.3.1`）。
  - 将 `lang` 请求头统一对齐官方的 `"en"`（含 `chat` 与 `queryUsageQuota`）。
  - 移除官方 `0.3.1` 中并未发送的多余特征头 `x-deveco-agent`，并去掉 `exitSessionQueue` 中的多余 `User-Agent`，降低非官方请求头特征风险。
- **支持新版隐私改善开关存储 `improvement-consent.json`**：
  - `readLocalImprovementEnabled` 优先按当前账号 `userId` 的 SHA-256 前 16 位从 `~/.local/state/deveco/improvement-consent.json` 读取同意状态，再兼容回退旧版 `kv.json`。
- **细分 `403` 风控与限流处理（Issue #5）**：
  - 对齐 `0.3.1` 官方重试分类，将 `403 UserRateLimit` 映射为 HTTP `429` 并附带 `X-Magpie-Sign-In: kept`（跳过本地原地重试，直接交由 magpie 路由组切换）。
  - 针对 `ModerationBannedWords` / `异常使用记录` / `产品封禁` / `temporarily suspended` 封号报错（含 HTTP 403 直出与 HTTP 200 JSON/SSE 包装）：保留 HTTP `403` 与 `X-Magpie-Sign-In: kept`，绝不本地重试加重风控，同时避免 `modelConfig` 遇此类 `403` 误将登录态标记为失效。

---

## [0.1.7] - 2026-12-16

### 修复
- **将华为 `403` 服务繁忙过载归类为 `503` 并自动退避重试（Issue #4）**：
  - 华为网关在内置模型过载时会返回 HTTP `403`（或 HTTP `200` 包装 `code: 403`）搭配 `"当前内置模型服务繁忙，请稍后重试或配置自定义模型"` / `ModelServiceError` / `QueueCapacityExceeded`。此前透传 `403` 会让 magpie 误判为 `permission_error` 并对账号冷却。
  - 现统一识别此类非权限类过载报错并映射为 HTTP **`503`**（附带 `X-Magpie-Sign-In: kept`），由插件内等待 `800ms` 自动重试一次，若仍繁忙则正常交给 magpie 路由组切换备用账号或模型。

---

## [0.1.6] - 2026-12-15

### 修复
- **修复 DevEco 排队报错（`WaitingInLine` / `code: "406"`）导致路由组无法故障转移**：
  - 华为网关在模型服务繁忙排队时会返回自定义业务码 `"406"`（`type: "WaitingInLine"`），直接作为 HTTP `406 Not Acceptable` 返回会使 magpie 误判为客户端格式错误而中止路由，不再尝试路由组里的备用模型。
  - 新增 `resolveRefusalStatus` 统一识别顶层或 `error` 字段下的 `WaitingInLine` / 406 排队拒绝（覆盖 HTTP `200` JSON、HTTP `200` SSE 首帧以及直出 HTTP `406`），将其映射为 HTTP **`429`** 并附带 `X-Magpie-Sign-In: kept`，跳过本地重试等待直接交由 magpie 立即切换路由组下一候选模型/账号。

---

## [0.1.5] - 2026-12-15

### 性能与稳定性优化
- **流式空闲超时守卫（120 秒）**：新增 `createIdleBudget`，为每次上游请求与 SSE 读取流提供 120 秒无数据超时保护（每次收到分片即重置计时），避免华为网关静默挂死时在 `maxConcurrency: 1` 下永久卡死账号并发槽位；超时时返回 HTTP `504`（保留账号登录状态 `X-Magpie-Sign-In: kept`）并释放 `exitSessionQueue`。
- **大请求体零重序列化补丁**：新增 `patchTopLevelJson` 与 `serializeNormalizedRequest`。当仅增删或更新顶层字段（如 `thinking`、`chat_template_kwargs`、`max_tokens`、剔除 `store` 等）且 `messages`/`tools` 未发生改写时，直接切片拼接原始 `messages` 片段，不再对多图大上下文执行全量 `JSON.stringify`。
- **并发排队冲突自动退避重试**：遇到 HTTP `429` / `503`（含 HTTP `200` 伪装队列拒绝）且尚未输出内容时，等待 `800ms` 自动静默重试一次，提升单账号连续工具调用稳定性。
- **版本归档目录**：新增 `版本归档/` 目录，留存 `v0.1.0` 至今每个版本的插件本体源码与版本详情文档。

---

## [0.1.4] - 2026-12-15

### 拟真与兼容性优化
- **按“每条用户消息”复用 `X-DevEco-Task`**：新增 `taskOf()`，同一轮 Agent 工具调用循环共用同一个 30 字符 `msg_...` 任务 ID，仅当用户发出下一条新消息时更换任务 ID（同时 `Session-Id` 与 `X-DevEco-Task` 均严格保持在 30 字符内），更贴近原生 DevEco Code 行为。
- **升级客户端版本标识至 `0.3.1-stable`**：同步更新 `x-deveco-client`（`deveco-code@0.3.1-stable`）、`User-Agent`（`deveco/0.3.1-stable`）及 `/codeGenie/modelConfig` 的 `pluginVersion=CLI.0.3.1-stable` 参数。
- **同步本地 `kv.json` 改善计划开关**：优先尊重插件选项 `options.toolImprovement`，未设置时自动读取本机 `~/.local/state/deveco/kv.json` 中的 `deveco_tool_improvement_enabled` 决定 `X-DevEco-Improvement-Enabled` 头。
- **清理 OpenAI 平台扩展冗余字段**：移除 `store`、`service_tier`、`prompt_cache_key`、`safety_identifier`、`metadata`、`user` 等非对话必需字段，未包含这些字段时保持零额外序列化。

---

## [0.1.3] - 2026-12-15

### 新增与优化
- **一键读取本机 DevEco Code 登录态**：新增第 3 种登录方式「读取本机 DevEco Code 登录态」，支持自动解密本机 `@deveco/deveco-code` CLI 凭据（`~/.config/deveco/token.dek` + `keys/*.bin` + `token.enc`），并兼容读取 `opencode-deveco/token.json` 与 `ts-login/JWT.json`，免去重复扫码登录。
- **识别 HTTP `200` 伪装报错**：针对华为网关在 HTTP `200` JSON 响应或 SSE 首帧返回 `{"error":{"code":4xx/5xx}}`（如 `UserSessionLimitExceeded` 403、排队限流 429/503、`OverLimitRequestBody` 400）的情况，新增 `unwrapHttp200JsonRefusal` 与 `unwrapHttp200StreamRefusal`（仅流式探测首帧，正常回答立即零缓冲放行），自动还原真实 HTTP 状态码并立即调用 `exitSessionQueue` 释放服务端槽位，确保 magpie 正常触发重试或账号切换。
- **减少非 GLM 模型的冗余序列化**：`chat_template_kwargs.enable_thinking` 改为仅对 `GLM` 系列模型注入，避免 `DeepSeek` 等本身独立返回 `reasoning_content` 的模型在未做任何字段修改时仍触发全量 `JSON.stringify`。

---

## [0.1.2] - 2026-12-15

### 修复
- **修复已实名账号误报未实名认证（Issue #1）**：
  - 当 `jwToken/check` 初次返回 `realName` 为 `false` 时，自动带 `refresh: true` 重查一次（避免华为返回旧缓存状态）。
  - 若接口省略 `realName` 字段或仍滞后返回 `false`，改为调用 `/codeGenie/modelConfig` 实际探活，能拉取模型即正常放行；续期阶段不再因旧缓存字段误杀有效凭据。
- **兼容 DevEco 0.3.x 请求头长度限制**：将 `normalizeAffinityId` 收紧至 ≤30 字符，并补充读取 `x-magpie-session` 会话头。
- **精简请求体解析**：移除对 `ArrayBuffer` / `Uint8Array` 二进制载荷的文本解码逻辑，仅处理 `string` 类型 JSON 请求体。

---

## [0.1.1] - 2026-12-15

### 修复
- **修复 DeepSeek Harness (DSH) 等客户端报 HTTP 406 错误（Issue #2）**：
  - 改为白名单构造发往华为的请求头，不再透传客户端 `Accept: application/json`、`x-stainless-*`、`User-Agent` 等指纹头。
  - 流式请求显式发送 `Accept: text/event-stream, */*`，非流式请求发送 `Accept: application/json, */*`。

---

## [0.1.0] - 2026-12-13

### 新增
- 初始版本发布：支持华为账号浏览器 OAuth 回调登录与手动导入 JWT Token。
- 支持 `auth.refresh` 自动无感续期与 `401` 单次刷新重试。
- 支持从 `/codeGenie/modelConfig` 动态同步账号模型列表、多模态能力与推理档位。
- 支持 `developer` 角色降级、对象形式 `tool_choice` 转换、`max_completion_tokens` 转换与输出钳制、`GLM-5.3` 遇图自动路由至视觉模型、`OverLimitRequestBody` 上下文溢出重写、`exitSessionQueue` 释放队列、积分与配额查询。
