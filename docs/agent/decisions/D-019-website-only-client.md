# D-019：只提供 Agent Room 网页客户端

日期：2026-10-02

## 决策
- Agent Room 只提供网站及手机浏览器/PWA，不开发或保留独立 iOS/Android HAPI 应用。
- 退役两套原生应用及仅为其或独立 Sessions/Workspace 产品提供的 API；不为这些旧客户端增加 Room 迁移层。
- Room 对话保留原生 provider 身份、历史、输入、批准、停止、Runner 和适配器；Web API 按 Room/member 权限访问。
- CLI 与 Runner 建立和同步底层会话所需的内部接口继续存在，不作为独立用户工作区。

## 理由
房主只需要网站；保留独立应用会维持重复的 Session 管理产品面和不必要的兼容负担。

## 影响
T-012 不再被 iOS/Android API 兼容阻断。删除客户端代码前保留 Git 历史；已有 Room、provider 会话及数据库不因代码退役删除。
