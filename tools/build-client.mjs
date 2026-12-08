/**
 * 生成 client.js：把 lib/overlay.iife.js 原样内联进客户端半。
 *
 * 为什么要内联：宿主进程内的模块缓存会让 /__progress-eta/overlay.js 一直返回
 * 旧脚本，而 client.js 是宿主每次页面加载时从磁盘读的。内联之后，改浮层
 * 只需重新生成 client.js + 刷新页面，不必重启宿主。
 *
 * 为什么要守护循环：页面里还可能残留宿主启动时固化的旧注入行（旧版脚本），
 * 它会抢同一个 window.__progressEtaOverlay 标记并把版本改回旧的。这里每 400ms
 * 检查一次版本，发现被抢就拆掉重跑，保证新版最终占住。
 *
 * 用法：node tools/build-client.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const overlay = readFileSync(join(root, 'lib', 'overlay.iife.js'), 'utf8')
const version = /var VERSION = '([^']+)'/.exec(overlay)?.[1] ?? '0.0.0'

const helpers = `
  var VERSION = '${version}'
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
${overlay
  .split('\n')
  .map((line) => '      ' + line)
  .join('\n')}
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

  try { __beat('client-${version}') } catch (error) {}
  __ensure()
  // 2 秒一次兜底：只在锁丢失（被卸载/被旧版清掉）时才重跑，正常情况这里是空转。
  try { setInterval(__ensure, 2000) } catch (error) {}
  try { __beat('mounted-${version}') } catch (error) {}
`

const head = `/**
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
${helpers}
    module.exports.inject = []
    module.exports.apply = function () {
      return function () {}
    }
    return module.exports
  },
})
`

writeFileSync(join(root, 'client.js'), head, 'utf8')
console.log('client.js generated; overlay version =', version, 'bytes =', head.length)
