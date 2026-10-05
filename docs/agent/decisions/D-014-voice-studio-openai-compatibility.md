# D-014：Voice Studio 新增 OpenAI 兼容转写入口
日期: 2026-10-01
取代: D-013 中“现有 OpenAI-compatible 选项不能直接接本机 Voice Studio”的接口现状判断；保留 D-013 的 Room 草稿、权限与配置决策。

## 背景
Voice Studio 在 D-013 调查之后加入 `POST /v1/audio/transcriptions`，模型名 `local-asr`，接受 WebM 等录音格式。2026-10-01 13:03 本机源码和公网无凭据路由探针确认路径存在（无文件返回 422）；带凭据转写仍未实测。

## 决定
- 保留已上线的 Room 听写与独立 `Custom Voice API` 适配器，它调用原生 `/api/v1/transcriptions`、把录音转 WAV 并只填草稿。
- 允许房主按服务文档把 Voice Studio 配成 HAPI 现有 OpenAI-compatible 提供方：Base URL `https://voice.yjwspace.win/v1`、模型 `local-asr`、ASR 范围的 API 凭据。两种路径不混淆、不假称真实鉴权转写已验。
- 提供方更新后继续按 D-008 运行协议兼容性回归；Room 草稿和显式发送语义不变。

## 理由与影响
新增兼容入口使先前的接口限制不再成立；记录时间上的变化，避免继续传播过时结论。T-007 的真实凭据转写验收仍待完成。
