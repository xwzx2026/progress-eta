/**
 * @local/progress-eta
 *
 * 让 agent 在每次动手前先报「预计要多久」，到点没做完就先汇报进度、再给一个
 * 新的预计时间，然后继续；也支持用户指定「每隔多久汇报一次」。
 *
 * 设计要点（零依赖，纯 ESM，只用宿主通过 ctx 暴露的能力）：
 *  1. systemPrompt.section —— 静态写清整套协议（什么时候报、怎么报、怎么续）。
 *  2. systemPrompt.context —— 每次模型请求前重新求值，动态渲染「当前时间 + 计划
 *     截止时间 + 是否已超时 + 下一次汇报是否到期」。这就是「每次思考前」的钩子。
 *  3. tools —— eta_plan / eta_progress / eta_status，把计划与汇报落到对话里，
 *     既能被模型自己读到，也能被用户看到。
 *
 * 状态保存在宿主进程内存里，按 agent 会话 id 分桶；重启后自然清空。
 */

import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'progress-eta'

// 只等待两个真正影响提示词/工具注册的服务。
// webServer **刻意不写在这里**：桌面端的注入行表是宿主启动时一次性收集的，
// 对象级 inject 会把整个 apply() 推迟到服务就绪之后，订阅一旦晚于那次收集，
// 浮层就永远进不了表（dsh-whale-widget issue #154 踩过的坑）。路由注册单独用
// 局部 ctx.inject(['webServer'], ...) 等待。
export const inject = ['systemPrompt', 'tools']

/** 默认汇报间隔（分钟）。0 = 只在超时的时候提醒。 */
const DEFAULT_REPORT_EVERY_MINUTES = 0

const PLUGIN_VERSION = '2.6.0'
const STATE_PATH = '/__progress-eta/state'
const OVERLAY_PATH = '/__progress-eta/overlay.js'
// 路由清单指纹：变化时旧注册会被注销并重新注册（否则升级后新路由永远 404）。
const ROUTE_SIGNATURE = 'state,inject,overlay,graph,about,settings,beat,providers,report,report-status,subagents,v26'

/**
 * 页面浮层脚本。
 *
 * 为什么要这么写：桌面端（Electron）的 index.html 是打包好的静态壳，宿主的
 * `webServer.tapIndex(html => ...)` 在那种部署里**根本不会被调用**；唯一生效的
 * 注入通道是插件往 `webserver/index-inject` 行表里 push 的 `script` 行，
 * 由页面侧解释器用 createElement + textContent + append 执行（不会 await，
 * 也就不会因为加载失败把整个应用拖垮）。
 *
 * 脚本本身刻意不依赖 React / __ModuleLoader__ / 任何宿主模块：它只做两件事——
 * 每 3 秒同源拉取 STATE_PATH，用 requestAnimationFrame 每秒重绘一个右下角浮层。
 * 所以哪怕宿主前端升级、客户端半机制变化，这个浮层依然在。
 */
/**
 * 页面浮层脚本：运行时从同目录的 overlay.iife.js 读取。
 * 之前直接内联成模板字符串，反引号与 ${} 转义反复出问题，独立文件更稳。
 */
let OVERLAY_CACHE = null
function overlayJs() {
  // 开发期改了 overlay.iife.js 要立刻生效：按 mtime 做缓存键，
  // 否则宿主进程内的模块缓存会让 /overlay.js 一直返回旧脚本。
  try {
    const url = new URL('./overlay.iife.js', import.meta.url)
    const stamp = String(statSync(url).mtimeMs)
    if (OVERLAY_CACHE && OVERLAY_CACHE.stamp === stamp) return OVERLAY_CACHE.text
    const text = readFileSync(url, 'utf8')
    OVERLAY_CACHE = { stamp, text }
    return text
  } catch {
    return OVERLAY_CACHE && typeof OVERLAY_CACHE.text === 'string' ? OVERLAY_CACHE.text : ''
  }
}


/**
 * 计划表挂在 globalThis 上：插件停用/重载时模块可能被重新求值，但用户看到的
 * 倒计时不应该因此清零；同时 HTTP 路由只注册一次，重复注册会被宿主判为
 * `webserver: duplicate exact route`。
 */
const STORE = (() => {
  const key = '__progressEtaStore__'
  const existing = globalThis[key]
  if (existing && existing.plans instanceof Map) {
    if (!existing.settings || typeof existing.settings !== 'object') existing.settings = null
    if (!(existing.beats instanceof Map)) existing.beats = new Map()
    if (!(existing.providers instanceof Map)) existing.providers = new Map()
    return existing
  }
  const created = {
    plans: new Map(),
    lastAgentId: null,
    routes: null,
    settings: null,
    beats: new Map(),
    // 宿主注册过的子智能体 backend 名字 → 能力标记。subagents 服务没有枚举接口，
    // 只能靠 subagent/provider-added 事件把名字记下来。
    providers: new Map(),
  }
  globalThis[key] = created
  return created
})()

/** @type {Map<string, Plan>} */
const plans = STORE.plans

/**
 * 插件 apply() 时的宿主 Context。
 * 工具 execute 里拿不到 ctx，但推演 `ctx.get(...)` 需要它（例如 eta_delegate 要取 subagents 服务），
 * 所以在这里留一个模块级引用；插件重载时会被覆盖成新 Context。
 */
let HOST = null

// ---------------------------------------------------------------------------
// 浮层设置（位置 / 不透明度 / 缩放 / 是否隐藏 / 空闲时是否显示）
// 落盘到 DSH_HOME 下的 progress-eta-settings.json，重启宿主后仍然生效。
// ---------------------------------------------------------------------------

const SETTINGS_PATH = '/__progress-eta/settings'
// autoReportMinutes：用户选的「自动汇报」间隔（分钟）。0 = 关闭。
// 打开后无论 eta_plan 里写了什么，只要有进行中的计划，就每隔这么久起一个
// 子智能体读一次状态、把汇报写进主会话（不打断主智能体干活）。
const SETTINGS_DEFAULT = { x: null, y: null, opacity: 0.92, scale: 1, hidden: false, idle: true, autoReportMinutes: 0 }
let settingsFile = null

function settingsFilePath() {
  const candidates = settingsCandidates()
  if (settingsFile && candidates.includes(settingsFile)) return settingsFile
  settingsFile = candidates[0] || 'progress-eta-settings.json'
  return settingsFile
}

/** 候选路径按优先级排列；写不进去就换下一个，读则取第一个存在的。 */
function settingsCandidates() {
  const candidates = []
  try {
    if (process.env.DSH_HOME) candidates.push(join(process.env.DSH_HOME, 'progress-eta-settings.json'))
    if (process.env.DSH_PROFILE_DIR) candidates.push(join(process.env.DSH_PROFILE_DIR, 'progress-eta-settings.json'))
  } catch {
    /* 环境变量读取失败时跳过 */
  }
  try {
    const home = process.env.USERPROFILE || process.env.HOME || homedir()
    if (home) candidates.push(join(home, '.dsh', 'progress-eta-settings.json'))
  } catch {
    /* 取不到用户主目录时跳过 */
  }
  try {
    candidates.push(fileURLToPath(new URL('../.progress-eta-settings.json', import.meta.url)))
  } catch {
    /* 最后兜底 */
  }
  return candidates
}

/** 依次尝试候选路径，写入第一个成功的；返回实际写入路径。 */
function persistSettings(payload) {
  const text = JSON.stringify(payload, null, 2)
  const tried = new Set()
  for (const candidate of settingsCandidates()) {
    if (!candidate || tried.has(candidate)) continue
    tried.add(candidate)
    try {
      writeFileSync(candidate, text, 'utf8')
      settingsFile = candidate
      return candidate
    } catch {
      /* 换下一个候选路径 */
    }
  }
  return null
}

function readSettings() {
  if (STORE.settings && typeof STORE.settings === 'object') return STORE.settings
  let loaded = { ...SETTINGS_DEFAULT }
  for (const candidate of settingsCandidates()) {
    try {
      const raw = readFileSync(candidate, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        loaded = { ...SETTINGS_DEFAULT, ...parsed }
        // 旧版本把「收起」写成了持久设置，读回来必须强制解除，否则浮层永远不显示。
        loaded.hidden = false
        settingsFile = candidate
        break
      }
    } catch {
      /* 没有这个文件就试下一个 */
    }
  }
  STORE.settings = loaded
  return loaded
}

function writeSettings(patch) {
  const current = readSettings()
  const next = { ...current }
  if (patch && typeof patch === 'object') {
    if (patch.x === null || typeof patch.x === 'number') next.x = patch.x === null ? null : Math.round(patch.x)
    if (patch.y === null || typeof patch.y === 'number') next.y = patch.y === null ? null : Math.round(patch.y)
    if (typeof patch.opacity === 'number') next.opacity = Math.min(1, Math.max(0.15, patch.opacity))
    if (typeof patch.scale === 'number') next.scale = Math.min(1.6, Math.max(0.6, patch.scale))
    // hidden 不再是持久设置（收起状态存在页面 sessionStorage 里，刷新即恢复），
    // 这里只用来把旧版本残留在磁盘上的 hidden:true 清掉。
    if (typeof patch.hidden === 'boolean') next.hidden = false
    if (typeof patch.idle === 'boolean') next.idle = patch.idle
    if (patch.autoReportMinutes === null || typeof patch.autoReportMinutes === 'number') {
      const n = Number(patch.autoReportMinutes)
      next.autoReportMinutes = Number.isFinite(n) && n > 0 ? Math.min(24 * 60, Math.round(n * 10) / 10) : 0
    }
  }
  STORE.settings = next
  persistSettings(next)
  return next
}

