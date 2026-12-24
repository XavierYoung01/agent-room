# Agent Room

## 目标与架构
- Room 是唯一网站/PWA入口；Hub管理房间、固定原生绑定与投递；本机Runner运行Claude/Codex/Pi；Web提供群聊及原生私聊。
- Projects只保源码/小文档，构建、备份、签名及私有证据在Library；GitHub只发布过滤快照。

## 全局约束
- GLOBAL整体重写≤150行，决策不可变，任务完成移completed；保留无关未提交改动，Git是历史。
- 不恢复独立Sessions/Workspaces/原生移动应用或Web Terminal。
- 每Agent固定provider/store/native/HAPI；恢复仅轮换已证明退出的进程/凭据代次，不替换会话。房主可将Manager角色转给同房已接入常驻Agent，双方会话不变。
- unknown不证明退出/空闲/完成/可重放；accepted不是已读或回复；连接、回合、上下文、额度与生命周期分开。
- 不向生产Agent发测试输入、审批、Stop、删除；修复精确留证，删除须房主指定。
- 定向action/notice均进原生队列；Codex Steer/Claude持续SDK输入；标签不绕过归档/暂停/未决Stop/额度围栏，未知/退出进程不隐式重启。
- 私聊默认暂停新Room输入，退出按原绑定/版本释放并保稿；不删队列、不阻止已交provider输入，MCP可读。
- owner/namespace/绑定/代次/请求须重核；失败保稿，未知ACK显式解决，keepalive不是租约。
- 旧accepted/sending/unknown不重发；MCP阅读与原生消费独立，不补造证据。房主未读仅@owner/@房主，作者不是自己读者。
- 历史按REST连续范围显示，缓存不能跨缺口；compact保历史位置；新输入立即显示排队。
- 创建只绑定，完整交接一次携正文；说明用引用，对人用to:owner，自报完成不能替验收；未知创建不重复。
- 人数帽有效null；保委派开关/provider/目录/token预算与额度围栏；当前Manager继承本Room历任Manager的委派成员管理及原操作核验职责，创建者只作审计。人工/常驻删除保护、owner暂停、精确Stop与历史/最小围栏保持。
- 首次Claude默认Bypass/Codex默认yolo，含采用旧会话；恢复保手动权限与原生名，问答由人回答。
- 新Codex默认gpt-6-sol/medium/standard；采用/恢复/存量及手动选择不覆盖，不改全局配置。
- 采用旧会话仅房主；原生名优先，启动前重核占用，unknown拒绝，不强停外部客户端或承诺绝对排他。
- Claude system规则随创建/采用/恢复/压缩加载；Codex持久developer item及compact重建；Pi system规则。保证注入，不保证服从。
- 独立40–100%自动压缩默认关，仅安全空闲；Codex正常冷恢复设置该thread原生阈值，不热改/中断/换ID。
- Pi仅人工创建，Token不入公开API/事件/metadata/argv/提示词；只在认证内部传输及私有配置，移除清理。模型ID/窗口由房主提供。
- Pi启动get_state后先等Hub metadata ACK再校验/报告；首次输入前不落盘，空会话停止后缺文件如实拒绝，不伪造日志或ID。
- 模型API库按namespace/账号隔离，创建时服务端复制连接；编辑/删除库条目不改已有Agent；响应只给密钥状态。
- 目录异步规范化、5秒限时、同路径合并、最多8未决OS操作；超时不创建，不绕过macOS授权。
- 永久删除只删Room自管数据，可保provider原生数据；provider/SDK升级须兼容门禁。
- 发布钉actual current/source/assets、新鲜三库及dry/active/原身份；生产Room18/SQLite27，不得运行Room17旧Hub或SQLite26旧程序；回退保新程序及切后数据，不恢复旧DB覆盖。
- 隔离workspace链接指向自身checkout，实测编译行为；源hash不能单独证明Bun打包来源。
- Runner同证书更新独立权限/身份门禁，子进程用current/hapi；不热替换原有wrapper。禁止Bun workspace递归typecheck。
- Room工具定义/执行归Hub，桥接刷新并通知；原生schema缓存用稳定room_tools/room_invoke，首次旧wrapper迁移需同会话恢复，不重复未知操作。

## 发布说明
这是过滤后的私有源码快照；生产身份、证据、原始任务日志与本地历史不上传。
架构决策和UI规范随源码保留；生产安装/迁移须另走部署门禁。
