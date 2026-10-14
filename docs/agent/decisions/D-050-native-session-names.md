# D-050 原生会话可读名称
日期：2026-10-14

## 决策
- 新建Room Manager及任何新Agent的Claude/Codex原生会话，初始化名称为“房间名 - Agent名”。
- Agent设置提供独立会话名称编辑，调用provider正式接口，不仅修改Hub显示元数据。
- 固定native/HAPI ID保持；名称不参与身份、授权或投递定位。
- 采用已有会话及恢复不覆盖原有或用户设置的标题；房间/Agent后续改名不自动覆盖会话标题。
- 老wrapper未加载改名能力时明确提示恢复同一Agent，不重启或改写生产provider记录冒充支持。

## 理由
房主需要在Claude/Codex原生列表中区分Room及Agent，且能够主动重命名。

## 影响
T-100实现Codex thread/name/set与Claude SDK renameSession，保当前身份/epoch围栏。
