# Agent Room

## 目标与架构
- Room是唯一网站/PWA入口；Hub管理房间、固定原生绑定与投递，本机Runner运行Claude/Codex/Pi，Web提供群聊及原生私聊。独立Sessions/Workspaces/原生移动应用与Web Terminal已退役。
- Projects保源码/小文档；构建、数据库备份、签名及私有证据保Library。GitHub（XavierYoung01/agent-room，公开）只发布过滤快照，不推本地历史。

## 全局约束
- GLOBAL整体重写≤150行；决策不可变，完成任务归档，历史从completed/INDEX读取；保无关未提交改动。
- 每Agent固定provider/store/native/HAPI，新认领的成员行provider必须是启动回执的provider、不留占位system（D-079；仅筹码Codex旧Manager仍为system，B-054）；同会话恢复只轮换已证明退出的进程及凭据代次，不替换身份。unknown不证明退出、空闲、完成或可重放；不向生产Agent发测试输入、审批、Stop或未授权删除。
- 接收群聊首次默认开，服务器记忆显式选择；打开/关闭私聊或pagehide不自动hold/release，保草稿。显式On唤醒待投递，Off暂停新输入；已交provider不撤回，MCP仍独立可读。
- owner/namespace/原生绑定/代次/请求必须重核；失败保稿，未知ACK显式解决，keepalive不是租约。旧accepted/sending/unknown不自动重发；MCP阅读与原生消费独立，不补造证据。
- 历史按createdAt/seq和连续REST范围显示，确认时间不移动消息；分页created-v1、缓存v3不跨缺口，compact保历史位置，新输入立即显示排队。房主未读仅@owner/@房主。
- 正文文件绑定原消息作者。新链接用核实的绝对路径，超出工作区可读主机共享目录及明确授权的 Room/Runner 文件或目录。核 owner/namespace、原生绑定、真实路径与授权，异步后重核。预览、源码和下载共用完整字节，保存快照按不可变字节读取。
- 定向action/notice进原生队列；Codex Steer/Claude持续SDK输入。归档/暂停/未决Stop/额度围栏不因标签绕过，未知或退出进程不隐式重启。创建只绑定，完整交接一次携正文；说明用引用，对人用to:owner，自报完成不替验收。
- 当前Manager继承同Room历任Manager委派的成员管理及原操作核验职责，创建者仅审计。房主可转角色给同房已接入常驻Agent，双方会话不变；原管理权即时撤销，旧队列保留，恢复不复活旧角色。
- Manager创建Agent选模型/强度（T-189）：只读 `room_models`（Manager专用，可按provider或具体Agent）列原生目录，`room_create_agent` 可选 `model`/`effort`（统一名，Hub映射Claude `effort`/Codex `modelReasoningEffort`）。只用原生目录（Codex经Runner machine RPC，Claude经运行中Claude Agent的SDK列表），取不到就如实说明并拒绝，不猜preset；校验在预留与启动之前，失败不留半成品；值不落库、在首次入房同一次 `applySessionConfig` 里生效并计入request_hash，回报会话读回的实际值；省略时行为不变。创建类工具参数strict，未知参数报错不静默丢弃（旧wrapper的直接工具要重启后才strict，经 `room_invoke` 由Hub拒绝）。不改schema/Runner；委派策略暂无模型/强度上限。
- 保委派开关、provider/目录/token预算、额度及人工/常驻删除保护；人数帽null有效。归档/删除先有精确退出证明，清理后台可重试，保provider数据选择与最小围栏，不猜旧未知启动。Runner无证明的unknown恢复只能由房主授权的操作员证据结清（T-164/T-187/T-188先例：只补Runner账本、不改Hub生命周期状态，先备份、副本演练、含篡改被拒），产品缺口见B-058；退出证明易失（B-062）由T-190的Runner 1.0.10修复。
- 首次Claude默认Bypass、Codex默认yolo，包括采用旧会话；恢复保手动权限与原生名，问答由人回答。新Codex默认gpt-6-sol/medium/standard，存量及手动选择不覆盖、不改全局配置。
- 采用旧会话仅房主，原生名优先，启动前重核占用；unknown拒绝，不强停外部客户端或承诺绝对排他。目录规范化有界/限时，不绕过macOS授权。
- Claude规则随创建/采用/恢复/压缩加载；Codex持久developer item与compact重建；Pi system规则。保证注入，不保证服从。
- 压缩活动context不等于删除历史；按实时原生测量/压缩后快照/待更新显示，无可信窗口不猜百分比。synthetic零用量不抹正计数；成功需精确边界和无error结果。/compact隔离但保待发顺序/ID/steer，RPC超时代次隔离。D-076。
- 独立自动压缩默认关，只在安全空闲；Codex正常冷恢复设置该thread阈值，不热改/中断/换ID。现有wrapper不热替换，新CLI保护随下一次正常同会话恢复加载。
- Pi仅人工创建；密钥只在认证内部及私有配置，不入公开API/事件/metadata/argv/提示词。get_state后等Hub metadata ACK校验，首次输入前不落盘，空会话停止后缺文件如实拒绝。
- 模型API库按namespace/账号隔离，创建服务端复制连接；编辑/删除库条目不改已有Agent，响应只给密钥状态。模型目录如实区分live和旧SDK startup缓存，可刷新不假称实时。
- 发布钉actual current/source/assets、新鲜三库、dry/active/原身份；生产Room18/SQLite27，不运行旧schema程序。回退保切后数据，不恢复旧DB覆盖。隔离workspace链接指向自身checkout，实测编译行为；不以source hash代替Bun行为证明。Web构建先清空 `web/dist` 再 `vite build`：Tailwind v4会扫描旧dist，CSS随旧产物变，清空后两次构建逐字节一致。测试：Hub/shared用 `bun test`，CLI与Web用vitest（`bun test` 不支持 `vi.hoisted`，CLI不能用它做基线）。
- 禁止Bun workspace递归typecheck，直接Node调用包tsc；构建Web→嵌入→CLI。Runner同证书升级须独立权限/身份门禁，不热替换存量wrapper，不清TCC。
- Runner重启（T-188已实践，11-27 21:09）：`launchctl kill SIGTERM gui/501/com.agentroom.native-runner`，即向 `AgentRoomRunner` 父进程发SIGTERM（`scripts/macos-runner/main.m` 只转给helper，wrapper不动，launchd约10秒后重启），不用 `kickstart -k`（SIGKILL只到父进程）。重启前先让Hub结清所有未决预留（界面点检查连接）：Runner的已验证退出墓碑主要在内存，磁盘满会丢，之后任何resume-processes重写会删掉已死PID记录，重启后Runner无法再证明退出（B-062）。回连后才点启动，重启前后对照5个存活wrapper的PID/启动时间。由房主执行，之后我只读核对。
- 恢复全自动（D-080，T-190）：Manager可用 `room_agent action:'resume'` 恢复本Room被委派（task）Agent的同一会话（常驻Agent与Manager仍由房主恢复；`restore` 只恢复可见性、不起进程，返回 `nextAction:'resume_agent'`）。房主Resume路由与Manager共用 `hub/src/rooms/nativeResume.ts`：恢复前自动只读核对本成员上次未决尝试（只凭Runner认证证明结清；仍未结则拒绝，实际在运行则收尾，绝不重起）；按commandId幂等并加入进行中的同命令调用（MCP桥20秒超时而恢复可达分钟级）；Manager路径另受委派开关/provider/目录/额度围栏与“10分钟内失败3次即拒绝”；失败写Hub日志 `[native-resume]`。Runner判断“某HAPI会话是否仍有存活子进程”只能由OS事实（pid+启动标记）推导，去重缓存只是提示，命中须验证存活（`createSpawnDeduplicator(spawnOnce,isChildLive)`），子进程退出须释放它认识的所有会话id；退出证明写盘失败要告警、心跳重试、关闭时落盘。生命周期变更须过故障注入模型测试（cli/src/test/runnerLifecycleModel.ts）与真实闭包端到端（cli/src/runner/runnerLifecycle.integration.test.ts，真实startRunner+假wrapper，`bun test` 运行，不起provider）；已知根因的缺陷不得只靠重启Runner绕过后搁置。
- Agent生命周期模型（D-084，T-208）：身份、身份健康、进程、尝试四者分开；一次启动/恢复只有bound、failed（带证明与原因）、unknown三种结局。Hub在同一次调用里向Runner核对，结不清的由 `NativeRoomRecovery.settle()` 巡检结清，不靠人点“检查连接”；失败写Room事件并带Runner原因码（`shared/src/roomLaunchReason.ts`，封闭表）；归档/删除前必须结清该成员的尝试；“配置已保存/检查连接”卡只属于从未绑定会话的创建草稿。Runner经只读RPC `native-room-diagnostics` 回答原因与身份健康（只对Claude判lost），Hub结果只放内存。Claude会话文件默认30天被Claude Code清理：本机已设 `cleanupPeriodDays: 36500`，Runner另在 `native-runner/claude-session-vault` 保留硬链接并在恢复前还原。Codex恢复先 `excludeTurns`（`resumeThread`，无turn的线程被拒后完整恢复）、历史分页读取（整帧超过约64 MB会断连，提高上限无效）。包装进程退出后Runner只回收其进程组内的claude进程。改动生命周期代码须过 `hub/src/rooms/managerResume.test.ts` 的随机序列模型。
- Hub拥有Room工具定义/执行，桥接刷新通知；固定room_tools/room_invoke跨原生schema缓存，首次旧wrapper迁移需正常同会话恢复，不重复未知操作。
- 弹窗（Radix Dialog）里Portal出来的可滚动列表必须自带滚动锁，否则被Dialog的锁取消滚轮/触摸（T-079多选、T-186单选 `ChoiceSelect`）；只有位于模态Dialog内才modal，Popover自身的 `role="dialog"` 不算。

## 发布说明
这是过滤后的私有源码快照；生产身份、证据、原始任务日志与本地历史不上传。
架构决策和UI规范随源码保留；生产安装/迁移须另走部署门禁。
