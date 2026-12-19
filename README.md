# 峰谷调度 · Peak-Valley Scheduler

**简体中文** | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![version](https://img.shields.io/badge/version-1.1.0-green)](package.json)
[![npm](https://img.shields.io/npm/v/dsh-peak-valley-scheduler?color=cb3837)](https://www.npmjs.com/package/dsh-peak-valley-scheduler)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%5E0.3.0--rc.3-2563eb)](package.json)
[![platform](https://img.shields.io/badge/platform-桌面/Web%20GUI-informational)](package.json)
[![Awesome DSH Plugin](https://img.shields.io/badge/awesome-DSH%20Plugin-2563eb)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)

把 DeepSeek Harness 的提示词按 **「峰谷时段」** 调度：

峰时发送只入队暂存，谷时自动逐条派发到对应会话。 适合把批量任务留到夜间/午间低谷时段跑，不用守在屏幕前等。

## 它解决什么问题

- **峰时发送不立刻调用模型**：提示词进「等待清单」，输入框照常清空，到谷时再由宿主自动发出。
- **谷时自动派发**：按入队顺序逐条送到各自会话；会话此刻关着也没关系，派发时会自动恢复。
- **工作日 / 节假日两套时间表**：每套支持多段、支持跨零点（如 `23:00–07:00`）；假期日历自动抓取，调休上班日也能准确判断。
- **紧急任务可立即发送**：若队列中的任务紧急，可点击**立即发送**，消息立刻直达模型。
- **不想排队时一键关闭**：峰时发消息立刻直达模型，并且**已排队的内容立即送出**；重新开启后恢复暂存。

## 快速开始

要求：DeepSeek Harness `^0.3.0-rc.3`，Node.js `^24.22.3 || >=26.13.1`（Desktop 自带运行时即可）。

> 从 1.0.x 升级：1.1.0 起只支持 DSH 0.3.0-rc.3 及以上。如果你的 DSH 仍是 0.2.2 系列，请继续使用 [v1.0.1](https://github.com/Yilin1in/dsh-peak-valley-scheduler/tree/v1.0.1)。在插件页重新安装本插件（或命令行 `dsh plugin --profile desktop add dsh-peak-valley-scheduler`）即可，已保存的队列和设置不受影响。

**① 安装**：侧边栏打开 **插件** 页 → 添加插件 → 输入 npm 包名：

```text
dsh-peak-valley-scheduler
```

也可以在命令行安装（`desktop` 换成你的 profile 名）：

```powershell
dsh plugin --profile desktop add dsh-peak-valley-scheduler
```

> 插件已发布到 [npm](https://www.npmjs.com/package/dsh-peak-valley-scheduler)，装的是预构建产物，不需要任何构建授权。想从 GitHub 源码安装，把包名换成 `github:Yilin1in/dsh-peak-valley-scheduler` 即可（首次安装会要求你授权该包的构建脚本）。

**② 启用**：在插件列表里启用 `peak-valley-scheduler` 插件。

**③ 重启**：**完全退出** DeepSeek Harness 再打开，刷新页面。

**④ 验证**：输入框下方出现状态栏即成功：

```text
目前峰时 · 下段谷时（2 小时 20 分后）· 到点后自动发送   [关闭调度]
```

> 也可以手动安装（离线 / 开发调试）：把本仓库整个目录拷到 `C:\Users\<你>\.dsh\profiles\desktop\node_modules\dsh-peak-valley-scheduler\`，在 profile 的 `cordis.patch.yml` 末尾追加 [cordis.patch.yml](cordis.patch.yml) 里的插入块，再重启。

## 使用

| 位置 | 做什么 |
| --- | --- |
| 输入框下方状态栏 | 一句话状态：`目前峰时 · 下段谷时（x小时xx分后）· 到点后自动发送` / `目前谷时 · 下段峰时（剩余xx时xx分）` |
| 点击状态栏 | 打开右侧等待清单，可「立即发送」「删除」「清空历史」；右上角 `✕` 或 Esc 收起 |
| 清单右侧「关闭 / 开启调度」 | 暂停后峰时发送直达模型，已排队内容立刻发出；重新开启恢复暂存 |
| 清单右侧「设置谷时」 | 工作日 / 节假日两组，可加删时段（开始≠结束，支持跨零点），滚轮微调或直接输入，保存立即生效 |
| 清单「假期日历」 | 自动抓取放假日 / 调休上班日（`YYYY-MM-DD`），保存后生效，也可手动设置 |
| 清单底部标签 | 「等待中 / 已发送 / 失败」；「已发送」按会话分组、最新在上，组头「跳转到对话」切到该会话，「展开 / 收起」折叠消息 |
| 长消息 | 只显示部分，点击消息末尾的「···」胶囊看全文，「收起」折回 |


谷时到达后，宿主每 20 秒检查一次：有排队项就按入队顺序逐条派发，同一会话永远串行，不会叠消息。

## 手动配置

所有参数都可在插件行 `config` 里覆盖；面板里保存的设置写进 `settings.json`，优先级高于这里的默认值。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `timeZone` | `Asia/Shanghai` | 谷时窗口按这个 IANA 时区解释 |
| `windows.working` | `['12:01-13:50', '18:01-08:50']` | 工作日的谷时段（可多段，跨零点如 `18:01-08:50`） |
| `windows.holiday` | `['00:00-23:59']` | 节假日的谷时段 |
| `calendar.mode` | `auto` | `auto` 自动抓取假期日历；`manual` 只用手填数据 |
| `calendar.url` | jsDelivr 的 holiday-cn | 数据源，`{year}` 替换为当年年份；失败时自动尝试 4 个镜像 |
| `pollSeconds` | `20` | 派发轮询间隔（秒） |
| `maxConcurrent` | `1` | 允许并发派发的会话数；同一会话永远串行 |
| `dispatchTimeoutSeconds` | `1800` | 单条派发后等待会话空闲的最长秒数，超时标为失败 |

旧配置 `valleyStart` / `valleyEnd` 仍兼容：会迁移成工作日、节假日同一段谷时。

## 数据与日志

- 数据目录：`$DSH_HOME/peak-valley/`（Windows 上是 `C:\Users\<你>\.dsh\peak-valley\`）
  - `queue.json`：等待队列与历史（原子写入）
  - `settings.json`：你的窗口、日历、开关
  - `trace.log`：每次发送写一行（`send` / `fresh` / `enqueued` / `failed` / `calendar`），排查用
- 删掉这个目录 = 清空队列与设置，不会卸载插件。
- 目录名沿用 `peak-valley`：升级 / 改名插件都不会丢队列。

## 注意

- **带图片或附件、以及「打断 / steer」模式的消息不排队**，始终立即发送（附件是一次性凭据，跨小时暂存不可靠）。
- 只处理非空文本；空白消息由原逻辑拦截。
- 只在 **桌面/Web GUI** 的会话里生效（CLI 不受影响）；峰谷按**运行 DSH 的宿主机器**的时钟与 `timeZone` 判定，与浏览器时区无关。
- 宿主未响应（插件没加载、接口不通）时发送走原路，绝不吞掉你的提示词。
- 派发失败（会话被删等）在清单里标红显示原因，可「立即发送」重试或删除；峰时点「立即发送」会跳过调度直接送出。

## 安全

- 插件只在本机暴露一条 HTTP 接口：校验 `Origin` / `Host` / 端口必须是回环地址，并拒绝非 same-origin 的跨站请求（`Sec-Fetch-Site`）；POST 只接受 `application/json`，挡住浏览器 `no-cors` 的跨站写入。
- 请求体上限 1 MB，远程日历响应上限 512 KB，超出直接拒绝。
- 提示词按**明文**保存在 `$DSH_HOME/peak-valley/queue.json`（与宿主本地会话数据同级）；不要把该文件或目录分享给别人，删除该目录即可清空。
- 接口出错只返回通用提示，完整堆栈只写进 `trace.log`，不会把本机路径回传给页面。

## 排错

- **状态栏不出现**：确认插件页里 `peak-valley-scheduler` 已启用、profile `cordis.patch.yml` 有对应插入块，然后重启。
- **显示「宿主未响应」**：看插件页 fiber 诊断。若是 `cannot get property "webServer" without inject`，说明 Host 半缺少 `export const inject = ['webServer','sessionController','timer']`。
- **改了 `client.js` 没生效**：客户端产物在启动时构建，**刷新页面不会重建，必须重启应用**。
- **日历抓不到**：把「假期日历」切到「手动」，填入今年的放假日与调休上班日即可；抓取失败不会阻塞排队与派发。

更细的实现说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 贡献

- Fork → 改完提 PR；纯 JavaScript，无构建步骤。
- 提交前跑一下语法检查与测试：`node --check client.js`、`node --check index.js`。
- 不要改 `$DSH_HOME/peak-valley/` 这个目录名（会影响已有用户的队列）。

## 许可证

[MIT](LICENSE)
