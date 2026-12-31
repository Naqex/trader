import { chartTimezone, formatClockTime, getTimezone, normalizeChartTimezone, setTimezone } from './timezone.js'
import { nativeChartPalette } from './nativeChartPalette.js'
import { useTestingLocale } from './testingLocale.jsx'
import { useEffect, useRef, useState } from 'react'
import { createAdvancedReplayDatafeed } from './advancedReplayDatafeed.js'
import { createLiveChartDatafeed } from './liveChartDatafeed.js'
import { createReplayChartWindowReader } from './replayChartWindow.js'
import { advancedChartSettingsKey, createAdvancedChartSettingsAdapter, readChartSnapshot, writeChartSnapshot } from './advancedChartStorage.js'
import { createChartSave } from './advancedChartSave.js'
import { bindBrowserChartAnnotations } from './browserChartAnnotations.js'
import { createSessionLabelsOverlay, createTradingSessionsIndicators, TRADING_SESSIONS_STUDY_NAME } from './tradingSessionsIndicator.js'
import { aggregateM1RowsToH1Bars, analyzeH1Context, createH1CoachHudOverlay, mergeH1Bars, readH1ZonesEnabled, writeH1ZonesEnabled } from './h1CoachZones.js'
import ChartLoadingState from './ChartLoadingState.jsx'
import { createAdvancedOrderOverlay, readOrderPriceScale } from './advancedOrderOverlay.js'
import { orderPriceColor, orderKinds } from './replayOrderLabels.js'
import LegacyModal from './LegacyModal.jsx'
import PartialCloseDialog from './PartialCloseDialog.jsx'
import './chart-order-close.css'

let libraryPromise
const volumeAppearance = theme => {
  const p = nativeChartPalette(theme)
  return {
    'volume.color.0': p.candleNegative,
    'volume.color.1': p.candlePositive,
    'volume ma.color': p.highlight,
    // Volume and its SMA are opt-in in the replay workspace. Keep restored
    // layouts from reviving the default SMA 9 line on a fresh chart.
    'volume ma.visible': false,
  }
}
function hideDefaultVolumeStudies(chart) {
  for (const study of chart.getAllStudies()) {
    if (study.name !== 'Volume') continue
    chart.setEntityVisibility(study.id, false)
  }
}
function applyVolumeAppearance(widget, chart, theme) {
  const overrides = volumeAppearance(theme)
  widget.applyStudiesOverrides(Object.fromEntries(Object.entries(overrides).map(([key, value]) => [`volume.${key}`, value])))
  // Restored Volume studies carry their own styles; defaults alone cannot repaint them.
  for (const study of chart.getAllStudies()) if (study.name === 'Volume') chart.getStudyById(study.id).applyOverrides(overrides)
}
const paneAppearance = theme => {
  const p = nativeChartPalette(theme)
  return {
    'paneProperties.backgroundType': 'solid', 'paneProperties.background': p.canvas,
    'paneProperties.vertGridProperties.color': p.grid, 'paneProperties.horzGridProperties.color': p.grid,
    'scalesProperties.textColor': p.text, 'scalesProperties.lineColor': p.border,
    ...Object.fromEntries(['candleStyle', 'hollowCandleStyle', 'haStyle'].flatMap(style =>
      ['upColor', 'borderUpColor', 'wickUpColor', 'downColor', 'borderDownColor', 'wickDownColor'].map(key =>
        [`mainSeriesProperties.${style}.${key}`, key.includes('Up') || key === 'upColor' ? p.candlePositive : p.candleNegative]))),
    'mainSeriesProperties.barStyle.upColor': p.candlePositive,
    'mainSeriesProperties.barStyle.downColor': p.candleNegative,
    'mainSeriesProperties.lineStyle.color': p.primary,
    'mainSeriesProperties.areaStyle.linecolor': p.primary,
    'mainSeriesProperties.areaStyle.color1': `${p.primary}33`,
    'mainSeriesProperties.areaStyle.color2': `${p.primary}05`,
  }
}
function loadLibrary() {
  if (window.TradingView?.widget) return Promise.resolve()
  if (!libraryPromise) libraryPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/charting_library/charting_library.standalone.js?iframe=srcdoc'
    script.onload = () => window.TradingView?.widget ? resolve() : reject(new Error('Advanced Charts bundle không hợp lệ.'))
    script.onerror = () => { script.remove(); libraryPromise = null; reject(new Error('Không tải được bộ Advanced Charts local tại /charting_library/.')) }
    document.head.append(script)
  })
  return libraryPromise
}

