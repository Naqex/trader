export const TRADING_SESSIONS_STUDY_NAME = 'Trading Sessions (Á / Âu / Mỹ)'

// Matches fixed UTC windows documented in ui/display-conventions.md:
// Asia [00,07) VN 07-14 | London [07,13) VN 14-20 | Overlap [13,16) VN 20-23 | NY [16,22) VN 23-05.
export function tradingSessionBandIndex(timestampMs, { showAsia = true, showLondon = true, showOverlap = true, showNewYork = true } = {}) {
  if (!Number.isFinite(timestampMs)) return NaN
  const hour = new Date(timestampMs).getUTCHours()
  if (hour >= 0 && hour < 7) return showAsia ? 0 : NaN
  if (hour >= 7 && hour < 13) return showLondon ? 1 : NaN
  if (hour >= 13 && hour < 16) return showOverlap ? 2 : NaN
  if (hour >= 16 && hour < 22) return showNewYork ? 3 : NaN
  return NaN
}

// 0..3 = Asia/London/Overlap/NY, 4 = Outside session (22:00-00:00 UTC = 05:00-07:00 VN).
export function tradingSessionSlot(timestampMs, options) {
  if (!Number.isFinite(timestampMs)) return NaN
  const band = tradingSessionBandIndex(timestampMs, options)
  if (!Number.isNaN(band)) return band
  const hour = new Date(timestampMs).getUTCHours()
  return hour >= 22 && hour < 24 ? 4 : NaN
}

export const TRADING_SESSION_META = [
  { slot: 0, id: 'asia', text: 'Á 07h', color: '#475569' },
  { slot: 1, id: 'london', text: 'Âu 14h', color: '#2563EB' },
  { slot: 2, id: 'overlap', text: 'Âu–Mỹ 20h', color: '#D97706' },
  { slot: 3, id: 'ny', text: 'Mỹ 23h', color: '#7C3AED' },
  { slot: 4, id: 'off', text: 'Nghỉ 05h', color: '#334155' },
]

// Scans left-to-right pixel/timestamp pairs from TradingView's public time scale
// and emits start-of-session marks aligned to each band's left edge.
export function collectSessionLabelMarks(samples, options = {}, minGapPx = 56) {
  const marks = []
  let prevSlot = null
  let prevTime = null
  let lastX = -Infinity
  for (const sample of samples) {
    if (!sample || !Number.isFinite(sample.x) || !Number.isFinite(sample.timeMs)) continue
    if (sample.timeMs === prevTime) continue
    prevTime = sample.timeMs
    const slot = tradingSessionSlot(sample.timeMs, options)
    if (prevSlot !== null && !Number.isNaN(slot) && slot !== prevSlot && sample.x - lastX >= minGapPx) {
      const meta = TRADING_SESSION_META[slot]
      if (meta) {
        marks.push({ x: Math.round(sample.x), ...meta })
        lastX = sample.x
      }
    }
    prevSlot = slot
  }
  return marks
}

export function isIntradayResolution(resolution) {
  const text = String(resolution || '').trim()
  return Boolean(text) && !/[DWM]$/i.test(text)
}

function readSessionInputs(study) {
  const options = { showAsia: true, showLondon: true, showOverlap: true, showNewYork: true }
  try {
    const inputs = study?.getInputValues?.() || []
    for (const item of inputs) {
      if (item?.id in options) options[item.id] = Boolean(item.value)
    }
  } catch { /* Fallback to all sessions visible. */ }
  return options
}

