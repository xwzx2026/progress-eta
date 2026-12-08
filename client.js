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

  var VERSION = '2.6.1'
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
        var VERSION = '2.6.1'
      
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
      
        /**
         * 版本比较：a 比 b 新返回 >0，相同返回 0，旧返回 <0。
         * 只比较点分数字段，够用（1.9.0 < 2.3.3 < 2.10.0）。
         */
        function cmpVersion(a, b) {
          var pa = String(a || '0').split('.')
          var pb = String(b || '0').split('.')
          for (var i = 0; i < Math.max(pa.length, pb.length); i += 1) {
            var na = parseInt(pa[i], 10) || 0
            var nb = parseInt(pb[i], 10) || 0
            if (na !== nb) return na - nb
          }
          return 0
        }
      
        var prevLock = ''
        try { prevLock = String(window[LOCK] || '') } catch (e) { prevLock = '' }
      
        /**
         * 强制升级：2.2.0 用 configurable:false 占了锁，之后任何新脚本都改不了它，
         * 页面就会永远停在旧版本（用户看到的症状就是「设置里没有『移动位置』按钮」）。
         * client.js 的守护循环发现锁比自己的版本旧时，会置 __progressEtaForceUpgrade，
         * 我们据此跳过锁检查：先把旧卡片/旧面板从 DOM 里摘掉，再接管绘制。
         * 旧实例即便还在跑定时器，也只是往已脱离文档的节点写文字，屏幕上看不见。
         */
        var FORCE_UPGRADE = false
        try { FORCE_UPGRADE = !!window.__progressEtaForceUpgrade } catch (e) { FORCE_UPGRADE = false }
      
        if (prevLock === VERSION && !FORCE_UPGRADE) return
        // 页面上已有更高版本在跑 —— 我是老脚本（比如宿主启动时固化的旧注入行），直接退场。
        // 这条规则是「最高版本独占」，所以不会出现两个版本互相抢锁的 ping-pong。
        if (prevLock && cmpVersion(prevLock, VERSION) > 0) return
        if (FORCE_UPGRADE) {
          try {
            var staleNodes = document.querySelectorAll('[data-progress-eta]')
            for (var sn = staleNodes.length - 1; sn >= 0; sn -= 1) {
              var node = staleNodes[sn]
              if (node && node.parentNode) node.parentNode.removeChild(node)
            }
          } catch (e) {}
        }
        // 关键：锁必须是 configurable: true。旧版用 configurable:false 抢锁，谁先占住谁
        // 永远赢——升级后用户不刷新就永远卡在旧版本（2.2.0 卡了整晚就是这么来的）。
        // 现在允许更新版本重定义，同时 setter 仍然是「一写就抛」，旧版 `window[LOCK]=VERSION`
        // 的写法照样抢不走。
        try {
          Object.defineProperty(window, LOCK, {
            configurable: true,
            get: function () { return VERSION },
            set: function () { throw new Error('progress-eta: singleton lock') },
          })
        } catch (e) {
          try { window[LOCK] = VERSION } catch (e2) {}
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
        var REPORT_URL = CFG.reportUrl || '/__progress-eta/report'
        var POLL_MS = CFG.pollMs || 3000
      
        var DEFAULTS = { x: null, y: null, opacity: 0.92, scale: 1, hidden: false, idle: true, autoReportMinutes: 0 }
      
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
        var moveMode = false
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
      
        /**
         * 视口尺寸（CSS 像素）。
         * Electron 在 125%/150% 缩放下 innerWidth 和物理像素差很多，而卡片坐标就是 CSS 像素，
         * 所以必须用 innerWidth；再用 visualViewport 兜底（页面被缩放时它会比 innerWidth 更准）。
         */
        function viewport() {
          var vw = window.innerWidth || document.documentElement.clientWidth || 1024
          var vh = window.innerHeight || document.documentElement.clientHeight || 768
          var vv = window.visualViewport
          if (vv && vv.width > 0 && vv.height > 0) {
            vw = Math.min(vw, Math.round(vv.width))
            vh = Math.min(vh, Math.round(vv.height))
          }
          return { w: vw, h: vh }
        }
      
        var lastClamped = { x: null, y: null }
      
        function applyPosition(node) {
          if (!node) return
          var margin = 16
          var vp = viewport()
          var size = visualSize(node)
          // 窗口比卡片还小时，maxX/maxY 退化成 margin，至少保证左上角还在视野里。
          var maxX = Math.max(margin, vp.w - size.w - margin)
          var maxY = Math.max(margin, vp.h - size.h - margin)
          if (settings.x != null && settings.y != null) {
            // 夹紧后把合法值写回 settings：下次保存、重绘都以它为准，
            // 不会因为上次在更大窗口里存下的坐标而在小窗口里又飘出去。
            var x = clamp(Number(settings.x) || 0, margin, maxX)
            var y = clamp(Number(settings.y) || 0, margin, maxY)
            var moved = lastClamped.x == null || Math.abs(lastClamped.x - x) > 1 || Math.abs(lastClamped.y - y) > 1
            var overshoot = Math.abs(x - (Number(settings.x) || 0)) > 1 || Math.abs(y - (Number(settings.y) || 0)) > 1
            settings.x = x
            settings.y = y
            lastClamped.x = x
            lastClamped.y = y
            node.style.left = x + 'px'
            node.style.top = y + 'px'
            node.style.right = 'auto'
            node.style.bottom = 'auto'
            node.style.transformOrigin = 'top left'
            // 坐标被修过（窗口变小 / 缩放变大）时顺手落盘，免得下次刷新又飘回外面。
            if (overshoot && moved) saveSettings()
          } else {
            lastClamped.x = null
            lastClamped.y = null
            node.style.left = 'auto'
            node.style.top = 'auto'
            node.style.right = margin + 'px'
            node.style.bottom = margin + 'px'
            node.style.transformOrigin = 'bottom right'
          }
        }
      
        function applyLook(node) {
          node.style.opacity = String(clamp(settings.opacity, 0.15, 1))
          node.style.transform = 'scale(' + clamp(settings.scale, 0.6, 1.6) + ')'
          // transformOrigin 由 applyPosition 统一处理（有坐标=top left，无坐标=bottom right），
          // 否则缩放后右下角会朝窗口外扩，夹紧算出来的合法坐标也会被视觉上顶出去。
        }
      
        /**
         * 交互模式：
         * - 平时（editing === false）：整张卡片 pointer-events: none，鼠标直接穿透到下面的聊天界面，
         *   只有右上角那个小齿轮仍然可点（子元素单独设 auto，父级 none 不影响子元素）。
         * - 设置模式（editing === true）：卡片恢复可点、可拖动，调完位置点「完成」退出。
         */
        function applyInteractivity() {
          if (!card) return
          card.style.pointerEvents = moveMode ? 'auto' : 'none'
          card.style.cursor = moveMode ? 'grab' : 'default'
          card.style.borderColor = moveMode ? 'rgba(59,130,246,.85)' : 'rgba(148,163,184,.28)'
          card.style.boxShadow = moveMode
            ? '0 0 0 2px rgba(59,130,246,.45), 0 8px 24px rgba(0,0,0,.28)'
            : '0 8px 24px rgba(0,0,0,.28)'
          var gear = card.querySelector('[data-eta-gear]')
          if (gear) gear.style.opacity = moveMode || editing ? '1' : '0.55'
          // 「移动位置」按钮始终可见（这是用户要求的入口），移动模式下文字变成「完成」。
          var moveBtn = card.querySelector('[data-eta-move]')
          if (moveBtn) {
            moveBtn.textContent = moveMode ? '完成' : '移动位置'
            moveBtn.title = moveMode ? '停止拖动并保存位置' : '点一下后拖动卡片，再点一下完成'
            moveBtn.style.background = moveMode ? 'rgba(34,197,94,.35)' : 'rgba(59,130,246,.28)'
            moveBtn.style.borderColor = moveMode ? 'rgba(134,239,172,.75)' : 'rgba(147,197,253,.55)'
          }
          // 旧版这里的提示条已经删除：移动模式下不再多出一行文字，卡片尺寸恒定。
        }
      
        /** 点「移动位置」进入移动模式：收起面板，让卡片可拖。 */
        function startMoving() {
          moveMode = true
          closePanel()
          applyInteractivity()
        }
      
        /** 设置面板里的「完成」：退出移动模式与设置面板，恢复穿透并保存。 */
        function finishEditing() {
          editing = false
          moveMode = false
          closePanel()
          applyInteractivity()
          saveSettings()
        }
      
        /**
         * 「📣 汇报」：调宿主的 /__progress-eta/report，由宿主起一个子智能体读取
         * 计划状态、把播报写进主会话。按钮上给出「汇报中…/已汇报/失败」的即时反馈。
         */
        var reportBusy = false
        /**
         * 2.6.0：不再「一触发就显示成功」。
         * 宿主立刻返回一个 jobId，真实成败由子智能体激活的 Promise 决定（几秒后才落定），
         * 这里轮询 /__progress-eta/report-status 把真实结果显示在按钮上。
         */
        function requestReport(btn) {
          if (reportBusy) return
          reportBusy = true
          var old = btn.textContent
          btn.textContent = '汇报中…'
          btn.style.opacity = '0.6'
          var timer = null
          var done = function (text, ok) {
            reportBusy = false
            if (timer) { clearInterval(timer); timer = null }
            btn.textContent = text
            btn.style.color = ok ? '#86efac' : '#fca5a5'
            btn.style.opacity = '1'
            setTimeout(function () {
              btn.textContent = old
              btn.style.color = ''
              btn.style.opacity = '1'
            }, 4200)
          }
          var pollStatus = function (jobId, tries) {
            if (tries > 60) { done('✗ 超时', false); return }
            fetch((CFG.reportStatusUrl || '/__progress-eta/report-status') + '?id=' + encodeURIComponent(jobId), {
              credentials: 'same-origin',
              cache: 'no-store',
            })
              .then(function (r) { return r.ok ? r.json() : null })
              .then(function (s) {
                if (!s) { done('✗ 状态读取失败', false); return }
                if (s.state === 'ok') { done('✓ 已汇报', true); return }
                if (s.state === 'pending') { timer = setTimeout(function () { pollStatus(jobId, tries + 1) }, 900); return }
                done('✗ ' + (s.error || '失败'), false)
              })
              .catch(function () { done('✗ 网络错误', false) })
          }
          try {
            fetch(CFG.reportUrl || '/__progress-eta/report', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ reason: 'manual' }),
            })
              .then(function (r) { return r.ok ? r.json() : r.json().catch(function () { return null }) })
              .then(function (json) {
                if (!json) { done('✗ 失败', false); return }
                if (json.ok && json.jobId) { pollStatus(json.jobId, 0); return }
                if (json.ok) { done('✓ 已触发', true); return }
                done('✗ ' + (json.error || '失败'), false)
              })
              .catch(function () { done('✗ 网络错误', false) })
          } catch (e) {
            done('✗ 失败', false)
          }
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
      
        /**
         * 子智能体自检框（2.6.0）。
         * 两行状态 + 一个「帮我打开」按钮：
         *  - 运行时：自动汇报 / eta_delegate 靠它。没有就红字说明。
         *  - 工具面：主智能体自己开子智能体（subagent 工具）靠它。没有就给按钮。
         */
        function buildSubagentBox() {
          var box = document.createElement('div')
          box.setAttribute('data-eta-subagents', '1')
          box.style.cssText =
            'margin:10px 0 8px;padding:8px 10px;border-radius:9px;font-size:11px;line-height:1.5;' +
            'background:rgba(30,41,59,.55);border:1px solid rgba(148,163,184,.25);color:#cbd5e1'
          var head = document.createElement('div')
          head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:3px'
          var name = document.createElement('span')
          name.textContent = '子智能体'
          name.style.cssText = 'font-weight:600;color:#e2e8f0'
          var stateEl = document.createElement('span')
          stateEl.setAttribute('data-eta-subagents-state', '1')
          stateEl.style.cssText = 'font-size:10px;color:#93c5fd'
          stateEl.textContent = '检测中…'
          head.appendChild(name)
          head.appendChild(stateEl)
          box.appendChild(head)
          var detail = document.createElement('div')
          detail.setAttribute('data-eta-subagents-detail', '1')
          detail.style.cssText = 'font-size:10px;color:rgba(148,163,184,.8);line-height:1.45'
          box.appendChild(detail)
          var enable = document.createElement('button')
          enable.type = 'button'
          enable.setAttribute('data-eta-subagents-enable', '1')
          enable.textContent = '帮我打开子智能体工具'
          enable.style.cssText =
            'margin-top:6px;display:none;width:100%;box-sizing:border-box;padding:5px 8px;border-radius:7px;' +
            'font-size:11px;cursor:pointer;color:#e2e8f0;background:rgba(59,130,246,.3);' +
            'border:1px solid rgba(147,197,253,.6)'
          enable.addEventListener('mousedown', function (ev) { ev.preventDefault() })
          enable.addEventListener('click', function (ev) {
            ev.preventDefault()
            ev.stopPropagation()
            enable.disabled = true
            enable.textContent = '正在开启…'
            fetch(CFG.subagentsEnableUrl || '/__progress-eta/subagents-enable', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            })
              .then(function (r) { return r.json() })
              .then(function (json) {
                enable.textContent = json && json.ok ? '✓ 已开启，刷新页面生效' : '✗ ' + ((json && json.error) || '开启失败')
                setTimeout(loadSubagents, 800)
              })
              .catch(function () {
                enable.textContent = '✗ 网络错误'
                enable.disabled = false
              })
          })
          box.appendChild(enable)
          // 面板每次打开都重查一次，不要把旧状态一直挂着。
          setTimeout(loadSubagents, 0)
          return box
        }
      
        function loadSubagents() {
          var box = panel && panel.querySelector('[data-eta-subagents]')
          if (!box) return
          var stateEl = box.querySelector('[data-eta-subagents-state]')
          var detail = box.querySelector('[data-eta-subagents-detail]')
          var enable = box.querySelector('[data-eta-subagents-enable]')
          fetch(CFG.subagentsUrl || '/__progress-eta/subagents', { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : null })
            .then(function (json) {
              if (!json) return
              var rt = json.runtime || {}
              var tools = json.tools || {}
              var runtimeOk = rt.canStart === true
              if (!runtimeOk) {
                stateEl.textContent = '✗ 运行时不可用'
                stateEl.style.color = '#fca5a5'
                detail.textContent = '自动汇报需要宿主的子智能体运行时：' + (rt.error || '未检测到可启动的 provider') +
                  '。请在「已安装插件」里启用 subagent-spawn-in-process。'
                enable.style.display = 'none'
                return
              }
              if (tools.enabled === false) {
                stateEl.textContent = '○ 工具未开'
                stateEl.style.color = '#fbbf24'
                detail.textContent = '自动汇报可以用了（运行时正常）。但主智能体还不能自己开子智能体——点下面按钮开启。'
                enable.style.display = tools.canEnable ? 'block' : 'none'
                return
              }
              stateEl.textContent = '✓ 已开启'
              stateEl.style.color = '#86efac'
              var names = (rt.providers || []).join(' / ')
              detail.textContent = '运行时与工具都可用' + (names ? '（provider：' + names + '），' : '，') + '自动汇报和 eta_delegate 都能跑。'
              enable.style.display = 'none'
            })
            .catch(function () {
              stateEl.textContent = '? 检测失败'
              stateEl.style.color = '#fca5a5'
            })
        }
      
        function closePanel() {
          if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
          panel = null
        }
      
        /** 进入设置：只开面板，卡片保持穿透。想拖位置得再点「移动位置」。 */
        function enterEditing() {
          editing = true
          moveMode = false
          applyInteractivity()
          openPanel()
        }
      
        /** 退出设置模式：卡片回到鼠标穿透状态。 */
        function exitEditing() {
          finishEditing()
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
          // 宿主页面可能有全局 button{position:absolute} 之类样式，会把这几个按钮钉到同一个坐标上
          // （症状：四个按钮重叠、点「移动位置」实际点到别的按钮）。这里把所有会影响布局的
          // 属性都用 inline 写死，彻底不依赖宿主 CSS。
          b.style.cssText =
            'position:static;left:auto;top:auto;right:auto;bottom:auto;float:none;' +
            'display:block;height:auto;min-height:0;max-height:none;min-width:0;max-width:none;' +
            'box-sizing:border-box;margin:0;line-height:1.2;white-space:nowrap;' +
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
            // 再点一次 ⚙ = 收起面板，同时退出设置态，别留一个「editing 为 true 但没面板」的幽灵状态。
            closePanel()
            editing = false
            moveMode = false
            applyInteractivity()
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
            // 2.5.0 加了「自动汇报」下拉和说明，面板变高了，这里跟着放大，
            // 否则小窗口里「完成」按钮会被夹到屏幕外，用户又要点不到。
            var panelH = 470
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
          sub.style.cssText = 'font-size:11px;color:rgba(148,163,184,.75);margin-bottom:6px;line-height:1.5'
          sub.textContent = '想挪位置：点卡片右上角的「移动位置」，拖动卡片摆好后，再点一下「完成」。'
          panel.appendChild(title)
          panel.appendChild(sub)
      
          panel.appendChild(slider('透明度', 'opacity', 0.15, 1, 0.01, function (v) { return Math.round(v * 100) + '%' }))
          panel.appendChild(slider('缩放', 'scale', 0.6, 1.6, 0.05, function (v) { return Math.round(v * 100) + '%' }))
      
          // 自动汇报：用户选了间隔后，只要有进行中的计划，宿主就每隔这么久起一个
          // 子智能体读状态、把播报写进主会话 —— 不打断主智能体干活。
          var autoRow = document.createElement('label')
          autoRow.style.cssText = 'display:block;margin:12px 0 4px;font-size:12px;color:#cbd5e1'
          var autoHead = document.createElement('div')
          autoHead.style.cssText = 'margin-bottom:4px;display:flex;justify-content:space-between;align-items:center'
          var autoName = document.createElement('span')
          autoName.textContent = '自动汇报'
          var autoNow = document.createElement('span')
          autoNow.style.cssText = 'font-size:11px;color:#93c5fd'
          autoHead.appendChild(autoName)
          autoHead.appendChild(autoNow)
          var select = document.createElement('select')
          select.setAttribute('data-eta-autoreport', '1')
          select.style.cssText =
            'width:100%;box-sizing:border-box;padding:4px 6px;border-radius:7px;font-size:12px;' +
            'background:rgba(30,41,59,.95);color:#e2e8f0;border:1px solid rgba(148,163,184,.4)'
          var options = [
            { v: 0, t: '无（关闭）' },
            { v: 1, t: '每 1 分钟' },
            { v: 3, t: '每 3 分钟' },
            { v: 5, t: '每 5 分钟' },
            { v: 10, t: '每 10 分钟' },
            { v: 30, t: '每 30 分钟' },
          ]
          var currentAuto = Number(settings.autoReportMinutes) || 0
          var matched = false
          for (var oi = 0; oi < options.length; oi += 1) {
            var opt = document.createElement('option')
            opt.value = String(options[oi].v)
            opt.textContent = options[oi].t
            if (options[oi].v === currentAuto) {
              opt.selected = true
              matched = true
            }
            select.appendChild(opt)
          }
          if (!matched) {
            // 设置文件里是一个非预设值：原样显示，别悄悄改掉用户的选择。
            var extra = document.createElement('option')
            extra.value = String(currentAuto)
            extra.textContent = '每 ' + currentAuto + ' 分钟'
            extra.selected = true
            select.appendChild(extra)
          }
          autoNow.textContent = currentAuto > 0 ? '开' : '关'
          select.addEventListener('change', function () {
            var v = Number(select.value) || 0
            settings.autoReportMinutes = v > 0 ? v : 0
            autoNow.textContent = v > 0 ? '开' : '关'
            saveSettings()
          })
          autoRow.appendChild(autoHead)
          autoRow.appendChild(select)
          panel.appendChild(autoRow)
          var autoHint = document.createElement('div')
          autoHint.style.cssText = 'font-size:10px;color:rgba(148,163,184,.7);line-height:1.4;margin:0 0 8px'
          autoHint.textContent = '开启后只要有任务在进行，就按这个间隔由子智能体自动汇报，汇报写进主会话，不会打断主智能体。'
          panel.appendChild(autoHint)
      
          // 子智能体自检：运行时（自动汇报依赖它）默认开着；工具面（主智能体自己开子智能体）
          // 默认关着。这里把两项都显示出来，缺工具面时给一个「帮我打开」按钮，
          // 用户点一下就走 /subagents-enable 自动启用，不用自己去翻插件列表。
          panel.appendChild(buildSubagentBox())
      
          var posRow = document.createElement('div')
          posRow.style.cssText = 'display:flex;gap:6px;margin:12px 0 8px'
          posRow.appendChild(button('移动位置', startMoving))
          posRow.appendChild(button('重置位置', function () {
            settings.x = null
            settings.y = null
            applyPosition(card || ensureCard())
            saveSettings()
          }))
          panel.appendChild(posRow)
      
          var hideRow = document.createElement('div')
          hideRow.style.cssText = 'display:flex;gap:6px;margin:0 0 8px'
          hideRow.appendChild(button('收起 5 分钟', function () {
            try {
              window.sessionStorage.setItem(HIDE_KEY, String(Date.now() + HIDE_MAX_MS))
            } catch (e) {}
            editing = false
            moveMode = false
            closePanel()
            applyInteractivity()
            paint()
          }))
          panel.appendChild(hideRow)
      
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
          foot.appendChild(button('完成', finishEditing, true))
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
      
          // 左侧：「进度时钟」四个字 + 紧挨着的「汇报」按钮（用户要求放在标题右边，
          // 不放进设置面板里，点一下就当场汇报，且不打断主智能体）。
          var left = document.createElement('span')
          left.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0'
      
          var label = document.createElement('span')
          label.style.cssText = 'font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:rgba(148,163,184,.85);white-space:nowrap'
          label.textContent = '进度时钟'
      
          var reportBtn = document.createElement('span')
          reportBtn.setAttribute('data-eta-report', '1')
          reportBtn.title = '让子智能体立刻汇报一次进度（写进主会话，不打断主智能体）'
          reportBtn.textContent = '📣 汇报'
          reportBtn.style.cssText =
            'pointer-events:auto;cursor:pointer;font-size:10px;line-height:1;color:#e2e8f0;' +
            'background:rgba(250,204,21,.18);border:1px solid rgba(250,204,21,.45);' +
            'border-radius:6px;padding:2px 6px;white-space:nowrap;transition:opacity .15s,background .15s'
          reportBtn.addEventListener('pointerdown', function (ev) { ev.stopPropagation() })
          reportBtn.addEventListener('click', function (ev) {
            ev.stopPropagation()
            ev.preventDefault()
            requestReport(reportBtn)
          })
      
          left.appendChild(label)
          left.appendChild(reportBtn)
      
          var right = document.createElement('span')
          right.style.cssText = 'display:flex;align-items:center;gap:6px'
      
          clockEl = document.createElement('span')
          clockEl.style.cssText = 'font-size:11px;color:rgba(148,163,184,.7);font-variant-numeric:tabular-nums'
      
          /**
           * 卡片上直接可见的「移动位置」按钮（2.4.0）。
           * 之前它只藏在 ⚙ 面板里，用户根本找不到；现在固定在右上角，
           * 点一下进入移动模式（卡片变为可拖动），再点一下（此时文字变成「完成」）退出并保存。
           */
          var moveBtn = document.createElement('span')
          moveBtn.setAttribute('data-eta-move', '1')
          moveBtn.title = '点一下后拖动卡片，再点一下完成'
          moveBtn.textContent = '移动位置'
          moveBtn.style.cssText =
            'pointer-events:auto;cursor:pointer;font-size:11px;line-height:1;color:#e2e8f0;' +
            'background:rgba(59,130,246,.28);border:1px solid rgba(147,197,253,.55);' +
            'border-radius:6px;padding:2px 7px;white-space:nowrap;transition:opacity .15s,background .15s'
          moveBtn.addEventListener('pointerdown', function (ev) { ev.stopPropagation() })
          moveBtn.addEventListener('click', function (ev) {
            ev.stopPropagation()
            ev.preventDefault()
            // 再点一次 = 完成：退出移动模式、保存位置、恢复鼠标穿透。
            if (moveMode) {
              finishEditing()
            } else {
              startMoving()
            }
          })
      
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
          right.appendChild(moveBtn)
          right.appendChild(gear)
          header.appendChild(left)
          header.appendChild(right)
          card.appendChild(header)
      
          bodyEl = document.createElement('div')
          card.appendChild(bodyEl)
      
          idleEl = document.createElement('div')
          idleEl.style.cssText = 'margin-top:6px;font-size:12px;color:rgba(148,163,184,.85)'
          idleEl.textContent = '空闲 · 当前没有进行中的计划'
          bodyEl.appendChild(idleEl)
      
          // 注意：这里**不再**放「移动中：拖到想要的位置…」那条提示。
          // 它只在移动模式出现，会把卡片撑高一截，用户拖完再退出时方框尺寸跳变，
          // 摆位置时非常难对齐。移动模式只用光标 + 按钮文字变化来提示。
      
          card.addEventListener('pointerdown', function (ev) {
            if (!moveMode) return
            if (ev.button !== 0) return
            if (ev.target && ev.target.closest && ev.target.closest('[data-eta-gear]')) return
            var rect = card.getBoundingClientRect()
            dragging = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top }
            card.style.cursor = 'grabbing'
            try { card.setPointerCapture(ev.pointerId) } catch (e) {}
          })
          card.addEventListener('pointermove', function (ev) {
            if (!moveMode || !dragging) return
            // 拖动时就夹紧：卡片不能被拖出窗口，否则 ⚙ 跑到屏幕外就再也点不到了。
            var margin = 16
            var size = visualSize(card)
            var vp = viewport()
            var maxX = Math.max(margin, vp.w - size.w - margin)
            var maxY = Math.max(margin, vp.h - size.h - margin)
            settings.x = clamp(ev.clientX - dragging.dx, margin, maxX)
            settings.y = clamp(ev.clientY - dragging.dy, margin, maxY)
            applyPosition(card)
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
          // 每帧都重新夹一次：窗口变小、缩放变化、行数变多导致卡片变高，都可能让上次
          // 存下的坐标越界。旧版只在 loadSettings/拖动时夹，于是「窗口改小后卡片飞到屏幕外」。
          applyPosition(node)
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

  function __cmpVersion(a, b) {
    var pa = String(a || '0').split('.')
    var pb = String(b || '0').split('.')
    for (var i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      var na = parseInt(pa[i], 10) || 0
      var nb = parseInt(pb[i], 10) || 0
      if (na !== nb) return na - nb
    }
    return 0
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
      var locked = ''
      try { locked = String(window[LOCK] || '') } catch (error) { locked = '' }
      if (locked === VERSION) return
      // 关键：页面里可能钉着一个「锁比我们旧」的实例（2.2.0 用 configurable:false 占了锁，
      // 之后谁也改不了）。这种情况下光重跑没有用 —— 新脚本会在锁检查处直接 return。
      // 置位 __progressEtaForceUpgrade，让 overlay 跳过锁检查、先摘掉旧卡片再接管。
      if (locked && __cmpVersion(locked, VERSION) < 0) {
        try { window.__progressEtaForceUpgrade = true } catch (error) {}
      }
      __runOverlay()
    } catch (error) {
      /* 忽略 */
    }
  }

  try { __beat('client-2.6.1') } catch (error) {}
  __ensure()
  // 2 秒一次兜底：只在锁丢失（被卸载/被旧版清掉）时才重跑，正常情况这里是空转。
  try { setInterval(__ensure, 2000) } catch (error) {}
  try { __beat('mounted-2.6.1') } catch (error) {}

    module.exports.inject = []
    module.exports.apply = function () {
      return function () {}
    }
    return module.exports
  },
})
