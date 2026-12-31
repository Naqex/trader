import { nativeChartPalette } from './nativeChartPalette.js'

const H1_MS = 3600 * 1000
const MAX_ZONES_TOTAL = 3
const MIN_ZONE_PIPS = 6
const MAX_ZONE_PIPS = 15
const MERGE_GAP_PIPS = 4
const SWING_WING = 2
const TREND_WINDOW_BARS = 30
const ZONE_WINDOW_BARS = 80

export const H1_ZONES_ENABLED_KEY_PREFIX = 'tw:advanced-chart:h1-zones-enabled:v1:'

export function pipUnitFromTickSize(tickSize, referencePrice = 1) {
  const tick = Number(tickSize)
  if (Number.isFinite(tick) && tick > 0) {
    // 5-digit FX (0.00001 -> 0.0001), 3-digit JPY (0.001 -> 0.01), metals (0.01 -> 0.1).
    if (tick < 0.0001) return tick * 10
    if (tick >= 0.001 && tick < 0.01 && referencePrice >= 20) return tick * 10
    if (tick >= 0.01 && referencePrice >= 500) return tick * 10
    return tick
  }
  return referencePrice >= 20 ? 0.01 : 0.0001
}

export function readH1ZonesEnabled(storage, workspace) {
  try {
    const raw = storage?.getItem?.(`${H1_ZONES_ENABLED_KEY_PREFIX}${workspace}`)
    if (raw === '0') return false
    return true
  } catch {
    return true
  }
}

export function writeH1ZonesEnabled(storage, workspace, enabled) {
  try {
    storage?.setItem?.(`${H1_ZONES_ENABLED_KEY_PREFIX}${workspace}`, enabled ? '1' : '0')
  } catch { /* Browser storage is optional. */ }
}

// Aggregates already-loaded M1 rows into full closed H1 bars for instant startup
// before the 96-bar H1 window finishes fetching (skips the truncated first bucket).
export function aggregateM1RowsToH1Bars(rows, cutoffSec) {
  if (!Array.isArray(rows) || !rows.length) return []
  const cutoffMs = Number(cutoffSec) * 1000
  const buckets = new Map()
  for (const row of rows) {
    if (!row || ![row.timestamp, row.open, row.high, row.low, row.close].every(Number.isFinite)) continue
    const bucketMs = Math.floor(row.timestamp / 3600) * H1_MS
    if (Number.isFinite(cutoffMs) && bucketMs + H1_MS > cutoffMs) continue
    const cur = buckets.get(bucketMs)
    if (!cur) {
      buckets.set(bucketMs, { time: bucketMs, open: row.open, high: row.high, low: row.low, close: row.close })
    } else {
      if (row.high > cur.high) cur.high = row.high
      if (row.low < cur.low) cur.low = row.low
      cur.close = row.close
    }
  }
  const sorted = [...buckets.values()].sort((a, b) => a.time - b.time)
  // Drop the leading bucket if visible_rows started mid-hour (e.g. :37).
  const firstRow = rows[0]
  if (sorted.length && Number.isFinite(firstRow?.timestamp) && firstRow.timestamp % 3600 !== 0) sorted.shift()
  return sorted
}

// Appends newly closed H1 bars onto the cached 96-bar window in memory so stepping
// forward across hour boundaries never triggers a full PostgreSQL reload.
export function mergeH1Bars(existing, incoming, maxBars = 96) {
  const byTime = new Map()
  for (const bar of existing || []) if (bar && Number.isFinite(bar.time)) byTime.set(bar.time, bar)
  for (const bar of incoming || []) if (bar && Number.isFinite(bar.time)) byTime.set(bar.time, bar)
  return [...byTime.values()].sort((a, b) => a.time - b.time).slice(-maxBars)
}

// Excludes any bar still forming at cutoff (zero look-ahead / zero repaint mid-hour).
export function closedH1Bars(bars, cutoffSec) {
  const cutoffMs = Number(cutoffSec) * 1000
  if (!Array.isArray(bars) || !Number.isFinite(cutoffMs)) return []
  return bars
    .filter(bar => bar && [bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) && bar.time + H1_MS <= cutoffMs)
    .sort((a, b) => a.time - b.time)
}

