# Agent Room UI 规范

日期：2026-10-02；适用：Room、Agent 对话、登录、设置、搜索、提醒、成员弹窗。
规范源：`web/src/ui-system.css`；HAPI 已有 `--app-*` 主题仍是颜色来源。

## 设计原则
这是长时间使用的协作工作台。聊天是主内容，导航和状态是辅助；不加入营销页、装饰渐变、重复标题或卡片阴影。沿用 HAPI 的中性色、原生聊天与 Lucide 风格图标，不强行模仿整套上游产品。
组件负责视觉，utility class 只负责局部布局。禁止在每个页面重复定义按钮、字号、focus 色或自造颜色。

## 字体和排版
统一系统无衬线字体：Apple 系统字体 / Segoe UI / PingFang SC / Microsoft YaHei / sans-serif。无需外部字体请求，中英文与系统控件保持一致。代码才使用 SFMono/Consolas，延迟等普通数据不换字体。
rem 随现有用户字号设置同比缩放，保持阅读偏好；正文左对齐，不用全大写分组名或扩大字距。

| 用途 | 默认字号 | 行高 | 字重 | Token / 入口 |
| --- | --- | --- | --- | --- |
| 时间、状态、辅助说明 | 12px | 18px | 400 | --ui-text-meta |
| 按钮、字段标签、导航项 | 13px | 18-20px | 500 | --ui-text-control |
| 界面正文、Agent 名称 | 14px | 21px | 400 / 名称600 | --ui-text-body |
| Room 与原生聊天正文 | 15px | 原聊天阅读行距 | 400 | --ui-text-chat / --app-chat-font-size |
| 区域和弹窗标题 | 16px | 24px | 600 | ui-dialog-title |
| 独立页面标题 | 20px | 28px | 600 | ui-page-title |

主界面不使用 24/30px 巨大标题；不可因密度需求缩小聊天正文。窄屏名字省略、完整名称通过 title 可查看；状态与名字分别一行。
触屏可编辑字段至少16px，防止 iOS 聚焦缩放；这不改变周围标签字号。

## 颜色与主题

| 语义 | HAPI 浅色默认 | 暗色默认 | 来源 |
| --- | --- | --- | --- |
| 画布 | #ffffff | #1c1c1e | --app-bg |
| 主文字 | #111827 | #ffffff | --app-fg |
| 次要文字 | #6b7280 | #8e8e93 | --app-hint |
| 次级表面 | #f3f4f6 | #2c2c2e | --app-secondary-bg |
| 操作强调 | #111827 | #ffffff | --app-button / --app-button-text |
| 描边 | 原有低对比中性边线 | 原有低对比中性边线 | --app-border |

应用标志使用低饱和蓝灰#526b78，仅作为品牌色，不与Agent工作/在线状态颜色混用。
Telegram 自定义主题和 OLED 保留现有覆盖规则；新组件不得硬编码白底黑字。状态点使用 ui-success/ui-warning/ui-danger 对应既有语义色；颜色同时配文字，不把绿色“Connected”误写为正在工作。
提示/选择使用主题操作色；避免搜索蓝色、提醒青色、设置另一个强调色。危险操作使用语义红色，确认与权限不改。

## 尺寸与间距
- 4px 节奏：4、8、12、16、24；主界面侧栏 padding12、Agent 卡片 padding12、弹窗 padding20。
- 控件圆角8px；面板/弹窗12px；状态徽标可为圆角胶囊。只有弹出层有阴影，常驻 Agent 卡片不加阴影。
- 普通控件/图标按钮桌面36px；any-pointer:coarse 下至少44px（覆盖横屏、混合触屏）。图标16px，侧栏头像24px；触屏点击区仍至少44px。
- 顶栏桌面最小52px，保留安全区；左侧标志/标题与带色点 RTT，桌面 Room 名独立居中，右侧按钮不换行；手机隐藏应用标题，保留图标/RTT，RTT 仅在窄屏为10px。
- 左 Rooms 256px、右 Agents256px；内容使用全部可用宽度，无重复右内边距。手机使用独立可收缩侧栏及遮罩，只有当前列表/聊天区域滚动。
- 手机左右侧栏及消息侧栏关闭使用共享SidebarCloseButton，统一X图标/主题/圆角/44px触屏区域。
- 输入字段宽度100%、min-width0；长路径折行或截断，不撑开弹窗。聊天仍使用既有阅读宽度，代码块自行横向滚动。

## 组件规范

| 组件 | 入口 | 规则 |
| --- | --- | --- |
| 主操作 | ui-button ui-button-primary / Button default | 实心主题色，一块区域一个主操作 |
| 次操作 | ui-button / Button outline | 中性描边，用于取消、控制、返回 |
| 轻操作 | ui-button-ghost | 无边框，背景只在悬浮时出现 |
| 图标操作 | ui-icon-button | 方形点击区、aria-label、tooltip；无文字仍可识别 |
| 菜单操作 | ui-action-menu + ui-menu-item | 宽160px、左对齐，长项折行，禁用与危险操作保留 |
| 输入/选择 | ui-field + ChoiceSelect | 同高度/边框/圆角/focus；弹出选项用同主题表面，支持箭头/首尾/输入查找 |
| 弹窗 | ui-dialog + ui-dialog-title | 同表面/标题/间距；滚动与退出按钮可用 |
| 设置单选 | SettingsChoiceGroup | 统一控件外观，选中只用主题强调色 |

