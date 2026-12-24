# D-065 人工创建自定义 Pi Agent
日期：2026-10-23

## 决策
- Room 增加 Pi Agent，先仅房主人工创建；Manager 的委派提供方继续只含 Claude/Codex。
- 每个 Pi Agent 独立保存 OpenAI-compatible Base URL、API Token、模型 ID、上下文窗口及最大输出，不猜模型名或窗口。
- 复用 Pi 原生 RPC、持久会话和工具；固定 Room/member/HAPI/native/store 身份，恢复不创建替代会话。
- Token 只保存在本机私有存储与认证的内部传输中，不回显、不放进提示词、公开 metadata、启动参数或 Room 事件。
- 创建与设置沿用现有组件；连接配置变更只在停止后保存、正常恢复时应用，不暗中打断当前工作。

## 理由
支持 Qwen 等自定义服务，同时保留会话控制与可见协作；不把 HTTP 模型接口冒充完整 Agent。

## 影响
扩展 Room 原生提供方、Runner 启动与绑定、Pi Room 工具和设置；迁移需保留所有旧记录。