const pad = (n) => String(n).padStart(2, '0')

function formatClock(ms) {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatStamp(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Math.abs(ms) / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h} 小时 ${m} 分`
  if (m > 0) return `${m} 分 ${s} 秒`
  return `${s} 秒`
}

function localZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  } catch {
    return 'local'
  }
}

function bucketOf(agentId) {
  return agentId || 'default'
}

function getPlan(agentId) {
  return plans.get(bucketOf(agentId)) ?? null
}

function normalizeNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

/* ------------------------------------------------------------------ */
/* 提示词：静态协议                                                     */
/* ------------------------------------------------------------------ */

const PROTOCOL = `## 进度与预计耗时协议（progress-eta 插件）

你在本会话里被要求：**每次动手前先说清楚「这一步大概要多久」，到点没做完就先汇报进度、再给一个新的时间，然后继续做。** 这不是可选项。

### 1. 开工前必须报时
- 只要这一轮要做的事超过一次工具调用（写代码、查资料、跑测试、装插件……），**在第一个动作之前**先调用 \`eta_plan\`，参数里写清 \`title\`（这次要做什么）和 \`eta_minutes\`（预计多少分钟）。
- 预计时间要给一个"大概率能做完"的值，宁可略保守；不要给 0.5 分钟这种明显做不到的数。
- 如果用户在消息里规定了汇报节奏（例如"每隔 10 分钟告诉我一次"），把它写进 \`report_every_minutes\`。
- 报时用一句自然语言说给用户听，例如：「预计需要 6 分钟：先写插件骨架（2 分钟），再装进 profile 验证（4 分钟）。」

### 2. 到点必须汇报
- 每一步开始前，系统都会在上下文里告诉你「当前时间 / 计划截止时间 / 是否已超时 / 下一次汇报是否到期」。**先看这段状态，再决定动作。**
- 一旦显示已超时，或到达了汇报间隔：**立刻调用 \`eta_progress\`**，写清
  - \`done_summary\`：到目前为止已经完成了什么（具体到文件、命令、结论）；
  - \`remaining\`：还剩什么；
  - \`new_eta_minutes\`：从现在起还需要多久（不是总共用了多久）；
  - \`blocked\`：如果卡住了，说明卡在哪。
- 然后用一句话把进度和新时间告诉用户，再**继续干活**，不要停下来等用户确认。
- 绝对不要假装时间没到、不要默默超时、不要在没有收到用户消息的情况下擅自结束这一轮。

### 3. 完成就收尾
- 全部做完后调用 \`eta_progress\`（\`done: true\`），再给出最终答复。
- 中途需要用户拍板时，调用 \`eta_progress\` 并填 \`blocked\` 说明在等什么；这属于正常交付，不算超时。

### 4. 计时的口径
- 时间以系统注入的「当前时间」为准（宿主每步都会刷新），不要靠猜。
- 汇报要短：3 行以内讲清「做到哪 / 还差什么 / 还要多久」，不要写成长篇报告。

### 5. 可以交给子智能体
- 手上有一件**能独立完成**的事、而你自己还要忙别的，就调用 \`eta_delegate\` 把它交给子智能体后台去做：子智能体会自己 \`eta_plan\` 报时、到点自己 \`eta_progress\` 汇报，它的倒计时也会显示在浮层上。
- \`task\` 必须自包含（子智能体看不到本会话的上下文），写清目标、产出、验收标准。
- 交给子智能体之后你**不要**停下来等它：继续做你手上的事；它完成时会给你通知。
`

/* ------------------------------------------------------------------ */
/* 提示词：动态状态（每次模型请求前求值）                                 */
/* ------------------------------------------------------------------ */

function subagentAvailability() {
  const out = { available: false, canStart: false, providers: [], error: '' }
  try {
    const subagents = HOST ? HOST.get('subagents') : undefined
    if (!subagents) {
      out.error = '宿主未提供 subagents 服务'
      return out
    }
    out.available = true
    // 不能只查一张写死的名字表：真实 provider 名由宿主注册（in-process / fork / …），
    // 名字表漏了就会误报「没有可启动的 provider」，用户被引导去开一个本来就开着的功能。
    // 这里直接用 chooseProvider 的同一套探测逻辑：先读事件/注册表，再按常见名兜底。
    try {
      const table = subagents.providers
      if (table && typeof table.forEach === 'function') {
        table.forEach((provider, name) => {
          if (typeof name !== 'string') return
          if (provider && (typeof provider.start === 'function' || typeof provider.prepareContinuable === 'function')) {
            out.providers.push(name)
          }
        })
      }
    } catch {
      /* 私有表读不到就走下面的 getProvider */
    }
    if (out.providers.length === 0) {
      const names = ['local', 'dsh-local', 'in-process', 'in-process-local', 'spawn-in-process', 'spawn', 'subagent', 'default', 'in-process-subagent']
      for (const name of names) {
        let p
        try { p = subagents.getProvider ? subagents.getProvider(name) : undefined } catch { p = undefined }
        if (p && (p.start || p.continuable)) out.providers.push(name)
      }
    }
    out.canStart = Boolean(chooseProvider(subagents))
    if (!out.canStart) out.error = 'subagents 服务存在，但没有可启动的 provider'
  } catch (err) {
    out.error = String((err && err.message) || err)
  }
  return out
}

/**
 * 子智能体能力全景（给浮层的「子智能体」设置项用）。
 *
 * 两个层次要分开看：
 *  - runtime：宿主有没有 `subagents` 服务 + 可启动的 provider。自动汇报 / eta_delegate 只依赖它。
 *    在 DSH 里这一层默认就是开的（subagent-spawn-in-process 行默认 enabled）。
 *  - tools：主智能体手里有没有 subagent / subagent_fork 工具（tool-subagent 行）。
 *    这一层默认是关的，用户想「让主智能体自己去开子智能体」才需要。
 */
async function subagentReport() {
  const av = subagentAvailability()
  const out = {
    ok: true,
    runtime: { available: av.available, canStart: av.canStart, providers: av.providers, error: av.error },
    tools: { enabled: null, rows: [], canEnable: false, error: '' },
    checkedAt: Date.now(),
  }
  try {
    const pm = HOST ? HOST.get('pluginManager') : undefined
    if (!pm || typeof pm.listPlugins !== 'function') {
      out.tools.error = '宿主没有 pluginManager 服务，无法读取插件行'
      return out
    }
    const rows = []
    const wanted = ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'subagent-spawn-in-process', 'subagent-fork-in-process']
    // 两个坑：
    // 1. listPlugins() 是 @Remote async，返回 Promise —— 必须先 await，否则拿到的是 Promise，
    //    三个分支全落空，rows 永远是 []（这就是 rows:[] 的真正原因）。
    // 2. 条目字段是 entryId / moduleName / enabled / fiberPhase，没有 id。
    const list = await pm.listPlugins()
    const collect = (entry) => {
      if (!entry || typeof entry !== 'object') return
      const id = String(entry.entryId || entry.id || entry.name || '')
      if (!id) return
      const base = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id
      const mod = String(entry.moduleName || '')
      const hit = wanted.some((w) => base === w || base.endsWith('/' + w) || mod === w || mod.endsWith('/' + w))
      if (!hit) return
      rows.push({ id, enabled: entry.enabled === true, phase: String(entry.fiberPhase || entry.phase || '') })
    }
    if (Array.isArray(list)) list.forEach(collect)
    else if (list && Array.isArray(list.entries)) list.entries.forEach(collect)
    else if (list && Array.isArray(list.plugins)) list.plugins.forEach(collect)
    out.tools.rows = rows
    const toolRows = rows.filter((r) => /tool-subagent/.test(r.id))
    if (toolRows.length) out.tools.enabled = toolRows.every((r) => r.enabled)
    out.tools.canEnable = toolRows.some((r) => !r.enabled)
  } catch (error) {
    out.tools.error = String((error && error.message) || error)
  }
  return out
}

/** 用户点了「帮我打开」：把 tool-subagent / tool-subagent-fork 行启用。 */
async function enableSubagentTools() {
  const pm = HOST ? HOST.get('pluginManager') : undefined
  if (!pm || typeof pm.setPluginEnabled !== 'function') {
    return { ok: false, error: '宿主没有 pluginManager 服务，无法自动开启' }
  }
  const report = await subagentReport()
  const targets = report.tools.rows.filter((r) => /tool-subagent/.test(r.id) && !r.enabled).map((r) => r.id)
  if (targets.length === 0) {
    const already = report.tools.rows.some((r) => /tool-subagent/.test(r.id) && r.enabled)
    return { ok: true, changed: [], message: already ? '子智能体工具本来就是开着的' : '没找到可开启的子智能体工具行' }
  }
  const changed = []
  const errors = []
  for (const id of targets) {
    try {
      const result = await pm.setPluginEnabled(id, true)
      changed.push(id)
      if (result && result.errors && result.errors.length) errors.push(...result.errors.map(String))
    } catch (error) {
      errors.push(id + ': ' + String((error && error.message) || error))
    }
  }
  return {
    ok: errors.length === 0,
    changed,
    errors,
    message: errors.length ? '部分开启失败：' + errors.join('；') : '已开启子智能体工具，重新打开页面或新开会话后生效',
    after: await subagentReport(),
  }
}

