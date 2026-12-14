# 实现细节

## 组成

```text
plugin/
  package.json      dsh.bundle.patch 指向 cordis.patch.yml；dsh.client 声明 Web 半
  cordis.patch.yml  Host 行与全部可调参数
  index.js          Host 半：队列持久化 + HTTP 接口 + 谷时派发
  client.js         Client 半：拦截提交 + 状态栏 + 右侧清单
  lib/window.js     纯函数：峰谷窗口、时区换算、时长文案
  locale/*.json     插槽文案命名空间 peak-valley-scheduler
```

## 一次峰时发送发生了什么

1. 输入框提交最终落到 `conversation.sendSession(session, text, attachmentIds, mode, signal?, accept?)`（`SubmitHub` 的真实提交点，本地乐观回显之前）。
2. `client.js` 在宿主服务类的原型上包了一层（`Object.getPrototypeOf(conversation)` 向上找到 `sendSession` 的 owner，装完记录原始 descriptor，卸载时原样还原）。
3. 满足「文本非空 + 无附件 + `mode !== 'steer'` + 开关打开 + 宿主回报峰时」时，POST `/peak-valley-scheduler/api {op:'enqueue'}`。
4. 入队成功后返回 `{kind:'success'}`：composer 按正常成功清空草稿与附件，**不会**调用 `beginSubmission`，因此不会出现幽灵请求。
5. 否则（谷时、开关关闭、宿主不可达）一律 `original.call(...)`，原路发送。

## 派发

- 宿主 `ctx.setInterval` 每 `pollSeconds` 秒触发一次 `pump()`；`apply()` 时也会立刻跑一次（重启后补发）。
- `pump()` 只在谷时窗口内工作，并发上限 `maxConcurrent`（每次 tick 一起发起至多这么多条），同一 `sessionId` 同时只派发一条。
- 派发走官方会话控制器：

  ```js
  await ctx.sessionController.prompt({
    requestId: crypto.randomUUID(),
    sessionId, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone,
  }, AbortSignal.timeout(dispatchTimeoutSeconds * 1000))
  ```

  该入口自带「冷会话先 resume」（`resolveAgent`），所以队列可以跨重启、跨会话打开状态派发。
- 成功 → `done`；失败 → `failed` 并记录原因（`session/not-found` 会翻译成中文）；超时 → `failed`。

## 队列文件

`$DSH_HOME/peak-valley/queue.json`

```json
{ "version": 1, "savedAt": 1733880000000, "items": [
  { "id": "uuid", "sessionId": "...", "sessionTitle": "可空", "text": "全文",
    "preview": "单行预览", "createdAt": 1733880000000, "status": "queued|dispatching|done|failed",
    "attempts": 1, "dispatchedAt": 0, "finishedAt": 0, "error": null } ] }
```

- 写入用「临时文件 + rename」的原子写；最多保留最近 300 条，超出的从头部丢弃。
- 进程在派发中途退出留下的 `dispatching`，下次加载时回退为 `queued`（至少投递一次，宁可重发也不丢）。
- `settings.json` 存你在界面里改过的谷时窗口、假期日历与开关状态（都优先于 patch 里的 config）。

## 工作日 / 节假日与假期日历

- 谷时窗口分两套：`windows.working`（工作日）与 `windows.holiday`（节假日），各自可以有多段（默认工作日 `12:01–13:50` + `18:01–翌日 08:50`，节假日全天 `00:00–23:59`）。
- 日期类型判定：假期日历 → 调休上班日 → 周末（周六/周日算节假日）→ 其余算工作日。两类窗口只要有一类为空，该类日期就不派发（表示当天不设谷时）。
- 假期日历默认 `mode: "auto"`：启动时抓一次，之后每 6 小时刷新一次；数据源默认 `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json`，失败时依次尝试 `raw.githubusercontent.com`、`fastly.jsdelivr.net`、`cdn.statically.io`、`ghproxy.net` 四个镜像；也兼容 timor.tech 格式与 `{holidays:[], workdays:[]}` 简单格式。抓取失败只记录 `lastError`，不影响手动配置。
- `mode: "manual"` 时完全使用你填写的放假日 / 调休上班日；两种模式都可以在面板里点「刷新」立即重抓。