export default function TradingViewReplayChart(props) {
  const { t, locale, timezone } = useTestingLocale()

  const { workspace, sessionId, datasetId, datasetSha256, symbol, assetClass, seconds, tickSize, rows, cutoff, theme, drawings, levels, orderEditable, orderGeneration, viewportRequest, marketMode = 'replay' } = props
  const host = useRef(null), instance = useRef(null), liveAdapter = useRef(null), latest = useRef(props)
  latest.current = props
  const [status, setStatus] = useState('loading'), [message, setMessage] = useState('')
  useEffect(() => { latest.current.onStatusChange?.(status) }, [status])
  const [layoutStatus, setLayoutStatus] = useState('saved')
  const [closeTarget, setCloseTarget] = useState(null)
  useEffect(()=>{
    if(status==='ready'&&host.current)return bindBrowserChartAnnotations(host.current)
  },[status,sessionId])
  const [closing, setClosing] = useState(false)
  const widgetSeconds = marketMode === 'live' ? null : seconds
  const storageKey = marketMode === 'live' ? `tw:advanced-chart:live:v1:${workspace}:${sessionId}:${datasetId}` : `tw:advanced-chart:v1:${workspace}:${sessionId}:${datasetId}`

  useEffect(() => {
    let cancelled = false, layoutSave, historyReader, saveState = 'saved', restoringImports = false, importedShapes = [], autoZoneShapes = []
    let widget, adapter, chart, headerSlots, headerObserver, nativeHeader, chartReady = false, renderingOverlays = false, fittedLevels = '', reservedWidth = -1, chromeWidth = -1, chromeHeight = -1, resizeFrame = 0, publishFrame = 0
    let orderOverlay, sessionLabelsOverlay, h1HudOverlay, handleTimezoneChange
    let h1Bars = [], h1LoadedHour = null, h1LastCutoff = null, h1FetchedFromDb = false, h1Loading = false, h1Error = false, h1ZonesEnabled = readH1ZonesEnabled(typeof localStorage !== 'undefined' ? localStorage : null, workspace), h1Context = null, h1RequestSeq = 0, h1FetchTimer = 0, srcdocTimer = 0, lastAutoZoneSignature = '', lastH1RefreshKey = ''
    const lineByKind = new Map(), lineSignatures = new Map()
    const resizeChrome = () => {
      const frame = host.current?.querySelector('iframe'), canvas = host.current?.closest('.chart-canvas')
      if (!frame?.contentDocument || !canvas) return
      canvas.closest('.replay-shell')?.style.setProperty('--legacy-frame-height', `${canvas.closest('.chart-frame').clientHeight}px`)
      const width = Math.round(host.current.clientWidth), height = Math.round(host.current.clientHeight)
      const reserved = Math.max(0, Math.round(host.current.clientWidth - canvas.clientWidth))
      if (width === chromeWidth && height === chromeHeight && reserved === reservedWidth) return
      chromeWidth = width; chromeHeight = height; reservedWidth = reserved
      frame.contentDocument.documentElement.style.setProperty('--legacy-reserved-width', `${reserved}px`)
      // v23 measures body on resize. Coalesce chart-frame changes to one native
      // resize per animation frame so a grip drag cannot queue layout work.
      if (resizeFrame === 0) resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0
        const current = host.current?.querySelector('iframe')
        if (current?.isConnected) {
          current.contentWindow?.dispatchEvent(new Event('resize'))
          resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; if (!cancelled) { orderOverlay?.sync(); sessionLabelsOverlay?.sync(); h1HudOverlay?.sync() } })
        }
      })
    }
    const publishHeader = interval => {
      if (!cancelled && chartReady && host.current && headerSlots?.market) latest.current.onHeaderSlots?.({ ...headerSlots, saveState, interval: typeof interval === 'string' ? interval : chart.resolution(), chartType: chart.chartType(), compact: host.current.clientWidth < 1180, headerHeight: headerSlots.market.ownerDocument.querySelector('.layout__area--top')?.getBoundingClientRect().height || 38 })
    }
    const loadingTimer = setTimeout(() => {
      if (cancelled || chartReady) return
      setStatus('error')
      setMessage('Advanced Charts chưa tải được. Thử mở trang này trong Chrome/Edge hoặc dùng chart dự phòng.')
    }, 20000)
    setStatus('loading'); setMessage('')
    const save = () => layoutSave?.save()
    const scheduleSave = () => { if (chartReady && !restoringImports && !renderingOverlays) layoutSave?.dirty() }
    const clearAutoZones = () => {
      lastAutoZoneSignature = ''
      if (!chart || !autoZoneShapes.length) { autoZoneShapes = []; return }
      const prev = restoringImports
      restoringImports = true
      try {
        const existing = new Set(chart.getAllShapes().map(shape => shape.id))
        for (const id of autoZoneShapes) if (existing.has(id)) chart.removeEntity(id)
      } finally {
        autoZoneShapes = []
        restoringImports = prev
      }
    }
    const drawAutoZones = (force = false) => {
      if (cancelled || !chart || !chartReady) return
      const zones = h1ZonesEnabled && marketMode !== 'live' ? (h1Context?.zones || []) : []
      const nextSignature = `${h1ZonesEnabled}|${zones.map(z => `${z.side}:${z.startSec}:${z.top}:${z.bottom}`).join(',')}`
      if (!force && nextSignature === lastAutoZoneSignature) return
      clearAutoZones()
      lastAutoZoneSignature = nextSignature
      if (!zones.length) return
      const cutoffSec = Math.floor(Number(latest.current.cutoff))
      if (!Number.isFinite(cutoffSec)) return
      const prev = restoringImports
      restoringImports = true
      try {
        for (const zone of zones) {
          const endSec = Math.max(zone.startSec + 3600, cutoffSec)
          const color = zone.side === 'supply' ? '#f43f5e' : '#10b981'
          const borderColor = zone.side === 'supply' ? 'rgba(244, 63, 94, 0.65)' : 'rgba(16, 185, 129, 0.65)'
          const baseOpts = { lock: true, disableSelection: true, disableSave: true, disableUndo: true, showInObjectsTree: false }
          const fillId = chart.createMultipointShape(
            [{ time: zone.startSec, price: zone.top }, { time: endSec, price: zone.bottom }],
            {
              ...baseOpts,
              shape: 'rectangle',
              overrides: {
                // Keep rectangle fill borderless so extendRight never leaves a vertical seam at cutoff;
                // draw crisp top, bottom, and left outer edges separately below.
                color: 'rgba(0, 0, 0, 0)',
                backgroundColor: color,
                transparency: 88,
                linewidth: 0,
                extendRight: true,
                fillBackground: true,
                showLabel: false,
              },
            },
          )
          if (fillId) autoZoneShapes.push(fillId)
          for (const price of [zone.top, zone.bottom]) {
            const rayId = chart.createShape(
              { time: zone.startSec, price },
              {
                ...baseOpts,
                shape: 'horizontal_ray',
                overrides: { linecolor: borderColor, linewidth: 1, linestyle: 0, showPrice: false, showLabel: false },
              },
            )
            if (rayId) autoZoneShapes.push(rayId)
          }
          const leftId = chart.createMultipointShape(
            [{ time: zone.startSec, price: zone.top }, { time: zone.startSec, price: zone.bottom }],
            {
              ...baseOpts,
              shape: 'trend_line',
              overrides: { linecolor: borderColor, linewidth: 1, linestyle: 0, extendLeft: false, extendRight: false, showLabel: false },
            },
          )
          if (leftId) autoZoneShapes.push(leftId)
        }
      } catch { /* Optional auto-zone overlay; ignore transient shape API errors. */ }
      finally { restoringImports = prev }
    }
    const refreshH1Coach = (forceFetch = false, deferMs = 0) => {
      if (cancelled || !chart || !chartReady || marketMode === 'live' || !historyReader) return
      const state = latest.current
      const cutoffSec = Math.floor(Number(state.cutoff))
      const cursorIndex = state.viewCursorIndex
      const currentPrice = state.rows?.at?.(-1)?.close
      if (!Number.isFinite(cutoffSec) || !Number.isInteger(cursorIndex) || cursorIndex < 0) return
      const hourBucket = Math.floor(cutoffSec / 3600)
      const refreshKey = `${hourBucket}|${currentPrice ?? ''}|${tickSize ?? ''}`
      const updateContext = () => {
        h1Context = analyzeH1Context(h1Bars, cutoffSec, currentPrice, tickSize)
        lastH1RefreshKey = refreshKey
        drawAutoZones()
        h1HudOverlay?.sync()
      }
      const sameLoadedHour = h1FetchedFromDb && h1LoadedHour === hourBucket && h1Bars.length
      const forwardWithinWindow = h1FetchedFromDb && h1LastCutoff !== null && cutoffSec >= h1LastCutoff && hourBucket - h1LoadedHour <= 24
      if (!forceFetch && (sameLoadedHour || forwardWithinWindow) && h1Bars.length) {
        if (hourBucket > h1LoadedHour) {
          h1Bars = mergeH1Bars(h1Bars, aggregateM1RowsToH1Bars(state.rows, cutoffSec))
          h1LoadedHour = hourBucket
        }
        h1RequestSeq++
        h1Loading = false
        h1Error = false
        h1LastCutoff = cutoffSec
        if (refreshKey === lastH1RefreshKey) {
          drawAutoZones()
          h1HudOverlay?.sync()
          return
        }
        updateContext()
        return
      }
      // Instant local H1 seed (or causal slice of already-loaded bars) so HUD never lags behind a rewind/startup.
      if (h1Bars.length) {
        updateContext()
      } else if (state.rows?.length) {
        const seeded = aggregateM1RowsToH1Bars(state.rows, cutoffSec)
        if (seeded.length) {
          h1Bars = seeded
          updateContext()
        }
      }
      const startFetch = () => {
        if (cancelled) return
        const seq = ++h1RequestSeq
        h1Loading = true; h1Error = false
        h1HudOverlay?.sync()
        historyReader.read({ resolution: '60', countBack: 96, cursorIndex, cutoff: cutoffSec }).then(bars => {
          if (cancelled || seq !== h1RequestSeq) return
          h1Bars = bars
          h1LoadedHour = hourBucket
          h1LastCutoff = cutoffSec
          h1FetchedFromDb = true
          h1Loading = false
          h1Error = false
          updateContext()
        }).catch(error => {
          if (cancelled || seq !== h1RequestSeq || error?.name === 'AbortError') return
          h1Loading = false
          h1Error = true
          h1HudOverlay?.sync()
        })
      }
      clearTimeout(h1FetchTimer)
      if (deferMs > 0) h1FetchTimer = setTimeout(startFetch, deferMs)
      else startFetch()
    }
    const clearOrderHandles = () => { clearAutoZones(); orderOverlay?.destroy(); orderOverlay = null; sessionLabelsOverlay?.destroy(); sessionLabelsOverlay = null; h1HudOverlay?.destroy(); h1HudOverlay = null }
    const syncReplayClockDisplay = () => {
      if (cancelled || marketMode === 'live') return
      try {
        const doc = host.current?.querySelector('iframe')?.contentDocument
        const btn = doc?.querySelector('[data-name="time-zone-menu"]')
        if (!btn) return
        const tz = normalizeChartTimezone(chart?.getTimezoneApi?.()?.getTimezone?.()?.id) || getTimezone()
        const hhmmss = formatClockTime(latest.current.cutoff, tz)
        if (!hhmmss) return
        // TradingView updates this button on a 1s setInterval; rewrite only the HH:mm:ss
        // prefix inside its existing text node so steps reflect immediately while preserving
        // its own timezone suffix and React node identity.
        const walker = doc.createTreeWalker(btn, 4)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.nodeValue
          if (text && /^\d{2}:\d{2}:\d{2}\s+\(/.test(text)) {
            const next = text.replace(/^\d{2}:\d{2}:\d{2}/, hhmmss)
            if (next !== text) node.nodeValue = next
            break
          }
        }
      } catch { /* Cosmetic clock sync; ignore if library DOM differs. */ }
    }
    const pinReplayClock = () => {
      if (cancelled || marketMode === 'live') return
      try {
        const api = host.current?.querySelector('iframe')?.contentWindow?.ChartApiInstance
        if (api && !api.__naqexReplayClockPinned) {
          api.__naqexReplayClockPinned = true
          api.serverTimeOffset = () => {
            const cutoffSec = Number(latest.current.cutoff)
            return Number.isFinite(cutoffSec) ? cutoffSec - Date.now() / 1000 : 0
          }
          api.getCurrentUTCTime = () => {
            const cutoffSec = Number(latest.current.cutoff)
            return Number.isFinite(cutoffSec) ? cutoffSec : Date.now() / 1000
          }
          api.serverTime = () => api.getCurrentUTCTime() * 1000
        }
      } catch { /* Cosmetic clock pin; ignore if library internals differ. */ }
      syncReplayClockDisplay()
    }
    const orderPane = () => {
      const frame = host.current?.querySelector('iframe'), doc = frame?.contentDocument
      const priceScale = readOrderPriceScale(chart)
      if (!doc || !priceScale) return null
      const { pane:paneApi, scale, range } = priceScale
      const pane = doc.querySelector('td.chart-markup-table.pane div.chart-gui-wrapper') || doc.querySelector('td.chart-markup-table.pane')
      const rect = pane?.getBoundingClientRect?.()
      const canvas = host.current?.closest('.chart-canvas')
      if (!rect || !Number.isFinite(rect.top) || !canvas) return null
      const height = Number(paneApi.getHeight?.() || rect.height)
      if (!range || !(height > 0) || !(range.to > range.from)) return null
      return { doc, scale, rect, range, height, canvas }
    }
    const syncOrderHandles = () => {
      orderOverlay ??= createAdvancedOrderOverlay({
        getState: () => ({ ...latest.current,
          onOrderClose: () => setCloseTarget({ generation: latest.current.orderGeneration, levels: latest.current.levels }),
          onOrderPartial: () => setCloseTarget({ generation: latest.current.orderGeneration, levels: latest.current.levels, partial: true }),
        }),
        getPane: orderPane,
        getLine: kind => lineByKind.get(kind),
        t,
      })
      orderOverlay.sync()
      sessionLabelsOverlay ??= createSessionLabelsOverlay({ getChart: () => (cancelled ? null : chart), getPane: orderPane })
      sessionLabelsOverlay.scheduleSync()
      h1HudOverlay ??= createH1CoachHudOverlay({
        getState: () => ({
          visible: marketMode !== 'live' && Boolean(historyReader),
          theme: latest.current.theme,
          enabled: h1ZonesEnabled,
          loading: h1Loading,
          error: h1Error,
          context: h1Context,
        }),
        getPane: orderPane,
        onToggleZones: () => {
          h1ZonesEnabled = !h1ZonesEnabled
          writeH1ZonesEnabled(typeof localStorage !== 'undefined' ? localStorage : null, workspace, h1ZonesEnabled)
          drawAutoZones()
          h1HudOverlay?.sync()
        },
      })
      h1HudOverlay.sync()
    }
    const saveShortcut = event => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') { event.preventDefault(); save() }
    }
    loadLibrary().then(() => {
      if (cancelled) return
      const current = latest.current
      historyReader = datasetSha256 ? createReplayChartWindowReader({ workspace, sessionId, datasetId, datasetSha256 }) : null
      const readHistory = historyReader ? (resolution, period) => {
        const state = latest.current
        return historyReader.read({ resolution, ...period, cursorIndex: state.viewCursorIndex, cutoff: state.cutoff })
      } : undefined
      adapter = (marketMode === 'live' ? createLiveChartDatafeed : createAdvancedReplayDatafeed)({ symbol, assetClass, seconds: current.seconds, tickSize, rows: current.rows, cutoff: current.cutoff, readHistory, timeframes:current.liveTimeframes, onResolution:resolution=>{
        // A route change during library startup must win over the widget's initial request.
        if (!chart && resolution !== latest.current.preferredInterval) return
        latest.current.onIntervalChange?.(resolution)
      } })
      if (marketMode === 'live') liveAdapter.current = adapter
      let saved
      try { saved = readChartSnapshot(localStorage, storageKey, Number(current.cutoff)) }
      catch { setMessage('Không đọc được chart đã lưu trên trình duyệt này.') }
      const seriesState = saved?.charts?.[0]?.panes?.flatMap(pane => pane.sources || []).find(source => source.type === 'MainSeries')?.state
      const restoredInterval = adapter.supported.includes(current.preferredInterval) ? current.preferredInterval : marketMode !== 'live' && adapter.supported.includes(seriesState?.interval) ? seriesState.interval : adapter.supported.includes(current.fallbackInterval) ? current.fallbackInterval : adapter.interval
      if (seriesState) { seriesState.symbol = symbol; seriesState.interval = restoredInterval }
      const settingsAdapter = createAdvancedChartSettingsAdapter(typeof localStorage !== 'undefined' ? localStorage : null, advancedChartSettingsKey(workspace))
      widget = new window.TradingView.widget({
        container: host.current, library_path: '/charting_library/', datafeed: adapter.datafeed,
        symbol, interval: restoredInterval, locale: locale.slice(0, 2), timezone: chartTimezone(), theme: theme === 'light' ? 'Light' : 'Dark', autosize: true,
        ...(saved ? { saved_data: saved } : {}),
        settings_adapter: settingsAdapter,
        custom_indicators_getter: PineJS => Promise.resolve(createTradingSessionsIndicators(PineJS)),
        custom_css_url: '/chart-legacy.css?v=compact-0.3.1', favorites: { intervals: adapter.supported, chartTypes: ['Candles'] },
        header_widget_buttons_mode: 'adaptive',
        auto_save_delay: 1,
        enabled_features: ['seconds_resolution', 'items_favoriting'],
        // v23's sampled analytics assumes an http document URL and fails on srcdoc.
        disabled_features: ['14851', 'create_volume_indicator_by_default', 'main_series_scale_menu', 'header_symbol_search', 'symbol_search_hot_key', 'compare_symbol', 'header_compare', 'header_saveload', 'use_localstorage_for_settings', 'header_screenshot', 'header_fullscreen_button', 'widget_logo'],
        overrides: paneAppearance(theme),
        studies_overrides: Object.fromEntries(Object.entries(volumeAppearance(theme)).map(([key, value]) => [`volume.${key}`, value])),
      })
      widget.onChartReady(() => {
        if (cancelled) return
        const frame = host.current?.querySelector('iframe')
        if (frame) { frame.title = marketMode === 'live' ? `MT5 · ${symbol}` : t('Biểu đồ replay {symbol}', { symbol }); if (frame.contentDocument) frame.contentDocument.title = `Naqex Trader · ${symbol}` }
        chart = widget.activeChart()
        const tzApi = chart.getTimezoneApi()
        tzApi.setTimezone(chartTimezone())
        handleTimezoneChange = next => {
          if (cancelled) return
          const normalized = normalizeChartTimezone(next)
          if (normalized && normalized !== getTimezone()) setTimezone(normalized)
          setTimeout(syncReplayClockDisplay, 0)
        }
        tzApi.onTimezoneChanged?.().subscribe(null, handleTimezoneChange)
        layoutSave = createChartSave({
          snapshot: callback => widget.save(callback),
          persist: (at, layout) => writeChartSnapshot(localStorage, storageKey, at, layout),
          context: () => ({ generation: latest.current.orderGeneration, cutoff: Number(latest.current.cutoff) }),
          onState: value => { saveState = value; setLayoutStatus(value); publishHeader(); if (value === 'error') setMessage('Không lưu được chart: bộ nhớ trình duyệt không khả dụng hoặc đã đầy.'); else if (value === 'saved') setMessage('Đã lưu chart trên trình duyệt này.'); else if (value === 'dirty') setMessage('Có thay đổi chart chưa lưu.'); else setMessage('') },
        })
        // Restoring a layout cannot change the authoritative dataset symbol.
        if (chart.symbol() !== symbol) chart.setSymbol(symbol)
        const preferred = marketMode === 'live' ? latest.current.preferredInterval : null
        if (adapter.supported.includes(preferred) && chart.resolution() !== preferred) chart.setResolution(preferred)
        else if (!adapter.supported.includes(chart.resolution())) chart.setResolution(adapter.interval)
        const refresh = () => {
          if (cancelled || !chart || !latest.current.rows.length) return
          if (orderOverlay?.isDragging()) return
          renderingOverlays = true
          try {
            const state = latest.current
            // Equal-price native labels stack in reverse creation order: Entry, TP, SL.
            const kinds = orderKinds(state.levels).reverse()
            for (const [kind,line] of lineByKind) if (!kinds.includes(kind)) { line.remove(); lineByKind.delete(kind); lineSignatures.delete(kind) }
            for (const kind of kinds) {
              const value = state.levels?.[kind] ?? (kind === 'stop' ? state.levels?.ghostStop : state.levels?.ghostTarget)
              if (!(value > 0)) {
                lineByKind.get(kind)?.remove(); lineByKind.delete(kind); lineSignatures.delete(kind)
                continue
              }
              const priceColor = orderPriceColor(kind, state.theme, false, state.levels.side)
              let line = lineByKind.get(kind)
              if (!line) {
                line = chart.createOrderLine()
                if (!line) continue
                // Native primitives own price/scale anchoring; the iframe DOM
                // owns labels and drag targets. No duplicate canvas hit areas.
                line.setTooltip(kind === 'entry' ? 'Entry' : kind === 'stop' ? 'Stop loss' : 'Take profit')
                  .setText('').setQuantity('').setEditable(false).setCancellable(false)
                  .setBodyBorderColor('rgba(0, 0, 0, 0)').setBodyBackgroundColor('rgba(0, 0, 0, 0)').setBodyTextColor('rgba(0, 0, 0, 0)')
                  .setQuantityBorderColor('rgba(0, 0, 0, 0)').setQuantityBackgroundColor('rgba(0, 0, 0, 0)').setQuantityTextColor('rgba(0, 0, 0, 0)')
                  // Native line color also paints its price-axis label. Keep
                  // that label, and let the existing marker draw its own line.
                  .setExtendLeft(false).setLineLength(0)
                lineByKind.set(kind, line)
              }
              const signature = [value, state.levels.side, priceColor].join(':')
              if (lineSignatures.get(kind) !== signature) {
                line.setPrice(value).setDirection(state.levels.side === 'SELL' ? 'sell' : 'buy')
                  .setMode(kind === 'stop' ? 'stop' : kind.startsWith('target') ? 'limit' : '')
                  .setLineColor(priceColor).setLineStyle(2)
                lineSignatures.set(kind, signature)
              }
            }
            const signature = state.levels ? [state.levels.side, state.levels.entry, state.levels.timestamp].join(':') : ''
            if (signature !== fittedLevels) {
              if (!state.levels || fitOrder()) fittedLevels = signature
            }
          } finally {
            renderingOverlays = false
          }
          syncOrderHandles()
        }
        const fitOrder = () => {
          const levels = latest.current.levels
          if (!levels) return
          const priceScale = readOrderPriceScale(chart)
          if (!priceScale) return false
          const { range, scale } = priceScale
          const prices = [levels.entry, levels.stop, levels.target, levels.ghostStop, levels.ghostTarget, ...(levels.targets || []).map(target => target.price)].filter(value => Number.isFinite(value) && value > 0)
          // Reopening an already visible position must not compound padding and
          // progressively zoom the chart out until protection drags cross zero.
          if (prices.every(price => price >= range.from && price <= range.to)) return true
          const from = Math.min(range.from, range.to, ...prices)
          const to = Math.max(range.from, range.to, ...prices)
          const padding = (to - from) * .06
          scale.setVisiblePriceRange({ from: from - padding, to: to + padding })
          return true
        }
        const importAnnotations = () => {
          if (cancelled) return
          restoringImports = true
          try {
            const existing = new Set(chart.getAllShapes().map(shape => shape.id))
            for (const id of importedShapes) if (existing.has(id)) chart.removeEntity(id)
            importedShapes = []
            for (const record of latest.current.drawings) {
              if (record.hidden) continue
              const payload = record.payload
              const shape = { 'horizontal-line': 'horizontal_line', entry: 'horizontal_line', sl: 'horizontal_line', tp: 'horizontal_line',
                trendline: 'trend_line', zone: 'rectangle', text: 'text', arrow: payload.anchors.length > 1 ? 'arrow' : 'arrow_up' }[payload.annotation_type]
              if (!shape) continue
              const points = payload.anchors.map(anchor => ({ time: Number(anchor.timestamp), price: Number(anchor.price) }))
              const palette = nativeChartPalette(latest.current.theme)
              const color = payload.annotation_type === 'sl' ? palette.negative : payload.annotation_type === 'tp' ? palette.positive : record.local ? palette.highlight : palette.primary
              const options = { shape, text: payload.label, lock: true, disableSelection: true, disableSave: true, disableUndo: true, showInObjectsTree: false,
                overrides: { linecolor: color, color, textColor: color, backgroundColor: color, transparency: 85 } }
              const id = points.length === 1 && shape !== 'text' ? chart.createShape(points[0], options) : chart.createMultipointShape(points, options)
              if (id) importedShapes.push(id)
            }
          } finally { restoringImports = false }
        }
        const ready = () => {
          if (cancelled) return
          // Saved layouts carry palette values; repaint with the native chart theme.
          widget.changeTheme(latest.current.theme === 'light' ? 'Light' : 'Dark').then(() => {
            if (cancelled) return
            widget.applyOverrides(paneAppearance(latest.current.theme))
            applyVolumeAppearance(widget, chart, latest.current.theme)
            hideDefaultVolumeStudies(chart)
            // Seed/upgrade the trading-sessions highlight once per workspace so users can remove it cleanly afterward.
            const sessionsSeedKey = `tw:advanced-chart:sessions-seeded:v4:${workspace}`
            try {
              const alreadySeeded = localStorage.getItem(sessionsSeedKey) === '1'
              const existingSessions = chart.getAllStudies().filter(study => study.name === TRADING_SESSIONS_STUDY_NAME)
              if (!alreadySeeded) {
                for (const oldStudy of existingSessions) chart.removeEntity(oldStudy.id)
                chart.createStudy(TRADING_SESSIONS_STUDY_NAME, true, false)
                localStorage.setItem(sessionsSeedKey, '1')
                scheduleSave()
              }
            } catch { /* Optional visual indicator seeding. */ }
            refresh(); importAnnotations()
            clearTimeout(loadingTimer)
            setStatus('ready')
            chartReady = true
            pinReplayClock()
            refreshH1Coach(true, 250)
            publishHeader()
            if (!saved) scheduleSave()
          }).catch(error => { if (!cancelled) { clearTimeout(loadingTimer); setStatus('error'); setMessage(String(error.message || error)) } })
        }
        instance.current = { widget, adapter, historyReader, chart, refresh, importAnnotations, refreshH1Coach, syncReplayClockDisplay, save, scheduleSave }
        if (!(marketMode === 'live' ? adapter.update(latest.current.rows, latest.current.seconds) : adapter.update(latest.current.rows, latest.current.cutoff, latest.current.stepTail))) { historyReader?.reset(); chart.resetData() }
        // Panning keeps playback running; order drag handles pause separately.
        let replayHoverTimestamp = null
        widget.subscribe('mouse_down', () => {
          if (!['cursor', 'dot', 'arrow_cursor'].includes(widget.selectedLineTool())) latest.current.onOrderDragStart()
          if (!latest.current.selectingReplayBar) return
          // Crosshair updates from the same native pointer event may arrive
          // after mouse_down. Read that event before selecting a known candle.
          requestAnimationFrame(() => { if (!cancelled && latest.current.selectingReplayBar && replayHoverTimestamp != null) latest.current.onReplayBarSelect?.(replayHoverTimestamp) })
        })
        widget.subscribe('onAutoSaveNeeded', scheduleSave)
        widget.subscribe('study_event', () => { scheduleSave(); sessionLabelsOverlay?.invalidateStudyCache(); sessionLabelsOverlay?.scheduleSync() })
        widget.subscribe('drawing_event', (id, event) => {
          if (restoringImports || renderingOverlays) return
          if (importedShapes.includes(id)) { if (event === 'remove') setTimeout(importAnnotations, 0); return }
          if (autoZoneShapes.includes(id)) return
          if (['create', 'move', 'remove', 'hide', 'show', 'properties_changed', 'points_changed'].includes(event)) scheduleSave()
        })
        let lastCrosshairTime = NaN
        chart.crossHairMoved().subscribe(null, event => {
          const time = Number(event.time)
          replayHoverTimestamp = Number.isFinite(time) && time <= Number(latest.current.cutoff) ? time : null
          if (!latest.current.onCrosshair) return
          const key = Number.isFinite(time) ? time : null
          if (Object.is(key, lastCrosshairTime)) return
          lastCrosshairTime = key
          const row = key == null ? null : latest.current.rows.find(row => Number(row.timestamp) === key) || historyReader?.nativeRow(key, adapter.interval)
          latest.current.onCrosshair(row ? { row } : null)
        })
        headerSlots = { save, fitOrder, intervals: adapter.supported,
          setInterval: value => { if (!cancelled && adapter.supported.includes(value)) chart.setResolution(value) },
          setType: value => { if (!cancelled) { latest.current.onOrderDragStart(); chart.setChartType(value) } },
          action: value => { if (!cancelled) { latest.current.onOrderDragStart(); chart.executeActionById(value) } },
          objects: () => cancelled ? [] : [...chart.getAllStudies().map(item => ({ ...item, kind:'study', visible:chart.getStudyById(item.id).isVisible() })), ...chart.getAllShapes().filter(item => !importedShapes.includes(item.id) && !autoZoneShapes.includes(item.id)).map(item => ({ ...item, kind:'shape', visible:chart.getShapeById(item.id).getProperties().visible !== false }))],
          positionSetup: () => {
            if (cancelled) return null
            try {
              const candidates = chart.getAllShapes().filter(item => !importedShapes.includes(item.id) && !autoZoneShapes.includes(item.id) && (item.name === 'long_position' || item.name === 'short_position'))
              if (!candidates.length) return null
              const selectedIds = new Set(chart.selection?.().allSources?.() || [])
              const picked = candidates.find(item => selectedIds.has(item.id)) || candidates.at(-1)
              const shape = chart.getShapeById(picked.id)
              return { id: picked.id, name: picked.name, points: shape.getPoints(), properties: shape.getProperties() }
            } catch { return null }
          },
          objectAction: (item, action) => {
            if (cancelled) return
            latest.current.onOrderDragStart()
            if (action === 'remove') chart.removeEntity(item.id)
            else if (action === 'visibility') chart.setEntityVisibility(item.id, !item.visible)
            else if (chart.selection().canBeAddedToSelection(item.id)) chart.selection().set(item.id)
            if (action !== 'select') { scheduleSave(); sessionLabelsOverlay?.invalidateStudyCache(); sessionLabelsOverlay?.scheduleSync() }
            else publishHeader()
          },
          capture: async (mode = 'download') => {
            latest.current.onOrderDragStart()
            const generation = latest.current.orderGeneration, cutoff = Number(latest.current.cutoff), resolution = chart.resolution()
            try {
              // Client-only export; native takeScreenshot() uploads to a server.
              const canvas = await widget.takeClientScreenshot()
              if (cancelled || generation !== latest.current.orderGeneration) { if (!cancelled) setMessage('Cutoff đã đổi; chụp lại chart tại mốc mới.'); return }
              const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
              if (cancelled || generation !== latest.current.orderGeneration || cutoff !== Number(latest.current.cutoff) || resolution !== chart.resolution()) { if (!cancelled) setMessage('Chart đã đổi; chụp lại tại mốc mới.'); return }
              if (!blob) throw new Error('Không tạo được ảnh PNG.')
              if (mode === 'copy') {
                if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error(t('Trình duyệt chưa hỗ trợ sao chép ảnh.'))
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
                if (!cancelled) setMessage('Đã sao chép ảnh chart.')
                return
              }
              const url = URL.createObjectURL(blob), link = document.createElement('a')
              link.href = url; link.download = `Naqex Trader-${symbol}-${resolution}-cutoff-${cutoff}.png`; link.click()
              setTimeout(() => URL.revokeObjectURL(url), 1000)
            } catch (error) { if (!cancelled) setMessage(`Không chụp được chart: ${error.message || error}`) }
          },
        }
        widget.headerReady().then(() => {
          if (cancelled) return
          // Official extension hosts; native controls and their menus remain library-owned.
          for (const [key, align] of [['market', 'left'], ['layout', 'left'], ['session', 'right'], ['search', 'right'], ['tools', 'right']]) {
            const slot = widget.createButton({ align, useTradingViewStyle: false })
            slot.className = `legacy-${key}-host`
            slot.parentElement.parentElement.classList.add(`legacy-${key}-group`)
            headerSlots[key] = slot
          }
          nativeHeader = headerSlots.market.ownerDocument.querySelector('.layout__area--top')
          nativeHeader.ownerDocument.addEventListener('keydown', saveShortcut, true)
          document.addEventListener('keydown', saveShortcut, true)
          headerObserver = new ResizeObserver(() => {
            resizeChrome()
            if (publishFrame === 0) publishFrame = requestAnimationFrame(() => { publishFrame = 0; publishHeader() })
          })
          headerObserver.observe(host.current)
          headerObserver.observe(host.current.closest('.chart-canvas'))
          resizeChrome()
          publishHeader()
        })
        chart.onIntervalChanged().subscribe(null, value => {
          if (marketMode === 'live') adapter.selectInterval(value)
          latest.current.onPreferredIntervalChange?.(value)
          publishHeader(value)
          sessionLabelsOverlay?.scheduleSync()
          chart.dataReady(() => { if (!cancelled) drawAutoZones(true) })
          scheduleSave()
        })
        chart.onVisibleRangeChanged?.().subscribe(null, () => {
          if (latest.current.levels) orderOverlay?.sync()
          sessionLabelsOverlay?.scheduleSync()
          h1HudOverlay?.sync()
        })
        chart.onChartTypeChanged().subscribe(null, () => { publishHeader(); scheduleSave() })
        publishHeader()
        chart.dataReady(ready)
      })
      if (new URLSearchParams(window.location.search).get('chart_iframe') === 'srcdoc') {
        // v23 always navigates to blob:. Some embedded browsers cancel that
        // navigation; wait briefly for blob: (or an existing srcdoc) to avoid
        // flashing an error during fast reloads or remounts.
        const attachSrcdoc = (triesLeft = 10) => {
          if (cancelled) return
          const frames = host.current?.querySelectorAll('iframe') || []
          const frame = frames[frames.length - 1]
          if (frame?.srcdoc) return
          if (frame?.src?.startsWith('blob:')) {
            const source = new URL(frame.src)
            fetch(source.href.split('#')[0]).then(response => {
              if (!response.ok) throw new Error('Advanced Charts iframe document could not be loaded.')
              return response.text()
            }).then(html => {
              if (cancelled || !frame.isConnected) return
              const hash = JSON.stringify(source.hash).replaceAll('<', '\\u003c')
              frame.srcdoc = html.replace(/<head[^>]*>/i, head => `${head}<script>location.hash=${hash};</script>`)
            }).catch(error => { if (!cancelled) { clearTimeout(loadingTimer); setStatus('error'); setMessage(String(error.message || error)) } })
            return
          }
          if (triesLeft > 0) { srcdocTimer = setTimeout(() => attachSrcdoc(triesLeft - 1), 25); return }
          clearTimeout(loadingTimer); setStatus('error'); setMessage('Advanced Charts v23 iframe source is unavailable.')
        }
        attachSrcdoc()
      }
    }).catch(error => { if (!cancelled) { clearTimeout(loadingTimer); setStatus('error'); setMessage(String(error.message || error)) } })
    return () => {
      cancelled = true; clearTimeout(h1FetchTimer); clearTimeout(srcdocTimer); clearOrderHandles(); layoutSave?.dispose(); clearTimeout(loadingTimer); headerObserver?.disconnect(); cancelAnimationFrame(resizeFrame); cancelAnimationFrame(publishFrame); resizeFrame = 0; publishFrame = 0; nativeHeader?.ownerDocument.removeEventListener('keydown', saveShortcut, true); document.removeEventListener('keydown', saveShortcut, true); instance.current = null
      if (handleTimezoneChange) {
        try { chart?.getTimezoneApi?.()?.onTimezoneChanged?.().unsubscribe(null, handleTimezoneChange) } catch { /* Widget teardown may already unsubscribe. */ }
      }
      latest.current.onHeaderSlots?.(null)
      if (liveAdapter.current === adapter) liveAdapter.current = null
      adapter?.dispose(); historyReader?.dispose(); widget?.remove()
    }
  }, [workspace, sessionId, datasetId, datasetSha256, symbol, assetClass, widgetSeconds, tickSize, storageKey, locale, marketMode])

  useEffect(() => {
    const item = instance.current
    // Initial native history can be waiting for a newly selected timeframe before onChartReady.
    if (!item) { liveAdapter.current?.update(rows, seconds); return }
    item.syncReplayClockDisplay?.()
    if (!(marketMode === 'live' ? item.adapter.update(rows, seconds) : item.adapter.update(rows, cutoff, props.stepTail))) { item.historyReader?.reset(); item.chart.resetData() }
    item.refreshH1Coach?.()
    item.chart.dataReady(() => {
      if (item !== instance.current) return
      item.refresh()
      item.refreshH1Coach?.()
      requestAnimationFrame(() => { if (item === instance.current) item.refreshH1Coach?.() })
    })
  }, [rows, cutoff, props.stepTail, seconds])
  useEffect(() => {
    const item = instance.current
    if (marketMode === 'live' && item && item.adapter.supported.includes(props.preferredInterval) && item.chart.resolution() !== props.preferredInterval) item.chart.setResolution(props.preferredInterval)
  }, [props.preferredInterval, marketMode])
  useEffect(() => {
    const tzApi = instance.current?.chart?.getTimezoneApi?.()
    const target = chartTimezone()
    if (tzApi && tzApi.getTimezone?.()?.id !== target) tzApi.setTimezone(target)
    setTimeout(() => instance.current?.syncReplayClockDisplay?.(), 0)
  }, [timezone])
  useEffect(() => { instance.current?.refresh() }, [levels, orderEditable, props.orderCloseable, orderGeneration])
  useEffect(() => { if (closeTarget && closeTarget.generation !== orderGeneration && !closing) setCloseTarget(null) }, [orderGeneration, closeTarget, closing])
  useEffect(() => { instance.current?.importAnnotations() }, [drawings])
  useEffect(() => {
    if (!message || status !== 'ready' || !message.startsWith('Đã lưu')) return undefined
    const timer = setTimeout(() => setMessage(''), 4000)
    return () => clearTimeout(timer)
  }, [message, status])
  useEffect(() => {
    const item = instance.current
    if (!item) return
    item.widget.changeTheme(theme === 'light' ? 'Light' : 'Dark').then(() => {
      if (item === instance.current) {
        item.widget.applyOverrides(paneAppearance(theme))
        applyVolumeAppearance(item.widget, item.chart, theme)
        item.refresh(); item.importAnnotations()
        item.scheduleSave()
      }
    })
  }, [theme])
  useEffect(() => {
    const chart = instance.current?.chart
    if (!chart || !viewportRequest || !rows.length) return
    const to = Number(rows.at(-1).timestamp)
    const from = viewportRequest.kind === 'fit' ? Number(rows[0].timestamp) : Math.max(Number(rows[0].timestamp), to - (viewportRequest.days ? viewportRequest.days * 86400 : 80 * seconds))
    if (from < to) chart.setVisibleRange({ from, to }).catch(() => {})
  }, [viewportRequest])

  const fallbackUrl = new URL(window.location.href)
  fallbackUrl.searchParams.set('chart_engine', 'lightweight')
  return <><div className="replay-chart advanced-replay-chart" oai-annotation-container="" data-testid="replay-chart" data-chart-engine="advanced" data-chart-status={status} data-visible-row-count={rows.length} data-cutoff={cutoff} role="group" aria-label={marketMode === 'live' ? `MT5 · ${symbol}` : t('Advanced Charts · {symbol} · {count} nến đến cutoff {cutoff} UTC', { symbol, count: rows.length, cutoff })}>
    <div ref={host} className="advanced-chart-host" oai-annotatable={marketMode==='live'?`MT5 · ${symbol}`:`Replay · ${symbol}`} inert={status !== 'ready'} aria-hidden={status !== 'ready' ? true : undefined} />
    {status === 'loading' && !props.loadingManaged && <ChartLoadingState />}
    {status === 'error' && <div className="advanced-chart-message" role="alert">{t(message)} <a href={fallbackUrl.href}>{t("Mở chart dự phòng")}</a></div>}
    {status === 'ready' && layoutStatus === 'error' && <div className="advanced-chart-message" role="alert">{t(message)}</div>}
  </div>
    {closeTarget?.partial && <PartialCloseDialog levels={closeTarget.levels} theme={theme} pending={closing} disabled={!props.orderCloseable} onClose={() => setCloseTarget(null)} onSubmit={async quantity => {
      if (closeTarget.generation !== latest.current.orderGeneration) { setCloseTarget(null); return false }
      setClosing(true)
      try { const success = await latest.current.onOrderClose(quantity); if (success) setCloseTarget(null); return Boolean(success) } finally { setClosing(false) }
    }} />}
    {closeTarget && !closeTarget.partial && <LegacyModal theme={theme} label={t(closeTarget.levels.state === 'queued' ? 'Hủy lệnh chờ?' : 'Đóng vị thế?')} className="chart-order-close-dialog" onClose={() => { if (!closing) setCloseTarget(null) }}>
      <div className="chart-order-close-summary"><strong>{t(closeTarget.levels.side)} · {symbol}</strong><span>{t('Khối lượng')} {closeTarget.levels.quantity}</span></div>
      <footer><button type="button" className="wm-button" disabled={closing} onClick={() => setCloseTarget(null)}>{t('Hủy')}</button><button type="button" className="wm-button is-destructive" disabled={closing || !latest.current.orderCloseable} onClick={async () => {
        if (closeTarget.generation !== latest.current.orderGeneration) { setCloseTarget(null); return }
        setClosing(true)
        try { if (await latest.current.onOrderClose()) setCloseTarget(null) } finally { setClosing(false) }
      }}>{t(closing ? 'Đang xử lý…' : closeTarget.levels.state === 'queued' ? 'Hủy lệnh chờ' : 'Đóng vị thế')}</button></footer>
    </LegacyModal>}
  </>
}
