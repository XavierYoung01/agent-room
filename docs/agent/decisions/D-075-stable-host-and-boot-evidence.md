# D-075 本机登记与稳定启动证明
日期：2026-11-11

## 决策
- 原生历史接收是已经发生的事实，不要求当前仍处于同一次系统启动。Hub只读核对本机Runner登记的machineId、Hub令牌hash、loopback API地址与端口，并继续核对home、provider存储、workspace、Room/namespace/HAPI/native、原凭据有效期、正文和提交时间；登记缺失、冲突或不匹配时保持未知。
- 读取本机历史不依赖hostname猜测，也不放宽启动时间差来证明身份。登记文件只读，令牌不输出，不修改正在运行的Runner或Agent。
- macOS新原生启动身份使用kern.bootsessionuuid；Linux继续使用kernel boot_id。读取失败不回退到时间、uptime或随机进程标识。
- 自动重启恢复只接受相同OS格式的稳定启动UUID发生变化。旧darwin秒/微秒时间值、格式混用或未知不能证明重启，不隐式恢复Agent；手动精确恢复及历史接收核对分别保留。
- 本决策补充D-073的本机历史来源校验；启动身份用于重启证明，本机登记用于本机原生历史归属，两者不混用。

## 理由
生产新输入3298已于09:14:15.167Z进入上下文，但v157因macOS校时使kern.boottime漂移52.228毫秒而错误拒绝回执。时间值不是稳定启动标识；[Apple XNU时钟实现](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/clock.c#L674)也明确在校时路径调整boottime。

## 影响
T-181以v158修复旧运行会话的自动回执兼容，并阻止旧时间格式冒充重启证明。保留v157的Web资源和全部界面修复；当前Runner/Agent无需重启。回退继续保留新的恢复判定门禁及切换后的数据，不能重新部署已知会误判时间值的旧恢复逻辑。