按钮名称使用短的动作词；设置说明仅在对应弹窗出现，不重复堆在 Agent 卡片。
卡片一行结构：头像 / 名称与短状态 / 聊天气泡入口 / 菜单；设置在弹层。常驻/任务两组固定显示，空组给短提示，每组标题同行Add直接创建该类型；大量任务分组可折叠，创建权限规则不变。
成员菜单保留 Rename/Archive/Remove；Room 菜单的 Delete 是永久删除确认，Archive 是可恢复归档；不重复显示 Active/Closed 分组标题。视觉整理不改变权限、请求去重、控制代次、投递或重放语义。
新建 Room 使用简单居中的表单，不使用与工作台无关的营销侧栏；提醒使用同样的弹窗标题和字段，不另造渐变页头。

## 监督与消息侧栏
- 消息进度仅作人类只读提示：气泡右下角12px次要文字，不使用独立状态卡/Update；初始Saved仅代表Room保存，不能暗示Agent确认。
- 顶部工作条只显示可信 native active/thinking 成员头像；不以 Connected、投递 accepted 或终端字符推断模型工作。
- Room条目使用1px既有主题边线；消息以既有画布混合少量低饱和蓝灰（Manager）、绿灰（worker）、紫灰（监督）区分，不用鲜艳实色，文字仍用主题前景。监督头像使用柔和方框内eye图标。
- 监督卡默认显示轮次、关联消息、排队/延后及 Room 记录摘要；技术协议折到 Details，投递给 Manager 的原文不变。Room ready 不等于原生运行。
- 右栏为 Agents / To reply / Unread。标签仅识别正文末尾 `[需处理]`/`[需要回复]`/`[需回复]`/`[仅通知]`，正文内嵌标签不隐藏。
- 待回复须同房、后续、其他发言者的结构化 Reply；每个明确收件人都应回复。投递/已读/自回复不能算回复，回复也不等于任务完成。
- 普通 incoming chat 已读由 Room owner 持久存储，700ms 可见阅读或列表 Clear；右侧橙条仅表示 owner mention，原清除仍仅清 owner mention。系统提醒/控制事件不进入 chat-unread。
- Task Agent 并发约束有实际后端作用，整体策略入口位于Manager设置；个体会话/压缩设置仍属于各Agent，不伪称已移除限制。

## 工程约束与验收
- CSS @layer components 定义共享外观，后面的 utility 仅用于布局。避免全局 button/select 类型选择器把原生聊天、Radix 或 Markdown 控件覆盖坏。
- 保留键盘 focus outline2px/offset2px、hover、disabled、loading、selected；reduced-motion 禁用过渡。功能不靠 hover 才能被发现。
- CSS 与文档是同一套规范；新例外须解释用途，不随手新增任意11/17px、圆角或主题颜色。
- 本地直接 Web tsc；Web 现有回归；Vite/PWA/HAPI 构建；不要运行会递归的 Bun typecheck。
- Chromium/WebKit：1440/1024桌面、390手机、844横屏触屏；浅/深/OLED、字号125%、长名称、多Agent；核无横向溢出、状态与按钮不遮挡、输入/弹窗/焦点/侧栏滚动。
- 私有复制 DB 与禁止 Agent 启动的 Hub 验证对话、搜索、提醒、设置；不输入/停止生产 Agent。必要时仅用只读 fixture 模拟成员状态。
- 部署以实际 current 精确pin、三库备份、dry/active与本机/公网资产核验；默认只重启Hub，CLI/Runner变更须额外验证Runner重启保留旧Agent进程。真实房主审美满意需单独反馈，技术检查不代替主观验收。

## 聊天工具与设置范围
- Room输入区仅对单个明确收件人显示配置；多收件人不批量修改Agent。原生聊天保留同款模型/权限/推理工具。
- 选择控件统一ChoiceSelect/ChoiceMultiSelect；分享、语音语言/提供商、展开的语音预设均使用同表面、字阶、选中/focus/禁用样式。
- Settings“Agent对话顶部”控制九个信息字段及是否显示标签；Room主页面工作头像不受这些元信息开关影响。未知字段隐藏，配置工具、连接与上下文提示仍独立保留。
- 手机默认两项元信息，Details可展开其余已开启字段；偏好只在同浏览器持久化。

## 共享聊天输入框
Room和Agent对话都使用ChatComposerSurface及同一编辑/工具/发送样式；灰色主题表面、20px圆角、编辑区padding12px/16px、工具区padding8px、无内部分隔线。输入字号max(16px,聊天字号)，工具/发送圆形32px、触屏44px。布局/工具排序/隐藏采用ComposerToolbarItems；窄屏工具横向滚动，发送固定可见。草稿、@和原生会话协议仍由各自聊天管理。

## 设置与已有会话选择
- Settings 保留现有 URL/分类，显示为与 Agent 聊天相同的覆盖弹窗；Room DOM、草稿和滚动保留。两处返回共用 RoomReturnButton，右侧中性描边、左箭头和短文案；不混用链接样式。
- 添加常驻/任务 Agent 共用 New / Existing conversation 入口；已有会话按标题/时间显示，原生 UUID 只供悬浮核对，不堆在主标签。目录/provider 切换清空旧选择，列表有界滚动/搜索/分页，已占用会话禁用。
- 登录与 Room 顶栏使用同一版本品牌图标；不重新绘制第二套标志。

- Settings/Agent聊天共用ui-workspace-dialog：四角12px并裁切子背景，手机外距8px、桌面16px。Settings容器/页面不叠加居中宽度上限；内容内距手机12px、桌面24px。

- Settings/原生聊天关闭入口为右上角ui-icon-button + CloseIcon，不显示返回文案；聊天关闭仍先精确Release。Room归档只用简短说明/取消/确定，不要求输入名称或展示多路预检。
