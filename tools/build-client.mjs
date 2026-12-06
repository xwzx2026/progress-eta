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
${overlay
  .split('\n')
  .map((line) => '      ' + line)
  .join('\n')}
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

  try { __beat('client-${version}') } catch (error) {}
  __ensure()
  // 600ms 一次：页面里可能还残留宿主启动时固化的旧注入行（1.4.x），它们各跑一份
  // 旧浮层。旧版本每 2 秒会把自己的版本号写回去，所以这里要更快地把版本抢回来，
  // 抢回来后再由 overlay 内部的代际号让旧实例停止绘制。
  try { setInterval(__ensure, 600) } catch (error) {}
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