function renderStatus() {
  const now = Date.now()
  const zone = localZone()

  const active = []
  for (const [agentId, plan] of plans.entries()) {
    if (isStale(plan, now)) continue
    active.push({ agentId, plan })
  }

  const lines = ['## 进度时钟（progress-eta）', `当前时间：${formatStamp(now)}（${zone}）`]

  // 自动汇报已开启：告诉模型「有子智能体在替你播报」，避免它重复汇报，
  // 同时让它知道这个节奏是必须遵守的。
  let autoEvery = 0
  try {
    autoEvery = Number((readSettings() || {}).autoReportMinutes) || 0
  } catch {
    autoEvery = 0
  }
  if (autoEvery > 0 && active.length > 0) {
    const av = subagentAvailability()
    if (av.canStart) {
      lines.push(
        `📣 自动汇报已开启：每 ${autoEvery} 分钟由「进度播报员」子智能体把播报写进主会话（不打断你）。你**不需要自己再重复汇报**；但到点仍要调用 \`eta_progress\` 更新计划状态，让播报内容准确。`,
      )
    } else {
      lines.push(
        `⚠️ 自动汇报已开启，但子智能体能力不可用（${av.error || '未检测到可启动的 provider'}）。**请告诉用户：需要在插件里开启子智能体功能，否则自动汇报发不出来。**`,
      )
    }
  }

  if (active.length === 0) {
    lines.push(
      '当前没有登记中的计划。若这一轮要做的事超过一次工具调用，**先调用 `eta_plan` 报出预计耗时**，再用一句话告诉用户，然后开工。',
    )
    return lines.join('\n')
  }

  const ordered = active.sort((a, b) => {
    if (a.agentId === STORE.lastAgentId) return -1
    if (b.agentId === STORE.lastAgentId) return 1
    return b.plan.startedAt - a.plan.startedAt
  })
  const shown = ordered.slice(0, 2)

  for (const { plan } of shown) {
    const paused = plan.pausedAt != null
    const overdueMs = now - plan.deadlineAt
    lines.push('')
    lines.push(`计划：${plan.title}`)
    lines.push(
      `预计耗时 ${plan.etaMinutes} 分钟，${formatClock(plan.startedAt)} 开始，原定 ${formatClock(plan.deadlineAt)} 完成（截止 ${formatStamp(plan.deadlineAt)}）。`,
    )

    if (paused) {
      if (plan.blockedReason) {
        lines.push(
          `⏸ 正在等你拍板：${plan.blockedReason}（${formatClock(plan.pausedAt)} 起暂停计时，已停 ${formatDuration(now - plan.pausedAt)}）。收到你的答复后调用 \`eta_progress\` 重新开工，并给出新的预计时间。`,
        )
      } else {
        lines.push(
          `⏸ 上一回合已结束（${formatClock(plan.pausedAt)} 起暂停计时，已停 ${formatDuration(now - plan.pausedAt)}）。倒计时按暂停处理：**这一轮开工前先调用 \`eta_progress\` 汇报进度并给新的预计时间**（如果你判断还有活要干），否则等用户说继续。`,
        )
      }
    } else if (overdueMs >= 0) {
      lines.push(
        `⚠️ 已超时 ${formatDuration(overdueMs)}。**现在必须先调用 \`eta_progress\` 汇报已完成内容、剩余工作和新的预计时间，向用户说明一句，然后继续完成。**`,
      )
    } else {
      lines.push(`还剩 ${formatDuration(-overdueMs)}。`)
    }

    if (plan.reportEveryMinutes > 0) {
      const since = now - (plan.lastReportAt ?? plan.startedAt)
      const nextReportAt = (plan.lastReportAt ?? plan.startedAt) + plan.reportEveryMinutes * 60000
      const dueMs = now - nextReportAt
      if (dueMs >= 0) {
        lines.push(
          `⏰ 汇报间隔 ${plan.reportEveryMinutes} 分钟已到期（距上次汇报 ${formatDuration(since)}）。**先调用 \`eta_progress\` 汇报一次，再继续。**`,
        )
      } else {
        lines.push(`汇报间隔 ${plan.reportEveryMinutes} 分钟，距下次汇报还有 ${formatDuration(-dueMs)}。`)
      }
    }

    if (plan.reports > 0) {
      lines.push(`已汇报 ${plan.reports} 次，最近一次：${formatClock(plan.lastReportAt)}。`)
    }
  }

  if (ordered.length > shown.length) {
    lines.push('', `（另有 ${ordered.length - shown.length} 个会话的计划未展开。）`)
  }

  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 给客户端半用的快照（走 webServer 的普通 HTTP 路由）                    */
/* ------------------------------------------------------------------ */

function snapshot() {
  const now = Date.now()
  pruneStale(now)
  const items = []
  for (const [agentId, plan] of plans.entries()) {
    items.push({
      id: agentId,
      title: plan.title,
      eta_minutes: plan.etaMinutes,
      started_at: plan.startedAt,
      deadline_at: plan.deadlineAt,
      report_every_minutes: plan.reportEveryMinutes,
      last_report_at: plan.lastReportAt ?? null,
      reports: plan.reports,
      done: plan.done === true,
      finished_at: plan.finishedAt ?? null,
      paused: plan.pausedAt != null,
      paused_at: plan.pausedAt ?? null,
      blocked_reason: plan.blockedReason ?? null,
      steps: plan.steps ?? [],
    })
  }
  items.sort((a, b) => (b.started_at ?? 0) - (a.started_at ?? 0))
  return { now, zone: localZone(), plans: items }
}

/**
 * 会话已经结束（agent 被释放 / 会话被归档）却还挂着「已暂停」的计划，
 * 是用户明确反馈过的问题。这里给暂停计划一个存活上限：超过就视为过期，
 * 不再出现在浮层里，也不再往系统提示里注入。
 */
const PAUSED_TTL_MS = 30 * 60 * 1000

function isStale(plan, now) {
  if (!plan || plan.done) return true
  if (plan.pausedAt == null) return false
  return now - plan.pausedAt > PAUSED_TTL_MS
}

/** 清掉已结束会话留下的暂停计划；返回被清掉的数量。 */
function pruneStale(now = Date.now()) {
  let removed = 0
  for (const [agentId, plan] of plans.entries()) {
    if (isStale(plan, now)) {
      plans.delete(agentId)
      removed += 1
    }
  }
  return removed
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function planView(plan, now) {
  const overdue = now - plan.deadlineAt
  return {
    title: plan.title,
    eta_minutes: plan.etaMinutes,
    started_at: formatStamp(plan.startedAt),
    deadline_at: formatStamp(plan.deadlineAt),
    remaining_minutes: Math.round((plan.deadlineAt - now) / 600) / 100,
    overdue_minutes: Math.max(0, Math.round(overdue / 600) / 100),
    report_every_minutes: plan.reportEveryMinutes,
    reports: plan.reports,
    done: plan.done,
  }
}

/* ------------------------------------------------------------------ */
/* 进度播报：由子智能体读状态，把一段汇报写回主会话（不打断主智能体）      */
/* ------------------------------------------------------------------ */

const REPORT_STATE = (() => {
  const key = '__progressEtaReportState__'
  const existing = globalThis[key]
  if (existing && typeof existing === 'object') return existing
  const created = {
    busy: false,
    lastAt: 0,
    lastOk: null,
    lastError: null,
    lastText: '',
    autoLastAt: 0,
    autoCount: 0,
    autoLastOk: null,
    autoLastError: null,
    lastJobId: '',
  }
  globalThis[key] = created
  return created
})()

/**
 * 汇报任务表：`spawnReport` 立刻返回一个 jobId，真正的成败由子智能体激活的
 * Promise 决定（可能几秒后才落定）。浮层拿 jobId 轮询 `/report-status`，
 * 就能显示真实结果 —— 而不是像 2.5.x 那样「一触发就报成功」，失败了用户根本看不出来。
 */
const REPORT_JOBS = (() => {
  const key = '__progressEtaReportJobs__'
  const existing = globalThis[key]
  if (existing instanceof Map) return existing
  const created = new Map()
  globalThis[key] = created
  return created
})()
let REPORT_JOB_SEQ = 0

function createReportJob(reason) {
  REPORT_JOB_SEQ += 1
  const id = 'r' + Date.now().toString(36) + '-' + REPORT_JOB_SEQ
  const job = { id, reason, at: Date.now(), state: 'pending', error: null, childId: '', doneAt: 0 }
  REPORT_JOBS.set(id, job)
  // 只留最近 20 条，长会话里不至于无限增长。
  if (REPORT_JOBS.size > 20) {
    for (const key of REPORT_JOBS.keys()) {
      if (REPORT_JOBS.size <= 20) break
      REPORT_JOBS.delete(key)
    }
  }
  return job
}

/** jobId → 可序列化状态（给 /report-status 用）。 */
function reportJobView(id) {
  const job = id ? REPORT_JOBS.get(id) : undefined
  if (job) {
    return {
      ok: job.state === 'ok' ? true : job.state === 'pending' ? null : false,
      id: job.id,
      reason: job.reason,
      state: job.state,
      error: job.error,
      childId: job.childId,
      age_ms: Date.now() - job.at,
      done_ms: job.doneAt ? job.doneAt - job.at : null,
    }
  }
  // 没带 id（或 id 已过期）就回最近一次的结果，浮层可以拿来做兜底。
  return {
    ok: REPORT_STATE.lastOk,
    id: REPORT_STATE.lastJobId || '',
    reason: '',
    state: REPORT_STATE.lastOk === true ? 'ok' : REPORT_STATE.lastOk === false ? 'error' : 'idle',
    error: REPORT_STATE.lastError,
    childId: REPORT_STATE.childId || '',
    age_ms: REPORT_STATE.lastAt ? Date.now() - REPORT_STATE.lastAt : null,
    done_ms: null,
  }
}

/** 挑一个「进程内、能直接开子智能体」的 provider；挑不到返回 null。 */
function chooseProvider(subagents, wanted) {
  if (!subagents) return null
  if (wanted) {
    const explicit = typeof subagents.getProvider === 'function' ? subagents.getProvider(wanted) : undefined
    return explicit ? wanted : null
  }
  const candidates = []
  for (const [name, meta] of STORE.providers.entries()) candidates.push({ name, meta })
  try {
    const table = subagents.providers
    if (table && typeof table.forEach === 'function') {
      table.forEach((provider, name) => {
        if (typeof name !== 'string' || candidates.some((item) => item.name === name)) return
        candidates.push({
          name,
          meta: { start: typeof provider.start === 'function', continuable: typeof provider.prepareContinuable === 'function' },
        })
      })
    }
  } catch {
    /* 私有表读不到就走事件来源 */
  }
  for (const candidate of ['local', 'dsh-local', 'in-process', 'in-process-local', 'spawn-in-process', 'spawn', 'subagent', 'default', 'in-process-subagent']) {
    const found = typeof subagents.getProvider === 'function' ? subagents.getProvider(candidate) : undefined
    if (found && !candidates.some((item) => item.name === candidate)) {
      candidates.push({
        name: candidate,
        meta: { start: typeof found.start === 'function', continuable: typeof found.prepareContinuable === 'function' },
      })
    }
  }
  const usable = candidates.find((item) => item.meta && (item.meta.start || item.meta.continuable)) || candidates[0]
  return usable ? usable.name : null
}

/** 当前真正「进行中」的计划（未完成、未过期）。优先最近登记的那个。 */
function livePlan(now = Date.now()) {
  let best = null
  for (const [agentId, plan] of plans.entries()) {
    if (!plan || plan.done) continue
    if (isStale(plan, now)) continue
    if (!best || (plan.startedAt || 0) > (best.plan.startedAt || 0)) best = { agentId, plan }
  }
  return best
}

/** 计划 → 给子智能体看的一行状态。 */
function planBrief(plan, now) {
  const paused = plan.pausedAt != null
  const ref = paused ? plan.pausedAt : now
  const left = (plan.deadlineAt || now) - ref
  const parts = [
    `标题：${plan.title}`,
    `预计 ${plan.etaMinutes} 分钟`,
    `${formatClock(plan.startedAt)} 开始`,
    paused ? `已暂停 ${formatDuration(now - plan.pausedAt)}${plan.blockedReason ? '（原因：' + plan.blockedReason + '）' : ''}` : left >= 0 ? `已超时 ${formatDuration(left)}` : `还剩 ${formatDuration(-left)}`,
    `已汇报 ${plan.reports || 0} 次`,
  ]
  if (plan.steps && plan.steps.length) parts.push(`步骤：${plan.steps.join(' / ')}`)
  return parts.join('；')
}

/**
 * 起一个「进度播报员」子智能体：它读当前计划状态，写一段 3 行以内的进度播报，
 * 最终答复以 delivery:'parent' 投递回主会话 —— 主智能体正在跑也不会被打断。
 * reason: 'manual'（用户点了按钮）| 'auto'（自动汇报到点）
 */
async function spawnReport(reason) {
  // 用户连点「立即汇报」必须每次都真的播报。
  // 之前用 busy 门闩在「激活完成」前拦住后续点击，但激活可能要十几秒，
  // 期间所有点击都被静默吞掉 —— 用户看到的就是「点了好几次毫无反应」。
  // 现在只做 1.5 秒防抖（防止一次误触的双击），超过就一律照发。
  const since = Date.now() - (REPORT_STATE.lastAt || 0)
  if (reason === 'manual' && since < 1500) return { ok: false, error: '刚发过，稍等一秒再点' }
  const subagents = HOST ? HOST.get('subagents') : undefined
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return { ok: false, error: '宿主没有提供 subagents 服务，无法起汇报子智能体' }
  }
  const now = Date.now()
  const live = livePlan(now)
  if (!live) return { ok: false, error: '当前没有进行中的计划，不需要汇报' }

  const agentsSvc = HOST ? HOST.get('agents') : undefined
  let parent = null
  try {
    if (agentsSvc && typeof agentsSvc.get === 'function') parent = agentsSvc.get(live.agentId) || null
    if (!parent && agentsSvc && typeof agentsSvc.list === 'function') {
      parent = agentsSvc.list().find((agent) => bucketOf(agent && agent.id) === live.agentId) || null
    }
  } catch {
    parent = null
  }
  if (!parent) return { ok: false, error: '找不到计划所属的会话（可能已经关闭）' }

  const provider = chooseProvider(subagents)
  if (!provider) return { ok: false, error: '宿主没有注册可用的子智能体 provider' }

  const brief = [
    '你是 progress-eta 的「进度播报员」子智能体。你唯一的任务：把主会话当前的进度写成一段简短播报。',
    '',
    '## 当前计划状态（宿主刚才读到的）',
    planBrief(live.plan, now),
    '',
    '## 要求',
    '1. 不要调用 eta_plan / eta_progress，不要修改任何计划或状态，不要读写文件、不要跑命令。',
    '2. 用中文写 3 行以内：① 现在在做什么、进行到多久；② 还剩多久或超时多久；③ 已汇报几次、下一步是什么。',
    reason === 'auto' ? '3. 这是「自动汇报」，直接在开头写「⏱ 自动汇报」。' : '3. 这是用户手动点的「立即汇报」，直接在开头写「📣 进度播报」。',
    '4. 只输出这段播报本身，不要寒暄、不要解释你在做什么。',
  ].join('\n')

  REPORT_STATE.busy = true
  // 关键修复（2.5.1）：**不能 await 到子智能体真正开跑**。
  // startActivation 要等子会话完成第一次模型请求前才 resolve，慢的时候能挂十几秒甚至更久；
  // 之前把 busy=true 的窗口放在这个 await 上，用户点一次之后所有后续点击都被
  // `if (REPORT_STATE.busy) return` 静默吞掉——表现就是「点了好几次都没反应、也没播报」。
  // 现在：立刻返回 jobId，真实结果在后台补记到 job 上，浮层轮询 /report-status 拿结果。
  const job = createReportJob(reason)
  const spec = {
    provider,
    label: reason === 'auto' ? '自动进度汇报' : '立即进度汇报',
    prompt: [{ type: 'text', text: brief }],
    parent,
    signal: new AbortController().signal,
    delivery: 'parent',
  }
  REPORT_STATE.lastAt = Date.now()
  REPORT_STATE.lastText = planBrief(live.plan, now)
  REPORT_STATE.lastJobId = job.id
  if (reason === 'auto') {
    REPORT_STATE.autoLastAt = Date.now()
    REPORT_STATE.autoCount += 1
  }
  const settle = (state, error, childId) => {
    job.state = state
    job.error = error || null
    job.doneAt = Date.now()
    if (childId) job.childId = childId
    REPORT_STATE.lastOk = state === 'ok'
    REPORT_STATE.lastError = state === 'ok' ? null : job.error
    if (reason === 'auto') {
      REPORT_STATE.autoLastOk = state === 'ok'
      REPORT_STATE.autoLastError = state === 'ok' ? null : job.error
    }
    if (state === 'ok' && childId) REPORT_STATE.childId = childId
  }
  try {
    const pending = subagents.startActivation(spec)
    // 看门狗：激活可能永远不 resolve（子智能体卡在模型请求、会话被关掉……）。
    // 如果 busy 一直挂着，自动汇报的定时器就会被 `if (REPORT_STATE.busy) return` 永久掐死，
    // 用户看到的是「自动汇报开着但再也没响过」。45 秒后无条件放行。
    let watchdog = null
    try {
      watchdog = setTimeout(() => {
        REPORT_STATE.busy = false
        if (job.state === 'pending') settle('timeout', '子智能体激活超时（45 秒内没有开始），可能被宿主限流或模型无响应')
      }, 45000)
      if (watchdog && typeof watchdog.unref === 'function') watchdog.unref()
    } catch {
      watchdog = null
    }
    const clearWatchdog = () => {
      try {
        if (watchdog) clearTimeout(watchdog)
      } catch {
        /* 忽略 */
      }
      watchdog = null
    }
    if (pending && typeof pending.then === 'function') {
      pending.then(
        (activation) => {
          clearWatchdog()
          REPORT_STATE.busy = false
          settle('ok', null, String((activation && (activation.childId || activation.name)) || ''))
        },
        (error) => {
          clearWatchdog()
          REPORT_STATE.busy = false
          settle('error', String(error && error.message ? error.message : error))
        },
      )
    } else {
      clearWatchdog()
      REPORT_STATE.busy = false
      settle('ok', null, '')
    }
    return { ok: true, jobId: job.id, state: 'pending', message: '已触发进度播报，播报会出现在主会话里。' }
  } catch (error) {
    REPORT_STATE.busy = false
    settle('error', String(error && error.message ? error.message : error))
    return { ok: false, jobId: job.id, state: 'error', error: REPORT_STATE.lastError }
  }
}

const etaPlanTool = {
  name: 'eta_plan',
  description:
    '开工前登记本轮任务的预计耗时。一个回合里第一次做实质工作（任何超过一次工具调用的任务）之前必须先调用；用户规定了汇报节奏时用 report_every_minutes 记录。',
  parameters: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: '这次要做什么，一句话（例如「给 DSH 写 progress-eta 插件并安装验证」）。',
      },
      eta_minutes: {
        type: 'number',
        description: '预计需要多少分钟（从此刻开始算）。',
      },
      report_every_minutes: {
        type: 'number',
        description: '用户要求的汇报间隔，单位分钟；0 或不填表示只在超时的时候汇报。',
      },
      steps: {
        type: 'array',
        description: '可选的分解：打算按哪几步做、每步大概多久。',
        items: { type: 'string' },
      },
    },
    required: ['title', 'eta_minutes'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        eta_minutes: { type: 'number' },
        started_at: { type: 'string' },
        deadline_at: { type: 'string' },
        remaining_minutes: { type: 'number' },
        overdue_minutes: { type: 'number' },
        report_every_minutes: { type: 'number' },
        reports: { type: 'number' },
        done: { type: 'boolean' },
      },
      required: [
        'title',
        'eta_minutes',
        'started_at',
        'deadline_at',
        'remaining_minutes',
        'overdue_minutes',
        'report_every_minutes',
        'reports',
        'done',
      ],
      additionalProperties: false,
    },
    render: (_args, value) => [
      {
        type: 'text',
        text: `已登记计划「${value.title}」：预计 ${value.eta_minutes} 分钟，${value.started_at} 开始，${value.deadline_at} 前完成。${
          value.report_every_minutes > 0 ? `每 ${value.report_every_minutes} 分钟汇报一次。` : '到点未完成会提醒你汇报。'
        }`,
      },
    ],
  },
  async execute(args, exec) {
    const agentId = bucketOf(exec?.agent?.id)
    const now = Date.now()
    const etaMinutes = normalizeNumber(args?.eta_minutes)
    if (etaMinutes === null || etaMinutes <= 0) {
      throw new Error('eta_minutes 必须是大于 0 的数字（单位：分钟）')
    }
    const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : '未命名任务'
    const reportEvery = normalizeNumber(args?.report_every_minutes)
    const plan = {
      title,
      etaMinutes,
      startedAt: now,
      deadlineAt: now + etaMinutes * 60000,
      reportEveryMinutes: reportEvery !== null && reportEvery > 0 ? reportEvery : DEFAULT_REPORT_EVERY_MINUTES,
      lastReportAt: null,
      reports: 0,
      done: false,
      steps: Array.isArray(args?.steps) ? args.steps.map(String) : [],
    }
    plans.set(agentId, plan)
    // 这个 agent 是被 eta_delegate 派出来的：它自己开始报时了，
    // 父会话里那条「⤷ 标题」的占位计划就该让位。
    plans.delete(agentId + ':delegated')
    STORE.lastAgentId = agentId
    return planView(plan, now)
  },
}

