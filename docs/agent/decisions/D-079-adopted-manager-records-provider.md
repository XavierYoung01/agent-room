# D-079 采用既有会话的Manager必须记录真实provider，旧system行只修复非Codex

日期：2026-11-26

## 决策
- 原生Room的Manager占位行被房主所选会话认领时，无论新建还是“采用旧会话”（带resume），成员行都写入启动回执的provider与角色manager。只有此前已有Agent profile的成员才走“按既有成员原位恢复”的路径；无profile的Manager占位不得因携带resume退回该路径。
- `nativeMemberBindingValid` 不放宽：仍只用会话元数据与预留回执逐项相等证明身份，不改为从预留回执推导provider。
- Hub启动时幂等修复遗留行：Manager的provider仍为 `system`、原生已绑定（active预留，hapi会话与成员一致）且预留provider为claude/pi/agy者，改写为该provider，占位角色改为manager，并递增roster_version。Codex的 `system` 旧Manager不改。

## 理由
- 2026-11-26 Flexa房间（19:33创建，Manager采用旧Claude会话）房主改模型、发送输入均409“Native member session identity changed”（Hub日志1次input、2次config）。成员行provider仍为 `system`；核验对非pi/agy/claude的provider按Codex元数据比对，Claude会话无 `codexSessionId` 恒失败。直接回放Hub的查询：预留、凭据、会话三表联结命中，provider=system时比对为假，改为claude时为真。
- 影响不止模型切换：Room工具凭据、Room投递核验、Claude接收回执、状态与额度信号都读成员provider。
- 根因在 `materializeNativeTaskMember`：先判断“有profile或带resume即恢复既有成员”，占位Manager无profile但带resume，走了只重置会话与状态的分支，provider与角色保持占位值。Codex因核验的兜底分支恰是Codex而侥幸可用，现有测试从未断言认领后的行内容。
- 已在线的Flexa行只改认领代码无法恢复，所以在同release、同schema（Room18/SQLite27）内启动时修复；回滚到v162后该行仍自洽。
- 不动Codex旧行：它经Codex核验可用，改为codex会启用只对codex成员生效的状态与回合路径，在运行中的房间上无法预先验证。
- 备选：让核验读预留回执的provider——放宽安全闸门，且provider仍错的行继续缺少接收回执等能力，不采纳。

## 影响
T-185实现并发布v163，测试 `hub/src/web/routes/managerExistingSession.test.ts`。筹码新闻交易模型的Codex旧Manager仍为 `system`，登记 B-054。
