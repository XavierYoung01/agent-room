# D-045 稳定的 macOS Runner 应用身份
日期：2026-10-14

## 决策
- Runner 使用固定 bundle identifier、安装路径及持久代码签名身份的原生 macOS 应用包；launchd 明确关联该应用。
- 本机专用签名不冒充 Apple Developer ID/公证；密钥及恢复材料留私有位置，绝不进入源码或发布包。
- 初次系统文件访问由房主授权；不得改 TCC 数据库、代点批准或将 Claude Bypass 当作系统授权。
- 升级验证旧 designated requirement 仍接受新应用；更换签名身份必须作为单独迁移，不能默默生成新身份。
- Runner 与 Agent 生命周期分离，切换 Runner 不停止、不重放、不替换既有原生/HAPI 会话。

## 理由
逐发布路径与 ad-hoc 摘要使 macOS 无法稳定识别 Runner 更新，导致外置盘访问等待系统授权。

## 影响
打包、安装及升级须核签名、来源与子进程归属；首次授权及跨版本实际磁盘访问未验证前不得宣称永久解决。
