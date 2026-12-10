/**
 * dsh-session-bettertoolbar —— 浏览器半区
 *
 * 在 Windows 标题栏的系统最小化按钮左侧画三个按钮：
 *   - 查找：打开/聚焦「在对话中查找」浮条（Ctrl+F），可在当前对话里搜索文本；
 *   - 刷新：快速白闪一下 → location.reload() → 「已刷新」提示；
 *   - 重启：遮罩「正在重启…」→ 宿主在进程树外拉起 worker → 客户端重开 → 「已重启」提示。
 *
 * 按钮用命令式 DOM 直接挂到 document.body（不依赖 React 槽位：
 * 本机早期试过 shell.overlay 渲染通知，出现过不可见的问题）。
 * 位置用 navigator.windowControlsOverlay 的 titlebar-area 计算。
 *
 * 查找条同样用命令式 DOM 挂在 body 上，不插入、不改写对话 DOM：
 * 命中高亮优先用 CSS Custom Highlight API（CSS.highlights + ::highlight(dsh-find)），
 * 不支持时降级为给文本节点包 <mark>（关闭时完全还原）。
 * 搜索范围只取当前对话的渲染文本（[data-conversation-content] / [data-chat-flow]），
 * 排除输入框、按钮、标题栏、侧边栏等交互 chrome。
 *
 * apply 与清理绝不抛。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-bettertoolbar',
  factory: () => {
    const LOG = '[session-bettertoolbar]'
    const ROUTE = '/session-bettertoolbar'
    const REFRESH_KEY = 'dsh-session-bettertoolbar:refresh-at'
    const TOAST_MS = 2400

    /**
     * 查找实现参数。命中与扫描都设上限：超长对话下重建必须保持在毫秒级，
     * 不能因为一次 Ctrl+F 把页面卡死。
     */
    const FIND_ALL_HIGHLIGHT = 'dsh-find'
    const FIND_CURRENT_HIGHLIGHT = 'dsh-find-current'
    const FIND_MAX_MATCHES = 500
    const FIND_MAX_TEXT_NODES = 20000
    const FIND_MAX_VISITED = 40000
    const FIND_MAX_CHARS = 2000000
    const FIND_MAX_MS = 60
    const FIND_INPUT_DELAY = 160
    const FIND_REFRESH_DELAY = 600
    const FIND_CHECK_DELAY = 1200
    const FIND_PULSE_MS = 900

    const TEXT = {
      refresh: '刷新',
      restart: '重启',
      refreshed: '已刷新',
      restarted: '已重启',
      restarting: '正在重启…',
      restartingHint: '客户端会自动重新打开',
      restartFailed: '重启失败',
      restartStuck: '重启似乎没生效，请查看插件日志',
      notSupported: '当前环境不支持重启（仅 DSH Desktop）'
    }

    /**
     * 查找条文案。DSH 的插件 `locale/*.json` 只承载插件市场的展示元数据
     * （`meta.title` / `meta.description`，见 dsh-app-boot/src/package-meta.ts），
     * 不会注入浏览器运行时文案；因此运行时文案按页面语言在 zh / en 两份字典里取。
     * locale/zh.json、locale/en.json 同步保留同一份文案供对照。
     */
    const FIND_TEXT = {
      zh: {
        button: '在对话中查找（Ctrl+F）',
        placeholder: '在对话中查找',
        idle: '输入内容开始查找',
        empty: '没有找到（只搜索浏览器已渲染的内容；长对话先滚到附近再搜）',
        noArea: '没找到对话区域：请把对话窗口切到前台、关掉设置面板后再试。',
        prev: '上一处（Shift+Enter）',
        next: '下一处（Enter）',
        close: '关闭查找（Esc）',
        count: (current, total) => '第 ' + current + ' / 共 ' + total + ' 处',
        truncated: '仅显示前 ' + FIND_MAX_MATCHES + ' 处',
        scanTruncated: '对话过长，仅搜索了部分内容'
      },
      en: {
        button: 'Find in conversation (Ctrl+F)',
        placeholder: 'Find in conversation',
        idle: 'Type to search',
        empty: 'No matches (only rendered text is searched; scroll closer and try again in long conversations)',
        noArea: 'Conversation area not found: bring the chat window to the front and close any settings panel, then try again.',
        prev: 'Previous match (Shift+Enter)',
        next: 'Next match (Enter)',
        close: 'Close find (Esc)',
        count: (current, total) => current + ' of ' + total,
        truncated: 'only the first ' + FIND_MAX_MATCHES + ' matches are shown',
        scanTruncated: 'conversation is large; only part of it was searched'
      }
    }

    /** 搜索时整段跳过的元素（交互 chrome / 不可见文本），元素子树整体剪枝。 */
    const FIND_SKIP_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
      'BUTTON', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'SVG', 'MATH', 'TITLE'
    ])
    const FIND_SKIP_SELECTOR = [
      '[hidden]',
      '[aria-hidden="true"]',
      '[inert]',
      '[contenteditable=""]',
      '[contenteditable="true"]',
      '[contenteditable="plaintext-only"]',
      '[role="button"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="menu"]',
      '[data-conversation-region="composer"]',
      '[data-composer-seat]',
      '[data-composer-card]',
      '[data-composer-overlay]',
      '[data-composer-dock]',
      '[data-text-interaction-surface]',
      '[data-text-interaction-exclude]',
      '[data-chat-turn-spacer]',
      '[data-chat-history]',
      '[data-chat-announcer]',
      '[data-window-drag]',
      '[data-tool]',
      '[data-tool-call]',
      '[data-tool-result]',
      '[data-reasoning]',
      '[class*="reasoning"]',
      '[class*="thinking"]',
      'mark[data-dsrr-find]',
      '.sr-only',
      '.katex-mathml',
      '.dsrr-bar',
      '.dsrr-find-bar',
      '.dsrr-toast-layer'
    ].join(',')

    /** 对话区之外的容器：命中区只取主对话，侧边栏 / 全局面板 / 浮层不算。 */
    const FIND_OTHER_REGIONS = [
      '[data-rightbar-col]',
      '[data-global-panel]',
      '[data-sidebar-mask]',
      '[data-shell-overlay]',
      '[data-shell-bottom]',
      '[data-shell-leading]',
      '.dsrr-bar',
      '.dsrr-find-bar',
      '.dsrr-toast-layer'
    ].join(',')

    /** 样式表文本。不要叫 CSS：会遮蔽全局的 CSS.highlights 注册表。 */
    const STYLESHEET = `
.dsrr-bar{position:fixed;top:0;height:40px;display:flex;align-items:center;gap:2px;z-index:1090;pointer-events:none;-webkit-app-region:no-drag}
.dsrr-btn{pointer-events:auto;-webkit-app-region:no-drag;box-sizing:border-box;width:34px;height:28px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);display:inline-flex;align-items:center;justify-content:center;cursor:default;outline:none}
.dsrr-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111)}
.dsrr-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.1))}
.dsrr-btn:disabled{opacity:.45}
.dsrr-btn svg{width:16px;height:16px;display:block}
.dsrr-find-bar{position:fixed;top:calc(var(--dsh-windows-titlebar-height,40px) + 10px);right:16px;z-index:1095;box-sizing:border-box;display:flex;align-items:center;gap:6px;width:min(400px,calc(100vw - 32px));padding:6px 8px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 8px 24px rgba(0,0,0,.16);font:13px/20px var(--dsw-font-family,system-ui);-webkit-app-region:no-drag}
.dsrr-find-bar[hidden]{display:none}
.dsrr-find-bar>svg{width:15px;height:15px;flex:none;color:var(--dsw-alias-label-tertiary,#888)}
.dsrr-find-input{flex:1 1 auto;min-width:0;height:24px;padding:0 2px;border:0;background:transparent;color:inherit;font:inherit;outline:none}
.dsrr-find-input::placeholder{color:var(--dsw-alias-label-tertiary,#999)}
.dsrr-find-status{flex:0 0 auto;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#777);font-size:12px}
.dsrr-find-btn{box-sizing:border-box;flex:none;width:26px;height:26px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368);display:inline-flex;align-items:center;justify-content:center;cursor:default;outline:none;font:14px/1 var(--dsw-font-family,system-ui)}
.dsrr-find-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111)}
.dsrr-find-btn:disabled{opacity:.4}
.dsrr-find-btn:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-brand-primary,#0f62fe)}
::highlight(dsh-find){background-color:rgba(250,204,21,.55);color:#1f2937}
::highlight(dsh-find-current){background-color:#f59e0b;color:#111}
.dsrr-find-mark{background:rgba(250,204,21,.55);color:#1f2937;border-radius:2px;padding:0}
.dsrr-find-mark.dsrr-find-current{background:#f59e0b;color:#111}
.dsrr-find-pulse{position:fixed;pointer-events:none;z-index:1094;border:2px solid #f59e0b;border-radius:4px;box-shadow:0 0 0 3px rgba(245,158,11,.28);animation:dsrr-find-pulse .9s ease-out forwards}
@keyframes dsrr-find-pulse{0%{opacity:1}70%{opacity:.9}100%{opacity:0}}
.dsrr-toast-layer{position:fixed;top:calc(var(--dsh-windows-titlebar-height,40px) + 16px);left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;z-index:2147483647;pointer-events:none}
.dsrr-toast{pointer-events:auto;display:flex;align-items:center;gap:9px;padding:9px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:13px/20px var(--dsw-font-family,system-ui);box-shadow:0 8px 24px rgba(0,0,0,.16);opacity:0;transform:translateY(-6px);transition:opacity .14s ease-out,transform .14s ease-out}
.dsrr-toast[data-show="1"]{opacity:1;transform:none}
.dsrr-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#16a34a);flex:none}
.dsrr-toast[data-kind="error"] .dsrr-dot{background:var(--dsw-alias-state-error-primary,#dc2626)}
.dsrr-veil{position:fixed;inset:0;background:#fff;opacity:0;pointer-events:none;z-index:2147483646;transition:opacity .09s ease-out}
.dsrr-restart-mask{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.28);z-index:2147483647}
.dsrr-restart-card{display:flex;flex-direction:column;align-items:center;gap:12px;padding:22px 28px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 20px 60px rgba(0,0,0,.28);font:13px/20px var(--dsw-font-family,system-ui)}
.dsrr-spinner{width:22px;height:22px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));border-top-color:var(--dsw-alias-brand-primary,#0f62fe);animation:dsrr-spin .8s linear infinite}
@keyframes dsrr-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion: reduce){.dsrr-spinner{animation-duration:1.6s}.dsrr-toast{transition:none}.dsrr-find-pulse{animation-duration:.5s}}
`

    let styleEl = null
    let barEl = null
    let refreshBtn = null
    let restartBtn = null
    let findBtn = null
    let toastLayer = null
    let restartMask = null
    let busy = false
    let supported = true
    let disposed = false

    /* ---------- 查找状态 ---------- */

    let findBar = null
    let findInput = null
    let findStatusEl = null
    let findPrevBtn = null
    let findNextBtn = null
    let findCloseBtn = null
    let findOpen = false
    let findQuery = ''
    let findHits = []
    let findIndex = -1
    let findTruncated = null
    /** 'css' = CSS Custom Highlight API；'mark' = <mark> 降级；'none' = 没有可见高亮。 */
    let findMode = 'none'
    let findRanges = []
    let findMarks = []
    let findRoot = null
    let findArea = null
    let findObserver = null
    let findInputTimer = 0
    let findRefreshTimer = 0
    let findRevealTimer = 0
    let findPulse = null
    let findPulseTimer = 0
    let findCheckTimer = 0
    let findSavedFocus = null
    let findTextCache = null

    function findLabels() {
      if (findTextCache !== null) return findTextCache
      try {
        const lang = String(
          (typeof document !== 'undefined' && document.documentElement !== null
            ? document.documentElement.lang
            : '')
          || (typeof navigator !== 'undefined' ? navigator.language : '')
          || 'zh'
        ).toLowerCase()
        findTextCache = lang.startsWith('zh') ? FIND_TEXT.zh : FIND_TEXT.en
      } catch {
        findTextCache = FIND_TEXT.zh
      }
      return findTextCache
    }

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (styleEl !== null && styleEl.isConnected === true) return
      styleEl = document.createElement('style')
      styleEl.dataset.dshRefreshRestart = ''
      styleEl.textContent = STYLESHEET
      document.head.appendChild(styleEl)
    }

    function ensureToastLayer() {
      if (toastLayer !== null && toastLayer.isConnected === true) return toastLayer
      toastLayer = document.createElement('div')
      toastLayer.className = 'dsrr-toast-layer'
      document.body.appendChild(toastLayer)
      return toastLayer
    }

    function showToast(message, kind) {
      if (typeof document === 'undefined') return
      const layer = ensureToastLayer()
      const card = document.createElement('div')
      card.className = 'dsrr-toast'
      card.dataset.kind = kind === 'error' ? 'error' : 'success'
      card.setAttribute('role', 'status')
      const dot = document.createElement('span')
      dot.className = 'dsrr-dot'
      const text = document.createElement('span')
      text.textContent = message
      card.append(dot, text)
      layer.appendChild(card)
      requestAnimationFrame(() => { card.dataset.show = '1' })
      window.setTimeout(() => {
        card.dataset.show = '0'
        window.setTimeout(() => card.remove(), 220)
      }, TOAST_MS)
    }

    function showRestarting() {
      if (typeof document === 'undefined') return
      if (restartMask !== null && restartMask.isConnected === true) return
      restartMask = document.createElement('div')
      restartMask.className = 'dsrr-restart-mask'
      const card = document.createElement('div')
      card.className = 'dsrr-restart-card'
      const spinner = document.createElement('div')
      spinner.className = 'dsrr-spinner'
      const label = document.createElement('div')
      label.textContent = TEXT.restarting
      label.style.fontWeight = '500'
      const hint = document.createElement('div')
      hint.textContent = TEXT.restartingHint
      hint.style.fontSize = '12px'
      hint.style.color = 'var(--dsw-alias-label-tertiary,#888)'
      card.append(spinner, label, hint)
      restartMask.appendChild(card)
      document.body.appendChild(restartMask)
    }

    function hideRestarting() {
      if (restartMask === null) return
      try { restartMask.remove() } catch { /* 已移除 */ }
      restartMask = null
    }

    function consumeRefreshFlag() {
      try {
        const at = Number(sessionStorage.getItem(REFRESH_KEY) || '0')
        if (!Number.isFinite(at) || at <= 0) return
        sessionStorage.removeItem(REFRESH_KEY)
        if (Date.now() - at < 30_000) showToast(TEXT.refreshed, 'success')
      } catch {
        /* 隐私模式等场景拿不到 sessionStorage，忽略 */
      }
    }

    function flashThenReload() {
      if (typeof window === 'undefined') return
      const reduced = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (reduced) {
        window.location.reload()
        return
      }
      const veil = document.createElement('div')
      veil.className = 'dsrr-veil'
      document.body.appendChild(veil)
      requestAnimationFrame(() => { veil.style.opacity = '0.55' })
      window.setTimeout(() => { window.location.reload() }, 140)
    }

    /** 原生标题栏控件宽度（CSS px）；全屏或 API 缺失时给回退值。 */
    function captionInset() {
      try {
        const wco = navigator.windowControlsOverlay
        if (wco !== undefined && wco !== null && wco.visible === false) return 12
        if (wco !== undefined && wco !== null && typeof wco.getTitlebarAreaRect === 'function') {
          const rect = wco.getTitlebarAreaRect()
          if (rect !== null && rect !== undefined && rect.width > 0) {
            const width = window.innerWidth - (rect.x + rect.width)
            if (Number.isFinite(width) && width > 0) return width
          }
        }
      } catch {
        /* 计算失败用回退值 */
      }
      return 138
    }

    function positionBar() {
      if (barEl === null) return
      barEl.style.right = (captionInset() + 4) + 'px'
    }

    function iconSvg(kind) {
      const ns = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(ns, 'svg')
      svg.setAttribute('viewBox', '0 0 16 16')
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '1.4')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('stroke-linejoin', 'round')
      svg.setAttribute('aria-hidden', 'true')
      const add = (d) => {
        const path = document.createElementNS(ns, 'path')
        path.setAttribute('d', d)
        svg.appendChild(path)
      }
      if (kind === 'find') {
        add('M7 12.2a5.2 5.2 0 1 0 0-10.4 5.2 5.2 0 0 0 0 10.4Z')
        add('M11 11l3.2 3.2')
        return svg
      }
      add('M13.4 8a5.4 5.4 0 1 1-1.85-4.08')
      add('M13.4 2.9v3.1h-3.1')
      if (kind === 'restart') add('M8 1.6v3.2')
      return svg
    }

    function setBusy(value) {
      busy = value
      if (refreshBtn !== null) refreshBtn.disabled = value
      if (restartBtn !== null) restartBtn.disabled = value || !supported
    }

    async function confirmRunning(action) {
      try {
        const response = await fetch(ROUTE + '/status', {
          credentials: 'same-origin',
          headers: { accept: 'application/json' }
        })
        if (!response.ok) return true
        const data = await response.json().catch(() => null)
        const count = data !== null && Number.isFinite(Number(data.running))
          ? Math.max(0, Math.floor(Number(data.running)))
          : 0
        if (count <= 0) return true
        const body = action === 'restart'
          ? '当前有 ' + count + ' 个对话正在运行。\n\n重启会关闭并重新启动 DSH，正在运行的对话会被中断，未完成的内容可能丢失。\n\n确定还要重启吗？'
          : '当前有 ' + count + ' 个对话正在运行。\n\n刷新会重新加载页面，正在生成的回答可能中断，未完成的内容可能丢失。\n\n确定还要刷新吗？'
        return window.confirm(body)
      } catch {
        return true
      }
    }

    async function onRefresh() {
      if (busy) return
      if (!(await confirmRunning('refresh'))) return
      try {
        sessionStorage.setItem(REFRESH_KEY, String(Date.now()))
      } catch {
        /* 存不下就只闪动不提示 */
      }
      flashThenReload()
    }

    async function onRestart() {
      if (busy) return
      if (!(await confirmRunning('restart'))) return
      setBusy(true)
      showRestarting()
      try {
        const response = await fetch(ROUTE + '/restart', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-dsh-session-bettertoolbar': '1' },
          body: '{}'
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok !== true) {
          throw new Error(data.message === undefined ? ('HTTP ' + response.status) : String(data.message))
        }
        window.setTimeout(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'hidden') return
          hideRestarting()
          setBusy(false)
          showToast(TEXT.restartStuck, 'error')
        }, 9000)
      } catch (error) {
        hideRestarting()
        setBusy(false)
        const message = error !== null && error !== undefined && error.message !== undefined ? error.message : String(error)
        showToast(TEXT.restartFailed + '：' + message, 'error')
      }
    }

    function probeState(attempt) {
      const round = typeof attempt === 'number' ? attempt : 0
      fetch(ROUTE + '/state', { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then((response) => response.json())
        .then((data) => {
          if (disposed || data === null || typeof data !== 'object') return
          if (data.desktop === false || data.canRestart === false) {
            supported = false
            if (restartBtn !== null) {
              restartBtn.disabled = true
              restartBtn.title = TEXT.notSupported
            }
          } else {
            supported = true
            if (restartBtn !== null && !busy) restartBtn.disabled = false
          }
          if (typeof data.pendingRestart === 'string') {
            showToast(TEXT.restarted, 'success')
            fetch(ROUTE + '/ack', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'x-dsh-session-bettertoolbar': '1' }
            }).catch(() => {})
          }
        })
        .catch(() => {
          // 页面刚加载时 Host 的路由可能还没注册：重试几次，别把重启按钮永久禁用。
          if (disposed) return
          if (round < 6) {
            window.setTimeout(() => probeState(round + 1), 450)
          }
        })
    }

    function buildBar() {
      barEl = document.createElement('div')
      barEl.className = 'dsrr-bar'
      findBtn = document.createElement('button')
      findBtn.type = 'button'
      findBtn.className = 'dsrr-btn'
      findBtn.title = findLabels().button
      findBtn.setAttribute('aria-label', findLabels().button)
      findBtn.appendChild(iconSvg('find'))
      findBtn.addEventListener('click', () => { openFind() })
      refreshBtn = document.createElement('button')
      refreshBtn.type = 'button'
      refreshBtn.className = 'dsrr-btn'
      refreshBtn.title = TEXT.refresh
      refreshBtn.setAttribute('aria-label', TEXT.refresh)
      refreshBtn.appendChild(iconSvg('refresh'))
      refreshBtn.addEventListener('click', onRefresh)
      restartBtn = document.createElement('button')
      restartBtn.type = 'button'
      restartBtn.className = 'dsrr-btn'
      restartBtn.title = TEXT.restart
      restartBtn.setAttribute('aria-label', TEXT.restart)
      restartBtn.appendChild(iconSvg('restart'))
      restartBtn.addEventListener('click', () => { void onRestart() })
      barEl.append(findBtn, refreshBtn, restartBtn)
      document.body.appendChild(barEl)
      positionBar()
    }

    /* ---------- 查找：纯逻辑（可离线单测） ---------- */

    /**
     * 在一段文本里找 query 的全部不重叠命中；大小写不敏感。
     * 小写转换改变长度时（个别语言的特殊字符）退回大小写敏感，保证下标不错位。
     * @param {string} text 文本节点内容
     * @param {string} query 查询串
     * @returns {{ start: number, end: number }[]}
     */
    function findMatchesInText(text, query) {
      const result = []
      if (typeof text !== 'string' || typeof query !== 'string') return result
      if (text.length === 0 || query.length === 0) return result
      const lower = text.toLowerCase()
      const sameLength = lower.length === text.length
      const haystack = sameLength ? lower : text
      const needle = sameLength ? query.toLowerCase() : query
      if (needle.length === 0) return result
      let from = 0
      while (from <= haystack.length - needle.length) {
        const found = haystack.indexOf(needle, from)
        if (found < 0) break
        result.push({ start: found, end: found + needle.length })
        from = found + needle.length
      }
      return result
    }

    /** 把任意整数折到 [0, length)，length 为 0 时返回 -1。 */
    function clampFindIndex(value, length) {
      if (!Number.isFinite(length) || length <= 0) return -1
      if (!Number.isFinite(value)) return 0
      const size = Math.trunc(length)
      return ((Math.trunc(value) % size) + size) % size
    }

    /** CSS Custom Highlight API 是否可用（Chromium 105+ 支持）。 */
    function supportsHighlightApi() {
      try {
        if (typeof document === 'undefined') return false
        if (typeof CSS === 'undefined' || CSS === null) return false
        if (CSS.highlights === undefined || CSS.highlights === null) return false
        return typeof Highlight === 'function' && typeof Range === 'function'
      } catch {
        return false
      }
    }

    function prefersReducedMotion() {
      try {
        return typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      } catch {
        return false
      }
    }

    /* ---------- 查找：搜索范围 ---------- */

    function elementIsVisible(element) {
      try {
        if (typeof element.checkVisibility === 'function') {
          return element.checkVisibility({ checkVisibilityCSS: true })
        }
      } catch {
        /* 老浏览器没有 checkVisibility，退回尺寸判断 */
      }
      try {
        return element.getClientRects().length > 0
      } catch {
        return false
      }
    }

    /**
     * 找到当前主对话的 content 根。多个候选时取可见面积最大的那个；
     * 侧边栏 / 全局面板 / 浮层里的对话不算「当前对话」。
     * @returns {HTMLElement|null}
     */
    function findConversationRoot() {
      if (typeof document === 'undefined') return null
      let best = null
      let bestArea = 0
      try {
        const candidates = document.querySelectorAll('[data-conversation-content]')
        for (const candidate of candidates) {
          if (!(candidate instanceof HTMLElement)) continue
          if (candidate.getClientRects().length === 0) continue
          if (!elementIsVisible(candidate)) continue
          if (candidate.closest(FIND_OTHER_REGIONS) !== null) continue
          const rect = candidate.getBoundingClientRect()
          if (rect.width < 40 || rect.height < 40) continue
          const area = rect.width * rect.height
          if (area > bestArea) {
            bestArea = area
            best = candidate
          }
        }
      } catch (error) {
        console.warn(LOG + ' 查找根定位失败:', error)
        return null
      }
      if (best !== null) return best
      // 有的 DSH 版本不渲染 [data-conversation-content]：直接退到消息流/滚动区。
      try {
        for (const selector of ['[data-chat-flow]', '[data-conversation-scroll]', '[data-turn]']) {
          let candidateBest = null
          let candidateArea = 0
          for (const candidate of document.querySelectorAll(selector)) {
            if (!(candidate instanceof HTMLElement)) continue
            if (candidate.closest(FIND_OTHER_REGIONS) !== null) continue
            if (!elementIsVisible(candidate)) continue
            const rect = candidate.getBoundingClientRect()
            const area = rect.width * rect.height
            if (area > candidateArea) {
              candidateArea = area
              candidateBest = candidate
            }
          }
          if (candidateBest !== null) return candidateBest
        }
      } catch (error) {
        console.warn(LOG + ' 查找根兜底定位失败:', error)
      }
      return null
    }

    /** 在对话根内部收紧到消息流；没有标准结构时退回整个 content 根。 */
    function resolveFindArea(root) {
      if (root === null) return null
      try {
        const flow = root.querySelector('[data-chat-flow]')
        if (flow !== null && elementIsVisible(flow)) return flow
        const scroller = root.querySelector('[data-conversation-scroll]')
        if (scroller !== null && elementIsVisible(scroller)) return scroller
      } catch {
        /* 结构缺失时用根节点 */
      }
      return root
    }

    /** 该元素是否整棵子树跳过（交互控件、不可见文本、对话框之外的 chrome）。 */
    function shouldSkipFindElement(element) {
      const tag = element.tagName
      if (FIND_SKIP_TAGS.has(tag)) return true
      if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return true
      try {
        if (element.matches(FIND_SKIP_SELECTOR)) return true
      } catch {
        /* matches 失败就当不匹配 */
      }
      if (element.isContentEditable === true) return true
      // 不能用 checkVisibility/getClientRects 过滤：DSH 对消息行用了
      // content-visibility，屏幕外的消息会被判成"不可见"，于是整段对话搜不到。
      // 只跳过明确隐藏的节点（[hidden]、aria-hidden、sr-only 等，见 FIND_SKIP_SELECTOR）。
      return false
    }

    /**
     * 遍历对话区，收集所有命中。命中数、扫描节点数、字符数、耗时都有上限，
     * 超过上限就停止并标记截断原因，保证长对话下重建不卡死。
     * @returns {{ hits: { node: Text, start: number, end: number }[], truncated: string|null }}
     */
    function collectFindMatches(area, query) {
      const hits = []
      let truncated = null
      const state = { textNodes: 0, chars: 0, visited: 0, stopped: false }
      const started = typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now()
      const elapsed = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now() - started
        : Date.now() - started)
      const accept = (node) => {
        if (state.stopped) return NodeFilter.FILTER_REJECT
        state.visited += 1
        if (state.visited > FIND_MAX_VISITED) {
          state.stopped = true
          truncated = 'scan'
          return NodeFilter.FILTER_REJECT
        }
        if ((state.visited & 31) === 0 && elapsed() > FIND_MAX_MS) {
          state.stopped = true
          truncated = 'scan'
          return NodeFilter.FILTER_REJECT
        }
        if (node.nodeType === 3) {
          if (state.textNodes >= FIND_MAX_TEXT_NODES) {
            state.stopped = true
            truncated = 'scan'
            return NodeFilter.FILTER_REJECT
          }
          const text = node.nodeValue
          if (text === null || text.length === 0 || text.trim() === '') return NodeFilter.FILTER_REJECT
          state.textNodes += 1
          state.chars += text.length
          if (state.chars > FIND_MAX_CHARS) {
            state.stopped = true
            truncated = 'scan'
            return NodeFilter.FILTER_REJECT
          }
          const matches = findMatchesInText(text, query)
          for (const match of matches) {
            if (hits.length >= FIND_MAX_MATCHES) {
              truncated = 'matches'
              state.stopped = true
              return NodeFilter.FILTER_REJECT
            }
            hits.push({ node, start: match.start, end: match.end })
          }
          return NodeFilter.FILTER_REJECT
        }
        if (node.nodeType === 1) {
          return shouldSkipFindElement(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
        }
        return NodeFilter.FILTER_REJECT
      }
      try {
        const walker = document.createTreeWalker(area, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, accept)
        while (!state.stopped) {
          if (walker.nextNode() === null) break
        }
      } catch (error) {
        console.warn(LOG + ' 查找遍历失败:', error)
        return { hits: [], truncated: null }
      }
      return { hits, truncated }
    }

    /* ---------- 查找：高亮 ---------- */

    function clearFindPulse() {
      if (findPulseTimer !== 0) {
        window.clearTimeout(findPulseTimer)
        findPulseTimer = 0
      }
      if (findPulse !== null) {
        try { findPulse.remove() } catch { /* 已移除 */ }
        findPulse = null
      }
    }

    function showFindPulse(rect) {
      if (typeof document === 'undefined' || rect === null) return
      clearFindPulse()
      try {
        const box = document.createElement('div')
        box.className = 'dsrr-find-pulse'
        box.style.left = (rect.left - 3) + 'px'
        box.style.top = (rect.top - 3) + 'px'
        box.style.width = Math.max(6, rect.width + 6) + 'px'
        box.style.height = Math.max(6, rect.height + 6) + 'px'
        document.body.appendChild(box)
        findPulse = box
        findPulseTimer = window.setTimeout(() => {
          findPulseTimer = 0
          if (findPulse !== null) {
            try { findPulse.remove() } catch { /* 已移除 */ }
            findPulse = null
          }
        }, FIND_PULSE_MS)
      } catch (error) {
        console.warn(LOG + ' 强调动画失败:', error)
      }
    }

    function restoreFindMarks() {
      const records = findMarks
      findMarks = []
      const parents = new Set()
      for (const record of records) {
        if (record === null || record === undefined) continue
        const mark = record.mark
        if (mark === null || mark.isConnected !== true) continue
        const parent = mark.parentNode
        if (parent === null) continue
        try {
          parent.replaceChild(record.node, mark)
          parents.add(parent)
        } catch {
          /* 节点已被框架改写，跳过 */
        }
      }
      // 合并回被 splitText 切开的文本节点，避免后续 React 更新只改到第一段。
      for (const parent of parents) {
        try { parent.normalize() } catch { /* 合并失败不影响功能 */ }
      }
    }

    function releaseFindVisuals() {
      if (findMode === 'css') {
        try {
          CSS.highlights.delete(FIND_ALL_HIGHLIGHT)
          CSS.highlights.delete(FIND_CURRENT_HIGHLIGHT)
        } catch {
          /* 注册表可能已不存在 */
        }
      } else if (findMode === 'mark') {
        restoreFindMarks()
      }
      findMode = 'none'
      findRanges = []
      clearFindPulse()
    }

    /** 给文本节点的若干命中包 <mark>；降级路径，关闭时会完全还原。 */
    function applyFindMarks() {
      const groups = new Map()
      for (let index = 0; index < findHits.length; index += 1) {
        const hit = findHits[index]
        let list = groups.get(hit.node)
        if (list === undefined) {
          list = []
          groups.set(hit.node, list)
        }
        list.push({ hit, index })
      }
      const records = new Array(findHits.length).fill(null)
      for (const [node, list] of groups) {
        if (node === null || node.isConnected !== true) continue
        list.sort((a, b) => b.hit.start - a.hit.start)
        // 从后往前切：target 始终保留 [0, 当前命中起点) 这段。
        // splitText(end) 返回尾部节点，原 target（[0, end)）保持不变。
        let target = node
        for (const item of list) {
          try {
            if (item.hit.end < target.length) target.splitText(item.hit.end)
            const middle = target.splitText(item.hit.start)
            const mark = document.createElement('mark')
            mark.className = 'dsrr-find-mark'
            mark.dataset.dsrrFind = '1'
            const parent = middle.parentNode
            if (parent === null) continue
            parent.replaceChild(mark, middle)
            mark.appendChild(middle)
            records[item.index] = { mark, node: middle }
          } catch {
            /* 单个命中包失败不影响其余命中 */
          }
        }
      }
      findMarks = records
      findMode = 'mark'
      setCurrentFindVisual()
    }

    function applyFindVisuals() {
      releaseFindVisuals()
      if (findHits.length === 0) return
      if (supportsHighlightApi()) {
        try {
          const ranges = []
          for (const hit of findHits) {
            const range = document.createRange()
            range.setStart(hit.node, hit.start)
            range.setEnd(hit.node, hit.end)
            ranges.push(range)
          }
          findRanges = ranges
          CSS.highlights.set(FIND_ALL_HIGHLIGHT, new Highlight(...ranges))
          findMode = 'css'
          setCurrentFindVisual()
          return
        } catch (error) {
          console.warn(LOG + ' CSS 高亮失败，改用 <mark> 降级:', error)
          try {
            CSS.highlights.delete(FIND_ALL_HIGHLIGHT)
            CSS.highlights.delete(FIND_CURRENT_HIGHLIGHT)
          } catch {
            /* 忽略 */
          }
          findMode = 'none'
          findRanges = []
        }
      }
      applyFindMarks()
    }

    function setCurrentFindVisual() {
      if (findMode === 'css') {
        try {
          if (findIndex >= 0 && findRanges[findIndex] !== undefined) {
            CSS.highlights.set(FIND_CURRENT_HIGHLIGHT, new Highlight(findRanges[findIndex]))
          } else {
            CSS.highlights.delete(FIND_CURRENT_HIGHLIGHT)
          }
        } catch {
          try { CSS.highlights.delete(FIND_CURRENT_HIGHLIGHT) } catch { /* 忽略 */ }
        }
        return
      }
      if (findMode === 'mark') {
        for (let index = 0; index < findMarks.length; index += 1) {
          const record = findMarks[index]
          if (record === null || record === undefined) continue
          const mark = record.mark
          if (mark === null || mark.isConnected !== true) continue
          mark.classList.toggle('dsrr-find-current', index === findIndex)
        }
      }
    }

    /** 当前命中的视口矩形；取不到时返回 null。 */
    function currentFindRect() {
      try {
        if (findMode === 'css' && findIndex >= 0 && findRanges[findIndex] !== undefined) {
          const range = findRanges[findIndex]
          const rects = range.getClientRects()
          if (rects.length > 0) return rects[0]
          const rect = range.getBoundingClientRect()
          if (rect.width > 0 || rect.height > 0) return rect
          return null
        }
        if (findMode === 'mark' && findMarks[findIndex] !== undefined) {
          const record = findMarks[findIndex]
          if (record !== null && record !== undefined && record.mark.isConnected === true) {
            return record.mark.getBoundingClientRect()
          }
        }
      } catch {
        /* 节点已被替换 */
      }
      return null
    }

    /** 找命中所在的可滚动祖先；对话区外层通常就是 data-conversation-scroll。 */
    function findScrollParent(element) {
      try {
        for (let node = element; node !== null && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          const style = window.getComputedStyle(node)
          const overflowY = style.overflowY
          if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')
            && node.scrollHeight > node.clientHeight + 2) {
            return node
          }
        }
      } catch {
        /* 计算失败就退回 scrollIntoView */
      }
      return null
    }

    function scrollFindRect(rect) {
      const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
      const hit = findIndex >= 0 ? findHits[findIndex] : undefined
      const element = hit === undefined || hit === null ? null : hit.node.parentElement
      const scroller = element === null ? null : findScrollParent(element)
      try {
        if (scroller !== null) {
          const scrollerRect = scroller.getBoundingClientRect()
          const target = scroller.scrollTop + (rect.top - scrollerRect.top)
            - (scroller.clientHeight - rect.height) / 2
          const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
          scroller.scrollTo({ top: Math.max(0, Math.min(max, target)), behavior })
          return
        }
        if (element !== null) {
          element.scrollIntoView({ block: 'center', inline: 'nearest', behavior })
        }
      } catch (error) {
        console.warn(LOG + ' 命中滚动失败:', error)
      }
    }

    /** 把当前命中滚进可视区，并短暂强调。 */
    function revealFindHit() {
      if (findRevealTimer !== 0) {
        window.clearTimeout(findRevealTimer)
        findRevealTimer = 0
      }
      const rect = currentFindRect()
      if (rect === null || (rect.width === 0 && rect.height === 0)) return
      scrollFindRect(rect)
      // 平滑滚动结束后再按新位置画强调框；无动画时立刻画。
      const delay = prefersReducedMotion() ? 0 : 220
      findRevealTimer = window.setTimeout(() => {
        findRevealTimer = 0
        if (disposed || !findOpen) return
        const nextRect = currentFindRect()
        if (nextRect !== null) showFindPulse(nextRect)
      }, delay)
    }

    /* ---------- 查找：状态与重建 ---------- */

    function updateFindStatus() {
      if (findStatusEl === null) return
      const labels = findLabels()
      let text = ''
      if (findInput !== null && findInput.value.trim() === '') {
        text = labels.idle
      } else if (findHits.length === 0) {
        // 扫描被截断时的「没有找到」不可全信：补一句只搜了部分内容。
        text = findTruncated === 'scan' ? labels.empty + ' · ' + labels.scanTruncated : labels.empty
      } else {
        text = labels.count(findIndex + 1, findHits.length)
        if (findTruncated === 'matches') text += ' · ' + labels.truncated
        else if (findTruncated === 'scan') text += ' · ' + labels.scanTruncated
      }
      findStatusEl.textContent = text
      const canNavigate = findHits.length > 0
      if (findPrevBtn !== null) findPrevBtn.disabled = !canNavigate
      if (findNextBtn !== null) findNextBtn.disabled = !canNavigate
    }

    function clearFindTimers() {
      if (findInputTimer !== 0) { window.clearTimeout(findInputTimer); findInputTimer = 0 }
      if (findRefreshTimer !== 0) { window.clearTimeout(findRefreshTimer); findRefreshTimer = 0 }
      if (findRevealTimer !== 0) { window.clearTimeout(findRevealTimer); findRevealTimer = 0 }
    }

    function stopFindObserver() {
      if (findObserver !== null) {
        try { findObserver.disconnect() } catch { /* 已断开 */ }
      }
    }

    function startFindObserver() {
      if (findObserver === null) {
        findObserver = new MutationObserver(onFindMutations)
      }
      // 观察消息流本身而不是整个 content 根：输入框草稿、头部按钮的变更
      // 不属于搜索范围，不该触发重建（否则边聊天边查找会白白重扫对话）。
      const target = findArea !== null && findArea.isConnected === true ? findArea : findRoot
      if (target === null || target.isConnected !== true) return
      try {
        findObserver.disconnect()
        findObserver.observe(target, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['hidden', 'aria-hidden', 'data-open', 'data-expanded', 'data-conversation-session', 'data-content-phase']
        })
      } catch (error) {
        console.warn(LOG + ' 查找监听失败:', error)
      }
    }

    function onFindMutations() {
      if (disposed || !findOpen) return
      // <mark> 降级会改写文本节点：先还原 DOM，再等节流后的重建，
      // 避免 React 重渲染时旧 mark 里的文本与最新文本不一致。
      if (findMode === 'mark') {
        stopFindObserver()
        releaseFindVisuals()
      }
      scheduleFindRefresh()
    }

    function scheduleFindRefresh() {
      if (disposed || !findOpen) return
      // 输入触发的重建马上会做一次，别为同一批变更再排一次。
      if (findInputTimer !== 0) return
      if (findRefreshTimer !== 0) return
      findRefreshTimer = window.setTimeout(() => {
        findRefreshTimer = 0
        rebuildFind({})
      }, FIND_REFRESH_DELAY)
    }

    function stopFindChecks() {
      if (findCheckTimer !== 0) {
        window.clearInterval(findCheckTimer)
        findCheckTimer = 0
      }
    }

    function startFindChecks() {
      stopFindChecks()
      findCheckTimer = window.setInterval(() => {
        if (disposed || !findOpen) { stopFindChecks(); return }
        if (findQuery.trim() === '') return
        // 会话切换 / 面板开关可能整体替换对话根，观察器会随之失效：定期重查。
        let root = null
        try { root = findConversationRoot() } catch { root = null }
        if (root !== findRoot || findRoot === null || findRoot.isConnected !== true
          || findArea === null || findArea.isConnected !== true) {
          scheduleFindRefresh()
        }
      }, FIND_CHECK_DELAY)
    }

    /**
     * 重建命中列表。reset=true 用于查询变化（回到第一处并跳转），
     * 消息追加/流式更新触发的重建保留当前序号且不主动滚动。
     * @param {{ reset?: boolean, reveal?: boolean }} options
     */
    function rebuildFind(options) {
      if (disposed || !findOpen) return
      const settings = options === undefined || options === null ? {} : options
      stopFindObserver()
      releaseFindVisuals()
      const previousIndex = findIndex
      findHits = []
      findIndex = -1
      findTruncated = null
      findQuery = findInput === null ? '' : findInput.value
      if (findQuery.trim() === '') {
        findRoot = null
        findArea = null
        updateFindStatus()
        return
      }
      findRoot = findConversationRoot()
      findArea = resolveFindArea(findRoot)
      if (findRoot === null && window.__dsrrNoAreaShown !== true) {
        window.__dsrrNoAreaShown = true
        showToast(T.noArea, 'error')
      }
      if (findArea !== null) {
        const result = collectFindMatches(findArea, findQuery)
        findHits = result.hits
        findTruncated = result.truncated
      }
      if (findHits.length > 0) {
        findIndex = settings.reset === true || previousIndex < 0
          ? 0
          : Math.max(0, Math.min(previousIndex, findHits.length - 1))
        applyFindVisuals()
      }
      updateFindStatus()
      startFindObserver()
      if (settings.reveal === true && findHits.length > 0) revealFindHit()
    }

    function stepFind(delta) {
      if (disposed || !findOpen) return
      if (findHits.length === 0) {
        updateFindStatus()
        return
      }
      findIndex = clampFindIndex(findIndex + delta, findHits.length)
      setCurrentFindVisual()
      updateFindStatus()
      revealFindHit()
    }

    /* ---------- 查找：输入与键盘 ---------- */

    function onFindInput() {
      if (disposed || findInput === null) return
      findQuery = findInput.value
      if (findRefreshTimer !== 0) {
        window.clearTimeout(findRefreshTimer)
        findRefreshTimer = 0
      }
      if (findInputTimer !== 0) {
        window.clearTimeout(findInputTimer)
        findInputTimer = 0
      }
      if (findQuery.trim() === '') {
        stopFindObserver()
        releaseFindVisuals()
        findHits = []
        findIndex = -1
        findTruncated = null
        updateFindStatus()
        return
      }
      findInputTimer = window.setTimeout(() => {
        findInputTimer = 0
        rebuildFind({ reset: true, reveal: true })
      }, FIND_INPUT_DELAY)
    }

    function onFindInputKeydown(event) {
      if (event.isComposing === true) return
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        stepFind(event.shiftKey ? -1 : 1)
      }
    }

    function shouldIgnoreEscape(target) {
      try {
        const element = target instanceof Element ? target : null
        if (element === null) return false
        return element.closest('[data-approval-key], iframe, .xterm, [inert]') !== null
      } catch {
        return false
      }
    }

    /**
     * 窗口级快捷键（捕获阶段）：
     *   Ctrl/Cmd+F：打开查找条；已打开时聚焦并全选查询框。
     *   Esc：查找条打开时关闭并清除高亮（批准弹窗 / 终端 / iframe 内让路）。
     * Ctrl+F 未被 DSH 自身占用：dsh-client-shortcuts 与桌面主进程里都没有
     * Ctrl+F / CmdOrCtrl+F / findInPage 绑定（见 README「快捷键」）。
     */
    function onGlobalKeydown(event) {
      if (disposed) return
      if (event.defaultPrevented === true) return
      const key = event.key
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
        && (key === 'f' || key === 'F')) {
        event.preventDefault()
        event.stopPropagation()
        if (findOpen) focusFindInput()
        else openFind()
        return
      }
      if (key === 'Escape' && findOpen === true && event.isComposing !== true) {
        if (shouldIgnoreEscape(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        closeFind()
      }
    }

    /* ---------- 查找：浮条 DOM ---------- */

    function focusFindInput() {
      if (findInput === null) return
      try {
        findInput.focus({ preventScroll: true })
        findInput.select()
      } catch {
        /* 聚焦失败不影响使用 */
      }
    }

    function buildFindBar() {
      if (typeof document === 'undefined' || document.body === null) return
      if (findBar !== null && findBar.isConnected === true) return
      ensureStyle()
      const labels = findLabels()
      findBar = document.createElement('div')
      findBar.className = 'dsrr-find-bar'
      findBar.setAttribute('role', 'search')
      findBar.setAttribute('aria-label', labels.placeholder)
      findBar.hidden = true
      findBar.appendChild(iconSvg('find'))

      findInput = document.createElement('input')
      findInput.type = 'text'
      findInput.className = 'dsrr-find-input'
      findInput.placeholder = labels.placeholder
      findInput.setAttribute('aria-label', labels.placeholder)
      findInput.setAttribute('spellcheck', 'false')
      findInput.setAttribute('autocomplete', 'off')
      findInput.setAttribute('autocapitalize', 'off')
      findInput.addEventListener('input', onFindInput)
      findInput.addEventListener('keydown', onFindInputKeydown)

      findStatusEl = document.createElement('span')
      findStatusEl.className = 'dsrr-find-status'
      findStatusEl.setAttribute('role', 'status')
      findStatusEl.setAttribute('aria-live', 'polite')
      findStatusEl.textContent = labels.idle

      const makeButton = (text, label, onClick) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'dsrr-find-btn'
        button.textContent = text
        button.title = label
        button.setAttribute('aria-label', label)
        button.addEventListener('click', (event) => {
          event.preventDefault()
          onClick()
        })
        return button
      }
      findPrevBtn = makeButton('↑', labels.prev, () => { stepFind(-1) })
      findNextBtn = makeButton('↓', labels.next, () => { stepFind(1) })
      findCloseBtn = makeButton('×', labels.close, () => { closeFind() })
      findPrevBtn.disabled = true
      findNextBtn.disabled = true

      findBar.append(findInput, findStatusEl, findPrevBtn, findNextBtn, findCloseBtn)
      document.body.appendChild(findBar)
    }

    function openFind() {
      if (disposed || typeof document === 'undefined') return
      if (findOpen === true) {
        focusFindInput()
        return
      }
      buildFindBar()
      if (findBar === null) return
      findOpen = true
      findSavedFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      findBar.hidden = false
      findBar.dataset.open = '1'
      focusFindInput()
      startFindChecks()
      if (findInput !== null && findInput.value.trim() !== '') {
        rebuildFind({ reset: true, reveal: true })
      } else {
        updateFindStatus()
      }
    }

    function closeFind() {
      if (disposed) return
      if (findOpen !== true) return
      findOpen = false
      clearFindTimers()
      stopFindObserver()
      stopFindChecks()
      releaseFindVisuals()
      findHits = []
      findIndex = -1
      findTruncated = null
      findRoot = null
      findArea = null
      if (findBar !== null) {
        findBar.hidden = true
        findBar.dataset.open = '0'
      }
      const saved = findSavedFocus
      findSavedFocus = null
      try {
        const active = document.activeElement
        // 只在焦点还停在查找条里时归还焦点：用户已经点回聊天输入框就不要抢走。
        if (saved !== null && saved.isConnected === true
          && (findBar === null || findBar.contains(active))) {
          if (typeof saved.focus === 'function') saved.focus({ preventScroll: true })
        }
      } catch {
        /* 焦点恢复失败忽略 */
      }
    }

    /** 插件卸载时的强制清理：不依赖 findOpen 状态，也不恢复焦点。 */
    function destroyFind() {
      findOpen = false
      clearFindTimers()
      stopFindObserver()
      stopFindChecks()
      releaseFindVisuals()
      findHits = []
      findIndex = -1
      findTruncated = null
      findRoot = null
      findArea = null
      findSavedFocus = null
      if (findBar !== null) {
        try { findBar.remove() } catch { /* 已移除 */ }
        findBar = null
      }
      findInput = null
      findStatusEl = null
      findPrevBtn = null
      findNextBtn = null
      findCloseBtn = null
    }

    /* ---------- 生命周期 ---------- */

    function startToolbar() {
      buildBar()
      probeState()
      window.addEventListener('keydown', onGlobalKeydown, true)
    }

    function apply(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return
      try {
        ensureStyle()
        consumeRefreshFlag()
        if (document.documentElement.hasAttribute('data-windows-titlebar')) {
          if (document.body === null) {
            window.addEventListener('DOMContentLoaded', () => {
              if (!disposed) startToolbar()
            }, { once: true })
          } else {
            startToolbar()
          }
          window.addEventListener('resize', positionBar)
          const wco = navigator.windowControlsOverlay
          if (wco !== undefined && wco !== null && typeof wco.addEventListener === 'function') {
            wco.addEventListener('geometrychange', positionBar)
          }
        }
      } catch (error) {
        console.error(LOG + ' 初始化失败:', error)
      }
      try {
        if (ctx !== undefined && ctx !== null && typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            disposed = true
            window.removeEventListener('resize', positionBar)
            window.removeEventListener('keydown', onGlobalKeydown, true)
            const wco = navigator.windowControlsOverlay
            if (wco !== undefined && wco !== null && typeof wco.removeEventListener === 'function') {
              wco.removeEventListener('geometrychange', positionBar)
            }
            destroyFind()
            if (barEl !== null) {
              try { barEl.remove() } catch { /* 已移除 */ }
              barEl = null
            }
            hideRestarting()
          }, 'refresh-restart: buttons')
        }
      } catch (error) {
        console.error(LOG + ' 清理注册失败:', error)
      }
    }

    return {
      inject: [],
      apply,
      __debug: {
        captionInset,
        findMatchesInText,
        clampFindIndex,
        supportsHighlightApi,
        FIND_MAX_MATCHES
      }
    }
  }
})