const etaProgressTool = {
  name: 'eta_progress',
  description:
    '汇报进度并重新给时间。超时、到达汇报间隔、任务完成、或需要用户拍板时调用；汇报后应继续完成任务，不要停下来等用户。',
  parameters: {
    type: 'object',
    properties: {
      done_summary: {
        type: 'string',
        description: '到目前为止已经完成了什么（文件、命令、结论，尽量具体）。',
      },
      remaining: {
        type: 'string',
        description: '还剩什么没做。',
      },
      new_eta_minutes: {
        type: 'number',
        description: '从此刻起还需要多少分钟；任务已完成或要等用户时可以不填。',
      },
      done: {
        type: 'boolean',
        description: '是否已经全部完成。',
      },
      blocked: {
        type: 'string',
        description: '如果卡住了，写清卡在哪里、需要用户做什么。',
      },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        acknowledged: { type: 'boolean' },
        title: { type: 'string' },
        reports: { type: 'number' },
        deadline_at: { type: 'string' },
        remaining_minutes: { type: 'number' },
        message: { type: 'string' },
      },
      required: ['acknowledged', 'title', 'reports', 'message'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: value.message }],
  },
  async execute(args, exec) {
    const agentId = bucketOf(exec?.agent?.id)
    const now = Date.now()
    const plan = getPlan(agentId)
    if (!plan) {
      throw new Error('还没有登记计划，先调用 eta_plan 报出预计耗时')
    }

    plan.reports += 1
    plan.lastReportAt = now
    // 汇报即开工：清掉暂停标记（若之前是 idle 暂停的），deadline 由下面的分支重算。
    if (plan.pausedAt != null) {
      plan.deadlineAt += now - plan.pausedAt
      plan.pausedAt = null
    }

    const done = args?.done === true
    const newEta = normalizeNumber(args?.new_eta_minutes)
    const blocked = typeof args?.blocked === 'string' && args.blocked.trim() ? args.blocked.trim() : null

    if (done) {
      plan.done = true
      plan.finishedAt = now
      plan.blockedReason = null
      plan.pausedAt = null
    } else if (newEta !== null && newEta > 0) {
      plan.etaMinutes = newEta
      plan.deadlineAt = now + newEta * 60000
      plan.blockedReason = null
    } else if (blocked) {
      // 等用户拍板：真暂停，别再报超时。
      // 旧版直接把 deadline 推后 24 小时，浮层会显示「还剩 23:59:51」——那是假数字。
      plan.blockedReason = blocked
      plan.pausedAt = now
    } else {
      plan.blockedReason = null
      // 没给新时间也没说完成：沿用原来的时长，从此刻重新计时。
      plan.deadlineAt = now + plan.etaMinutes * 60000
    }

    const parts = [`已记录第 ${plan.reports} 次进度汇报（${plan.title}）。`]
    if (done) {
      parts.push('任务标记为完成，可以收尾了。')
    } else if (blocked) {
      parts.push(`已标记为等待用户：${blocked}`)
    } else {
      parts.push(`新的预计完成时间：${formatStamp(plan.deadlineAt)}（还剩 ${plan.etaMinutes} 分钟）。请继续完成任务。`)
    }

    const result = {
      acknowledged: true,
      title: plan.title,
      reports: plan.reports,
      message: parts.join(''),
    }
    if (!done) {
      result.deadline_at = formatStamp(plan.deadlineAt)
      result.remaining_minutes = plan.etaMinutes
    }
    return result
  },
}

