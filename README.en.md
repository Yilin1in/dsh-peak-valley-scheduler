# Peak-Valley Scheduler · 峰谷调度

[简体中文](README.md) | **English**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![version](https://img.shields.io/badge/version-1.1.0-green)](package.json)
[![npm](https://img.shields.io/npm/v/dsh-peak-valley-scheduler?color=cb3837)](https://www.npmjs.com/package/dsh-peak-valley-scheduler)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%5E0.3.0--rc.3-2563eb)](package.json)
[![platform](https://img.shields.io/badge/platform-Desktop%2FWeb%20GUI-informational)](package.json)
[![Awesome DSH Plugin](https://img.shields.io/badge/awesome-DSH%20Plugin-2563eb)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)

Schedules DeepSeek Harness prompts by **peak and off-peak time windows**:

during peak hours, sending a prompt only stages it in a queue; when an off-peak window opens, the host dispatches queued prompts one by one to their original conversations. It is meant for leaving batch jobs to run in the night or midday valleys without watching the screen.

## What it solves

- **Sending at peak does not call the model immediately**: the prompt goes into the waiting list, the input box clears as usual, and the host sends it once the valley window opens.
- **Automatic dispatch at valley time**: queued prompts are delivered to their conversations in enqueue order; a closed conversation is restored automatically before delivery.
- **Two schedules, working days and holidays**: each accepts multiple windows and windows that cross midnight (e.g. `23:00–07:00`). The holiday calendar is fetched automatically, so make-up working days (调休) are recognised correctly.
- **Urgent tasks can be sent at once**: click **立即发送** (Send now) on a queued item and the message goes straight to the model.
- **Turn the scheduler off with one click**: peak-hour sends then go straight to the model and **everything already queued is dispatched immediately**; turn it back on to resume staging.

## Quick start

Requirements: DeepSeek Harness `^0.3.0-rc.3`, Node.js `^24.22.3 || >=26.13.1` (the runtime bundled with DSH Desktop is enough).

> Upgrading from 1.0.x: version 1.1.0 only supports DSH 0.3.0-rc.3 and later. If your DSH is still on the 0.2.2 line, keep using [v1.0.1](https://github.com/Yilin1in/dsh-peak-valley-scheduler/tree/v1.0.1). To upgrade, reinstall this plugin from the Plugins page (or run `dsh plugin --profile desktop add dsh-peak-valley-scheduler`). Saved queues and settings are preserved.

**① Install**: open the **Plugins** page in the sidebar → Add plugin → enter the npm package name:

```text
dsh-peak-valley-scheduler
```

You can also install it from the command line (`desktop` is the profile name):

```powershell
dsh plugin --profile desktop add dsh-peak-valley-scheduler
```

> The plugin is published on [npm](https://www.npmjs.com/package/dsh-peak-valley-scheduler) with prebuilt output, so no build permission is needed. To install from the GitHub source instead, use `github:Yilin1in/dsh-peak-valley-scheduler` (the first install asks you to allow that package's build scripts).

**② Enable**: enable the `peak-valley-scheduler` plugin in the plugin list.

**③ Restart**: **fully quit** DeepSeek Harness and start it again, then refresh the page.

**④ Verify**: a status bar appears below the composer:

```text
目前峰时 · 下段谷时（2 小时 20 分后）· 到点后自动发送   [关闭调度]
```

> Manual installation (offline / development) is also possible: copy the whole repository folder to `C:\Users\<you>\.dsh\profiles\desktop\node_modules\dsh-peak-valley-scheduler\`, append the insert block from [cordis.patch.yml](cordis.patch.yml) to the end of the profile's `cordis.patch.yml`, then restart.

## Usage

| Where | What it does |
| --- | --- |
| Status bar below the composer | One-line state: `目前峰时 · 下段谷时（x小时xx分后）· 到点后自动发送` (peak now, next valley in x h xx min, will send automatically) / `目前谷时 · 下段峰时（剩余xx时xx分）` (valley now, next peak in xx h xx min) |
| Click the status bar | Opens the waiting list on the right: **立即发送** (Send now), **删除** (Delete), **清空历史** (Clear history); close with `✕` or Esc |
| **关闭 / 开启调度** in the list header | Turning it off makes peak-hour sends go straight to the model and flushes everything queued right away; turning it on resumes staging |
| **设置谷时** (Set valley windows) in the list header | Working-day and holiday groups; add or remove windows (start ≠ end, midnight crossing allowed), adjust with the mouse wheel or by typing, saved changes apply immediately |
| **假期日历** (Holiday calendar) | Fetches holidays and make-up working days (`YYYY-MM-DD`) automatically, applies after saving, and can also be edited by hand |
| Tabs at the bottom of the list | **等待中 / 已发送 / 失败** (Waiting / Sent / Failed). *Sent* is grouped by conversation, newest first: the group header **跳转到对话** jumps to that conversation, **展开 / 收起** expands or collapses its messages |
| Long messages | Only part of the text is shown; click the `···` pill at the end of the message for the full text, **收起** folds it back |

When a valley window is reached the host checks every 20 seconds: if there are queued items it dispatches them one by one in enqueue order, always serially per conversation, so messages never pile up in one session.

## Manual configuration

Every parameter can be overridden in the plugin row's `config`; settings saved from the panel are written to `settings.json` and take precedence over these defaults.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `timeZone` | `Asia/Shanghai` | The IANA time zone in which the valley windows are interpreted |
| `windows.working` | `['12:01-13:50', '18:01-08:50']` | Off-peak windows on working days (multiple allowed, midnight crossing like `18:01-08:50`) |
| `windows.holiday` | `['00:00-23:59']` | Off-peak windows on holidays |
| `calendar.mode` | `auto` | `auto` fetches the holiday calendar; `manual` uses only the dates you typed |
| `calendar.url` | jsDelivr mirror of holiday-cn | Data source; `{year}` is replaced by the current year; 4 mirrors are tried on failure |
| `pollSeconds` | `20` | Dispatch polling interval (seconds) |
| `maxConcurrent` | `1` | Number of conversations dispatched concurrently; one conversation is always serial |
| `dispatchTimeoutSeconds` | `1800` | Maximum seconds to wait for a conversation to return to idle after dispatch before the item is marked failed |

The legacy `valleyStart` / `valleyEnd` options are still honoured: they are migrated into the same single window for both working days and holidays.

## Data and logs

- Data directory: `$DSH_HOME/peak-valley/` (on Windows `C:\Users\<you>\.dsh\peak-valley\`)
  - `queue.json`: waiting queue and history (written atomically)
  - `settings.json`: your windows, calendar and on/off state
  - `trace.log`: one line per send (`send` / `fresh` / `enqueued` / `failed` / `calendar`), for troubleshooting
- Deleting that directory clears the queue and settings; it does not uninstall the plugin.
- The directory name stays `peak-valley` on purpose: upgrading or renaming the plugin never loses the queue.

## Notes

- **Messages with images or attachments, and messages in "interrupt / steer" mode, are never queued**: they are always sent immediately (attachment receipts are one-shot credentials and cannot be staged reliably across hours).
- Only non-empty text is considered; blank messages are rejected by the original logic.
- Only takes effect in **Desktop / Web GUI** conversations (the CLI is unaffected). Peak and valley are determined by the clock of the **host machine running DSH** and by `timeZone`, not by the browser's time zone.
- If the host does not respond (plugin not loaded, endpoint unreachable), sending falls back to the original path and never swallows your prompt.
- Dispatch failures (deleted conversation and the like) are shown in red with the reason in the list; retry with **立即发送** or delete the item. Clicking **立即发送** during peak hours bypasses the schedule and sends at once.

## Security

- The plugin exposes a single local HTTP endpoint: `Origin` / `Host` / port are validated to be loopback, and non-same-origin cross-site requests (`Sec-Fetch-Site`) are rejected. POST accepts only `application/json`, which blocks browser `no-cors` cross-site writes.
- Request bodies are capped at 1 MB and remote calendar responses at 512 KB; anything larger is rejected.
- Prompts are stored in **plain text** in `$DSH_HOME/peak-valley/queue.json` (the same trust level as the host's local session data). Do not share that file or directory; delete the directory to wipe it.
- Errors from the endpoint return only a generic message; full stacks go to `trace.log` only, so local paths never leak back to the page.

## Troubleshooting

- **No status bar**: check that `peak-valley-scheduler` is enabled on the Plugins page and that the profile's `cordis.patch.yml` has the insert block, then restart.
- **It shows "宿主未响应" (host not responding)**: look at the fiber diagnostics on the Plugins page. If it says `cannot get property "webServer" without inject`, the host half is missing `export const inject = ['webServer','sessionController','timer']`.
- **Changed `client.js` but nothing happens**: the client bundle is built at startup. **Refreshing the page does not rebuild it; the app must be restarted.**
- **The calendar cannot be fetched**: switch **假期日历** to manual and fill in this year's holidays and make-up working days; a failed fetch never blocks queueing or dispatch.

For a deeper implementation description see [docs/DETAIL.md](docs/DETAIL.md) (Chinese).

## Contributing

- Fork → make your changes → open a PR. Plain JavaScript, no build step.
- Before committing, run the syntax check and the tests: `node --check client.js`, `node --check index.js`.
- Do not rename the `$DSH_HOME/peak-valley/` directory (existing users' queues depend on it).

## License

[MIT](LICENSE)
