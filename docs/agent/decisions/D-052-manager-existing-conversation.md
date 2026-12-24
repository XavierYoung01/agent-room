# D-052 创建Room时从已有会话初始化Manager

日期：2026-10-15

## 决策
- 房主创建Room时可为Manager选择新建会话或已有Claude/Codex会话；先选provider与Manager root，再查询该目录的原生会话。
- 已有会话沿用D-043的标题/时间、搜索、分页、限高滚动、原进程已结束确认与重复采用保护；不填写session ID，不强停其他客户端。
- 只在Room初次创建时确定唯一Manager绑定，保原生会话ID与上下文；不覆盖已有标题/权限，不为既有Manager换绑或另建第二Manager。
- Room与Manager采用预约事务性建立，已占用会话不留下空Room；未知启动只检查原尝试，不自动重放或改成新会话。
- Manager自主创建其他Agent的权限不变；完整历史仅按provider实际可读取范围显示。

## 理由
补全D-043的房主入口，使Manager与其他Agent具备一致的会话来源选择，沿用D-018固定身份约束。

## 影响
T-104补创建弹窗、创建前原生目录查询及Manager采用准入；不恢复全局Sessions入口，不迁移现有Manager。
