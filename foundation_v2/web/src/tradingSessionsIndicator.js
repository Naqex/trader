export const TRADING_SESSIONS_STUDY_NAME = 'Trading Sessions (Á / Âu / Mỹ)'

// Matches fixed UTC windows documented in ui/display-conventions.md:
// Asia [00,07) VN 07-14 | London [07,13) VN 14-20 | Overlap [13,16) VN 20-23 | NY [16,22) VN 23-05.
// 22:00-00:00 UTC (05:00-07:00 VN) stays unshaded and unlabeled as the daily break.
function utcHourOf(timestampMs) {
  return Math.floor((((timestampMs % 86400000) + 86400000) % 86400000) / 3600000)
}

export function tradingSessionBandIndex(timestampMs, { showAsia = true, showLondon = true, showOverlap = true, showNewYork = true } = {}) {
  if (!Number.isFinite(timestampMs)) return NaN
  const hour = utcHourOf(timestampMs)
  if (hour >= 0 && hour < 7) return showAsia ? 0 : NaN
  if (hour >= 7 && hour < 13) return showLondon ? 1 : NaN
  if (hour >= 13 && hour < 16) return showOverlap ? 2 : NaN
  if (hour >= 16 && hour < 22) return showNewYork ? 3 : NaN
  return NaN
}

// Conservative pixel budgets (10px semi-bold + 10px horizontal padding + 4px gap)
// so badges step down before clipping or bleeding across the next session edge.
export const TRADING_SESSION_META = [
  {
    slot: 0, id: 'asia', color: '#475569', priority: 2,
    tiers: [{ text: 'Á 07h', minWidth: 48 }, { text: 'Á', minWidth: 24 }],
  },
  {
    slot: 1, id: 'london', color: '#2563EB', priority: 1,
    tiers: [{ text: 'Âu 14h', minWidth: 54 }, { text: 'Âu', minWidth: 30 }],
  },
  {
    slot: 2, id: 'overlap', color: '#D97706', priority: 1,
    tiers: [{ text: 'Âu–Mỹ 20h', minWidth: 74 }, { text: 'Âu–Mỹ', minWidth: 48 }, { text: 'ÂM', minWidth: 28 }],
  },
  {
    slot: 3, id: 'ny', color: '#7C3AED', priority: 2,
    tiers: [{ text: 'Mỹ 23h', minWidth: 54 }, { text: 'Mỹ', minWidth: 32 }],
  },
]

function pickSessionTier(meta, spanPx) {
  for (const tier of meta.tiers) {
    if (spanPx >= tier.minWidth) return tier
  }
  return null
}

// Scans left-to-right pixel/timestamp pairs from TradingView's public time scale,
// measures each session band's pixel width to the next boundary, picks the longest
// label that fits inside its band, and resolves any tight-zoom collisions by priority
// (London & Overlap before Asia & NY).
export function collectSessionLabelMarks(samples, options = {}, viewportWidth = Infinity) {
  const segments = []
  let prevSlot = null
  let prevTime = null
  for (const sample of samples) {
    if (!sample || !Number.isFinite(sample.x) || !Number.isFinite(sample.timeMs)) continue
    if (sample.timeMs === prevTime) continue
    prevTime = sample.timeMs
    const slot = tradingSessionBandIndex(sample.timeMs, options)
    if (prevSlot !== null && slot !== prevSlot) {
      if (segments.length) segments[segments.length - 1].endX = sample.x
      if (!Number.isNaN(slot)) segments.push({ slot, startX: sample.x, endX: viewportWidth })
    }
    prevSlot = slot
  }

  const candidates = []
  for (const seg of segments) {
    const meta = TRADING_SESSION_META[seg.slot]
    if (!meta) continue
    const endX = Number.isFinite(seg.endX) ? seg.endX : viewportWidth
    const spanPx = Math.max(0, endX - seg.startX)
    const tier = pickSessionTier(meta, spanPx)
    if (!tier) continue
    candidates.push({
      x: Math.round(seg.startX),
      left: seg.startX,
      right: seg.startX + tier.minWidth,
      slot: meta.slot,
      text: tier.text,
      color: meta.color,
      priority: meta.priority,
    })
  }

  candidates.sort((a, b) => a.priority - b.priority || a.left - b.left)
  const kept = []
  for (const item of candidates) {
    const collides = kept.some(other => item.left < other.right && item.right > other.left)
    if (!collides) kept.push(item)
  }
  kept.sort((a, b) => a.x - b.x)
  return kept.map(({ x, slot, text, color }) => ({ x, slot, text, color }))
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
  let root, owner, ownerWindow, syncFrame = 0, lastSignature = '', studyCache = null
  const scheduleSync = () => {
    if (syncFrame) return
    const raf = ownerWindow?.requestAnimationFrame || requestAnimationFrame
    syncFrame = raf(() => { syncFrame = 0; sync() })
  }
  const invalidateStudyCache = () => { studyCache = null }
  const readStudyState = chart => {
    if (studyCache) return studyCache
    const studyEntry = chart.getAllStudies?.().find(item => item.name === TRADING_SESSIONS_STUDY_NAME)
    const study = studyEntry ? chart.getStudyById?.(studyEntry.id) : null
    if (!study || study.isVisible?.() === false) {
      studyCache = { visible: false, options: null }
      return studyCache
    }
    studyCache = { visible: true, options: readSessionInputs(study) }
    return studyCache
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
    const studyState = readStudyState(chart)
    if (!studyState.visible) {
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
    const step = Math.max(4, Math.min(spacing * 0.75, 10))
    const samples = []
    for (let x = 0; x <= width; x += step) {
      const raw = ts.coordinateToTime(x)
      if (!Number.isFinite(raw)) continue
      samples.push({ x, timeMs: Math.abs(raw) < 1e12 ? raw * 1000 : raw })
    }
    const marks = collectSessionLabelMarks(samples, studyState.options, width)
    const signature = `${width}|${info.height}|${marks.map(m => `${m.x}:${m.slot}:${m.text}`).join(',')}`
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
    invalidateStudyCache,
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
      root?.remove(); root = null; owner = null; ownerWindow = null; lastSignature = ''; studyCache = null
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
