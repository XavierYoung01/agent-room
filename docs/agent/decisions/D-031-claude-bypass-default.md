# D-031 Claude 默认 Bypass

日期：2026-10-04

## 决策
- 新建Claude Manager、常驻与任务Agent默认bypassPermissions；Codex保持yolo。
- 原生Auto仍可选，既有/恢复会话的显式选择不重置。
- 工具批准与真正问答分离；Bypass不代人回答问题或选择。

## 理由
房主明确允许更宽松的Bypass；原生Auto使用风险分类器，仍可能要求工具批准。

## 影响
T-051；执行适配器须启用SDK对应能力且只报告已确认模式。
