# 进度时钟 progress-eta

每次动手前先报预计耗时；到点没做完就先汇报进度、再给一个新的时间，然后继续。
同时提供一个**界面上能看见**的倒计时浮层：后台自助计时，不依赖任何工具调用返回；
可以拖动位置，也可以调透明度、缩放、隐藏。

浮层上还有两个按钮：**「移动位置」**（点它才进入拖动模式，平时鼠标穿透不挡你点东西）和
**「📣 汇报」**（立刻让子智能体把当前进度写进主会话，并显示这次汇报到底成功还是失败）。
设置面板里可以选**自动汇报**间隔（1 / 3 / 5 / 10 / 30 分钟，或关闭）：开启后只要有任务在进行，
就每隔这么久由「进度播报员」子智能体写一条播报进主会话，**不会打断主智能体**。

## 它做了什么

**Host 半（`lib/index.js`，零外部依赖）**

- `systemPrompt.section` 注入静态协议：开工前用 `eta_plan` 报时、超时/到汇报点用 `eta_progress` 汇报、完成后 `done: true` 收尾。
- `systemPrompt.context` 每步注入「进度时钟」状态：当前时间、计划标题、预计分钟、截止时刻、还剩多久或已超时多久、下次汇报倒计时。超时后会明确要求先 `eta_progress`。
- 三个工具：`eta_plan`（title / eta_minutes / report_every_minutes / steps）、`eta_progress`（done_summary / remaining / new_eta_minutes / done / blocked）、`eta_status`（只读）。
- `eta_delegate`：把一件能独立完成的事交给子智能体后台做，子智能体会先 `eta_plan` 报时、到点自己 `eta_progress` 汇报、完成时 `done=true`；父会话不必等它，浮层上会多一条 `⤷ 标题` 的倒计时。provider 自动从宿主已注册的进程内后端里挑（`spawn` / `fork` 等，可用 `/__progress-eta/providers` 查看）。
- 回合结束自动停表：监听 `agent/status`，状态变 `idle` 时给进行中的计划打 `pausedAt`，浮层按暂停时刻冻结；重新开工（`running`）或调用 `eta_progress` 汇报时把暂停时长补回截止时间。
- 会话真结束就清计划：监听 `agent/disposed` 与 `workspace/session-archived`，agent 被释放或会话被归档时把它的计划直接删掉——否则浮层会永远挂着一条「已暂停」，分不清哪个会话还活着。暂停态另有 30 分钟 TTL 兜底（`PAUSED_TTL_MS`），过期自动过期清理。
- HTTP 路由：
  - `GET /__progress-eta/state` —— 前端每 3 秒拉的快照（含 `paused` / `paused_at`）
  - `GET/POST /__progress-eta/settings` —— 浮层设置读写（落盘，重启后仍在；含 `autoReportMinutes`）
  - `GET /__progress-eta/overlay.js` —— 浮层脚本本体（`lib/overlay.iife.js`，每次请求都从磁盘读）
  - `GET /__progress-eta/beat?v=<版本>` / `GET /__progress-eta/beats` —— 心跳：确认用户真实页面里跑的浮层版本
  - `POST /__progress-eta/report` —— 立刻派一个「进度播报员」子智能体，返回 `jobId`（立即返回，不等子智能体开跑）
  - `GET /__progress-eta/report-status?id=<jobId>` —— 查这次汇报的真实结果（`pending` / `ok` / `error` / `timeout`）
  - `GET /__progress-eta/subagents` —— 子智能体能力自检（运行时 provider + 工具是否开启 + 能否自动开启）
  - `POST /__progress-eta/subagents-enable` —— 按用户同意，自动打开主智能体的子智能体工具行
  - `GET /__progress-eta/inject` —— 诊断：注入行统计
  - `GET /__progress-eta/graph` —— 诊断：客户端半是否被 WebBootGraph 收录
  - `GET /__progress-eta/providers` —— 宿主注册了哪些子智能体 provider
  - `GET /__progress-eta/about` —— 元信息（名字、版本、描述）
- 通过 `webserver/index-inject` 推两行注入：`global __PROGRESS_ETA__`（含 state/settings/beat 地址与版本）与一段**稳定的引导器 script**。
  引导器只做一件事：`document.createElement('script')` 加载 `/__progress-eta/overlay.js?v=<版本>&t=<时间戳>`。
  这样注入行本身不再变，**改浮层只要刷新页面**；只有在新增/删除注入行时才需要重启宿主。
  桌面端的 index.html 是静态壳，`tapIndex` 不会被调用，**唯一生效通道就是这张行表**；所以 `webServer` 刻意不写进对象级 `inject`，否则 `apply()` 会被推迟，订阅晚于宿主启动时的一次性收集，浮层永远进不了表。