function findSwings(bars, wing = SWING_WING) {
  const highs = []
  const lows = []
  for (let i = wing; i < bars.length - wing; i++) {
    const cur = bars[i]
    let isHigh = true
    let isLow = true
    for (let j = 1; j <= wing; j++) {
      if (cur.high <= bars[i - j].high || cur.high < bars[i + j].high) isHigh = false
      if (cur.low >= bars[i - j].low || cur.low > bars[i + j].low) isLow = false
      if (!isHigh && !isLow) break
    }
    if (isHigh) highs.push({ index: i, bar: cur, price: cur.high })
    if (isLow) lows.push({ index: i, bar: cur, price: cur.low })
  }
  return { highs, lows }
}

function classifyTrend(bars) {
  const window = bars.slice(-TREND_WINDOW_BARS)
  if (window.length < 10) {
    return { direction: 'sideway', label: 'H1: Chưa đủ dữ liệu', hint: 'Chờ thêm nến H1' }
  }
  const { highs, lows } = findSwings(window, 2)
  const lastClose = window.at(-1).close
  if (highs.length >= 2 && lows.length >= 2) {
    const h1 = highs.at(-2).price, h2 = highs.at(-1).price
    const l1 = lows.at(-2).price, l2 = lows.at(-1).price
    if (h2 > h1 && l2 > l1) return { direction: 'up', label: 'H1: Tăng ↑', hint: 'Chỉ canh Mua hộp dưới' }
    if (h2 < h1 && l2 < l1) return { direction: 'down', label: 'H1: Giảm ↓', hint: 'Chỉ canh Bán hộp trên' }
    if (l2 > l1 && lastClose > h1) return { direction: 'up', label: 'H1: Tăng ↑', hint: 'Chỉ canh Mua hộp dưới' }
    if (h2 < h1 && lastClose < l1) return { direction: 'down', label: 'H1: Giảm ↓', hint: 'Chỉ canh Bán hộp trên' }
  } else {
    const mid = Math.floor(window.length / 2)
    const firstHigh = Math.max(...window.slice(0, mid).map(b => b.high))
    const secondHigh = Math.max(...window.slice(mid).map(b => b.high))
    const firstLow = Math.min(...window.slice(0, mid).map(b => b.low))
    const secondLow = Math.min(...window.slice(mid).map(b => b.low))
    if (secondHigh > firstHigh && secondLow > firstLow) return { direction: 'up', label: 'H1: Tăng ↑', hint: 'Chỉ canh Mua hộp dưới' }
    if (secondHigh < firstHigh && secondLow < firstLow) return { direction: 'down', label: 'H1: Giảm ↓', hint: 'Chỉ canh Bán hộp trên' }
  }
  return { direction: 'sideway', label: 'H1: Đi ngang ↔', hint: 'Cẩn thận · chờ rõ hướng' }
}

function buildZone(side, swing, pip) {
  const { bar, index } = swing
  const bodyTop = Math.max(bar.open, bar.close)
  const bodyBottom = Math.min(bar.open, bar.close)
  const minWidth = MIN_ZONE_PIPS * pip
  const maxWidth = MAX_ZONE_PIPS * pip
  if (side === 'supply') {
    let top = bar.high
    let bottom = bodyTop
    let cappedSpike = false
    if (top - bottom > maxWidth) {
      // Anchor to the actual swing tip so peaks like 1.2540 stay inside the zone.
      bottom = top - maxWidth
      cappedSpike = true
    } else if (top - bottom < minWidth) {
      bottom = top - minWidth
    }
    return { side, startSec: Math.floor(bar.time / 1000), index, top, bottom, cappedSpike }
  }
  let bottom = bar.low
  let top = bodyBottom
  let cappedSpike = false
  if (top - bottom > maxWidth) {
    top = bottom + maxWidth
    cappedSpike = true
  } else if (top - bottom < minWidth) {
    top = bottom + minWidth
  }
  return { side, startSec: Math.floor(bar.time / 1000), index, top, bottom, cappedSpike }
}

