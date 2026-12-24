import type { Context } from '@deepseek-ai/cordis'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { svgMarkupOf } from '../svg.js'
import { parseDrawioAddress, relativeToWorkspace } from './address.js'

export const inject = ['slots', 'sidebarRightTabs']
const TAB_ID = '@civilization/dsh-drawio'
const TAB_KIND = 'drawio'

interface SessionScope { sessionId: string; cwd?: string }
interface FileViewerProps { content?: string; version?: string; truncated?: boolean; path: string; scope: SessionScope }
interface OfficialContext extends Context { slots: any; sidebarRightTabs: any }

export function apply(ctx: Context): void {
  const official = ctx as OfficialContext
  ctx.effect(() => official.sidebarRightTabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    // The whole-address glob is what actually wins this file: tab types are
    // ranked by priority band, then by the length of the matched pattern, so a
    // bare `*.drawio` (8 characters) loses the claim to any type declaring a
    // broader address glob in the same `extension` band — e.g.
    // dsh-better-sidebar's file editor (`dsh-resource://file/**`, 22), which
    // then renders the XML instead of this canvas. Keeping both patterns makes
    // the specific one win wherever it matches.
    patterns: ['dsh-resource://file/**/*.drawio', '*.drawio'],
    priority: 'extension',
    title: (address: string) => fileName(parseDrawioAddress(address)?.path ?? 'Draw.io'),
  }), 'dsh-drawio: official tab definition')
  ctx.effect(() => official.slots.inject('sidebar.right.pane.tab', () => official.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAB_ID,
  }, OfficialDrawioTabBody)), 'dsh-drawio: official tab body')
  ctx.effect(() => official.slots.inject('sidebar.right.pane.tab.title', () => official.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: TAB_ID,
  }, OfficialDrawioTabTitle)), 'dsh-drawio: official tab title')
}

function OfficialDrawioTabTitle({ useTabInfo }: any): JSX.Element {
  const { tab } = useTabInfo()
  const title = tab?.title || (tab?.navigation?.address ? fileName(parseDrawioAddress(tab.navigation.address)?.path ?? 'Draw.io') : 'Draw.io')
  return <><CanvasIcon size={15} /><span>{title}</span></>
}

function selectSessionCwd(sessions: any, id?: string): string | undefined {
  if (!id || !sessions) return undefined
  return (
    sessions.projectionsBySession?.[id]?.values?.workingDirectory ??
    sessions.byId?.[id]?.projectionValues?.workingDirectory ??
    sessions.byId?.[id]?.cwd
  )
}

