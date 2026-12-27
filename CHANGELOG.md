# 更新日志

## 1.2.0 — 2026-12-27

适配 DeepSeek Harness **0.4.0-rc.1**，**不再支持 0.3.x**（仍在使用 0.3.x 请留在 v1.1.0，0.2.2 系列请用 v1.0.1）。

- `engines.dsh` 从 `^0.3.0-rc.3` 改为 `^0.4.0-rc.1`；`engines.node` 保持 `^24.22.3 || >=26.13.1`（0.4.0-rc.1 的要求未变）。
- 跟进 0.4.0 的 `cordis-std-timer` 迁移：定时器服务名从 `timer` 改为 `std:timer`，`ctx.timer` 已移除。
  - 宿主侧：`plugin/index.js` 的 `export const inject = ['webServer', 'sessionController', 'std:timer']`。
  - 客户端：`plugin/client.js` 的 `inject: ['slots', 'conversation', 'std:timer', 'uiWorkspace']`。
  - 代码里使用的 `ctx.setInterval(...)` 等混入 helper 名字未变，只是注入的键要改；这是 1.1.0 在 0.4.0-rc.1 上停用的原因。
- 按 0.4.0 升级指南（v0.3.0-rc.3、v0.3.0-rc.4、v0.4.0-alpha.1、v0.4.0-alpha.2、v0.4.0-alpha.3 各节）逐项核对，其余变更与本插件无关：
  - 宿主 `sessionController.prompt`、`webServer.register` 契约未变，HTTP 路由 `/peak-valley-scheduler/api` 无需改动。
  - 客户端 `conversation` 的 `sendSession(session, text, attachmentIds, mode, signal, accept)` 签名未变；`conversation.composer.dock`、`shell.overlay` 槽位仍在；`uiWorkspace.openSession` 仍在（`renameWorkspace` 移除不影响本插件）。
  - 未使用 `agentLoop.create`、`agentCarrier`、transcript 宽度变量等被改动的 API。

## 1.1.0 — 2026-12-17

适配 DeepSeek Harness **0.3.0-rc.3**，**不再支持 0.2.x**（仍在使用 0.2.2 系列请留在 v1.0.1）。

- `engines.dsh` 从 `^0.2.2-rc.1` 收紧为 `^0.3.0-rc.3`：旧的 `0.x` 范围按 SemVer 不接受 0.3.0，升级 DSH 后插件会被判定为不兼容而停在未激活状态，这是 1.0.x 在 0.3.0 上"消失"的原因。
- `engines.node` 跟随 0.3.0 的要求改为 `^24.22.3 || >=26.13.1`。
- 按 0.3.0 的升级指南逐项核对客户端接口并回归测试：
  - 宿主侧 `sessionController.prompt`、`webServer.register` 与 `timer` 契约未变，HTTP 路由 `/peak-valley-scheduler/api` 无需改动。
  - 客户端 `conversation` 服务与 `sendSession(session, text, attachmentIds, mode, signal, accept)` 签名未变，峰时入队拦截点照常工作。
  - `conversation.composer.dock`、`shell.overlay` 槽位仍在；React 19.3 下组件未使用任何已移除的 API（无 `defaultProps`/`findDOMNode`/无参 `useRef` 等）。
- 安装方式同步为新版的 bundle 解析规则：`dsh plugin add github:Yilin1in/dsh-peak-valley-scheduler#v1.1.0`（或在插件页按 `github:Yilin1in/dsh-peak-valley-scheduler` 安装）。
- 同步发布到 npm：`dsh-peak-valley-scheduler@1.1.0`（预构建产物，`dsh plugin add dsh-peak-valley-scheduler` 即可安装，无需构建授权）。

## 1.0.1

修正 Gemini 代码审阅报告中的安全问题与健壮性问题：

- HTTP 接口：仅接受同源 JSON 请求（Origin/Host/content-type 校验，拒绝 `text/plain` 等跨站 canary 写入），POST 请求体设置大小上限，错误信息不再回显内部细节。
- 队列持久化：写入改为临时文件 + 原子替换，损坏或非法条目的队列/设置文件会被安全丢弃并回退默认值；保存时只裁剪已结束的旧记录，不丢待发条目。
- 派发：同一会话串行、`dispatchNow` 不再与在途派发重入、超时与取消路径不再遗留"派发中"状态。
- 客户端：`enqueue` 等非幂等操作不再自动重试（避免重复入队），插件停用/热重载时恢复原始 `sendSession`，宿主不可达时直接走原发送链路。

## 1.0.0

- 首个公开版本：峰时入队、谷时自动派发、工作日/节假日两套时间表、自动抓取假期日历、等待清单抽屉与状态栏。