// Renders session start badges flush above the horizontal time axis inside the
// chart iframe so candles keep their native bottomMargin breathing room.
export function createSessionLabelsOverlay({ getChart, getPane }) {
  let root, owner, ownerWindow, syncFrame = 0, lastSignature = ''
  const scheduleSync = () => {
    if (syncFrame) return
    const raf = ownerWindow?.requestAnimationFrame || requestAnimationFrame
    syncFrame = raf(() => { syncFrame = 0; sync() })
  }
  const onPointerMove = event => { if (event.buttons) scheduleSync() }
  const ensureRoot = info => {
    if (root) return root
    owner = info.doc
    ownerWindow = owner.defaultView
    if (!ownerWindow) return null
    root = owner.createElement('div')
    root.dataset.wmSessionLabels = 'true'
    root.setAttribute('aria-hidden', 'true')
    Object.assign(root.style, {
      position: 'fixed', pointerEvents: 'none', zIndex: '6', overflow: 'hidden',
    })
    owner.body.append(root)
    owner.addEventListener('pointermove', onPointerMove, { passive: true })
    owner.addEventListener('pointerup', scheduleSync, { passive: true })
    owner.addEventListener('wheel', scheduleSync, { passive: true })
    return root
  }
  function sync() {
    const chart = getChart(), info = getPane()
    if (!chart || !info || !isIntradayResolution(chart.resolution?.())) {
      if (root) { root.hidden = true; lastSignature = '' }
      return
    }
    const studyEntry = chart.getAllStudies?.().find(item => item.name === TRADING_SESSIONS_STUDY_NAME)
    const study = studyEntry ? chart.getStudyById?.(studyEntry.id) : null
    if (!study || study.isVisible?.() === false) {
      if (root) { root.hidden = true; lastSignature = '' }
      return
    }
    const ts = chart.getTimeScale?.()
    const width = Math.floor(Number(ts?.width?.() || info.rect.width))
    if (!ts || !(width > 0) || typeof ts.coordinateToTime !== 'function') {
      if (root) { root.hidden = true; lastSignature = '' }
      return
    }
    const el = ensureRoot(info)
    if (!el) return
    el.hidden = false
    Object.assign(el.style, {
      left: `${info.rect.left}px`, top: `${info.rect.top}px`, width: `${info.rect.width}px`, height: `${info.height}px`,
    })
    const spacing = Number(ts.barSpacing?.() || 4)
    const step = Math.max(2, Math.min(spacing * 0.5, 6))
    const samples = []
    for (let x = 0; x <= width; x += step) {
      const raw = ts.coordinateToTime(x)
      if (!Number.isFinite(raw)) continue
      samples.push({ x, timeMs: Math.abs(raw) < 1e12 ? raw * 1000 : raw })
    }
    const marks = collectSessionLabelMarks(samples, readSessionInputs(study))
    const signature = `${width}|${info.height}|${marks.map(m => `${m.x}:${m.slot}`).join(',')}`
    if (signature === lastSignature) return
    lastSignature = signature
    el.textContent = ''
    const frag = owner.createDocumentFragment()
    for (const mark of marks) {
      const badge = owner.createElement('span')
      badge.textContent = mark.text
      Object.assign(badge.style, {
        position: 'absolute',
        left: `${mark.x + 2}px`,
        bottom: '2px',
        padding: '1px 5px',
        borderRadius: '3px',
        fontSize: '10px',
        fontWeight: '600',
        lineHeight: '14px',
        letterSpacing: '0.01em',
        color: '#F8FAFC',
        backgroundColor: mark.color,
        opacity: '0.9',
        whiteSpace: 'nowrap',
        pointerEvents: 'none',
      })
      frag.append(badge)
    }
    el.append(frag)
  }
  return {
    sync,
    scheduleSync,
    destroy() {
      if (syncFrame) {
        const caf = ownerWindow?.cancelAnimationFrame || cancelAnimationFrame
        caf(syncFrame)
        syncFrame = 0
      }
      if (owner) {
        owner.removeEventListener('pointermove', onPointerMove)
        owner.removeEventListener('pointerup', scheduleSync)
        owner.removeEventListener('wheel', scheduleSync)
      }
      root?.remove(); root = null; owner = null; ownerWindow = null; lastSignature = ''
    },
  }
}

export function createTradingSessionsIndicators(PineJS) {
  return [
    {
      name: TRADING_SESSIONS_STUDY_NAME,
      metainfo: {
        _metainfoVersion: 51,
        id: 'NaqexTradingSessions@tv-basicstudies-1',
        name: TRADING_SESSIONS_STUDY_NAME,
        description: TRADING_SESSIONS_STUDY_NAME,
        shortDescription: 'Sessions VN',
        is_price_study: true,
        isCustomIndicator: true,
        format: { type: 'inherit' },
        plots: [{ id: 'bg', type: 'bg_colorer', palette: 'sessionPalette' }],
        palettes: {
          sessionPalette: {
            colors: {
              0: { name: 'Á (07–14h VN)' },
              1: { name: 'Âu (14–20h VN)' },
              2: { name: 'Giao Âu–Mỹ (20–23h VN)' },
              3: { name: 'Mỹ (23–05h VN)' },
            },
            valToIndex: { 0: 0, 1: 1, 2: 2, 3: 3 },
          },
        },
        inputs: [
          { id: 'showAsia', name: 'Phiên Á (07:00–14:00 VN)', type: 'bool', defval: true },
          { id: 'showLondon', name: 'Phiên Âu (14:00–20:00 VN)', type: 'bool', defval: true },
          { id: 'showOverlap', name: 'Giao Âu–Mỹ (20:00–23:00 VN)', type: 'bool', defval: true },
          { id: 'showNewYork', name: 'Phiên Mỹ (23:00–05:00 VN)', type: 'bool', defval: true },
        ],
        defaults: {
          palettes: {
            sessionPalette: {
              colors: {
                0: { color: '#64748B', width: 1, style: 0 },
                1: { color: '#3B82F6', width: 1, style: 0 },
                2: { color: '#F59E0B', width: 1, style: 0 },
                3: { color: '#8B5CF6', width: 1, style: 0 },
              },
            },
          },
          styles: { bg: { transparency: 88, visible: true } },
          inputs: { showAsia: true, showLondon: true, showOverlap: true, showNewYork: true },
        },
      },
      constructor: function () {
        this.main = function main(context, inputCallback) {
          this._context = context
          this._input = inputCallback
          if (!PineJS.Std.isintraday(context)) return [NaN]
          const timeMs = PineJS.Std.time(context)
          return [tradingSessionBandIndex(timeMs, {
            showAsia: Boolean(this._input(0)),
            showLondon: Boolean(this._input(1)),
            showOverlap: Boolean(this._input(2)),
            showNewYork: Boolean(this._input(3)),
          })]
        }
      },
    },
  ]
}