function OfficialDrawioTabBody({ sessionId, useSessions, useTabInfo }: any): JSX.Element {
  const { tab } = useTabInfo()
  const rawAddress = tab?.navigation?.address
  const resource = useMemo(() => parseDrawioAddress(rawAddress, sessionId), [rawAddress, sessionId])

  const activeCwd = useSessions((sessions: any) => selectSessionCwd(sessions, sessionId)) as string | undefined
  const resourceCwd = useSessions((sessions: any) => selectSessionCwd(sessions, resource?.sessionId)) as string | undefined
  const cwd = activeCwd || resourceCwd
  const effectiveSessionId = sessionId || resource?.sessionId || ''

  // An absolute address carries no session, so it is openable only when it names
  // a file under this session's workspace; the host re-checks that boundary.
  const relativePath = resource?.scope === 'absolute' ? relativeToWorkspace(resource.path, cwd) : null
  const outsideWorkspace = resource?.scope === 'absolute' && cwd !== undefined && relativePath === null
  const openPath = resource?.scope === 'absolute' ? relativePath : resource?.path ?? null

  const [file, setFile] = useState<{ key: string; content: string; version?: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const key = `${effectiveSessionId}\0${cwd ?? ''}\0${openPath ?? ''}`

  useEffect(() => {
    if (!openPath || !effectiveSessionId || !cwd) return
    const controller = new AbortController()
    setError(null)
    void fsRead({ sessionId: effectiveSessionId, cwd }, openPath, controller.signal)
      .then(res => { if (!controller.signal.aborted) setFile({ key, content: res.content, version: res.version }) })
      .catch(reason => { if (!controller.signal.aborted) setError(messageOf(reason)) })
    return () => controller.abort()
  }, [key, openPath, effectiveSessionId, cwd])

  if (!resource || !resource.path) {
    return (
      <CenteredMessage
        title="无法打开画板"
        detail={rawAddress ? `无法解析 Draw.io 文件地址：${rawAddress}` : '无法获取文件导航地址。'}
      />
    )
  }
  if (!cwd) {
    return (
      <CenteredMessage
        title="无法打开画板"
        detail="当前会话没有关联可用的工作区，请先在 DSH 中打开或选择一个工作区文件夹。"
      />
    )
  }
  if (outsideWorkspace) {
    return (
      <CenteredMessage
        title="无法打开画板"
        detail={`该文件不在当前工作区内，画板只能打开工作区中的 .drawio 文件：${resource.path}`}
      />
    )
  }
  if (!openPath) return <CenteredMessage title="无法打开画板" detail="无法确定画板文件的工作区相对路径。" />
  if (error) return <CenteredMessage title="画板载入失败" detail={error} />
  if (file?.key !== key) return <CenteredMessage title="正在载入画板" detail={fileName(openPath)} />
  return <DrawioCanvas content={file.content} version={file.version} path={openPath} scope={{ sessionId: effectiveSessionId, cwd }} />
}

function DrawioCanvas({ content, version, truncated, path, scope }: FileViewerProps): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const latestFile = useRef(content ?? '')
  const latestEditor = useRef(content ?? '')
  const latestVersion = useRef(version)
  const saveTimer = useRef<number | undefined>(undefined)
  const saveGeneration = useRef(0)
  const [ready, setReady] = useState(false)
  const [saveState, setSaveState] = useState<'loading' | 'saved' | 'saving' | 'external' | 'conflict' | 'error'>('loading')
  const [error, setError] = useState<string | null>(truncated ? '文件过大，DSH 只返回了截断内容，无法安全打开。' : null)
  const lastUserActivity = useRef(0)
  const isInteracting = useRef(false)
  const { dark, accent: accentColor } = useDshTheme()
  const darkRef = useRef(dark)
  darkRef.current = dark
  const initialDark = useRef(dark)
  const src = useMemo(() => `/dsh-drawio/runtime/index.html?embed=1&proto=json&spin=1&offline=1&local=1&ui=min&libraries=1&configure=1&noExitBtn=1&saveAndExit=0&dark=${initialDark.current ? '1' : '0'}`, [])

  const post = useCallback((message: unknown) => {
    frame.current?.contentWindow?.postMessage(JSON.stringify(message), window.location.origin)
  }, [])

  const reloadFromDisk = useCallback(async () => {
    try {
      setSaveState('loading')
      const result = await fsRead(scope, path)
      latestFile.current = result.content
      latestEditor.current = result.content
      latestVersion.current = result.version
      post({ action: 'load', xml: result.content, autosave: 1, title: fileName(path), dark: darkRef.current, fit: 1, border: 56, maxFitScale: 1, noExitBtn: 1, saveAndExit: 0 })
      setSaveState('saved')
      setError(null)
    } catch (reason) {
      setSaveState('error')
      setError(messageOf(reason))
    }
  }, [scope.sessionId, scope.cwd, path, post])

  const persist = useCallback(async (xml: string) => {
    const generation = ++saveGeneration.current
    setSaveState('saving')
    try {
      const outcome = await fsWrite(scope, path, xml, latestVersion.current)
      if (generation !== saveGeneration.current) return
      latestFile.current = xml
      latestEditor.current = xml
      if (outcome?.version) latestVersion.current = outcome.version
      setSaveState('saved')
      setError(null)
    } catch (reason) {
      if (generation !== saveGeneration.current) return
      const msg = messageOf(reason)
      if (msg.includes('modified by an external process') || msg.includes('409')) {
        setSaveState('conflict')
        setError('文件已被外部或 AI 修改，当前存在并发冲突，点击可重新载入最新内容')
      } else {
        setSaveState('error')
        setError(msg)
      }
    }
  }, [scope.sessionId, scope.cwd, path])

  const scheduleSave = useCallback((xml: string, immediate = false) => {
    lastUserActivity.current = Date.now()
    latestEditor.current = xml
    if (saveTimer.current !== undefined) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = undefined
    }
    if (immediate) {
      void persist(xml)
    } else {
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = undefined
        void persist(latestEditor.current)
      }, 350)
    }
  }, [persist])

  useEffect(() => {
    latestFile.current = content ?? ''
    latestEditor.current = content ?? ''
    latestVersion.current = version
  }, [content, version, path])

  const attachedDocsRef = useRef<WeakSet<Document>>(new WeakSet())
  const attachFrameListeners = useCallback((): boolean => {
    try {
      const doc = frame.current?.contentDocument
      if (!doc) return false
      if (attachedDocsRef.current.has(doc)) return true
      attachedDocsRef.current.add(doc)
      // Hide Draw.io's offline-useless GitHub icon in the bottom page bar
      if (!doc.getElementById('dsh-drawio-clean')) {
        const styleEl = doc.createElement('style')
        styleEl.id = 'dsh-drawio-clean'
        styleEl.textContent = '.geTabContainer a[href*="github.com/jgraph/drawio"] { display: none !important; }'
        doc.head?.appendChild(styleEl)
      }
      const onDown = () => {
        isInteracting.current = true
        lastUserActivity.current = Date.now()
      }
      const onUp = () => {
        isInteracting.current = false
        lastUserActivity.current = Date.now()
      }
      const onKey = () => {
        lastUserActivity.current = Date.now()
      }
      // 仅在用户按住拖拽、松手或输入时感知，单纯鼠标移动(hover)不打断
      doc.addEventListener('pointerdown', onDown, true)
      doc.addEventListener('pointerup', onUp, true)
      doc.addEventListener('keydown', onKey, true)
      return true
    } catch {
      return false
    }
  }, [])

  useEffect(() => {
    if (attachFrameListeners()) return
    const timer = window.setInterval(() => {
      if (attachFrameListeners()) window.clearInterval(timer)
    }, 800)
    return () => window.clearInterval(timer)
  }, [attachFrameListeners, ready])

  const [menuOpen, setMenuOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<'png' | 'svg' | 'xmlpng'>('png')
  const [isTransparent, setIsTransparent] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const pendingExport = useRef<{ format: 'png' | 'svg' | 'xmlpng'; target: 'workspace' | 'download' | 'clipboard'; targetPath: string } | null>(null)
  const exportTimerRef = useRef<number | undefined>(undefined)
  const toastTimerRef = useRef<number | undefined>(undefined)
  const menuRef = useRef<HTMLDivElement>(null)

  const clearExportPending = useCallback(() => {
    if (exportTimerRef.current !== undefined) {
      window.clearTimeout(exportTimerRef.current)
      exportTimerRef.current = undefined
    }
    pendingExport.current = null
    setIsExporting(false)
  }, [])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = undefined
      setToast(current => current === msg ? null : current)
    }, 3200)
  }, [])

  useEffect(() => {
    return () => {
      if (exportTimerRef.current !== undefined) window.clearTimeout(exportTimerRef.current)
      if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const startExport = useCallback((target: 'workspace' | 'download' | 'clipboard') => {
    if (!ready || isExporting) return
    // The workspace target is SVG-only: DSH's filesystem service writes text
    // (there is no binary write seam), so a raster export would land as base64
    // text. PNG and XML-PNG stay available through download and clipboard.
    if (target === 'workspace' && exportFormat !== 'svg') {
      showToast('仅 SVG 支持保存到工作区，PNG / XML-PNG 请使用下载或剪贴板')
      return
    }
    const ext = exportFormat === 'svg' ? '.svg' : exportFormat === 'xmlpng' ? '.drawio.png' : '.png'
    const base = path.replace(/\.drawio$/i, '')
    const targetPath = `${base}${ext}`

    pendingExport.current = {
      format: exportFormat,
      target,
      targetPath,
    }
    setIsExporting(true)
    setMenuOpen(false)
    if (exportTimerRef.current !== undefined) window.clearTimeout(exportTimerRef.current)
    exportTimerRef.current = window.setTimeout(() => {
      exportTimerRef.current = undefined
      if (pendingExport.current) {
        pendingExport.current = null
        setIsExporting(false)
        showToast('导出超时，请重试')
      }
    }, 15_000)
    post({
      action: 'export',
      format: exportFormat,
      scale: exportFormat === 'svg' ? 1 : 2,
      transparent: isTransparent,
      border: 10,
      spin: '正在渲染导出图片...',
    })
  }, [ready, isExporting, exportFormat, isTransparent, path, post, showToast])

  const handleExportResult = useCallback(async (pending: { format: 'png' | 'svg' | 'xmlpng'; target: 'workspace' | 'download' | 'clipboard'; targetPath: string }, data: string) => {
    try {
      if (pending.target === 'download') {
        const link = document.createElement('a')
        link.download = fileName(pending.targetPath)
        link.href = data
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
        showToast(`已开始下载：${fileName(pending.targetPath)}`)
      } else if (pending.target === 'clipboard') {
        try {
          if (pending.format === 'svg') {
            const svgText = svgMarkupOf(data) ?? data
            await navigator.clipboard.writeText(svgText)
            showToast('已复制 SVG 代码到剪贴板')
          } else {
            const res = await fetch(data)
            const blob = await res.blob()
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
            showToast('已复制图片到剪贴板')
          }
        } catch {
          // 剪贴板受限或报错时降级为自动下载
          const link = document.createElement('a')
          link.download = fileName(pending.targetPath)
          link.href = data
          document.body.appendChild(link)
          link.click()
          document.body.removeChild(link)
          showToast(`剪贴板无权限，已自动下载：${fileName(pending.targetPath)}`)
        }
      } else if (pending.target === 'workspace') {
        const result = await fsSaveImage(scope, pending.targetPath, data)
        showToast(`已保存到工作区：${fileName(result.path)} (${Math.round(result.bytes / 1024)} KB)`)
      }
    } catch (reason) {
      setError(`导出失败：${messageOf(reason)}`)
    }
  }, [scope, showToast])

  useEffect(() => {
    if (!menuOpen) return
    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const handleWindowBlur = () => setMenuOpen(false)
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMenuOpen(false)
      }
    }
    window.addEventListener('pointerdown', handleOutsideClick, true)
    window.addEventListener('blur', handleWindowBlur)
    window.addEventListener('keydown', handleKey, true)
    return () => {
      window.removeEventListener('pointerdown', handleOutsideClick, true)
      window.removeEventListener('blur', handleWindowBlur)
      window.removeEventListener('keydown', handleKey, true)
    }
  }, [menuOpen])

  useEffect(() => {
    setReady(false)
    setSaveState('loading')
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== window.location.origin) return
      let message: { event?: string; xml?: string; format?: string; data?: string; error?: string }
      try { message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data }
      catch { return }
      if (message.event === 'configure') {
        post({ action: 'configure', config: { compressXml: false, enableCssDarkMode: true, defaultLibraries: 'general;uml;er;bpmn;flowchart;basic;arrows2', enabledLibraries: null } })
      } else if (message.event === 'init') {
        post({ action: 'load', xml: latestFile.current, autosave: 1, title: fileName(path), dark: darkRef.current, fit: 1, border: 56, maxFitScale: 1, noExitBtn: 1, saveAndExit: 0 })
        setReady(true)
        setSaveState('saved')
      } else if ((message.event === 'autosave' || message.event === 'save') && typeof message.xml === 'string') {
        scheduleSave(message.xml, message.event === 'save')
      } else if (message.event === 'export' && typeof message.data === 'string') {
        const pending = pendingExport.current
        clearExportPending()
        if (pending) {
          void handleExportResult(pending, message.data)
        }
      } else if ((message.event === 'error' || message.event === 'cancel') && pendingExport.current) {
        clearExportPending()
        if (message.event === 'error') {
          showToast(`导出失败：${message.error || '未知错误'}`)
        }
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [src, path, post, scheduleSave, handleExportResult, clearExportPending, showToast])

  useEffect(() => {
    if (!ready || truncated) return
    let cancelled = false
    let deferredTimer: number | undefined
    let fallbackPollTimer: number | undefined
    let degraded = false
    let es: EventSource | null = null

    const scheduleDeferredSync = () => {
      if (cancelled || deferredTimer !== undefined) return
      deferredTimer = window.setTimeout(() => {
        deferredTimer = undefined
        void syncFromDisk()
      }, 1600)
    }

    const syncFromDisk = async () => {
      if (cancelled) return
      // 1. 用户按住鼠标拖拽中，延后同步绝不打断
      if (isInteracting.current) {
        scheduleDeferredSync()
        return
      }
      // 2. 刚松手或打字后 1.2 秒内（操作缓冲），延后同步
      if (Date.now() - lastUserActivity.current < 1200) {
        scheduleDeferredSync()
        return
      }
      // 3. 本地正在防抖保存中，不从磁盘读取
      if (saveTimer.current !== undefined) {
        scheduleDeferredSync()
        return
      }
      // 4. 浏览器标签页切后台时静默（切回时由 visibilitychange 触发）
      if (typeof document !== 'undefined' && document.hidden) return

      try {
        // 轻量检查版本号，跳过自身刚保存产生的事件
        const stat = await fsStat(scope, path)
        if (cancelled || isInteracting.current || Date.now() - lastUserActivity.current < 1000) return
        if (stat.version && latestVersion.current && stat.version === latestVersion.current) return

        const res = await fsRead(scope, path)
        // 5. 响应返回后二次防护：若这期间用户按下了鼠标或开始拖动，果断丢弃本次结果
        if (cancelled || isInteracting.current || Date.now() - lastUserActivity.current < 1000) return
        if (res.content === latestFile.current || res.content === latestEditor.current) {
          latestVersion.current = res.version
          return
        }

        latestFile.current = res.content
        latestEditor.current = res.content
        latestVersion.current = res.version
        post({ action: 'load', xml: res.content, autosave: 1, title: fileName(path), dark: darkRef.current, noExitBtn: 1, saveAndExit: 0 })
        setSaveState('external')
        window.setTimeout(() => { if (!cancelled) setSaveState('saved') }, 1200)
      } catch (reason) {
        if (!cancelled) setError(messageOf(reason))
      }
    }

    const startFallbackPoll = () => {
      if (fallbackPollTimer !== undefined || cancelled) return
      fallbackPollTimer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        void syncFromDisk()
      }, 5000)
    }

    const stopFallbackPoll = () => {
      if (fallbackPollTimer !== undefined) {
        window.clearInterval(fallbackPollTimer)
        fallbackPollTimer = undefined
      }
    }

    if (scope.cwd && typeof EventSource !== 'undefined') {
      try {
        const params = new URLSearchParams({ cwd: scope.cwd, path })
        if (scope.sessionId) params.set('sessionId', scope.sessionId)
        es = new EventSource(`/dsh-drawio/api/watch?${params.toString()}`)
        es.addEventListener('open', () => {
          if (!degraded) stopFallbackPoll()
        })
        es.addEventListener('change', () => {
          void syncFromDisk()
        })
        es.addEventListener('degraded', () => {
          degraded = true
          startFallbackPoll()
        })
        es.addEventListener('error', () => {
          startFallbackPoll()
        })
      } catch {
        startFallbackPoll()
      }
    } else {
      startFallbackPoll()
    }

    const onFocusOrVisible = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      void syncFromDisk()
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)

    return () => {
      cancelled = true
      if (deferredTimer !== undefined) window.clearTimeout(deferredTimer)
      stopFallbackPoll()
      try { es?.close() } catch {}
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
    }
  }, [ready, truncated, scope.sessionId, scope.cwd, path, post])

  useEffect(() => () => {
    if (saveTimer.current !== undefined) window.clearTimeout(saveTimer.current)
    if (latestEditor.current !== latestFile.current) void fsWrite(scope, path, latestEditor.current, latestVersion.current, true)
  }, [scope.sessionId, scope.cwd, path])

  if (truncated) return <CenteredMessage title="无法打开画板" detail="文件内容已被截断，继续编辑可能损坏原文件。" />

  const targetExt = exportFormat === 'svg' ? '.svg' : exportFormat === 'xmlpng' ? '.drawio.png' : '.png'
  const previewName = `${fileName(path).replace(/\.drawio$/i, '')}${targetExt}`

  const handleManualReload = useCallback(() => {
    if (latestEditor.current !== latestFile.current) {
      if (!window.confirm('当前画板有未保存修改，确定丢弃并重新载入磁盘版本？')) return
    }
    void reloadFromDisk()
  }, [reloadFromDisk])

  return (
    <div style={styles.root}>
      <iframe
        ref={frame}
        title={`${fileName(path)} Draw.io 画板`}
        src={src}
        style={styles.frame}
        onLoad={() => { attachFrameListeners() }}
      />

      {/* 右上角极简毛玻璃悬浮工具胶囊（与 Draw.io 顶部工具栏对齐，合并状态展示） */}
      <div ref={menuRef} style={styles.toolbar}>
        <div style={styles.toolbarCapsule}>
          <span
            role="status"
            aria-live="polite"
            style={{ ...styles.statusInline, ...(saveState === 'error' || saveState === 'conflict' ? styles.statusError : {}) }}
          >
            <span style={{ ...styles.dot, background: saveState === 'conflict' ? 'var(--dsw-alias-state-warn-primary, #e6a23c)' : saveState === 'error' ? 'var(--dsw-alias-state-error-primary, #ef4444)' : accentColor }} />
            <span>{statusText(saveState)}</span>
          </span>
          <span style={styles.capsuleSep} />
          <button
            type="button"
            onClick={handleManualReload}
            disabled={!ready}
            style={styles.iconTrigger}
            title="从磁盘重新载入画板"
            aria-label="从磁盘重新载入画板"
          >
            <ReloadIcon size={13} />
          </button>
          <span style={styles.capsuleSep} />
          <button
            type="button"
            onClick={() => setMenuOpen(open => !open)}
            disabled={!ready || isExporting}
            style={{ ...styles.exportTrigger, ...(isExporting ? styles.triggerActive : {}) }}
            title="导出当前画板为图片"
            aria-expanded={menuOpen}
          >
            <CameraIcon size={13} />
            <span>{isExporting ? '正在导出...' : '导出'}</span>
            <span style={styles.arrowIcon}>▾</span>
          </button>
        </div>

        {menuOpen ? (
          <div style={styles.exportMenu}>
            <div style={styles.menuHeader}>
              <span style={styles.menuTitle}>导出画板图片</span>
              <span style={styles.menuSub}>{previewName}</span>
            </div>

            <div style={styles.formatRow}>
              {(['png', 'svg', 'xmlpng'] as const).map(fmt => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setExportFormat(fmt)}
                  style={{
                    ...styles.formatBtn,
                    ...(exportFormat === fmt ? { ...styles.formatBtnActive, borderColor: accentColor } : {}),
                  }}
                >
                  {fmt === 'png' ? 'PNG (超清)' : fmt === 'svg' ? 'SVG (矢量)' : 'XML-PNG'}
                </button>
              ))}
            </div>

            {exportFormat !== 'svg' ? (
              <label style={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={isTransparent}
                  onChange={e => setIsTransparent(e.target.checked)}
                  style={styles.checkbox}
                />
                <span>透明背景</span>
              </label>
            ) : null}

            {exportFormat !== 'svg' ? (
              <span style={{ ...styles.menuSub, whiteSpace: 'normal', lineHeight: 1.4 }}>PNG / XML-PNG 仅支持下载或剪贴板，保存工作区请选 SVG。</span>
            ) : null}

            <div style={styles.actionCol}>
              <button
                type="button"
                onClick={() => startExport('workspace')}
                disabled={exportFormat !== 'svg'}
                title={exportFormat === 'svg' ? `保存为 ${targetExt} 到画板同级目录` : '仅 SVG 支持保存到工作区，PNG / XML-PNG 请使用下载或剪贴板'}
                style={{
                  ...styles.actionBtn,
                  ...(exportFormat === 'svg' ? { ...styles.actionBtnPrimary, background: accentColor } : { opacity: 0.5, cursor: 'not-allowed' }),
                }}
              >
                <SaveIcon size={13} />
                <span>保存到工作区 {exportFormat === 'svg' ? `(${targetExt})` : '(仅 SVG)'}</span>
              </button>

              <button
                type="button"
                onClick={() => startExport('clipboard')}
                style={styles.actionBtn}
              >
                <CopyIcon size={13} />
                <span>复制到剪贴板</span>
              </button>

              <button
                type="button"
                onClick={() => startExport('download')}
                style={styles.actionBtn}
              >
                <DownloadIcon size={13} />
                <span>下载图片文件</span>
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Toast 提示 */}
      {toast ? (
        <div style={styles.toast}>
          <CheckIcon size={14} />
          <span>{toast}</span>
        </div>
      ) : null}

      {error ? (
        <button
          type="button"
          title={error}
          onClick={() => {
            if (saveState === 'conflict') void reloadFromDisk()
            setError(null)
          }}
          style={styles.error}
        >
          {saveState === 'conflict' ? '⚠️ 检测到外部修改 · 点击重新载入' : '保存失败 · 点击关闭'}
        </button>
      ) : null}
    </div>
  )
}

