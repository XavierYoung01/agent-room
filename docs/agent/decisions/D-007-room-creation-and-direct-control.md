# D-007：房间创建与原生直接控制
日期: 2026-10-01
取代: 无

## 背景
新建房间只有未启动的 Manager 占位，Agent 创建要求路径文本和多余的 Manager 选项；房主需要不依赖终端的直接交互。

## 决定
建房时由房主选 Room workspace 和 Manager provider，并只创建且启动一个 Manager。房主和 Manager 均不得通过 Add Agent 再建 Manager。用户可建“常驻 Agent”和“任务 Agent”；工作目录用从 Room workspace 开始的目录树选择。状态使用原生会话信号；房主通过绑定成员、会话和代次的 Room API 发输入、停止当前输出、回答单次请求。

## 理由
Manager 与 Room 同生命周期；目录树减少路径错误；单一 Room 权限面避免通用会话接口绕过代次/控制围栏。保留旧房间历史但不把旧终端状态冒称原生状态。

## 影响
新 Room 不以 Web Terminal/tmux 为入口或执行依赖。旧活跃 Room 的保留或删除须在明确范围后处理；停旧 Agent、删历史与迁移会话不是建房的副作用。