## HTTP 接口

单一路由 `POST /peak-valley-scheduler/api`（JSON，`op` 字段区分），仅接受本机回环来源：

| op | 载荷 | 返回 |
| --- | --- | --- |
| `state`（GET 亦可） | — | 状态快照：窗口、开关、计数、条目 |
| `enqueue` | `text`、`sessionId`、`sessionTitle?` | 新条目 + 状态 |
| `remove` | `id` | 状态 |
| `dispatchNow` | `id` | 状态（立即派发，不看谷时窗口） |
| `setArmed` | `armed` | 状态 |
| `config` | `timeZone?`、`windows: {working:[{start,end}], holiday:[...]}`、`calendar: {mode, url, holidays[], workdays[]}` | 状态 |
| `clearFinished` | — | 状态 |
| `calendarRefresh` | — | 状态（立即重抓假期日历） |

## 界面挂点

- `conversation.composer.dock`（session 作用域，输入卡片下方）→ 状态栏 `PeakDock`：一个状态点 + 一行状态文字 + 一个「关闭调度 / 开启调度」按钮。
  - 状态文字只有两种：`目前峰时 · 下段谷时（x时xx分后）· 到点后自动发送` 与 `目前谷时 · 下段峰时（剩余 xx时xx分）`；关闭调度时显示「调度已关闭」，宿主未响应时显示降级文案。
  - 不再有单独的「清单」按钮和队列计数按钮：**点状态文字**即打开右侧等待清单。
- `shell.overlay`（根作用域，文档级浮层）→ 右侧清单 `DrawerHost`：抽屉打开时给根 grid 容器加同宽 `padding-right`，让对话列主动让位，清单从右侧补进来而不是盖住对话；关闭时还原。定位依次尝试 `[data-rightbar-col]`、`[data-rightbar-collapsed]`、`[data-sidebar-collapsed]`、`.frame`、`body`，找不到也不遮住对话。宽度 400px，Esc、标题栏右上角 `✕` 均可收起，关闭时整体不渲染。
  - 底部是三个可点击的分类标签：`等待中 / 已发送 / 失败`（各带条数），点击即切换下方列表；「失败」合并了派发失败与已取消。历史分类右侧保留「清空历史」。
  - 「已发送」按会话归并，组内与组间都按最新在前；组头显示会话标题、条数、「跳转到对话」与「展开 / 收起」，收起时只显示该会话最新一条。`uiWorkspace.openSession()` 只能切会话、不会切工作区：目标会话属于别的工作区时主界面不会变化，面板会给出提示。
  - 条目正文优先显示完整 `text`（`preview` 只是 200 字兜底）；派发中的条目也可以删除，宿主会标记为已取消。
- 样式全部用主题 token（`--dsw-alias-*`），浅色/深色自动跟随。

## 已知边界

- 只拦 `conversation.sendSession` 这一条通道；别的插件若直接调 `sessionController.prompt`（不复用 composer）不会进队列。
- 「已发送」的 `done` 表示会话控制器**已接受**这条提示词（已进入该会话的收件箱），不代表模型已经回复完成。
- 跳转依赖 `uiWorkspace.openSession()`：只切会话、不切工作区；队列里若有别的项目（工作区）的会话，跳转不会生效，面板会提示「已在该对话中」或保持原样。
- 附件跨时段暂存涉及宿主上传凭据生命周期，故一律放行。
- 峰时/谷时以宿主时钟为准；浏览器与宿主时区不一致时以宿主为准。
- 「节假日」按中国大陆法定节假日与调休安排；首次使用若抓不到日历，先按周末判定，可在面板切到手动模式填日期。
- 清单里的会话标题来自当前打开的会话快照，未打开过的会话回退到存储时记录的名字或会话 id 前 8 位。