function isZoneIntact(zone, barsAfter) {
  if (zone.side === 'supply') return barsAfter.every(bar => bar.close <= zone.top)
  return barsAfter.every(bar => bar.close >= zone.bottom)
}

function mergeZones(zones, pip) {
  const gap = MERGE_GAP_PIPS * pip
  const maxWidth = MAX_ZONE_PIPS * pip
  // Prefer fresher zones when two nearby swings overlap.
  const ordered = [...zones].sort((a, b) => b.startSec - a.startSec)
  const merged = []
  for (const z of ordered) {
    const overlap = merged.find(m => m.side === z.side && z.bottom <= m.top + gap && z.top >= m.bottom - gap)
    if (!overlap) {
      merged.push({ ...z })
      continue
    }
    const nextTop = Math.max(overlap.top, z.top)
    const nextBottom = Math.min(overlap.bottom, z.bottom)
    if (nextTop - nextBottom <= maxWidth) {
      overlap.top = nextTop
      overlap.bottom = nextBottom
      overlap.startSec = Math.min(overlap.startSec, z.startSec)
      overlap.cappedSpike = overlap.cappedSpike || z.cappedSpike
    }
  }
  return merged
}

export function distanceToZonePips(zone, price, pip) {
  if (!zone || !Number.isFinite(price) || !(pip > 0)) return Infinity
  if (price >= zone.bottom && price <= zone.top) return 0
  const delta = price < zone.bottom ? zone.bottom - price : price - zone.top
  return delta / pip
}

export function sessionWindowStatus(cutoffSec) {
  if (!Number.isFinite(Number(cutoffSec))) return { label: 'Ngoài giờ', state: 'off', vnHour: '' }
  const date = new Date(Number(cutoffSec) * 1000)
  const utcHour = date.getUTCHours()
  if (utcHour >= 7 && utcHour < 13) return { label: 'Âu · Vào lệnh', state: 'active' }
  if (utcHour >= 13 && utcHour < 15) return { label: 'Âu–Mỹ · Vào lệnh', state: 'active' }
  if (utcHour >= 15 && utcHour < 16) return { label: 'Cuối Âu–Mỹ · Cẩn thận', state: 'warn' }
  if (utcHour >= 16 && utcHour < 22) return { label: 'Mỹ muộn · Nghỉ', state: 'off' }
  if (utcHour >= 22) return { label: 'Giao ngày · Nghỉ', state: 'off' }
  return { label: 'Á · Chờ 14h', state: 'off' }
}

export function analyzeH1Context(rawBars, cutoffSec, currentPrice, tickSize) {
  const closed = closedH1Bars(rawBars, cutoffSec).slice(-ZONE_WINDOW_BARS)
  const refPrice = Number.isFinite(currentPrice) ? currentPrice : closed.at(-1)?.close
  const pip = pipUnitFromTickSize(tickSize, refPrice || 1)
  const trend = classifyTrend(closed)
  const session = sessionWindowStatus(cutoffSec)
  if (closed.length < 6 || !Number.isFinite(refPrice)) {
    return { trend, session, zones: [], nearestSupply: null, nearestDemand: null, pip, closedCount: closed.length, currentPrice: refPrice }
  }
  const { highs, lows } = findSwings(closed, SWING_WING)
  const rawSupply = highs
    .map(sw => buildZone('supply', sw, pip))
    .filter(z => isZoneIntact(z, closed.slice(z.index + 1)))
    .filter(z => z.top >= refPrice - 2 * pip)
  const rawDemand = lows
    .map(sw => buildZone('demand', sw, pip))
    .filter(z => isZoneIntact(z, closed.slice(z.index + 1)))
    .filter(z => z.bottom <= refPrice + 2 * pip)

  const supplies = mergeZones(rawSupply, pip)
    .sort((a, b) => distanceToZonePips(a, refPrice, pip) - distanceToZonePips(b, refPrice, pip))
  const demands = mergeZones(rawDemand, pip)
    .sort((a, b) => distanceToZonePips(a, refPrice, pip) - distanceToZonePips(b, refPrice, pip))

  // Keep max 3 clean zones: bias 2 on the trend side + 1 on the opposing side.
  const selected = []
  if (trend.direction === 'up') {
    selected.push(...demands.slice(0, 2), ...supplies.slice(0, 1))
  } else if (trend.direction === 'down') {
    selected.push(...supplies.slice(0, 2), ...demands.slice(0, 1))
  } else {
    selected.push(...supplies.slice(0, 1), ...demands.slice(0, 1))
    const extras = [...supplies.slice(1, 2), ...demands.slice(1, 2)]
      .sort((a, b) => distanceToZonePips(a, refPrice, pip) - distanceToZonePips(b, refPrice, pip))
    if (extras.length) selected.push(extras[0])
  }
  const zones = selected.slice(0, MAX_ZONES_TOTAL)
  const nearestSupply = supplies[0] ? { zone: supplies[0], distPips: distanceToZonePips(supplies[0], refPrice, pip) } : null
  const nearestDemand = demands[0] ? { zone: demands[0], distPips: distanceToZonePips(demands[0], refPrice, pip) } : null
  return { trend, session, zones, nearestSupply, nearestDemand, pip, closedCount: closed.length, currentPrice: refPrice }
}

