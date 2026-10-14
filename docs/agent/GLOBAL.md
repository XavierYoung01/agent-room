# Agent Room 全局状态

## 目标
Room是唯一工作区与网站/PWA入口，提供多Agent协作、原生状态与直接聊天控制；完全独立于Web Terminal，不提供独立iOS/Android应用。

## 架构概要
- Room保存角色、定向消息、权限与文档入口；Manager cwd绑定Manager root，其他Agent独立选择Working directory。
- Hub保存固定原生/HAPI身份、代次、控制租约、投递、可逆归档与有证据的阅读记录；归档与停止、移除分离。
- 唯一本机Runner运行Codex App Server/Claude SDK，注入常驻system/developer协作规则；CLI队列/provider adapter是执行底座。
- Web/PWA：Rooms左栏、聊天中央、Agents/房主未读右栏；原生聊天按Room/member权限访问，系统通知与对话分开。
- Room/Agent共享输入框surface、统一语音/发送组件、偏好与视觉token，保留两类聊天各自的业务语义。
- MCP凭据绑定Room，短handle/房内编号与持久幂等；创建只登记/绑定，正文由唯一Room交接输入，引用需MCP取得原文。
- Agent定向通知持久排队，工作中在安全位置补入、空闲留到下一回合；不因通知独立唤醒、不依赖额外read。
- Manager维护全局文档与验收；工作通过项目目录中的文档及Room可见消息交接，系统只管成员和会话运行，不建立Task实体或强制任务目录。

## 全局约束
- 本会话按房主授权维护GLOBAL，整体重写、上限150行；决策不可变，结项移入completed，历史保留Git。
- 网站/PWA是唯一客户端；清理产品代码不删除provider transcript或其他项目历史。
- Agent原生/HAPI身份终身不变；恢复只轮换已证明退出的进程/凭据代次，不创建替代会话。
- 不为验证输入、停止/迁移生产Agent；unknown/未绑定不猜ID、不重放，不自动新建付费对话。
- accepted不是回复/完成/已读；阅读只表示正文被确认取得。在线、原生回合、额度、上下文与生命周期分别表达。
- 房主未读仅可见@owner/@房主消息，与Agent阅读分离；历史审计保留，不补造回执。
- Manager给人的报告明确to:owner；任务只一次定向交接，完整说明可引用，房主摘要不重复整份任务。
- Manager不扩大权限/预算、不创建常驻Agent；压缩只用可信用量与安全空闲边界。
- Agent自报完成不是验收；Manager验收后归档，不Stop/remove；房主可聊天/接管/恢复，恢复本身不Release。
- 新建Claude默认Bypass、Codex默认yolo；保留既有显式模式，真正问答由人回答。
- 关闭Agent聊天自动精确Release；草稿按固定会话身份保留，不隐式发送；Stop输出是独立操作。
- 语音转写只填草稿；空稿主按钮为语音，文字/图片可发送，录音/转写优先停止/等待，不自动提交。
- 永久删除限Room自管数据与可丢弃历史；provider数据可保留，生产删除须房主指定目标。
- provider/SDK升级跑受影响兼容门禁；直接本地tsc，禁止Bun子目录脚本回退递归。
- Projects仅保留agent-working-room当前源码与文档；历史留Git归档分支，构建/证据存Library受控目录。
- 发布保原Agent身份，回退不覆盖切后写入；schema15不可接旧schema14二进制或回灌备份。
- Runner由launchd监督，子进程显式使用current/hapi；显式路径无效即拒绝。Runner改码需独立重启/身份门禁。
- 旧运行wrapper不强制热更新或重启；其工具/常驻规则需正常同ID恢复或新Agent加载。
- origin默认push仅agent-room/github→main；先运行scripts/publish-snapshot.py扫描/过滤再push，不推本地开发历史/归档分支。

## 发布说明
这是过滤后的私有源码快照；生产身份、证据、原始任务日志与本地历史不上传。
架构决策和UI规范随源码保留；生产安装/迁移须另走部署门禁。