const etaStatusTool = {
  name: 'eta_status',
  description: '读取当前计划、剩余时间、汇报间隔和超时情况（只读，不改变状态）。',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        has_plan: { type: 'boolean' },
        now: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['has_plan', 'now', 'summary'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute(_args, exec) {
    const agentId = bucketOf(exec?.agent?.id)
    const now = Date.now()
    const plan = getPlan(agentId)
    if (!plan) {
      return {
        has_plan: false,
        now: formatStamp(now),
        summary: `当前时间 ${formatStamp(now)}；没有登记中的计划。开工前先调用 eta_plan。`,
      }
    }
    const overdue = now - plan.deadlineAt
    const summary = [
      `当前时间 ${formatStamp(now)}`,
      `计划：${plan.title}${plan.done ? '（已完成）' : ''}`,
      `预计 ${plan.etaMinutes} 分钟，截止 ${formatStamp(plan.deadlineAt)}`,
      plan.done ? '已完成' : overdue >= 0 ? `已超时 ${formatDuration(overdue)}` : `还剩 ${formatDuration(-overdue)}`,
      plan.reportEveryMinutes > 0 ? `汇报间隔 ${plan.reportEveryMinutes} 分钟，已汇报 ${plan.reports} 次` : `已汇报 ${plan.reports} 次`,
    ].join('；')
    return { has_plan: true, now: formatStamp(now), summary }
  },
}

const etaDelegateTool = {
  name: 'eta_delegate',
  description:
    '把一个能独立完成的任务交给子智能体后台去做，并让它用进度时钟汇报：子智能体会先调用 eta_plan 报出预计耗时，之后按同样的规则在超时/到汇报点时调用 eta_progress，父会话和浮层都能看到它的倒计时。适合「我自己要继续干别的，但这件独立的事也得有人盯着进度」。任务必须自包含：子智能体看不到本会话的上下文。',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: '交给子智能体的完整任务说明（自包含，写清目标、产出、验收标准）。',
      },
      title: {
        type: 'string',
        description: '这个任务的一句话标题，会显示在浮层上。',
      },
      eta_minutes: {
        type: 'number',
        description: '你估计这个任务需要多少分钟；子智能体开工时会以此作为初始 eta_plan。',
      },
      report_every_minutes: {
        type: 'number',
        description: '子智能体每隔多少分钟汇报一次进度。',
      },
      cwd: {
        type: 'string',
        description: '子智能体的工作目录；不填则继承当前会话的工作目录。',
      },
      provider: {
        type: 'string',
        description: '子智能体后端名（一般不用填，会自动挑宿主已注册的进程内后端）。',
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        child_session_id: { type: 'string' },
        name: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['child_session_id', 'name', 'message'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: value.message }],
  },
  isConcurrencySafe: () => true,
  async execute(args, exec) {
    const parent = exec && exec.agent
    if (!parent) throw new Error('eta_delegate 需要由会话内的智能体调用（exec.agent 为空）')
    const task = typeof args?.task === 'string' ? args.task.trim() : ''
    if (!task) throw new Error('task 不能为空：请写清子智能体要完成的完整任务')
    const subagents = HOST ? HOST.get('subagents') : undefined
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw new Error('宿主没有提供 subagents 服务，无法委派子智能体')
    }
    const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : '委派任务'
    const etaMinutes = normalizeNumber(args?.eta_minutes)
    const reportEvery = normalizeNumber(args?.report_every_minutes)
    const eta = etaMinutes !== null && etaMinutes > 0 ? etaMinutes : 10
    const every = reportEvery !== null && reportEvery > 0 ? reportEvery : 0

    const brief = [
      `你是被委派执行任务的子智能体，任务标题：${title}。`,
      '',
      '## 你的任务',
      task,
      '',
      '## 进度汇报协议（progress-eta，必须遵守）',
      '1. 开工前第一件事：调用 `eta_plan`，参数 title="' + title + '"，eta_minutes=' + eta +
        (every > 0 ? '，report_every_minutes=' + every : '') + '。',
      '2. 到点没做完、或到达汇报间隔时，调用 `eta_progress` 汇报 done_summary / remaining / new_eta_minutes，然后继续干活，不要停下等确认。',
      '3. 全部做完后调用 `eta_progress` 并设 done=true。',
      '4. 如果卡住需要人拍板，调用 `eta_progress` 并填 blocked 说明卡在哪。',
      '',
      '完成后用一段话把最终结果讲清楚。',
    ].join('\n')

    // provider 名字由宿主注册、不同发行版不一样，别猜：优先用参数显式指定，
    // 否则从宿主已注册的 provider 里挑一个「进程内、能直接开子智能体」的。
    const wanted = typeof args?.provider === 'string' ? args.provider.trim() : ''
    let provider = null
    if (wanted) {
      const explicit = typeof subagents.getProvider === 'function' ? subagents.getProvider(wanted) : undefined
      if (!explicit) throw new Error(`宿主没有注册名为 "${wanted}" 的子智能体 provider`)
      provider = wanted
    } else {
      // 两条路一起走：①本进程内见过的 provider-added 事件；②直接读服务的私有表
      // （`registerProvider` 就是往 `this.providers` 这个 Map 里塞，运行时读得到）。
      const candidates = []
      for (const [name, meta] of STORE.providers.entries()) {
        candidates.push({ name, meta })
      }
      try {
        const table = subagents.providers
        if (table && typeof table.forEach === 'function') {
          table.forEach((provider, name) => {
            if (typeof name !== 'string' || candidates.some((item) => item.name === name)) return
            candidates.push({
              name,
              meta: {
                start: typeof provider.start === 'function',
                continuable: typeof provider.prepareContinuable === 'function',
              },
            })
          })
        }
      } catch {
        /* 私有表读不到就走事件来源 */
      }
      for (const candidate of ['local', 'dsh-local', 'in-process', 'in-process-local', 'spawn-in-process', 'spawn', 'subagent', 'default', 'in-process-subagent']) {
        const found = typeof subagents.getProvider === 'function' ? subagents.getProvider(candidate) : undefined
        if (found && !candidates.some((item) => item.name === candidate)) {
          candidates.push({
            name: candidate,
            meta: {
              start: typeof found.start === 'function',
              continuable: typeof found.prepareContinuable === 'function',
            },
          })
        }
      }
      // DSH 的 startActivation 内部：provider 有 prepareContinuable 就走本地路径
      // （manager.startLocal），没有才走 provider.start。所以「进程内可委派」的判据是
      // start 或 prepareContinuable 二者有其一，只看 start 会把 spawn/fork 误判为不可用。
      const usable =
        candidates.find((item) => item.meta && (item.meta.start || item.meta.continuable)) ||
        candidates[0]
      if (usable) provider = usable.name
    }
    if (!provider) {
      const known = [...STORE.providers.keys()]
      throw new Error(
        known.length
          ? `宿主注册的子智能体 provider 都不是进程内后端（${known.join(', ')}），请联系插件作者`
          : '宿主没有注册任何子智能体 provider（可访问 /__progress-eta/providers 查看诊断）',
      )
    }

    const spec = {
      provider,
      label: title,
      prompt: [{ type: 'text', text: brief }],
      parent,
      signal: exec.signal,
      delivery: 'parent',
    }
    if (typeof args?.cwd === 'string' && args.cwd.trim()) spec.cwd = args.cwd.trim()

    const activation = await subagents.startActivation(spec)
    const childId = String(activation.childId || activation.name || '')

    // 子智能体的 eta_plan 用的是它自己的 agent id，这里先给父会话记一条「等待子智能体」，
    // 让浮层立刻有反馈；子智能体自己登记后会另起一条。
    plans.set(bucketOf(childId) + ':delegated', {
      title: '⤷ ' + title,
      etaMinutes: eta,
      startedAt: Date.now(),
      deadlineAt: Date.now() + eta * 60000,
      reportEveryMinutes: every > 0 ? every : DEFAULT_REPORT_EVERY_MINUTES,
      lastReportAt: null,
      reports: 0,
      done: false,
      steps: [],
      delegated: true,
    })

    return {
      child_session_id: childId,
      name: String(activation.name || ''),
      message: `已把「${title}」交给子智能体 ${activation.name || childId} 后台执行，预计 ${eta} 分钟；它会在超时或到汇报点时自己汇报进度，浮层上能看到它的倒计时。`,
    }
  },
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