## 性能与延迟观测（2026-12-10 调整）

- 状态缓存改为 15s 共享轮询（原 20s）：状态栏、清单、拦截器共用同一份快照，正常发送路径不需要额外 `state` 请求，入队只发一次 POST。
- 客户端把关键耗时写进 `trace.log`：`phase:"enqueued"`（含 `ms` 单次往返、`totalMs` 含取快照）与 `phase:"drawer"`（`op/ms`）；若仍觉得慢，先看这两个字段是毫秒级还是秒级。
- 宿主的 `state` 接口本机实测 ~10–60ms、`remove` ~10ms；如果 trace 也显示毫秒级，卡顿来自页面渲染/宿主主线程而不是队列本身。
- 清单操作不再等待宿主回读：写操作回包是 `{ ...附加字段, state: 最新快照 }`，客户端先把 `state` 摊平再合并进共享快照，入队/删除/立即发送后界面立即更新；失败才强制 `refresh()` 一次。

## 删除与派发竞态（2026-12-10 修复）

- `remove` 幂等：条目已不存在时也返回 `{ok:true, removed:null}`，重复点击不再报「队列里没有这条记录」。
- 派发中的条目可以删：标记 `cancelled`，派发落地时状态改为「已取消」，不会回显成「已发送」；`counts` 里单独计数。
- `dispatchNow` 不再等派发结束才响应（冷会话 resume 可能几十秒），只触发后台 `pump()` 并立即返回。
- 客户端 `callApi` 对网络层失败自动重试一次（400ms），仍失败才提示「宿主未响应」；操作失败后会强制回读宿主状态，提示 6 秒后自动消失。
- 宿主把每个失败操作以 `{"op":"op-error",...}` 写进 `trace.log`，删除操作也会记录。

## 安全加固（2026-12-14，对应 Gemini 审阅）

- **接口鉴权**：`originAllowed` 依次校验 `Host` 必须是回环且端口等于 `webServer.getOrigin()` 的端口、`Sec-Fetch-Site` 只能是 `same-origin` / `none`、`Origin` 必须与期望来源同源（无 Origin 的旧客户端才退回「回环主机名」判断）；POST 要求 `content-type: application/json`（返回 415），堵住 `no-cors` 的跨站写。
- **输入限制**：请求体超过 1 MB 先 `req.destroy()` 再报错；远程日历响应超过 512 KB 拒绝；`calendar.url` 只接受 http/https（`{year}` 先替换再 `new URL` 校验，防 SSRF / file 协议）。
- **持久化健壮性**：`settings.json` 为 `null` / 数组时按空处理；`queue.json` 逐条校验结构，非法行丢弃、字段截断、`dispatching` 落盘态回到 `queued`；`save()` 只在超出上限时丢弃**非活跃**的最旧历史，队列满时 `enqueue` 明确报错而不是静默丢消息；`writeAtomic` 使用随机临时名，失败清理临时文件。
- **派发正确性**：`inflightItems` 拦截「立即发送」对同一条在途记录的重入；同会话仍走 `activeSessions` 串行；`flushQueued` 尊重关闭开关；`refreshCalendar` 用 `finally` 释放重入锁（此前首次抓取后会永久失去日历刷新）。
- **窗口排序**：`rangesFor` 按开始时间排序，乱序配置下 `nextStart` 也能取到最近的下一段。
- **信息暴露**：带 `code` 的内部错误只回「服务器内部错误，请查看宿主日志」，细节留在 `trace.log`；`trace` 单条上限 2 KB 并在 128 条后轮转。
- **客户端**：`enqueue` 等非幂等操作不再自动重试；宿主不可达或提交已被取消时直接走原发送；插件停用/热重载时还原原型（含 `__peakValleyPatched` 标记），避免重复补丁或残留闭包。