**Client 半（`client.js`，由 `tools/build-client.mjs` 从 `lib/overlay.iife.js` 生成）**

- 只做一件事：确认页面上没有 `window.__progressEtaOverlay` 时，插入 `<script src="/__progress-eta/overlay.js">`。
- 不注册 React 槽位，避免和历史版本叠出两块卡片；所有绘制都在 `overlay.iife.js` 里完成。

**浮层（`lib/overlay.iife.js`，原生 JS，无任何依赖）**

- 右下角半透明卡片；每 3 秒拉一次 `/__progress-eta/state`，`setInterval` 250ms 自走秒，命令没返回也在走。
- 每条计划显示：标题、`⏳ 还剩 mm:ss` / `⚠️ 已超时 mm:ss`（超时转红）、截止时刻、预计分钟、已汇报次数、下次汇报倒计时（到期转橙 ⏰ 该汇报了）、进度条。
- 时钟以宿主返回的 `now` 校准（`skewMs`），不会因为两边系统时间差几百毫秒就跳字。
- 回合结束（你主动打断/agent 空闲）后该行自动变灰：`⏸ 等待你 · 还剩 mm:ss`，秒数冻结不再走。
- 等待你拍板（`blocked`）时同样冻结计时，不再显示一个假的「还剩 23 小时」。
- 没有进行中的计划时显示「空闲 · 当前没有进行中的计划」（可在设置里关掉）。
- **平时鼠标穿透**：卡片默认 `pointer-events: none`，鼠标直接落到下面的聊天界面，不会挡住你点东西。
  卡片上只有三个小按钮可以点：`📣 汇报`、`移动位置`、`⚙`。
- **标题右边的 `📣 汇报`**：点一下立刻派一个「进度播报员」子智能体，把当前进度写进主会话。
  按钮会等真实结果再变字：`✓ 已汇报`（绿）/ `✗ 失败原因`（红，例如宿主限流、没有可用 provider），不会「点了就算成功」。
- **右上角的 `移动位置`**：点一下进入移动模式（文字变成 `完成`，卡片描边变蓝、底部出现「移动中：按住卡片拖到想要的位置，再点右上角「完成」」提示），
  这时卡片才 `pointer-events: auto`、可以拖动；**再点一次「完成」**退出、恢复鼠标穿透、并把位置存进设置。
- **点 `⚙` 打开设置面板**（面板自己的按钮才可点，卡片本体仍然穿透，不会一碰就误拖动）——面板里有：
  - 透明度滑杆 15%–100%
  - 缩放滑杆 60%–160%
  - **自动汇报**下拉：`无（关闭）` / `每 1 分钟` / `每 3 分钟` / `每 5 分钟` / `每 10 分钟` / `每 30 分钟`。
    开启后只要有任务在进行，宿主就每隔这么久派一个「进度播报员」子智能体写一条播报进主会话——
    **它在后台跑，不打断主智能体干活**。计时从开启那一刻算，不会立刻播报一次。
  - **子智能体自检**：显示 `✓ 已开启` / `○ 工具未开` / `✗ 运行时不可用`。
    自动汇报和 `eta_delegate` 只需要「运行时」（DSH 里默认就有）；如果你还想让**主智能体自己**能开子智能体，
    点下面的「帮我打开子智能体工具」，插件会调用宿主 `pluginManager` 把那几行 `tool-subagent*` 打开（刷新或新会话生效）。
  - 重置位置（回到右下角）
  - 收起 5 分钟（只影响当前页面，放在 `sessionStorage` 里，刷新页面就恢复，5 分钟后也会自动回来）
  - 复选框「没有进行中的计划时也显示」
- 边界：位置用 `window.visualViewport`（不可用时退回 `innerWidth/innerHeight`）计算，缩放、窗口尺寸变化、多显示器下都夹在窗口内，不会出现「拖动条跑到屏幕外再也点不到」。
- 设置保存在 `.progress-eta-settings.json`：优先 `DSH_HOME`、其次 `DSH_PROFILE_DIR`、再次 `~/.dsh/`，都不可写时落在包目录。

## 安装

**方式一：插件市场**（推荐）——在 DSH 的「插件市场」里搜 `progress-eta`，点安装，重开页面即可。

**方式二：从本目录安装**

```powershell
# 在会话里让 agent 调用：
plugin_manager install_bundle target=<这个目录的绝对路径>
```

装完 `plugin_manager list_bundles` 里应出现 `@local/progress-eta`，`list_plugins` 里出现 `include:progress-eta` + `fiberPhase: active`。