function useDshTheme(): { dark: boolean; accent: string } {
  const [theme, setTheme] = useState(readDshTheme)
  useEffect(() => {
    const refresh = () => {
      const next = readDshTheme()
      setTheme(current => current.dark === next.dark && current.accent === next.accent ? current : next)
    }
    const observer = new MutationObserver(refresh)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', refresh)
    return () => {
      observer.disconnect()
      media.removeEventListener('change', refresh)
    }
  }, [])
  return theme
}

function readDshTheme(): { dark: boolean; accent: string } {
  const computed = getComputedStyle(document.body || document.documentElement)
  const tokenAccent =
    computed.getPropertyValue('--dsw-alias-state-business-primary').trim() ||
    computed.getPropertyValue('--dsw-alias-brand-primary').trim()
  return {
    dark: detectDark(computed),
    accent: tokenAccent || accent,
  }
}

function detectDark(computed?: CSSStyleDeclaration): boolean {
  const html = document.documentElement
  const body = document.body
  // DSH 0.4 sets data-ds-dark-theme in dark mode and data-ds-theme-source="light"|"dark"
  if (html.hasAttribute('data-ds-dark-theme') || body?.hasAttribute('data-ds-dark-theme')) return true
  const source = html.dataset.dsThemeSource || body?.dataset.dsThemeSource
  if (source === 'dark') return true
  if (source === 'light') return false
  const style = computed ?? getComputedStyle(body || html)
  const colorScheme = (style.colorScheme || getComputedStyle(html).colorScheme || '').trim()
  if (colorScheme === 'dark') return true
  if (colorScheme === 'light') return false
  const bg =
    style.getPropertyValue('--dsw-alias-bg-base').trim() ||
    style.getPropertyValue('--dsw-alias-bg-layer-1').trim() ||
    style.getPropertyValue('--dsw-alias-container-bg').trim()
  const hex3 = bg.match(/^#([0-9a-f]{3})$/i)
  if (hex3) {
    const [r, g, b] = hex3[1].split('').map(ch => parseInt(ch + ch, 16))
    return (r * 0.299 + g * 0.587 + b * 0.114) < 128
  }
  const hex6 = bg.match(/^#([0-9a-f]{6})$/i)
  if (hex6) {
    const n = parseInt(hex6[1], 16)
    const r = (n >> 16) & 255
    const g = (n >> 8) & 255
    const b = n & 255
    return (r * 0.299 + g * 0.587 + b * 0.114) < 128
  }
  const numbers = bg.match(/[\d.]+/g)?.slice(0, 3).map(Number)
  if (numbers?.length === 3) return (numbers[0] * 0.299 + numbers[1] * 0.587 + numbers[2] * 0.114) < 128
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

async function fsStat(scope: SessionScope, path: string, signal?: AbortSignal): Promise<{ version: string; size: number }> {
  return call<{ version: string; size: number }>('stat', scope, { path }, false, signal)
}

async function fsRead(scope: SessionScope, path: string, signal?: AbortSignal): Promise<{ content: string; version: string }> {
  return call<{ content: string; version: string }>('read', scope, { path }, false, signal)
}

async function fsWrite(scope: SessionScope, path: string, content: string, version?: string, keepalive = false): Promise<{ version?: string }> {
  return call<{ version?: string }>('write', scope, { path, content, ...(version ? { version } : {}) }, keepalive)
}

async function fsSaveImage(scope: SessionScope, path: string, data: string): Promise<{ path: string; bytes: number }> {
  return call<{ path: string; bytes: number }>('save-image', scope, { path, data })
}

async function call<T = { ok: true }>(method: string, scope: SessionScope, extra: Record<string, unknown>, keepalive = false, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/dsh-drawio/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: scope.sessionId, ...(scope.cwd ? { cwd: scope.cwd } : {}), ...extra }), keepalive, signal })
  const envelope = await response.json().catch(() => null) as { ok?: boolean; value?: T; error?: { message?: string } } | null
  if (!response.ok || envelope?.ok !== true || envelope.value === undefined) throw new Error(envelope?.error?.message ?? `HTTP ${response.status}`)
  return envelope.value
}

function CanvasIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none"><rect x="2.5" y="2.5" width="15" height="15" rx="2.5" stroke="currentColor"/><circle cx="7" cy="7" r="1.5" fill="currentColor"/><circle cx="13" cy="13" r="1.5" fill="currentColor"/><path d="M8.4 7.8l3.2 4.4M8.2 6.2h3.6M6.2 8.2v3.6" stroke="currentColor" strokeLinecap="round"/></svg>
}

function CameraIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5A1.5 1.5 0 0 1 5.5 5h1.8a1.5 1.5 0 0 0 1.2-.6l.5-.7A1.5 1.5 0 0 1 10.2 3h1.6a1.5 1.5 0 0 1 1.2.7l.5.7a1.5 1.5 0 0 0 1.2.6h1.8A1.5 1.5 0 0 1 18 6.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 15.5v-9z"/><circle cx="10" cy="11" r="3.5"/></svg>
}

function SaveIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M16 17H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h9.5l3.5 3.5V16a1 1 0 0 1-1 1z"/><path d="M13 17v-6H7v6"/><path d="M7 3v4h6"/></svg>
}

function CopyIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M4 13H3.5A1.5 1.5 0 0 1 2 11.5v-8A1.5 1.5 0 0 1 3.5 2h8A1.5 1.5 0 0 1 13 3.5V4"/></svg>
}

function DownloadIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3v10m0 0l-3.5-3.5M10 13l3.5-3.5"/><path d="M3 14v2a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-2"/></svg>
}

function ReloadIcon({ size = 14, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.7" /><polyline points="13.5 2.5 13.5 5.7 10.3 5.7" /></svg>
}

function CheckIcon({ size = 16, className }: { size?: number; className?: string }): JSX.Element {
  return <svg className={className} aria-hidden viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10.5l4 4 8-9"/></svg>
}

function CenteredMessage({ title, detail }: { title: string; detail: string }): JSX.Element {
  return <div style={styles.center}><strong>{title}</strong><span style={styles.muted}>{detail}</span></div>
}

const fileName = (path: string): string => path.replace(/\\/g, '/').split('/').pop() || path
const messageOf = (reason: unknown): string => reason instanceof Error ? reason.message : String(reason)
const statusText = (state: string): string => state === 'loading' ? '正在载入' : state === 'saving' ? '正在保存' : state === 'external' ? '已同步 AI 修改' : state === 'conflict' ? '检测到冲突' : state === 'error' ? '保存失败' : '已保存'
const fg = 'var(--dsw-alias-label-primary, currentColor)'
const muted = 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))'
const layer = 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-container-bg, Canvas))'
const surface = 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-container-bg, Canvas))'
const border = 'var(--dsw-alias-border-l4, var(--dsw-alias-border-l3, rgba(127,127,127,.24)))'
const accent = 'var(--dsw-alias-state-business-primary, #4176e6)'
const styles: Record<string, React.CSSProperties> = {
  root: { position: 'relative', width: '100%', height: '100%', minHeight: 0, overflow: 'hidden', color: fg, background: layer },
  frame: { display: 'block', width: '100%', height: '100%', border: 0, background: layer },
  toolbar: { position: 'absolute', right: 12, top: 10, zIndex: 10, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' },
  toolbarCapsule: { display: 'inline-flex', alignItems: 'center', height: 32, boxSizing: 'border-box', padding: '0 3px', border: `1px solid ${border}`, borderRadius: 8, background: `color-mix(in srgb, ${layer} 92%, transparent)`, boxShadow: '0 4px 14px color-mix(in srgb, #000000 10%, transparent)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)' },
  statusInline: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '0 7px 0 6px', fontSize: 11, color: muted, whiteSpace: 'nowrap', userSelect: 'none' },
  iconTrigger: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 24, border: 0, borderRadius: 6, color: muted, background: 'transparent', cursor: 'pointer', transition: 'background 0.12s ease, color 0.12s ease' },
  capsuleSep: { width: 1, height: 14, background: border, margin: '0 2px', flexShrink: 0 },
  exportTrigger: { display: 'inline-flex', alignItems: 'center', gap: 5, height: 24, padding: '0 8px', border: 0, borderRadius: 6, color: fg, background: 'transparent', fontSize: 12, fontWeight: 500, cursor: 'pointer', transition: 'background 0.12s ease, opacity 0.12s ease' },
  triggerActive: { opacity: 0.7, cursor: 'wait' },
  arrowIcon: { fontSize: 9, opacity: 0.55, marginLeft: 1 },
  exportMenu: { marginTop: 6, width: 228, padding: 11, border: `1px solid ${border}`, borderRadius: 11, background: `color-mix(in srgb, ${layer} 94%, transparent)`, boxShadow: '0 12px 32px color-mix(in srgb, #000000 20%, transparent)', backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)', display: 'flex', flexDirection: 'column', gap: 9 },
  menuHeader: { display: 'flex', flexDirection: 'column', gap: 2, paddingBottom: 7, borderBottom: `1px solid ${border}` },
  menuTitle: { fontSize: 12, fontWeight: 600, color: fg },
  menuSub: { fontSize: 10.5, color: muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  formatRow: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 4 },
  formatBtn: { padding: '5px 2px', border: `1px solid ${border}`, borderRadius: 6, background: 'transparent', color: muted, fontSize: 10.5, cursor: 'pointer', textAlign: 'center', transition: 'all 0.12s ease' },
  formatBtnActive: { color: fg, fontWeight: 600, background: `color-mix(in srgb, ${surface} 85%, transparent)` },
  checkRow: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: muted, cursor: 'pointer', userSelect: 'none' },
  checkbox: { cursor: 'pointer', margin: 0 },
  actionCol: { display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 2 },
  actionBtn: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, height: 29, padding: '0 10px', border: `1px solid ${border}`, borderRadius: 7, background: 'transparent', color: fg, fontSize: 11.5, fontWeight: 500, cursor: 'pointer', transition: 'background 0.12s ease' },
  actionBtnPrimary: { color: '#ffffff', border: 'none', fontWeight: 500 },
  toast: { position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 12, display: 'flex', alignItems: 'center', gap: 6, padding: '6px 14px', border: `1px solid ${border}`, borderRadius: 999, background: `color-mix(in srgb, ${layer} 92%, transparent)`, color: fg, boxShadow: '0 8px 22px color-mix(in srgb, #000000 18%, transparent)', fontSize: 12, backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)', pointerEvents: 'none' },
  status: { position: 'absolute', right: 10, bottom: 9, zIndex: 2, display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 9px', border: `1px solid ${border}`, borderRadius: 999, color: muted, background: `color-mix(in srgb, ${layer} 88%, transparent)`, boxShadow: '0 2px 8px color-mix(in srgb, #000000 12%, transparent)', backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', fontSize: 11, pointerEvents: 'none' },
  statusError: { color: 'var(--dsw-alias-state-error-primary, #ef4444)' },
  dot: { width: 6, height: 6, borderRadius: 99, background: accent },
  error: { position: 'absolute', left: 10, bottom: 9, zIndex: 3, padding: '4px 10px', border: `1px solid ${border}`, borderRadius: 8, color: 'var(--dsw-alias-state-error-primary, #ef4444)', background: `color-mix(in srgb, ${layer} 92%, transparent)`, backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)', cursor: 'pointer', font: 'inherit', fontSize: 11 },
  center: { boxSizing: 'border-box', width: '100%', height: '100%', display: 'grid', placeContent: 'center', gap: 6, padding: 24, color: fg, background: layer, textAlign: 'center' },
  muted: { color: muted, fontSize: 12 },
}
