const SHARED_SETTINGS_KEY_PATTERNS = [
  /^chart\.favoriteDrawings$/,
  /^chart\.favoriteDrawingsPosition$/,
  /^ChartFavoriteDrawingToolbarWidget\.visible/,
  /^ChartDrawingToolbarWidget\.visible$/,
  /^ChartSideToolbarWidget\.visible$/,
  /^IntervalWidget\./,
  /^StyleWidget\.quicks$/,
  /^studyMarket\.favorites$/,
  /^trading_floating_toolbar\.position$/,
]

const isSharedChartSettingKey = key => typeof key === 'string' && SHARED_SETTINGS_KEY_PATTERNS.some(pattern => pattern.test(key))

export function advancedChartSettingsKey(workspace) {
  return `tw:advanced-chart:settings:v1:${workspace || 'default'}`
}

// Keep favorites and toolbar positions workspace-scoped while leaving
// per-session drawings and cutoffs isolated in readChartSnapshot/writeChartSnapshot.
export function createAdvancedChartSettingsAdapter(storage, key) {
  const settings = {}
  try {
    const parsed = JSON.parse(storage?.getItem(key) || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [entryKey, entryValue] of Object.entries(parsed)) {
        if (isSharedChartSettingKey(entryKey) && entryValue != null) settings[entryKey] = String(entryValue)
      }
    }
  } catch { /* Browser storage is optional for chart startup. */ }
  const persist = () => {
    try { storage?.setItem(key, JSON.stringify(settings)) } catch { /* Ignore quota or private-mode failures. */ }
  }
  return {
    initialSettings: { ...settings },
    setValue(entryKey, entryValue) {
      if (!isSharedChartSettingKey(entryKey)) return
      if (entryValue == null) delete settings[entryKey]
      else settings[entryKey] = String(entryValue)
      persist()
    },
    removeValue(entryKey) {
      if (!isSharedChartSettingKey(entryKey) || !(entryKey in settings)) return
      delete settings[entryKey]
      persist()
    },
  }
}

function layoutDrawingsSignature(layout) {
  if (!layout || typeof layout !== 'object') return '[]'
  const drawings = []
  for (const chart of layout.charts || []) {
    for (const pane of chart?.panes || []) {
      for (const source of pane?.sources || []) {
        if (!source || source.type === 'MainSeries' || source.type === 'Study') continue
        drawings.push({ id: source.id, type: source.type, points: source.points, state: source.state })
      }
    }
  }
  return JSON.stringify(drawings)
}

export function shouldResetChartOnRewind(storage, key, prevCutoff, nextCutoff) {
  if (!Number.isFinite(prevCutoff) || !Number.isFinite(nextCutoff) || nextCutoff >= prevCutoff) return false
  try {
    const prevSnap = readChartSnapshot(storage, key, prevCutoff)
    const nextSnap = readChartSnapshot(storage, key, nextCutoff)
    if (!prevSnap && !nextSnap) return false
    return layoutDrawingsSignature(prevSnap) !== layoutDrawingsSignature(nextSnap)
  } catch { return true }
}

export function readChartSnapshot(storage, key, cutoff) {
  const snapshots = JSON.parse(storage.getItem(key) || '[]')
  if (!Array.isArray(snapshots)) return undefined
  return snapshots.filter(item => item.version === 1 && Number.isFinite(item.cutoff) && item.cutoff <= cutoff && item.layout).sort((a, b) => b.cutoff - a.cutoff)[0]?.layout
}

export function writeChartSnapshot(storage, key, cutoff, layout) {
  if (!Number.isFinite(cutoff)) throw new Error('Chart cutoff chưa hợp lệ.')
  const current = JSON.parse(storage.getItem(key) || '[]')
  const snapshots = (Array.isArray(current) ? current : []).filter(item => item.version === 1 && item.cutoff !== cutoff)
  snapshots.push({ version: 1, cutoff, layout })
  storage.setItem(key, JSON.stringify(snapshots.sort((a, b) => a.cutoff - b.cutoff).slice(-24)))
}