export function apply(ctx) {
  const disposers = []

  // eta_delegate 的 execute 里拿不到 ctx，用模块级引用取 subagents 等宿主服务。
  HOST = ctx

  const prompt = ctx.get('systemPrompt')
  if (prompt) {
    disposers.push(
      prompt.section({
        name: 'progress-eta/protocol',
        order: 86,
        text: PROTOCOL,
      }),
    )
    disposers.push(
      prompt.context({
        name: 'progress-eta/clock',
        order: 61,
        text: () => renderStatus(),
      }),
    )
  }

  const tools = ctx.get('tools')
  if (tools) {
    for (const tool of [etaPlanTool, etaProgressTool, etaStatusTool, etaDelegateTool]) {
      disposers.push(tools.register(tool))
    }
  }

  // 回合结束时停表。
  // 用户主动结束思考（或一轮正常结束）后 agent 会变成 idle：此时计划不再「进行中」，
  // 记为暂停，浮层停表显示「已暂停」，后端状态文本也改成等待用户，
  // 而不是继续走表、继续报超时。重新开始跑（status=running）时把暂停时长补回 deadline。
  if (typeof ctx.on === 'function') {
    try {
      disposers.push(
        ctx.on('agent/status', (payload) => {
          try {
            const agentId = bucketOf(payload && payload.agent && payload.agent.id)
            const plan = plans.get(agentId)
            if (!plan || plan.done) return
            const status = payload && payload.status
            if (status === 'idle') {
              if (plan.pausedAt == null) plan.pausedAt = Date.now()
            } else if (plan.pausedAt != null) {
              plan.deadlineAt += Date.now() - plan.pausedAt
              plan.pausedAt = null
            }
          } catch {
            /* 暂停标记失败不能影响 agent 本身 */
          }
        }),
      )
    } catch {
      /* 宿主不提供该事件时忽略 */
    }
    // agent 已经离开注册表（会话关闭 / 被归档）：它的计划立刻作废，
    // 否则浮层会永远挂着一条「已暂停」，用户分不清哪个会话还活着。
    try {
      disposers.push(
        ctx.on('agent/disposed', (payload) => {
          try {
            const agentId = bucketOf(payload && payload.agent && payload.agent.id)
            plans.delete(agentId)
            if (STORE.lastAgentId === agentId) STORE.lastAgentId = null
          } catch {
            /* 清理失败不影响 agent 销毁 */
          }
        }),
      )
    } catch {
      /* 宿主不提供该事件时忽略 */
    }
    try {
      disposers.push(
        ctx.on('workspace/session-archived', (request) => {
          try {
            const agentId = bucketOf(request && request.sessionId)
            if (agentId) plans.delete(agentId)
          } catch {
            /* 归档事件字段变化时忽略 */
          }
        }),
      )
    } catch {
      /* 宿主不提供该事件时忽略 */
    }
    // 子智能体 backend 的名字只能这样拿到：ctx.subagents 没有枚举接口，
    // 注册时才会 emit 一次 subagent/provider-added。
    try {
      disposers.push(
        ctx.on('subagent/provider-added', (provider) => {
          try {
            const name = provider && typeof provider.name === 'string' ? provider.name : ''
            if (!name) return
            STORE.providers.set(name, {
              at: Date.now(),
              start: typeof provider.start === 'function',
              continuable: typeof provider.prepareContinuable === 'function',
              capabilities: provider.capabilities || null,
            })
          } catch {
            /* provider 结构变化时忽略 */
          }
        }),
      )
    } catch {
      /* 宿主不提供该事件时忽略 */
    }
  }

  // 页面浮层的数据源：前端每 3 秒同源拉取这份快照。
  // 路由注册走**局部** ctx.inject(['webServer'])，不把 webServer 写进对象级 inject：
  // 对象级 inject 会把 apply 整个推迟，等它跑起来时桌面端的注入表早已收集完毕。
  // collectIndexInjections(principal) 要 principal 才不抛错，但我们只需要「行数」，
  // 探测几种入参，成功一次就缓存，全失败就给诊断路由一个明确原因。
  let collectMode = null
  const safeCollect = (web, req) => {
    const tries = [
      ['principal', () => web.collectIndexInjections(req && req.principal)],
      ['empty', () => web.collectIndexInjections({})],
      ['noarg', () => web.collectIndexInjections()],
    ]
    const order = collectMode ? tries.filter(([k]) => k === collectMode).concat(tries.filter(([k]) => k !== collectMode)) : tries
    for (const [name, fn] of order) {
      try {
        const rows = fn()
        if (Array.isArray(rows)) {
          collectMode = name
          return rows
        }
      } catch {
        /* 试下一种入参 */
      }
    }
    return null
  }

  const registerRoutes = (web) => {
    if (!web || typeof web.register !== 'function') return
    // 路由清单变了（升级后新增了 /inject、/overlay.js）就必须重注册，
    // 否则旧模块实例留下的注册还在，新路由永远挂不上（404）。
    if (STORE.routes && STORE.routeSignature === ROUTE_SIGNATURE) return
    if (Array.isArray(STORE.routes)) {
      for (const dispose of STORE.routes) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 旧注册可能已随旧模块卸载 */
        }
      }
    }
    STORE.routes = null
    STORE.routeSignature = ROUTE_SIGNATURE
    STORE.routes = [
      web.register({
        kind: 'exact',
        path: '/__progress-eta/beat',
        handler: (req, res) => {
          // 浮层每次轮询顺带报到：用来证明「用户真实页面里跑的是哪个版本」。
          try {
            const q = String(req.url || '')
            const m = q.match(/[?&]v=([^&]+)/)
            const c = q.match(/[?&]client=([^&]+)/)
            const v = c
              ? 'client:' + decodeURIComponent(c[1])
              : m
                ? decodeURIComponent(m[1])
                : 'unknown'
            STORE.beats.set(v, { at: Date.now(), ua: String(req.headers['user-agent'] || '').slice(0, 80) })
            res.statusCode = 204
            res.setHeader('cache-control', 'no-store')
            res.end()
          } catch {
            res.statusCode = 204
            res.end()
          }
        },
      }),
      web.register({
        kind: 'exact',
        path: '/__progress-eta/beats',
        handler: (_req, res) => {
          const out = []
          for (const [v, beat] of STORE.beats.entries()) {
            out.push({ version: v, at: beat.at, ago_seconds: Math.round((Date.now() - beat.at) / 1000), ua: beat.ua })
          }
          out.sort((a, b) => b.at - a.at)
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({ now: Date.now(), beats: out }))
        },
      }),
      web.register({
        kind: 'exact',
        path: STATE_PATH,
        handler: (_req, res) => {
          try {
            const body = JSON.stringify(snapshot())
            res.statusCode = 200
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(body)
          } catch (error) {
            res.statusCode = 500
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: String(error && error.message ? error.message : error) }))
          }
        },
      }),
      // 诊断：clientModules 的 WebBootGraph，判断客户端半有没有被宿主收录。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/graph',
        handler: (_req, res) => {
          let payload = { ok: false, reason: 'clientModules unavailable' }
          try {
            const cm = ctx.get('clientModules')
            if (cm && typeof cm.graph === 'function') {
              const graph = cm.graph()
              const entries = Array.isArray(graph && graph.entries) ? graph.entries : []
              payload = {
                ok: true,
                rev: graph && graph.rev,
                count: entries.length,
                entries: entries.map((e) => ({ id: e.id, url: e.url, rev: e.rev })),
                mine: entries.filter((e) => String(e.id).includes('progress-eta')),
                clientPath: typeof cm.clientPath === 'function' ? cm.clientPath('@local/progress-eta') || null : null,
              }
            }
          } catch (error) {
            payload = { ok: false, reason: String(error && error.message ? error.message : error) }
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(payload))
        },
      }),
      // 诊断：宿主注册了哪些子智能体 backend（eta_delegate 要用）。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/providers',
        handler: (_req, res) => {
          let payload = { ok: false, reason: 'subagents unavailable' }
          try {
            const subagents = HOST ? HOST.get('subagents') : undefined
            const seen = []
            for (const [name, meta] of STORE.providers.entries()) {
              seen.push({ name, at: meta.at, start: meta.start, continuable: meta.continuable })
            }
            const probe = {}
            const table = []
            if (subagents && typeof subagents.getProvider === 'function') {
              for (const name of ['local', 'dsh-local', 'in-process', 'in-process-local', 'spawn-in-process', 'spawn', 'subagent', 'default']) {
                probe[name] = Boolean(subagents.getProvider(name))
              }
            }
            try {
              if (subagents && subagents.providers && typeof subagents.providers.forEach === 'function') {
                subagents.providers.forEach((provider, name) => {
                  table.push({
                    name,
                    start: typeof provider.start === 'function',
                    continuable: typeof provider.prepareContinuable === 'function',
                  })
                })
              }
            } catch {
              /* 私有表读不到就只返回事件 */
            }
            payload = {
              ok: Boolean(subagents && typeof subagents.startActivation === 'function'),
              hasSubagents: Boolean(subagents),
              canStart: Boolean(subagents && typeof subagents.startActivation === 'function'),
              events: seen,
              table: table,
              probe,
            }
          } catch (error) {
            payload = { ok: false, reason: String(error && error.message ? error.message : error) }
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(payload))
        },
      }),
      // 诊断：宿主真正会往页面里注入的行（含本插件两行），用来判断
      // 「路由通了」之外，「注入通道」到底有没有把脚本送进 HTML。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/inject',
        handler: (req, res) => {
          let payload = { ok: false, reason: 'collectIndexInjections unavailable' }
          try {
            const rows =
              typeof web.collectIndexInjections === 'function'
                ? safeCollect(web, req)
                : null
            if (Array.isArray(rows)) {
              payload = {
                ok: true,
                total: rows.length,
                kinds: rows.map((r) => r && r.kind),
                mine: rows.filter(
                  (r) =>
                    (r && typeof r.name === 'string' && r.name.indexOf('PROGRESS_ETA') >= 0) ||
                    (r && typeof r.text === 'string' && r.text.indexOf('__progressEtaBooted') >= 0),
                ).length,
                bootRows: rows.filter(
                  (r) => r && typeof r.text === 'string' && r.text.indexOf('__progressEtaBooted') >= 0,
                ).length,
                overlayLen: overlayJs().length,
              }
            }
          } catch (error) {
            payload = { ok: false, reason: String(error && error.message ? error.message : error) }
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(payload))
        },
      }),
      // 浮层脚本本体：客户端半如果因为 React/slots 挂不上，直接用 <script src> 兜底。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/overlay.js',
        handler: (_req, res) => {
          res.statusCode = 200
          res.setHeader('content-type', 'application/javascript; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(overlayJs())
        },
      }),
      // 浮层设置：GET 读、POST 合并写入并落盘。
      web.register({
        kind: 'exact',
        path: SETTINGS_PATH,
        handler: (req, res) => {
          const send = (code, payload) => {
            res.statusCode = code
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify(payload))
          }
          if (req.method === 'GET' || req.method === 'HEAD') {
            try {
              send(200, readSettings())
            } catch (error) {
              send(500, { error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (req.method !== 'POST') {
            send(405, { error: 'method not allowed' })
            return
          }
          let raw = ''
          req.on('data', (chunk) => {
            raw += chunk
            if (raw.length > 8192) raw = raw.slice(0, 8192)
          })
          req.on('end', () => {
            try {
              const patch = raw ? JSON.parse(raw) : {}
              send(200, { ok: true, settings: writeSettings(patch) })
            } catch (error) {
              send(400, { error: String(error && error.message ? error.message : error) })
            }
          })
          req.on('error', (error) => {
            send(400, { error: String(error && error.message ? error.message : error) })
          })
        },
      }),
      // 进度播报：POST 一次，起一个子智能体读状态、把播报写回主会话。
      // 由浮层的「📣 汇报」按钮和「自动汇报」定时器共用。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/report',
        handler: (req, res) => {
          const send = (code, payload) => {
            res.statusCode = code
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify(payload))
          }
          if (req.method !== 'POST') {
            send(405, { ok: false, error: 'method not allowed' })
            return
          }
          let raw = ''
          req.on('data', (chunk) => {
            raw += chunk
            if (raw.length > 2048) raw = raw.slice(0, 2048)
          })
          req.on('end', () => {
            let reason = 'manual'
            try {
              const body = raw ? JSON.parse(raw) : {}
              if (body && body.reason === 'auto') reason = 'auto'
            } catch {
              /* 解析失败就按手动处理 */
            }
            spawnReport(reason)
              .then((result) => send(result.ok ? 200 : 409, result))
              .catch((error) => send(500, { ok: false, error: String(error && error.message ? error.message : error) }))
          })
          req.on('error', (error) => send(400, { ok: false, error: String(error && error.message ? error.message : error) }))
        },
      }),
      // 汇报任务的真实结果：浮层拿 jobId 轮询这里，而不是「一触发就显示成功」。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/report-status',
        handler: (req, res) => {
          let id = ''
          try {
            const q = String(req.url || '')
            const m = q.match(/[?&]id=([^&]+)/)
            if (m) id = decodeURIComponent(m[1])
          } catch {
            id = ''
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(reportJobView(id)))
        },
      }),
      // 子智能体能力探测 + 一键开启：
      // 运行时（subagents 服务/provider）和工具面（tool-subagent 行）是两回事。
      // 自动汇报只需要运行时；但用户如果也想让主智能体自己能开子智能体，就需要工具面。
      web.register({
        kind: 'exact',
        path: '/__progress-eta/subagents',
        handler: async (_req, res) => {
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(await subagentReport()))
        },
      }),
      web.register({
        kind: 'exact',
        path: '/__progress-eta/subagents-enable',
        handler: (req, res) => {
          const send = (code, payload) => {
            res.statusCode = code
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify(payload))
          }
          if (req.method !== 'POST') {
            send(405, { ok: false, error: 'method not allowed' })
            return
          }
          enableSubagentTools()
            .then((result) => send(200, result))
            .catch((error) => send(500, { ok: false, error: String(error && error.message ? error.message : error) }))
        },
      }),
      web.register({
        kind: 'exact',
        path: '/__progress-eta/about',
        handler: (_req, res) => {
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(
            JSON.stringify({
              name: '@local/progress-eta',
              version: PLUGIN_VERSION,
              title: '进度时钟',
              description: '每次动手前先报预计耗时；到点未完成就先汇报进度、再给新的预计时间，然后继续。',
            }),
          )
        },
      }),
    ]
  }

  // 浮层注入：桌面端（静态 index.html + IPC）只认结构化注入行，
  // web 形态另走 tapIndex（两条并存，页面脚本自身有幂等守卫）。
  //
  // 注入的**不是**浮层本体，而是一个几行的「引导器」：它只负责把
  // /__progress-eta/overlay.js 以 <script src> 的方式挂进页面。
  // 这样浮层脚本永远从路由热取最新版本——改完浮层只需刷新页面，
  // 不用重启宿主（注入行本身仍然是宿主启动时固化的那一份）。
  const bootScript = () =>
    [
      '(function(){',
      'try{',
      'if(window.__progressEtaBooted)return;window.__progressEtaBooted=true;',
      'window.__PROGRESS_ETA__={stateUrl:"' + STATE_PATH + '",settingsUrl:"' + SETTINGS_PATH + '",reportUrl:"/__progress-eta/report",reportStatusUrl:"/__progress-eta/report-status",subagentsUrl:"/__progress-eta/subagents",subagentsEnableUrl:"/__progress-eta/subagents-enable",beatUrl:"/__progress-eta/beat",pollMs:3000};',
      'window.__PROGRESS_ETA__.version="' + PLUGIN_VERSION + '";',
      'var s=document.createElement("script");',
      's.src="' + OVERLAY_PATH + '?v=' + PLUGIN_VERSION + '&t="+Date.now();',
      's.async=true;s.setAttribute("data-progress-eta-boot","1");',
      's.onerror=function(){window.__progressEtaBooted=false;};',
      '(document.head||document.documentElement).appendChild(s);',
      '}catch(e){window.__progressEtaBooted=false;}',
      '})();',
    ].join('')

  const hasOurRows = (table) =>
    table.some(
      (row) =>
        row &&
        ((typeof row.text === 'string' && row.text.indexOf('__progressEtaBooted') >= 0) ||
          (typeof row.name === 'string' && row.name.indexOf('__PROGRESS_ETA__') >= 0)),
    )

  // 宿主进程里可能同时活着多个版本的模块实例（热重载残留）。
  // 让最新 apply 的那个实例独占注入权：它把进程级版本号写成自己的版本，
  // 老实例每次渲染时一比对就知道「我不是最新的」，直接不再注入。
  const HOST_SLOT = '__PROGRESS_ETA_HOST_OWNER__'
  try {
    globalThis[HOST_SLOT] = PLUGIN_VERSION
  } catch {
    /* 冻结的全局对象上写不进去也没关系，下面还有行过滤 */
  }

  const ownsInjection = () => {
    try {
      return !globalThis[HOST_SLOT] || globalThis[HOST_SLOT] === PLUGIN_VERSION
    } catch {
      return true
    }
  }

  // 关键：把 table 里属于「本插件的旧版本」的行整条删掉，而不是跳过。
  // 旧版只做了 hasOurRows 判断，看到有行就 return，于是谁先注入谁说了算，
  // 老版本的行就永远赖在页面里 —— 这正是「两个版本同时跑、画面闪」的根源。
  const dropForeignRows = (table) => {
    for (let i = table.length - 1; i >= 0; i -= 1) {
      const row = table[i]
      if (!row || typeof row !== 'object') continue
      const text = typeof row.text === 'string' ? row.text : ''
      const name = typeof row.name === 'string' ? row.name : ''
      const mine = text.indexOf('__progressEtaBooted') >= 0 || name.indexOf('__PROGRESS_ETA__') >= 0
      if (!mine) continue
      // 已经打了当前版本标记的，是我们自己（同一轮里重复 contribute）→ 保留
      if (row.__progressEtaVersion === PLUGIN_VERSION) continue
      table.splice(i, 1)
    }
  }

  const contributeRows = (table) => {
    try {
      if (!Array.isArray(table)) return
      if (!ownsInjection()) return
      dropForeignRows(table)
      if (hasOurRows(table)) return
      table.push(
        {
          kind: 'global',
          name: '__PROGRESS_ETA__',
          __progressEtaVersion: PLUGIN_VERSION,
          value: { stateUrl: STATE_PATH, settingsUrl: SETTINGS_PATH, reportUrl: '/__progress-eta/report', pollMs: 3000, version: PLUGIN_VERSION },
        },
        {
          kind: 'script',
          placement: 'body',
          text: bootScript(),
          __progressEtaVersion: PLUGIN_VERSION,
        },
      )
    } catch {
      /* 注入失败绝不能影响宿主启动 */
    }
  }
  if (typeof ctx.on === 'function') {
    try {
      disposers.push(ctx.on('webserver/index-inject', contributeRows))
    } catch {
      /* 宿主不提供该事件时忽略 */
    }
  }
  // webServer 可能在 apply 之后才就绪（局部 inject 等待），也可能一开始就可用。
  const withWebServer = (fn) => {
    // cordis 的 ctx.inject(deps, callback) 回调收到的是**新的 Context**，
    // 不是依赖服务本身；必须再从它（或原 ctx）上 get('webServer')。
    const use = (candidate) => {
      try {
        fn(candidate)
      } catch {
        /* 延迟回调里出错只影响浮层，不影响宿主 */
      }
    }
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['webServer'], (webCtx) => {
          let service
          try {
            service = webCtx && typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined
          } catch {
            service = undefined
          }
          if (!service) {
            try {
              service = ctx.get('webServer')
            } catch {
              service = undefined
            }
          }
          use(service)
        })
        return
      } catch {
        /* 宿主不支持局部 inject 时退回同步查找 */
      }
    }
    try {
      use(ctx.get('webServer'))
    } catch {
      /* 服务缺失时忽略 */
    }
  }

  withWebServer((webServer) => {
    registerRoutes(webServer)
    // web 形态（动态 index.html）的注入通道；桌面端是静态壳，这条不会被调用。
    if (webServer && typeof webServer.tapIndex === 'function') {
      try {
        disposers.push(
          webServer.tapIndex((html) => {
            try {
              if (!html || html.indexOf('__progressEtaBooted') >= 0) return html
              const snippet =
                '<script>window.__PROGRESS_ETA__={stateUrl:' +
                JSON.stringify(STATE_PATH) +
                ',settingsUrl:' +
                JSON.stringify(SETTINGS_PATH) +
                ',pollMs:3000};</script><script>' +
                bootScript() +
                '</script>'
              const idx = html.indexOf('</body>')
              return idx >= 0 ? html.slice(0, idx) + snippet + html.slice(idx) : html + snippet
            } catch {
              return html
            }
          }),
        )
      } catch {
        /* 无 webServer.tapIndex 时忽略 */
      }
    }
  })

  // 「自动汇报」定时器：设置里选了间隔后，只要有进行中的计划，就按间隔起一个
  // 子智能体读状态、把播报写进主会话。它只读状态、不碰主智能体的执行，
  // 所以主智能体正在跑也不会被打断。
  let autoTimer = null
  const tickAutoReport = () => {
    try {
      const cfg = readSettings()
      const every = Number(cfg && cfg.autoReportMinutes) || 0
      if (every <= 0) return
      if (REPORT_STATE.busy) return
      const live = livePlan()
      if (!live) return
      if (!REPORT_STATE.autoLastAt) {
        // 刚开启：从「现在」开始计时，不要立刻播报一次。
        REPORT_STATE.autoLastAt = Date.now()
        return
      }
      if (Date.now() - REPORT_STATE.autoLastAt < every * 60000) return
      spawnReport('auto').catch(() => {})
    } catch {
      /* 自动汇报失败绝不能影响宿主 */
    }
  }
  try {
    autoTimer = setInterval(tickAutoReport, 15000)
    disposers.push(() => {
      try {
        clearInterval(autoTimer)
      } catch {
        /* 忽略 */
      }
    })
  } catch {
    /* 定时器不可用时忽略 */
  }

  // Cordis 不把 apply 的返回值当作卸载钩子：必须挂到 ctx.effect 上，
  // 否则停用/重载后旧的 HTTP 路由仍占着，重新启用就会报
  // `webserver: duplicate exact route "/__progress-eta/state"`。
  //
  // 注意：HTTP 路由的 disposer 存在 STORE.routes 里（为了跨模块重载复用），
  // 不在 disposers 里；停用插件时必须在这里一并注销，否则路由会一直活着，
  // 用户把「已安装插件」的开关关掉后浮层照样能拉到数据，看起来就是「关不掉」。
  const disposeAll = () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        /* 卸载阶段忽略清理错误 */
      }
    }
    if (Array.isArray(STORE.routes)) {
      for (const dispose of STORE.routes.splice(0).reverse()) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* 旧注册可能已随旧模块卸载 */
        }
      }
    }
    STORE.routes = null
    STORE.routeSignature = null
    // 置上「已停用」标记：页面里的浮层下次轮询拿到的就是 404，随即自行拆除。
    STORE.disabledAt = Date.now()
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll)
  }
  return disposeAll
}
