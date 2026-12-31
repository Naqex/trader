import { resolutionSeconds } from './advancedReplayDatafeed.js'

export const REPLAY_INTERVALS = ['5S', '10S', '15S', '30S', '1', '3', '5', '10', '15', '30', '60', '240']

export function replayIntervalSteps(interval, datasetSeconds) {
  const seconds = resolutionSeconds(interval), base = Number(datasetSeconds)
  if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(base) || base <= 0 || seconds < base || seconds % base) return null
  const steps = seconds / base
  return steps <= 1000 ? steps : null
}

// The server resolves interval boundaries from authoritative timestamps;
// historical navigation remains bounded by the already opened canonical cursor.
export function replayAdvance({ cursor, canonicalCursor, historical, completed, steps, intervalSeconds }) {
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > 1000) return null
  if (intervalSeconds !== undefined && (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 86400)) return null
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(canonicalCursor) || canonicalCursor < cursor) return null
  if (historical) {
    if (cursor >= canonicalCursor) return null
    if (intervalSeconds != null) return { kind: 'read', cursor, advanceIntervalSeconds: intervalSeconds }
    const next = Math.min(cursor + steps, canonicalCursor)
    return { kind: 'read', cursor: next === canonicalCursor ? null : next }
  }
  return completed ? null : intervalSeconds != null ? { kind: 'step', steps: 1, replayIntervalSeconds: intervalSeconds } : { kind: 'step', steps }
}

export function replayRewind(cursor, steps) {
  return Number.isSafeInteger(cursor) && cursor > 0 && Number.isSafeInteger(steps) && steps > 0 ? Math.max(0, cursor - steps) : null
}

export function replayRewindBucket(rows, cursor, intervalSeconds) {
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 || !Number.isSafeInteger(cursor) || cursor <= 0 || !rows.length) return null
  const bucket = timestamp => Math.floor(Number(timestamp) / intervalSeconds)
  const currentBucket = bucket(rows.at(-1).timestamp), offset = cursor - rows.length + 1
  let index = rows.length - 2
  while (index >= 0 && bucket(rows[index].timestamp) >= currentBucket) index--
  if (index < 0) return Math.max(0, offset)
  const previousBucket = bucket(rows[index].timestamp)
  while (index > 0 && bucket(rows[index - 1].timestamp) === previousBucket) index--
  return offset + index
}

export function replaySelectionCursor(rows, timestamp, cursor) {
  if (!Number.isFinite(timestamp) || !Number.isSafeInteger(cursor)) return null
  const index = rows.findIndex(row => Number(row.timestamp) === timestamp)
  // The API returns a contiguous prefix ending at cursor, not future rows.
  const target = cursor - rows.length + 1 + index
  return index >= 0 && target >= 0 && target < cursor ? target : null
}

export function replayDelay(speed, lastDispatch, now) {
  const rate = Math.max(1, Math.min(16, Number(speed) || 1))
  return Math.max(0, 1000 / rate - Math.max(0, now - lastDispatch))
}

export function replayPlaybackPrefsKey(workspace) {
  return `tw:replay:playback-prefs:v1:${workspace || 'default'}`
}

export function readReplayPlaybackPrefs(storage, workspace) {
  try {
    const raw = JSON.parse(storage?.getItem(replayPlaybackPrefsKey(workspace)) || 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { speed: '1', interval: null, sync: true, chartInterval: null }
    const speedNum = Number(raw.speed)
    const speed = Number.isFinite(speedNum) && speedNum >= 0.5 && speedNum <= 16 ? String(raw.speed) : '1'
    const interval = typeof raw.interval === 'string' && REPLAY_INTERVALS.includes(raw.interval) ? raw.interval : null
    const chartInterval = typeof raw.chartInterval === 'string' && raw.chartInterval.length > 0 && raw.chartInterval.length <= 16 ? raw.chartInterval : null
    return { speed, interval, sync: typeof raw.sync === 'boolean' ? raw.sync : true, chartInterval }
  } catch {
    return { speed: '1', interval: null, sync: true, chartInterval: null }
  }
}

export function nextLondonOpenUtc(cutoffSec) {
  const base = Math.floor(Number(cutoffSec))
  if (!Number.isFinite(base)) return null
  const date = new Date(base * 1000)
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 7, 0, 0))
  if (target.getTime() / 1000 <= base) target.setUTCDate(target.getUTCDate() + 1)
  while (target.getUTCDay() === 0 || target.getUTCDay() === 6) target.setUTCDate(target.getUTCDate() + 1)
  return Math.floor(target.getTime() / 1000)
}

export function nextEuStepCount(cutoffSec, targetUtc, datasetSeconds) {
  const base = Number(cutoffSec), target = Number(targetUtc), step = Number(datasetSeconds)
  if (!Number.isFinite(base) || !Number.isFinite(target) || !(step > 0) || target <= base) return 0
  let wallDelta = target - base
  // Subtract ~48h weekend gap when jumping from Friday so a single batch does not overshoot Monday 07:00 UTC.
  const startDay = new Date(base * 1000).getUTCDay()
  if ((startDay === 5 && wallDelta > 24 * 3600) || (startDay === 6 && wallDelta > 12 * 3600)) {
    wallDelta = Math.max(step, wallDelta - 48 * 3600)
  }
  return Math.max(1, Math.min(1000, Math.floor(wallDelta / step)))
}

export function writeReplayPlaybackPrefs(storage, workspace, patch) {
  try {
    const current = readReplayPlaybackPrefs(storage, workspace)
    const next = { ...current, ...patch }
    storage?.setItem(replayPlaybackPrefsKey(workspace), JSON.stringify(next))
    return next
  } catch {
    return null
  }
}