function formatDistance(entry) {
  if (!entry) return '—'
  if (entry.distPips <= 0) return 'Đang chạm!'
  if (entry.distPips <= 3) return `Sát hộp (${entry.distPips.toFixed(1)}p)`
  return `${entry.distPips.toFixed(1)} pip`
}

// Compact HUD anchored top-right inside the chart pane (left of the price axis).
export function createH1CoachHudOverlay({ getState, getPane, onToggleZones }) {
  let root, owner, toggleBtn, trendEl, hintEl, sessionEl, supplyEl, demandEl, lastSignature = ''
  const ensureRoot = info => {
    if (root) return root
    owner = info.doc
    root = owner.createElement('div')
    root.dataset.wmH1Hud = 'true'
    Object.assign(root.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '7',
      minWidth: '188px',
      maxWidth: '220px',
      padding: '6px 8px',
      borderRadius: '6px',
      border: '1px solid',
      fontSize: '11px',
      lineHeight: '1.35',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      display: 'flex',
      flexDirection: 'column',
      gap: '3px',
    })
    const top = owner.createElement('div')
    Object.assign(top.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' })
    trendEl = owner.createElement('strong')
    Object.assign(trendEl.style, { fontSize: '11.5px', fontWeight: '700', whiteSpace: 'nowrap' })
    toggleBtn = owner.createElement('button')
    toggleBtn.type = 'button'
    Object.assign(toggleBtn.style, {
      pointerEvents: 'auto',
      cursor: 'pointer',
      fontSize: '10px',
      fontWeight: '600',
      padding: '1px 6px',
      borderRadius: '4px',
      border: '1px solid',
      lineHeight: '14px',
      whiteSpace: 'nowrap',
    })
    toggleBtn.setAttribute('aria-label', 'Bật hoặc tắt hộp H1 tự động')
    toggleBtn.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      onToggleZones?.()
    })
    top.append(trendEl, toggleBtn)

    hintEl = owner.createElement('div')
    Object.assign(hintEl.style, { fontSize: '10.5px' })

    const metaRow = owner.createElement('div')
    Object.assign(metaRow.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', paddingTop: '2px', borderTop: '1px solid' })
    sessionEl = owner.createElement('span')
    Object.assign(sessionEl.style, { fontSize: '10.5px', fontWeight: '600', whiteSpace: 'nowrap' })
    metaRow.append(sessionEl)

    const zoneRow = owner.createElement('div')
    Object.assign(zoneRow.style, { display: 'flex', flexDirection: 'column', gap: '1px', fontSize: '10.5px' })
    supplyEl = owner.createElement('div')
    demandEl = owner.createElement('div')
    zoneRow.append(supplyEl, demandEl)

    root.append(top, hintEl, metaRow, zoneRow)
    root._metaRow = metaRow
    owner.body.append(root)
    return root
  }

  function sync() {
    const state = getState(), info = getPane()
    if (!info || !state.visible) {
      if (root) { root.hidden = true; root.style.display = 'none'; lastSignature = '' }
      return
    }
    const el = ensureRoot(info)
    el.hidden = false
    el.style.display = 'flex'
    // Right edge of chart-gui-wrapper already aligns flush with the left edge of the price axis.
    const rightPx = Math.max(6, Math.round(info.doc.documentElement.clientWidth - info.rect.right + 8))
    const topPx = Math.round(info.rect.top + 8)
    const isLight = state.theme === 'light'
    const palette = nativeChartPalette(state.theme)
    const ctx = state.context
    const trendDir = ctx?.trend?.direction || 'sideway'
    const trendColor = trendDir === 'up' ? (isLight ? '#059669' : '#34d399') : trendDir === 'down' ? (isLight ? '#dc2626' : '#f87171') : (isLight ? '#b45309' : '#fbbf24')
    const sessionState = ctx?.session?.state || 'off'
    const sessionColor = sessionState === 'active' ? (isLight ? '#059669' : '#34d399') : sessionState === 'warn' ? (isLight ? '#b45309' : '#fbbf24') : (isLight ? '#64748b' : '#94a3b8')
    const signature = [
      rightPx, topPx, state.theme, state.enabled, state.loading, state.error,
      ctx?.trend?.label, ctx?.session?.label,
      formatDistance(ctx?.nearestSupply), formatDistance(ctx?.nearestDemand),
    ].join('|')
    if (signature === lastSignature) return
    lastSignature = signature

    Object.assign(el.style, {
      top: `${topPx}px`,
      right: `${rightPx}px`,
      backgroundColor: isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(13, 17, 23, 0.93)',
      borderColor: isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.15)',
      color: palette.text,
    })
    el._metaRow.style.borderTopColor = isLight ? 'rgba(15, 23, 42, 0.10)' : 'rgba(255, 255, 255, 0.08)'
    trendEl.textContent = state.error ? 'H1: Lỗi tải' : state.loading && !ctx ? 'H1: Đang đọc…' : (ctx?.trend?.label || 'H1: —')
    trendEl.style.color = trendColor

    toggleBtn.textContent = state.enabled ? 'Hộp: Bật' : 'Hộp: Tắt'
    toggleBtn.style.backgroundColor = state.enabled ? (isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(148, 163, 184, 0.20)') : 'transparent'
    toggleBtn.style.borderColor = state.enabled ? (isLight ? 'rgba(15, 23, 42, 0.35)' : 'rgba(203, 213, 225, 0.45)') : (isLight ? 'rgba(15, 23, 42, 0.2)' : 'rgba(255, 255, 255, 0.2)')
    toggleBtn.style.color = state.enabled ? (isLight ? '#0f172a' : '#f1f5f9') : (isLight ? '#475569' : '#94a3b8')

    hintEl.textContent = ctx?.trend?.hint || 'Đợi dữ liệu H1 đã đóng'
    hintEl.style.color = isLight ? '#475569' : '#cbd5e1'

    sessionEl.textContent = `Phiên: ${ctx?.session?.label || '—'}`
    sessionEl.style.color = sessionColor

    const supplyText = `● Hộp Bán: ${formatDistance(ctx?.nearestSupply)}`
    const demandText = `● Hộp Mua: ${formatDistance(ctx?.nearestDemand)}`
    supplyEl.textContent = supplyText
    supplyEl.style.color = isLight ? '#be123c' : '#fb7185'
    demandEl.textContent = demandText
    demandEl.style.color = isLight ? '#047857' : '#34d399'
  }

  return {
    sync,
    destroy() {
      root?.remove(); root = null; owner = null; toggleBtn = null; trendEl = null; hintEl = null; sessionEl = null; supplyEl = null; demandEl = null; lastSignature = ''
    },
  }
}