### 装完第一次用：子智能体自检

自动汇报和 `eta_delegate` 需要一个在跑的「子智能体运行时」。DSH 里默认就有
（`include:subagent-spawn-in-process`、`include:subagent-fork-in-process` 两行），所以通常不用管。

如果你还想让**主智能体自己**能开子智能体（`subagent` / `subagent_fork` 工具），需要额外三行
`include:tool-subagent*`。插件会自动检测：

- 面板里显示 `✓ 已开启` → 什么都不用做；
- 显示 `○ 工具未开` → 面板里会出现「帮我打开子智能体工具」按钮，点一下即可
  （插件调用宿主 `pluginManager` 把三行打开，刷新页面或新开会话后生效）；
- 显示 `✗ 运行时不可用` → 说明宿主里连 `subagent-spawn-in-process` 都没有，自动汇报发不出来，
  需要先在 `plugin_manager list_bundles` 里把 `@deepseek-ai/dsh-base` 重新启用。

## 使用

```
eta_plan(title="给登录页加验证码", eta_minutes=12, report_every_minutes=5)
...
eta_progress(done_summary="...", remaining="...", new_eta_minutes=8)
...
eta_progress(done=true, done_summary="...")
```

- `report_every_minutes`：用户说「每隔 N 分钟告诉我一次」时就填 N；0 表示只在超时时提醒。
- 时间口径以系统注入的「当前时间」为准。

### 交给子智能体

手上有一件能独立完成的事、而自己还要忙别的，就把它交出去：

```
eta_delegate(task="把 docs/ 下所有链接检查一遍，坏的列成表格", title="链接体检", eta_minutes=8, report_every_minutes=3)
```

`eta_delegate` 会开一个子会话，把任务正文和一段「开工先 `eta_plan`、到点/到间隔调 `eta_progress`、完成设 `done=true`」的协议一起交给它。
子智能体会自己报时、自己汇报进度；你**不要停下来等它**，继续做手上的事，它完成时宿主会把结果通知你。
浮层上会多出一条 `⤷ 标题` 的倒计时。

- `task` 必须自包含（子智能体看不到本会话的上下文）。
- `cwd` 可选，默认继承当前工作目录。
- `provider` 一般不用填：插件会自动挑宿主注册的进程内子智能体后端；
  想看宿主到底注册了哪些，访问 `/__progress-eta/providers`。


## 改动后如何生效

1. `node --check lib/index.js && node --check lib/overlay.iife.js && node --check client.js`
2. `plugin_manager set_bundle target=@local/progress-eta enabled=false` → `enabled=true`
3. 刷新页面即可（浮层脚本每次请求都从磁盘读 `lib/overlay.iife.js`）。
   只有在**新增/删除注入行**时才需要重启宿主——行表是宿主启动时一次性收集的。

## 调试

把 `<端口>` 换成当前 DSH Web GUI 的端口（启动宿主时打印的地址，或看会话里的 GUI URL）：

```bash
curl http://127.0.0.1:<端口>/__progress-eta/state      # 快照
curl http://127.0.0.1:<端口>/__progress-eta/settings   # 当前设置
curl http://127.0.0.1:<端口>/__progress-eta/graph      # 客户端半是否被 WebBootGraph 收录
curl http://127.0.0.1:<端口>/__progress-eta/beats      # 页面里实际在跑的浮层版本
curl http://127.0.0.1:<端口>/__progress-eta/providers  # 宿主注册了哪些子智能体后端
```

桌面端页面需要 cookie 鉴权：直接开 `http://127.0.0.1:<端口>/` 会显示 `dsh web authentication required`，
要用宿主打印的带 `?token=` 的地址。上面这些 `/__progress-eta/*` 接口不受该鉴权限制，可以直接 curl，
所以它们既能用来做健康检查，也能在浮层出问题时用来定位。

## 目录结构

```
progress-eta-bundle/
├── package.json           # DSH bundle 清单（dsh.bundle.patch / dsh.client）
├── cordis.patch.yml       # 插入 progress-eta 这一行
├── lib/
│   ├── index.js           # Host 半：提示词协议、三个工具、HTTP 路由、注入
│   └── overlay.iife.js    # 浮层本体（原生 JS，无依赖）
├── client.js              # Client 半：只负责把浮层脚本塞进页面
├── tools/build-client.mjs # 把 overlay.iife.js 内联进 client.js
├── locale/{zh,en}.json    # 插件在「已安装插件」里的标题与描述
├── icon.svg               # 插件图标
└── README.md
```

## 许可

MIT，见 [LICENSE](./LICENSE)。
