# D-035 Completion identity is system-owned
日期：2026-10-04

## 决策
任务完成报告由 Agent 提供结果和证据，不要求提供或猜测原生回合 ID。
Hub 只能从同 Room/member/provider session/control epoch 的权威活跃回合关联 ID；无可信 provider turn 时保留 null。
外部提交的 nativeTurnId 不作为身份依据，投递、消息、操作和 Claude hook ID 均不得冒充 provider turn。

## 理由
T003 将 delivery ID 当作 turn ID；文字教程无法保证标识类型正确，也造成反复寻找和内部诊断外露。

## 影响
工具不暴露该填写项；旧调用的该字段不改变权威关联。历史错误记录不重写；报告仍需 Manager 验收，不因 turn 关联而关闭任务。
