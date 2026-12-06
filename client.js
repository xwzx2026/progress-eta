/**
 * @local/progress-eta —— 客户端半（由 tools/build-client.mjs 生成，勿手改）
 *
 * 把 lib/overlay.iife.js 原样内联进来，页面加载即执行；并用守护循环压住
 * 宿主启动时残留的旧注入行。任何异常都不能向上抛，否则 cordis 会把整个
 * web boot 判失败。
 */
window.__ModuleLoader__.load({
  id: '@local/progress-eta',
  factory: function (require) {
    var module = { exports: {} }

  var VERSION = '1.6.0'

  function __beat(tag) {
    try {
      if (typeof fetch !== 'function') return
      fetch('/__progress-eta/beat?client=' + encodeURIComponent(tag), {
        credentials: 'same-origin',
        cache: 'no-store',
      }).catch(function () {})
    } catch (error) {
      /* 忽略 */
    }
  }

  function __teardown() {
    try {
      var nodes = document.querySelectorAll(
        '#__progressEtaOverlay,[data-progress-eta="overlay"],[data-progress-eta="panel"],[data-progress-eta="card"]',
      )
      for (var i = 0; i < nodes.length; i += 1) {
        if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i])
      }
      window.__progressEtaOverlay = null
      window.__progressEtaOverlayVersion = null
    } catch (error) {
      /* 清不掉就让新版接管 */
    }
  }

  // 旧注入行（宿主进程启动时固化）会一直往页面塞自己的容器，
  // 和这里的客户端半抢同一个位置，表现为多张卡片叠在一起。
  // 每轮都做一次去重：保留 id 以 __progressEtaOverlay 结尾的最新一个，其余移除。
  var __sweeper = null
  function __dedupe() {
    try {
      var nodes = document.querySelectorAll('[data-progress-eta="overlay"]')
      if (nodes.length <= 1) return
      var keep = null
      for (var i = 0; i < nodes.length; i += 1) {
        if (nodes[i].id === '__progressEtaOverlay') keep = nodes[i]
      }
      if (!keep) keep = nodes[nodes.length - 1]
      for (var j = 0; j < nodes.length; j += 1) {
        if (nodes[j] !== keep && nodes[j].parentNode) nodes[j].parentNode.removeChild(nodes[j])
      }
    } catch (error) {
      /* 忽略 */
    }
  }

  function __runOverlay() {
    try {
      /**
       * progress-eta 浮层脚本（IIFE，独立文件，由宿主半在运行时读入后注入页面）
       *
       * 刻意不依赖 React / __ModuleLoader__ / 任何宿主模块：
       * 每 3 秒同源拉取 /__progress-eta/state，用 setInterval 自己走秒。
       *
       * 渲染策略（1.5.0 起）：**DOM 只建一次，之后只改 textContent / style**。
       * 旧版每 250ms 重写一次 card.innerHTML，等于每秒重建 4 次 DOM ——
       * 那既会造成可见的闪烁，也会让「⚙ 设置」在重建瞬间点不中（点击落在已脱离的节点上）。
       */
      (function () {
        var VERSION = '1.6.0'
        var seen = window.__progressEtaOverlayVersion
        if (window.__progressEtaOverlay && seen === VERSION) return
        // 关键：成功启动时也要登记全局句柄，否则「同版本只跑一个实例」的守卫永远不成立，
        // 页面里 client.js、注入引导器、旧注入行会各起一个实例，互相删卡片 → 每秒闪。
        window.__progressEtaOverlay = true
        window.__progressEtaOverlayVersion = VERSION
        if (window.__progressEtaTimers) {
          for (var ti = 0; ti < window.__progressEtaTimers.length; ti += 1) {
            try { clearInterval(window.__progressEtaTimers[ti]) } catch (e) {}
          }
        }
        window.__progressEtaTimers = []
        // 旧实例（1.4.x）可能还在跑自己的 interval，清不掉，只能让它们看到标记后自毁。
        window.__progressEtaRetire = (window.__progressEtaRetire || 0) + 1
        var MY_GENERATION = window.__progressEtaRetire
      
        var CFG = window.__PROGRESS_ETA__ || {}
        var STATE_URL = CFG.stateUrl || '/__progress-eta/state'
        var SETTINGS_URL = CFG.settingsUrl || '/__progress-eta/settings'
        var POLL_MS = CFG.pollMs || 3000
      
        var DEFAULTS = { x: null, y: null, opacity: 0.92, scale: 1, hidden: false, idle: true }
      
        // hidden 是「临时收起」，不是持久设置：存 sessionStorage，刷新即恢复，最多 5 分钟。
        var HIDE_KEY = '__progressEtaHiddenUntil'
        var HIDE_MAX_MS = 5 * 60 * 1000
      
        function hideRemaining() {
          try {
            var until = Number(window.sessionStorage.getItem(HIDE_KEY) || 0)
            if (!until || isNaN(until)) return 0
            return Math.max(0, until - Date.now())
          } catch (e) {
            return 0
          }
        }
        function isHiddenNow() { return hideRemaining() > 0 }
      
        var state = null
        var settings = Object.assign({}, DEFAULTS)
        var host = null
        var card = null
        var panel = null
        var dragging = null
        var clockEl = null
        var bodyEl = null
        var idleEl = null
        var rows = Object.create(null) // planId -> { root, title, headline, meta, bar }
      
        function pad(n) { return (n < 10 ? '0' : '') + n }
        function clock(ms) {
          var d = new Date(ms)
          return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
        }
        function dur(ms) {
          var t = Math.max(0, Math.round(Math.abs(ms) / 1000))
          var h = Math.floor(t / 3600)
          var m = Math.floor((t % 3600) / 60)
          var s = t % 60
          if (h > 0) return h + ':' + pad(m) + ':' + pad(s)
          return pad(m) + ':' + pad(s)
        }
        function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }
      
        function ensureHost() {
          if (host && host.isConnected) return host
          host = document.getElementById('__progressEtaOverlay')
          if (!host) {
            var existing = document.querySelectorAll('[data-progress-eta="overlay"]')
            for (var i = 0; i < existing.length; i += 1) {
              if (existing[i].getAttribute('data-eta-owner') !== VERSION) {
                host = existing[i]
                break
              }
            }
          }
          if (!host) {
            host = document.createElement('div')
            host.id = '__progressEtaOverlay'
            host.setAttribute('data-progress-eta', 'overlay')
            ;(document.body || document.documentElement).appendChild(host)
          }
          host.id = '__progressEtaOverlay'
          host.setAttribute('data-eta-owner', VERSION)
          return host
        }
      
        // 同一页面只允许一张卡片：旧的直接移除。
        // 注意：**不要在这里动设置面板**。历史版本（宿主启动时固化的旧注入行）会同时跑在
        // 同一个页面里，谁扫面板谁的刚打开就被别人删掉 —— 表现为「点开设置一闪就没了」。
        function enforceSingle() {
          try {
            var cards = document.querySelectorAll('[data-progress-eta="card"]')
            for (var k = 0; k < cards.length; k += 1) {
              if (cards[k] !== card && cards[k].parentNode) cards[k].parentNode.removeChild(cards[k])
            }
            var nodes = document.querySelectorAll('[data-progress-eta="overlay"]')
            for (var j = 0; j < nodes.length; j += 1) {
              if (nodes[j] !== host && nodes[j].parentNode) nodes[j].parentNode.removeChild(nodes[j])
            }
          } catch (e) {}
        }
      
        // ---------- 设置 ----------
      
        function applyPosition(node) {
          var margin = 16
          if (settings.x != null && settings.y != null) {
            var w = node.offsetWidth || 280
            var h = node.offsetHeight || 120
            node.style.left = clamp(settings.x, 0, Math.max(0, window.innerWidth - w)) + 'px'
            node.style.top = clamp(settings.y, 0, Math.max(0, window.innerHeight - h)) + 'px'
            node.style.right = 'auto'
            node.style.bottom = 'auto'
          } else {
            node.style.left = 'auto'
            node.style.top = 'auto'
            node.style.right = margin + 'px'
            node.style.bottom = margin + 'px'
          }
        }
      
        function applyLook(node) {
          node.style.opacity = String(clamp(settings.opacity, 0.15, 1))
          node.style.transform = 'scale(' + clamp(settings.scale, 0.6, 1.6) + ')'
          node.style.transformOrigin = settings.y != null ? 'top left' : 'bottom right'
        }
      
        function loadSettings() {
          try {
            fetch(SETTINGS_URL, { credentials: 'same-origin', cache: 'no-store' })
              .then(function (r) { return r.ok ? r.json() : null })
              .then(function (json) {
                if (json && typeof json === 'object') {
                  settings = Object.assign({}, DEFAULTS, json)
                  applyLook(card || ensureCard())
                  applyPosition(card || ensureCard())
                }
              })
              .catch(function () {})
          } catch (e) {}
        }
      
        var saveTimer = null
        function saveSettings() {
          if (saveTimer) clearTimeout(saveTimer)
          saveTimer = setTimeout(function () {
            try {
              fetch(SETTINGS_URL, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(settings),
              }).catch(function () {})
            } catch (e) {}
          }, 180)
        }
      
        // ---------- 设置面板 ----------
      
        function closePanel() {
          if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
          panel = null
        }
      
        function slider(label, key, min, max, step, fmt) {
          var row = document.createElement('label')
          row.style.cssText = 'display:block;margin:10px 0;font-size:12px;color:#cbd5e1'
          var head = document.createElement('div')
          head.style.cssText = 'display:flex;justify-content:space-between;margin-bottom:4px'
          var name = document.createElement('span')
          name.textContent = label
          var val = document.createElement('span')
          val.style.cssText = 'color:#93c5fd;font-variant-numeric:tabular-nums'
          val.textContent = fmt(settings[key])
          head.appendChild(name)
          head.appendChild(val)
          var input = document.createElement('input')
          input.type = 'range'
          input.min = String(min)
          input.max = String(max)
          input.step = String(step)
          input.value = String(settings[key])
          input.style.cssText = 'width:100%;accent-color:#3b82f6'
          input.addEventListener('input', function () {
            settings[key] = Number(input.value)
            val.textContent = fmt(settings[key])
            applyLook(card || ensureCard())
            saveSettings()
          })
          row.appendChild(head)
          row.appendChild(input)
          return row
        }
      
        function button(label, onClick, primary) {
          var b = document.createElement('button')
          b.textContent = label
          b.style.cssText =
            'flex:1;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:12px;' +
            'border:1px solid rgba(148,163,184,.35);' +
            (primary
              ? 'background:rgba(59,130,246,.85);color:#fff;border-color:transparent;'
              : 'background:rgba(148,163,184,.14);color:#e2e8f0;')
          b.addEventListener('click', onClick)
          return b
        }
      
        function openPanel() {
          if (panel) {
            closePanel()
            return
          }
          ensureHost()
          panel = document.createElement('div')
          panel.setAttribute('data-progress-eta', 'panel')
          panel.setAttribute('data-eta-panel-owner', VERSION)
          panel.style.cssText =
            'position:fixed;z-index:2147483002;right:16px;bottom:16px;width:264px;padding:14px 16px;' +
            'border-radius:14px;background:rgba(15,23,42,.97);border:1px solid rgba(148,163,184,.35);' +
            'box-shadow:0 16px 48px rgba(0,0,0,.5);font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;' +
            'color:#e2e8f0;pointer-events:auto'
          if (settings.y != null) {
            panel.style.right = 'auto'
            panel.style.left = clamp(settings.x + 20, 8, Math.max(8, window.innerWidth - 280)) + 'px'
            panel.style.top = clamp(settings.y, 8, Math.max(8, window.innerHeight - 380)) + 'px'
            panel.style.bottom = 'auto'
          }
      
          var title = document.createElement('div')
          title.style.cssText = 'font-size:13px;font-weight:600;margin-bottom:2px'
          title.textContent = '进度时钟设置'
          var sub = document.createElement('div')
          sub.style.cssText = 'font-size:11px;color:rgba(148,163,184,.75);margin-bottom:6px'
          sub.textContent = '拖动卡片本身也能移动位置'
          panel.appendChild(title)
          panel.appendChild(sub)
      
          panel.appendChild(slider('透明度', 'opacity', 0.15, 1, 0.01, function (v) { return Math.round(v * 100) + '%' }))
          panel.appendChild(slider('缩放', 'scale', 0.6, 1.6, 0.05, function (v) { return Math.round(v * 100) + '%' }))
      
          var posRow = document.createElement('div')
          posRow.style.cssText = 'display:flex;gap:6px;margin:12px 0 8px'
          posRow.appendChild(button('重置位置', function () {
            settings.x = null
            settings.y = null
            applyPosition(card || ensureCard())
            saveSettings()
            closePanel()
          }))
          posRow.appendChild(button('收起 5 分钟', function () {
            try {
              window.sessionStorage.setItem(HIDE_KEY, String(Date.now() + HIDE_MAX_MS))
            } catch (e) {}
            paint()
            closePanel()
          }))
          panel.appendChild(posRow)
      
          var toggle = document.createElement('label')
          toggle.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;color:#cbd5e1;margin:8px 0 12px;cursor:pointer'
          var cb = document.createElement('input')
          cb.type = 'checkbox'
          cb.checked = settings.idle !== false
          cb.style.cssText = 'accent-color:#3b82f6'
          cb.addEventListener('change', function () {
            settings.idle = cb.checked
            paint()
            saveSettings()
          })
          var cbText = document.createElement('span')
          cbText.textContent = '没有进行中的计划时也显示'
          toggle.appendChild(cb)
          toggle.appendChild(cbText)
          panel.appendChild(toggle)
      
          var foot = document.createElement('div')
          foot.style.cssText = 'display:flex;gap:6px'
          foot.appendChild(button('关闭', closePanel, true))
          panel.appendChild(foot)
      
          ;(document.body || document.documentElement).appendChild(panel)
        }
      
        // ---------- 卡片（只建一次） ----------
      
        function buildCard() {
          ensureHost()
          card = document.createElement('div')
          card.setAttribute('data-progress-eta', 'card')
          card.style.cssText =
            'position:fixed;z-index:2147483000;pointer-events:auto;cursor:grab;' +
            'min-width:200px;max-width:296px;padding:10px 12px;border-radius:12px;' +
            'background:rgba(15,23,42,.92);border:1px solid rgba(148,163,184,.28);' +
            'box-shadow:0 8px 24px rgba(0,0,0,.28);backdrop-filter:blur(8px);' +
            'font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;color:#e2e8f0;' +
            'user-select:none;-webkit-user-select:none'
      
          var header = document.createElement('div')
          header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px'
      
          var label = document.createElement('span')
          label.style.cssText = 'font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:rgba(148,163,184,.85)'
          label.textContent = '进度时钟'
      
          var right = document.createElement('span')
          right.style.cssText = 'display:flex;align-items:center;gap:6px'
      
          clockEl = document.createElement('span')
          clockEl.style.cssText = 'font-size:11px;color:rgba(148,163,184,.7);font-variant-numeric:tabular-nums'
      
          var gear = document.createElement('span')
          gear.setAttribute('data-eta-gear', '1')
          gear.title = '位置 / 透明度 / 缩放'
          gear.textContent = '⚙ 设置'
          gear.style.cssText =
            'cursor:pointer;font-size:11px;line-height:1;color:#cbd5e1;background:rgba(148,163,184,.16);' +
            'border:1px solid rgba(148,163,184,.4);border-radius:6px;padding:2px 6px;pointer-events:auto;white-space:nowrap'
          gear.addEventListener('pointerdown', function (ev) { ev.stopPropagation() })
          gear.addEventListener('click', function (ev) {
            ev.stopPropagation()
            ev.preventDefault()
            openPanel()
          })
      
          right.appendChild(clockEl)
          right.appendChild(gear)
          header.appendChild(label)
          header.appendChild(right)
          card.appendChild(header)
      
          bodyEl = document.createElement('div')
          card.appendChild(bodyEl)
      
          idleEl = document.createElement('div')
          idleEl.style.cssText = 'margin-top:6px;font-size:12px;color:rgba(148,163,184,.85)'
          idleEl.textContent = '空闲 · 当前没有进行中的计划'
          bodyEl.appendChild(idleEl)
      
          card.addEventListener('pointerdown', function (ev) {
            if (ev.button !== 0) return
            if (ev.target && ev.target.closest && ev.target.closest('[data-eta-gear]')) return
            var rect = card.getBoundingClientRect()
            dragging = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top }
            card.style.cursor = 'grabbing'
            try { card.setPointerCapture(ev.pointerId) } catch (e) {}
          })
          card.addEventListener('pointermove', function (ev) {
            if (!dragging) return
            settings.x = ev.clientX - dragging.dx
            settings.y = ev.clientY - dragging.dy
            applyPosition(card)
            if (panel) closePanel()
          })
          card.addEventListener('pointerup', function (ev) {
            if (!dragging) return
            dragging = null
            card.style.cursor = 'grab'
            try { card.releasePointerCapture(ev.pointerId) } catch (e) {}
            saveSettings()
          })
      
          ;(document.body || document.documentElement).appendChild(card)
          applyLook(card)
          applyPosition(card)
          return card
        }
      
        function ensureCard() {
          if (card && card.isConnected) return card
          return buildCard()
        }
      
        function createRow(id) {
          var root = document.createElement('div')
          root.style.cssText = 'margin-top:7px'
          var title = document.createElement('div')
          title.style.cssText =
            'font-size:12px;color:rgba(226,232,240,.9);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:250px'
          var headline = document.createElement('div')
          headline.style.cssText = 'font-size:15px;font-weight:600;font-variant-numeric:tabular-nums'
          var meta = document.createElement('div')
          meta.style.cssText = 'font-size:11px;color:rgba(148,163,184,.8)'
          var barWrap = document.createElement('div')
          barWrap.style.cssText = 'height:3px;border-radius:3px;background:rgba(148,163,184,.25);margin-top:5px;overflow:hidden'
          var bar = document.createElement('div')
          bar.style.cssText = 'height:100%;width:0%'
          barWrap.appendChild(bar)
          root.appendChild(title)
          root.appendChild(headline)
          root.appendChild(meta)
          root.appendChild(barWrap)
          rows[id] = { root: root, title: title, headline: headline, meta: meta, bar: bar }
          return rows[id]
        }
      
        /** 增量同步：只改文本与宽度，绝不重建节点。 */
        function syncRows(live, now) {
          var keep = Object.create(null)
          var show = live.slice(0, 3)
          for (var i = 0; i < show.length; i += 1) {
            var p = show[i]
            var id = String(p.id)
            keep[id] = true
            var r = rows[id] || createRow(id)
            if (r.root.parentNode !== bodyEl) bodyEl.appendChild(r.root)
            var paused = p.paused === true
            var ref = paused ? (p.paused_at || now) : now
            var left = p.deadline_at - ref
            var overdue = left <= 0
            var tone = paused ? '#94a3b8' : overdue ? '#f87171' : '#e2e8f0'
            var accent = overdue ? 'rgba(239,68,68,.9)' : paused ? 'rgba(148,163,184,.55)' : 'rgba(59,130,246,.85)'
            var dueReport = false
            var nextReport = ''
            if (!paused && p.report_every_minutes > 0) {
              var dueAt = (p.last_report_at || p.started_at) + p.report_every_minutes * 60000
              var dleft = dueAt - now
              dueReport = dleft <= 0
              nextReport = dleft <= 0 ? ' · ⏰ 该汇报了' : ' · 下次汇报 ' + dur(dleft) + ' 后'
            }
            var headline
            if (paused) {
              headline = overdue ? '⏸ 已暂停 · 已超时 ' + dur(left) : '⏸ 已暂停 · 还剩 ' + dur(left)
            } else {
              headline = (overdue ? '⚠️ 已超时 ' : '⏳ 还剩 ') + dur(left)
            }
            var pct = Math.max(0, Math.min(100, (left / Math.max(1, p.deadline_at - p.started_at)) * 100))
            r.title.textContent = p.title == null ? '' : String(p.title)
            r.headline.textContent = headline
            r.headline.style.color = tone
            r.meta.textContent =
              (paused ? '回合已结束 · ' : '') +
              '截止 ' + clock(p.deadline_at) + ' · 预计 ' + p.eta_minutes + ' 分钟 · 已汇报 ' + (p.reports || 0) + ' 次' + nextReport
            r.meta.style.color = dueReport ? '#fbbf24' : 'rgba(148,163,184,.8)'
            r.bar.style.width = pct.toFixed(1) + '%'
            r.bar.style.background = accent
          }
          for (var key in rows) {
            if (!keep[key]) {
              var dead = rows[key]
              if (dead.root.parentNode) dead.root.parentNode.removeChild(dead.root)
              delete rows[key]
            }
          }
          idleEl.style.display = show.length ? 'none' : 'block'
        }
      
        function paint() {
          if (MY_GENERATION !== window.__progressEtaRetire) return
          if (window.__progressEtaDisabledByHost) return
          var node = ensureCard()
          enforceSingle()
          var plans = state && Array.isArray(state.plans) ? state.plans : []
          var live = plans.filter(function (p) { return p && p.done !== true })
      
          if (isHiddenNow() || (!live.length && settings.idle === false)) {
            node.style.display = 'none'
            // 注意：这里**不能** closePanel()。刚点开设置、state 还没拉回来（或本来就空闲）
            // 时把面板关掉，就是用户看到的「点开一闪就没了」。
            return
          }
          node.style.display = 'block'
          var now = Date.now()
          clockEl.textContent = clock(now)
          syncRows(live, now)
        }
      
        // 插件被停用后所有 /__progress-eta/* 会变 404：连续两次失败就自己拆掉。
        var fails = 0
      
        function selfDestruct() {
          try {
            window.__progressEtaDisabledByHost = true
            if (window.__progressEtaTimers) {
              for (var i = 0; i < window.__progressEtaTimers.length; i += 1) {
                try { clearInterval(window.__progressEtaTimers[i]) } catch (e) {}
              }
              window.__progressEtaTimers = []
            }
            var nodes = document.querySelectorAll(
              '#__progressEtaOverlay,[data-progress-eta="overlay"],[data-progress-eta="panel"],[data-progress-eta="card"]',
            )
            for (var j = 0; j < nodes.length; j += 1) {
              if (nodes[j].parentNode) nodes[j].parentNode.removeChild(nodes[j])
            }
            window.__progressEtaOverlay = true
            window.__progressEtaOverlayVersion = VERSION
          } catch (e) {}
        }
      
        function load() {
          if (MY_GENERATION !== window.__progressEtaRetire) return
          if (window.__progressEtaDisabledByHost) return
          try {
            try {
              var beatUrl = (CFG.beatUrl || '/__progress-eta/beat') + '?v=' + encodeURIComponent(VERSION)
              if (typeof fetch === 'function') fetch(beatUrl, { credentials: 'same-origin', cache: 'no-store' }).catch(function () {})
            } catch (e) {}
            fetch(STATE_URL, { credentials: 'same-origin', cache: 'no-store' })
              .then(function (r) {
                if (r && r.ok) {
                  fails = 0
                  return r.json()
                }
                fails += 1
                if (fails >= 2) selfDestruct()
                return null
              })
              .then(function (json) {
                if (json) {
                  state = json
                  paint()
                }
              })
              .catch(function () {
                fails += 1
                if (fails >= 2) selfDestruct()
              })
          } catch (e) {}
        }
      
        function boot() {
          ensureHost()
          buildCard()
          loadSettings()
          load()
          window.__progressEtaTimers.push(setInterval(load, POLL_MS))
          window.__progressEtaTimers.push(setInterval(paint, 250))
          window.addEventListener('resize', function () { paint() })
          document.addEventListener('visibilitychange', function () {
            if (!document.hidden) {
              load()
              paint()
            }
          })
        }
      
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', boot)
        } else {
          boot()
        }
      })()
      
    } catch (error) {
      if (typeof console !== 'undefined' && console.error) console.error('[progress-eta] overlay failed', error)
    }
  }

  // 只在版本对不上时才重跑；版本一致就什么都不做。
  // 旧实现每 400ms 无条件 __teardown() + 重跑，等于把卡片和定时器反复重建，
  // 表现就是一屏弹窗疯狂闪烁。
  function __ensure() {
    try {
      // 宿主停用插件后浮层会自己拆掉并留下这个标记；重新启用后要能自己回来。
      if (window.__progressEtaDisabledByHost) {
        fetch('/__progress-eta/state', { credentials: 'same-origin', cache: 'no-store' })
          .then(function (r) {
            if (!r || !r.ok) return null
            window.__progressEtaDisabledByHost = false
            window.__progressEtaOverlay = null
            window.__progressEtaOverlayVersion = null
            __runOverlay()
            return null
          })
          .catch(function () {})
        return
      }
      if (window.__progressEtaOverlayVersion === VERSION) return
      __runOverlay()
    } catch (error) {
      /* 忽略 */
    }
  }

  try { __beat('client-1.6.0') } catch (error) {}
  __ensure()
  // 600ms 一次：页面里可能还残留宿主启动时固化的旧注入行（1.4.x），它们各跑一份
  // 旧浮层。旧版本每 2 秒会把自己的版本号写回去，所以这里要更快地把版本抢回来，
  // 抢回来后再由 overlay 内部的代际号让旧实例停止绘制。
  try { setInterval(__ensure, 600) } catch (error) {}
  try { __beat('mounted-1.6.0') } catch (error) {}

    module.exports.inject = []
    module.exports.apply = function () {
      return function () {}
    }
    return module.exports
  },
})
