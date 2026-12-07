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

  var VERSION = '2.2.0'
  var LOCK = '__progressEtaSingleton'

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
        var VERSION = '2.2.0'
      
        /**
         * 严格的页面级单例。核心思路：**不跟任何旧版本协商**。
         *
         * 1.4 ~ 1.7 都靠 window.__progressEtaOverlay / __progressEtaOverlayVersion /
         * __progressEtaRetire 这几个全局变量互相「商量」谁该画。问题是不同版本的判定规则
         * 不一样：老版本看到版本号对不上就重跑，新版本又把自己写回去 —— 两边轮流重画，
         * 永远停不下来，表现就是满屏卡片疯狂闪烁，齿轮也点不中。
         *
         * 现在改成：新实例启动时，把这三个变量改成「一读就抛错」的属性。旧代码读写它们
         * 都会抛异常，被它们自己的 try/catch 吞掉，于是它们既不画卡片，也不会觉得自己
         * 该重启。新代码完全不读这三个变量，只用下面这个只属于自己的锁。
         */
        var LOCK = '__progressEtaSingleton'
        if (window[LOCK] === VERSION) return
        // 先把锁拿到手，再把它变成「读得到我的版本号、但谁也别想改」的属性。
        // 这样老版本（1.8.0 起都有这行 `window[LOCK] = VERSION`）一写就抛错，
        // 整个 IIFE 在画第一帧之前就死掉 —— 不会再出现「老版本 2 秒后又把锁抢回去」
        // 的无限 ping-pong（那正是闪烁的根因）。
        // configurable: false 是关键：老版本的 client.js 守护循环想 defineProperty 抢锁也会失败。
        try {
          Object.defineProperty(window, LOCK, {
            configurable: false,
            get: function () { return VERSION },
            set: function () { throw new Error('progress-eta: singleton lock') },
          })
        } catch (e) {
          window[LOCK] = VERSION
        }
      
        // 让旧版本的协商变量彻底失效：getter/setter 都抛错。
        function poison(name) {
          try {
            Object.defineProperty(window, name, {
              configurable: true,
              get: function () { throw new Error('progress-eta: retired') },
              set: function () { throw new Error('progress-eta: retired') },
            })
          } catch (e) {
            try { window[name] = undefined } catch (e2) {}
          }
        }
        poison('__progressEtaOverlay')
        poison('__progressEtaOverlayVersion')
        poison('__progressEtaRetire')
      
        // 上一代实例注册的定时器如果还活着，能清就清掉（拿不到就算了，代际号会让它自己停）。
        try {
          var stale = window.__progressEtaTimers
          if (stale && typeof stale.length === 'number') {
            for (var ti = 0; ti < stale.length; ti += 1) {
              try { clearInterval(stale[ti]) } catch (e) {}
            }
          }
        } catch (e) {}
        var myTimers = []
        Object.defineProperty(window, '__progressEtaTimers', {
          configurable: true,
          get: function () { return myTimers },
          set: function () {},
        })
      
        // 这一代实例的代际号。旧实例（1.6/1.7）读 __progressEtaRetire 会抛错直接停手；
        // 本实例内部用它判断自己是否已经被更晚启动的实例取代。
        var MY_GENERATION = VERSION
        window.__progressEtaBootGeneration = VERSION
        function staleGeneration() {
          return window.__progressEtaBootGeneration !== MY_GENERATION
        }
      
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
        var editing = false
        var clockEl = null
        var bodyEl = null
        var idleEl = null
        var skewMs = 0 // 服务端时钟 - 本机时钟，用于消除两边时间差
        var rows = Object.create(null) // planId -> { root, title, headline, meta, bar }
      
        /** 以宿主时钟为准的「现在」；没拿到快照前退回本机时间。 */
        function nowMs() {
          return Date.now() + skewMs
        }
      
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
      
        /**
         * 卡片缩放后的真实占位。
         * 关键：transform: scale() **不改变** offsetWidth/offsetHeight，只改视觉尺寸。
         * 旧版用 offsetWidth 夹边界，放大到 160% 时右侧、下侧会各溢出约 60% 的宽度，
         * 表现就是「卡片超出窗口、右上角的 ⚙ 被切掉、点不到也就没法进入拖动模式」。
         * 必须用 getBoundingClientRect() 的缩放后尺寸来算。
         */
        function visualSize(node) {
          var r = null
          try { r = node.getBoundingClientRect() } catch (e) { r = null }
          var w = (r && r.width) || node.offsetWidth || 280
          var h = (r && r.height) || node.offsetHeight || 120
          return { w: w, h: h }
        }
      
        function applyPosition(node) {
          var margin = 16
          var vw = window.innerWidth || document.documentElement.clientWidth || 1024
          var vh = window.innerHeight || document.documentElement.clientHeight || 768
          var size = visualSize(node)
          // 窗口比卡片还小时，maxX/maxY 退化成 margin，至少保证左上角还在视野里。
          var maxX = Math.max(margin, vw - size.w - margin)
          var maxY = Math.max(margin, vh - size.h - margin)
          if (settings.x != null && settings.y != null) {
            // 夹紧后把合法值写回 settings：下次保存、重绘都以它为准，
            // 不会因为上次在更大窗口里存下的坐标而在小窗口里又飘出去。
            var x = clamp(Number(settings.x) || 0, margin, maxX)
            var y = clamp(Number(settings.y) || 0, margin, maxY)
            settings.x = x
            settings.y = y
            node.style.left = x + 'px'
            node.style.top = y + 'px'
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
      
        /**
         * 交互模式：
         * - 平时（editing === false）：整张卡片 pointer-events: none，鼠标直接穿透到下面的聊天界面，
         *   只有右上角那个小齿轮仍然可点（子元素单独设 auto，父级 none 不影响子元素）。
         * - 设置模式（editing === true）：卡片恢复可点、可拖动，调完位置点「完成」退出。
         */
        function applyInteractivity() {
          if (!card) return
          card.style.pointerEvents = editing ? 'auto' : 'none'
          card.style.cursor = editing ? 'grab' : 'default'
          card.style.borderColor = editing ? 'rgba(59,130,246,.85)' : 'rgba(148,163,184,.28)'
          card.style.boxShadow = editing
            ? '0 0 0 2px rgba(59,130,246,.45), 0 8px 24px rgba(0,0,0,.28)'
            : '0 8px 24px rgba(0,0,0,.28)'
          var gear = card.querySelector('[data-eta-gear]')
          if (gear) gear.style.opacity = editing ? '1' : '0.55'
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
      
        /** 进入设置模式：卡片变可点/可拖，并弹出面板。 */
        function enterEditing() {
          editing = true
          applyInteractivity()
          openPanel()
        }
      
        /** 退出设置模式：卡片回到鼠标穿透状态。 */
        function exitEditing() {
          editing = false
          closePanel()
          applyInteractivity()
          if (editing !== true) saveSettings()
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
            // 缩放会改变视觉尺寸，必须重新夹一次边界，否则放大后右下角会顶出窗口。
            if (key === 'scale') applyPosition(card || ensureCard())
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
            // 面板尺寸是固定的（264 + 左右 padding 32 ≈ 300 宽，内容约 340 高）。
            // 旧版夹在 innerWidth-280 / innerHeight-380，1280×800 以下的窗口里会露出屏幕外，
            // 用户就找不到「完成」按钮、以为设置点不开。
            var panelW = 300
            var panelH = 360
            var vw = window.innerWidth || document.documentElement.clientWidth || 1024
            var vh = window.innerHeight || document.documentElement.clientHeight || 768
            panel.style.right = 'auto'
            panel.style.bottom = 'auto'
            panel.style.left = clamp(settings.x + 20, 8, Math.max(8, vw - panelW - 8)) + 'px'
            panel.style.top = clamp(settings.y, 8, Math.max(8, vh - panelH - 8)) + 'px'
          }
      
          var title = document.createElement('div')
          title.style.cssText = 'font-size:13px;font-weight:600;margin-bottom:2px'
          title.textContent = '进度时钟设置'
          var sub = document.createElement('div')
          sub.style.cssText = 'font-size:11px;color:rgba(148,163,184,.75);margin-bottom:6px'
          sub.textContent = '现在卡片可拖动，把位置摆好后点「完成」'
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
          }))
          posRow.appendChild(button('收起 5 分钟', function () {
            try {
              window.sessionStorage.setItem(HIDE_KEY, String(Date.now() + HIDE_MAX_MS))
            } catch (e) {}
            editing = false
            closePanel()
            paint()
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
          foot.appendChild(button('完成', exitEditing, true))
          panel.appendChild(foot)
      
          ;(document.body || document.documentElement).appendChild(panel)
        }
      
        // ---------- 卡片（只建一次） ----------
      
        function buildCard() {
          ensureHost()
          card = document.createElement('div')
          card.setAttribute('data-progress-eta', 'card')
          card.style.cssText =
            'position:fixed;z-index:2147483000;pointer-events:none;cursor:default;' +
            'min-width:200px;max-width:296px;padding:10px 12px;border-radius:12px;' +
            'background:rgba(15,23,42,.92);border:1px solid rgba(148,163,184,.28);' +
            'box-shadow:0 8px 24px rgba(0,0,0,.28);backdrop-filter:blur(8px);' +
            'font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;color:#e2e8f0;' +
            'user-select:none;-webkit-user-select:none;transition:border-color .15s,box-shadow .15s'
      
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
          gear.title = '调整位置 / 透明度 / 缩放'
          gear.textContent = '⚙'
          gear.style.cssText =
            'pointer-events:auto;cursor:pointer;font-size:12px;line-height:1;color:#cbd5e1;' +
            'background:rgba(148,163,184,.16);border:1px solid rgba(148,163,184,.4);' +
            'border-radius:6px;padding:1px 5px;white-space:nowrap;transition:opacity .15s'
          gear.addEventListener('pointerdown', function (ev) { ev.stopPropagation() })
          gear.addEventListener('click', function (ev) {
            ev.stopPropagation()
            ev.preventDefault()
            enterEditing()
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
            if (!editing) return
            if (ev.button !== 0) return
            if (ev.target && ev.target.closest && ev.target.closest('[data-eta-gear]')) return
            var rect = card.getBoundingClientRect()
            dragging = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top }
            card.style.cursor = 'grabbing'
            try { card.setPointerCapture(ev.pointerId) } catch (e) {}
          })
          card.addEventListener('pointermove', function (ev) {
            if (!editing || !dragging) return
            // 拖动时就夹紧：卡片不能被拖出窗口，否则 ⚙ 跑到屏幕外就再也点不到了。
            var margin = 16
            var size = visualSize(card)
            var vw = window.innerWidth || document.documentElement.clientWidth || 1024
            var vh = window.innerHeight || document.documentElement.clientHeight || 768
            var maxX = Math.max(margin, vw - size.w - margin)
            var maxY = Math.max(margin, vh - size.h - margin)
            settings.x = clamp(ev.clientX - dragging.dx, margin, maxX)
            settings.y = clamp(ev.clientY - dragging.dy, margin, maxY)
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
          applyInteractivity()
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
              headline = '⏸ 等待你 · 还剩 ' + dur(left)
            } else {
              headline = (overdue ? '⚠️ 已超时 ' : '⏳ 还剩 ') + dur(left)
            }
            var pct = Math.max(0, Math.min(100, (left / Math.max(1, p.deadline_at - p.started_at)) * 100))
            r.title.textContent = p.title == null ? '' : String(p.title)
            r.headline.textContent = headline
            r.headline.style.color = tone
            r.meta.textContent =
              (paused ? '计时已暂停 · ' : '') +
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
          if (staleGeneration()) return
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
          var now = nowMs()
          clockEl.textContent = clock(now)
          syncRows(live, now)
        }
      
        // 插件被停用后所有 /__progress-eta/* 会变 404：连续两次失败就自己拆掉。
        var fails = 0
      
        function selfDestruct() {
          try {
            window.__progressEtaDisabledByHost = true
            for (var i = 0; i < myTimers.length; i += 1) {
              try { clearInterval(myTimers[i]) } catch (e) {}
            }
            myTimers.length = 0
            var nodes = document.querySelectorAll(
              '#__progressEtaOverlay,[data-progress-eta="overlay"],[data-progress-eta="panel"],[data-progress-eta="card"]',
            )
            for (var j = 0; j < nodes.length; j += 1) {
              if (nodes[j].parentNode) nodes[j].parentNode.removeChild(nodes[j])
            }
            // 释放单例锁，插件重新启用后 __ensure 才能把浮层拉起来。
            try { delete window[LOCK] } catch (e) {}
          } catch (e) {}
        }
      
        function load() {
          if (staleGeneration()) return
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
                  // 用宿主的 now 校正本机时钟偏差：两边差几百毫秒也会让倒计时跳字，
                  // 差到分钟级就会显示成「还剩 24 小时」那种离谱数字。
                  if (typeof json.now === 'number' && isFinite(json.now)) {
                    var measured = json.now - Date.now()
                    skewMs = Math.abs(measured) > 2000 ? measured : 0
                  }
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
          // 双保险：就算启动瞬间被更晚的实例顶掉，也不要建卡片。
          if (staleGeneration()) return
          ensureHost()
          buildCard()
          loadSettings()
          load()
          myTimers.push(setInterval(load, POLL_MS))
          myTimers.push(setInterval(paint, 250))
          window.addEventListener('resize', function () {
            // 窗口变小后原来的坐标可能越界，重算一次再画。
            applyPosition(card || ensureCard())
            paint()
          })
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

  // 只有「锁不是我」时才重跑；锁是我说明浮层已经活着，什么都不做。
  // 注意：这里**不能**读写 __progressEtaOverlay / __progressEtaOverlayVersion /
  // __progressEtaRetire —— 1.8.0 起它们被故意做成一读就抛错，用来让 1.4~1.7 的旧实例闭嘴。
  function __ensure() {
    try {
      // 宿主停用插件后浮层会自己拆掉并释放锁；重新启用后要能自己回来。
      if (window.__progressEtaDisabledByHost) {
        fetch('/__progress-eta/state', { credentials: 'same-origin', cache: 'no-store' })
          .then(function (r) {
            if (!r || !r.ok) return null
            window.__progressEtaDisabledByHost = false
            __runOverlay()
            return null
          })
          .catch(function () {})
        return
      }
      if (window[LOCK] === VERSION) return
      __runOverlay()
    } catch (error) {
      /* 忽略 */
    }
  }

  try { __beat('client-2.2.0') } catch (error) {}
  __ensure()
  // 2 秒一次兜底：只在锁丢失（被卸载/被旧版清掉）时才重跑，正常情况这里是空转。
  try { setInterval(__ensure, 2000) } catch (error) {}
  try { __beat('mounted-2.2.0') } catch (error) {}

    module.exports.inject = []
    module.exports.apply = function () {
      return function () {}
    }
    return module.exports
  },
})
