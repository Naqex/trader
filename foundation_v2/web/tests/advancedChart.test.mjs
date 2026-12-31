import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdvancedReplayDatafeed, replayBars, replayResolution } from '../src/advancedReplayDatafeed.js'
import { advancedChartSettingsKey, createAdvancedChartSettingsAdapter, readChartSnapshot, shouldResetChartOnRewind, writeChartSnapshot } from '../src/advancedChartStorage.js'
import { nextEuStepCount, nextLondonOpenUtc, readReplayPlaybackPrefs, writeReplayPlaybackPrefs } from '../src/legacyReplayModel.js'
import { collectSessionLabelMarks, isIntradayResolution, tradingSessionBandIndex } from '../src/tradingSessionsIndicator.js'

const rows = Array.from({ length: 12 }, (_, index) => ({ timestamp: 1704067200 + index * 60, open: 1 + index / 100, high: 1.1 + index / 100, low: .9 + index / 100, close: 1.01 + index / 100, volume: index + 1 }))
const adapter = (prefix = rows.slice(0, 6)) => createAdvancedReplayDatafeed({ symbol: 'EURUSD', seconds: 60, tickSize: .00001, rows: prefix, cutoff: prefix.at(-1).timestamp })
const getBars = (feed, period, resolution = '1') => new Promise((resolve, reject) => feed.getBars({ ticker: 'EURUSD' }, resolution, period, (bars, meta) => resolve({ bars, meta }), reject))

test('aggregation includes only the causal prefix, including incomplete buckets', () => {
  const bars = replayBars(rows, rows[5].timestamp, 300)
  assert.deepEqual(bars.map(bar => bar.time), [1704067200000, 1704067500000])
  assert.equal(bars[0].open, rows[0].open)
  assert.equal(bars[0].close, rows[4].close)
  assert.equal(bars[0].volume, 15)
  assert.equal(bars[1].close, rows[5].close)
  assert.equal(bars[1].high, rows[5].high)
  assert.equal(replayBars([{ ...rows[0], volume: 5 }, { ...rows[1], volume: undefined }], rows[1].timestamp, 300)[0].volume, undefined, 'Unknown constituent volume must not appear as a complete sum')
})
test('history countBack fills from older visible bars and never leaks future rows', async () => {
  const item = adapter()
  const result = await getBars(item.datafeed, { from: rows[4].timestamp, to: rows[11].timestamp + 60, countBack: 5 })
  assert.equal(result.bars.length, 5)
  assert.equal(result.bars[0].time, rows[1].timestamp * 1000)
  assert.equal(result.bars.at(-1).time, rows[5].timestamp * 1000)
  result.bars[0].close = 999
  const again = await getBars(item.datafeed, { from: 0, to: rows[11].timestamp + 60, countBack: 100 })
  assert.equal(again.bars[1].close, rows[1].close)
  const empty = await getBars(item.datafeed, { from: 0, to: rows[0].timestamp, countBack: 5 })
  assert.equal(empty.meta.noData, true)
  item.dispose()
})
test('forward updates emit every missed bar, cloned; rewind invalidates callbacks and resets cache', async () => {
  const item = adapter(rows.slice(0, 2)), received = []
  let resets = 0, obsolete = false
  item.datafeed.subscribeBars({ ticker: 'EURUSD' }, '1', bar => { received.push(bar.time); bar.close = 999 }, 'one', () => resets++)
  item.update(rows.slice(0, 6), rows[5].timestamp)
  assert.deepEqual(received, rows.slice(2, 6).map(row => row.timestamp * 1000))
  item.update(rows.slice(0, 6), rows[5].timestamp)
  assert.equal(received.length, 4)
  item.datafeed.getBars({ ticker: 'EURUSD' }, '1', { from: 0, to: Infinity, countBack: 50 }, () => { obsolete = true }, () => {})
  assert.equal(item.update(rows.slice(0, 2), rows[1].timestamp), false)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(resets, 1); assert.equal(obsolete, false)
  received.length = 0
  item.update(rows.slice(0, 4), rows[3].timestamp)
  assert.deepEqual(received, rows.slice(2, 4).map(row => row.timestamp * 1000), 'Rewind followed by forward never emits older realtime bars')
  item.dispose()
})
test('metadata precision and resolutions reflect dataset; unsupported intervals rejected', async () => {
  const item = adapter()
  const info = await new Promise(resolve => item.datafeed.resolveSymbol('EURUSD', resolve, assert.fail))
  assert.equal(info.pricescale, 100000); assert.equal(info.minmov, 1)
  assert.deepEqual(item.supported, ['1', '3', '5', '15', '30', '60', '120', '240', '1D', '1W', '1M'])
  assert.equal(replayResolution(5), '5S'); assert.throws(() => replayResolution(90))
  await assert.rejects(getBars(item.datafeed, { from: 0, to: Infinity, countBack: 50 }, '10S'))
  item.dispose()
})

test('order-only JSON refresh at the same cutoff does not refetch history or republish candles', async () => {
  let reads = 0, resets = 0, emitted = 0
  const prefix = rows.slice(0, 6)
  const item = createAdvancedReplayDatafeed({ symbol: 'EURUSD', seconds: 60, rows: prefix,
    cutoff: prefix.at(-1).timestamp, readHistory: async () => { reads++; return [] } })
  item.datafeed.subscribeBars({ ticker: 'EURUSD' }, '1', () => emitted++, 'one', () => resets++)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reads, 1)
  item.update(structuredClone(prefix), prefix.at(-1).timestamp)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual([reads, emitted, resets], [1, 0, 0])
  const changed = structuredClone(prefix)
  changed.at(-1).close += .001
  item.update(changed, prefix.at(-1).timestamp)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reads, 2, 'A real data change still refreshes the source')
  item.dispose()
})
test('calendar candles use UTC day, Monday week and real month boundaries without future OHLC', async () => {
  const dates = ['2024-01-28T23:59:00Z', '2024-01-29T00:00:00Z', '2024-01-31T23:59:00Z', '2024-02-01T00:00:00Z', '2024-02-29T23:59:00Z', '2024-03-01T00:00:00Z']
  const history = dates.map((date, i) => ({ ...rows[i], timestamp: Date.parse(date) / 1000 }))
  const month = replayBars(history, history[4].timestamp, '1M')
  assert.deepEqual(month.map(bar => bar.time), [Date.parse('2024-01-01Z'), Date.parse('2024-02-01Z')])
  assert.equal(month[1].close, history[4].close)
  assert.equal(month[1].volume, history[3].volume + history[4].volume)
  assert.deepEqual(replayBars(history.slice(0, 3), history[2].timestamp, '1W').map(bar => bar.time), [Date.parse('2024-01-22Z'), Date.parse('2024-01-29Z')])
  assert.equal(replayBars(history, history[0].timestamp, '1D')[0].time, Date.parse('2024-01-28Z'))
  const item = createAdvancedReplayDatafeed({ symbol: 'EURUSD', seconds: 60, rows: history, cutoff: history[4].timestamp })
  const result = await getBars(item.datafeed, { from: 0, to: Infinity, countBack: 50 }, '1M')
  assert.deepEqual(result.bars, month)
  item.dispose()
  const daily = createAdvancedReplayDatafeed({ symbol: 'EURUSD', seconds: 86400, rows: history, cutoff: history[4].timestamp })
  assert.equal(daily.interval, '1D'); assert.deepEqual(daily.supported, ['1D', '1W', '1M']); daily.dispose()
  const coarse = createAdvancedReplayDatafeed({ symbol: 'EURUSD', seconds: 172800, rows: history, cutoff: history[4].timestamp })
  assert.deepEqual(coarse.supported, ['2D'], 'Do not aggregate coarse bars across calendar boundaries they straddle'); coarse.dispose()
})
test('calendar realtime updates partial months and rewind invalidates pending history', async () => {
  const dates = ['2023-12-31T23:59:00Z', '2024-01-01T00:00:00Z', '2024-01-31T23:59:00Z', '2024-02-01T00:00:00Z']
  const history = dates.map((date, i) => ({ ...rows[i], timestamp: Date.parse(date) / 1000 }))
  const item = createAdvancedReplayDatafeed({ symbol: 'EURUSD', seconds: 60, rows: history.slice(0, 2), cutoff: history[1].timestamp })
  const emitted = []; let resets = 0, obsolete = false
  item.datafeed.subscribeBars({ ticker: 'EURUSD' }, '1M', bar => emitted.push({ ...bar }), 'month', () => resets++)
  item.update(history, history[3].timestamp)
  assert.deepEqual(emitted.map(bar => bar.time), [Date.parse('2024-01-01T00:00:00Z'), Date.parse('2024-02-01T00:00:00Z')])
  assert.equal(emitted[0].close, history[2].close)
  assert.equal(emitted[0].volume, history[1].volume + history[2].volume)
  item.datafeed.getBars({ ticker: 'EURUSD' }, '1M', { from: 0, to: Infinity, countBack: 50 }, () => { obsolete = true }, assert.fail)
  assert.equal(item.update(history.slice(0, 2), history[1].timestamp), false)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(resets, 1); assert.equal(obsolete, false)
  emitted.length = 0
  item.update(history.slice(0, 3), history[2].timestamp)
  assert.equal(emitted.length, 1); assert.equal(emitted[0].time, Date.parse('2024-01-01T00:00:00Z'))
  item.dispose()
})
test('saved drawings/layouts stay scoped and snapshots from later cutoffs cannot restore in history', () => {
  const map = new Map(), storage = { getItem: key => map.get(key), setItem: (key, value) => map.set(key, value) }
  writeChartSnapshot(storage, 'session-a', 60, { drawing: 'earlier' })
  writeChartSnapshot(storage, 'session-a', 90, { drawing: 'later' })
  assert.equal(readChartSnapshot(storage, 'session-a', 59), undefined)
  assert.deepEqual(readChartSnapshot(storage, 'session-a', 70), { drawing: 'earlier' })
  assert.deepEqual(readChartSnapshot(storage, 'session-a', 90), { drawing: 'later' })
  assert.equal(readChartSnapshot(storage, 'session-b', 100), undefined)
  writeChartSnapshot(storage, 'session-a', 60, { drawing: 'revised' })
  assert.deepEqual(readChartSnapshot(storage, 'session-a', 60), { drawing: 'revised' })

  const line = { id: 'd1', type: 'LineToolTrendLine', points: [{ time_t: 50, price: 1.2 }], state: { text: 'a' } }
  const layoutWithLine = (zoom, extra = []) => ({ charts: [{ panes: [{ sources: [{ type: 'MainSeries', state: { zoom } }, { type: 'Study', id: 's1' }, line, ...extra] }] }] })
  writeChartSnapshot(storage, 'session-c', 60, layoutWithLine(1))
  writeChartSnapshot(storage, 'session-c', 90, layoutWithLine(2))
  assert.equal(shouldResetChartOnRewind(storage, 'session-c', 90, 60), false)
  writeChartSnapshot(storage, 'session-c', 120, layoutWithLine(3, [{ id: 'd2', type: 'LineToolRectangle', points: [], state: {} }]))
  assert.equal(shouldResetChartOnRewind(storage, 'session-c', 120, 90), true)
  assert.equal(shouldResetChartOnRewind(storage, 'session-c', 60, 50), true)
  assert.equal(shouldResetChartOnRewind(storage, 'session-empty', 90, 60), false)
})

test('workspace settings adapter persists favorites and toolbar positions while filtering out session-only keys', () => {
  const map = new Map(), storage = { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) }
  const key = advancedChartSettingsKey('tenant-a')
  const first = createAdvancedChartSettingsAdapter(storage, key)
  first.setValue('chart.favoriteDrawings', '["LineToolTrendLine","LineToolRectangle"]')
  first.setValue('chart.favoriteDrawingsPosition', '{"left":120,"top":80}')
  first.setValue('IntervalWidget.quicks', '["1","5","60","1D"]')
  first.setValue('ChartFavoriteDrawingToolbarWidget.visible', 'true')
  first.setValue('chart.properties', '{"symbol":"LEAK"}')
  first.setValue('trading.chart.proterty', 'ignored')
  const second = createAdvancedChartSettingsAdapter(storage, key)
  assert.deepEqual(second.initialSettings, {
    'chart.favoriteDrawings': '["LineToolTrendLine","LineToolRectangle"]',
    'chart.favoriteDrawingsPosition': '{"left":120,"top":80}',
    'IntervalWidget.quicks': '["1","5","60","1D"]',
    'ChartFavoriteDrawingToolbarWidget.visible': 'true',
  })
  second.removeValue('IntervalWidget.quicks')
  assert.equal(createAdvancedChartSettingsAdapter(storage, key).initialSettings['IntervalWidget.quicks'], undefined)
  storage.setItem(key, '{bad json')
  assert.deepEqual(createAdvancedChartSettingsAdapter(storage, key).initialSettings, {})
})

test('replay playback preferences persist speed, interval, sync and chartInterval with safe validation', () => {
  const map = new Map(), storage = { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) }
  assert.deepEqual(readReplayPlaybackPrefs(storage, 'tenant-a'), { speed: '1', interval: null, sync: true, chartInterval: null })
  writeReplayPlaybackPrefs(storage, 'tenant-a', { speed: '4', interval: '60', sync: false, chartInterval: '15' })
  assert.deepEqual(readReplayPlaybackPrefs(storage, 'tenant-a'), { speed: '4', interval: '60', sync: false, chartInterval: '15' })
  writeReplayPlaybackPrefs(storage, 'tenant-a', { speed: '999', interval: 'INVALID' })
  assert.deepEqual(readReplayPlaybackPrefs(storage, 'tenant-a'), { speed: '1', interval: null, sync: false, chartInterval: '15' })
})

test('firstDataRequest ignores to===cutoff so boundary candles are never dropped across timeframes, and getServerTime reports replay cutoff', async () => {
  const seenPeriods = []
  const cutoff = rows[5].timestamp
  const item = createAdvancedReplayDatafeed({
    symbol: 'EURUSD', seconds: 60, tickSize: 0.00001, rows: rows.slice(0, 6), cutoff,
    readHistory: async (_resolution, period) => {
      seenPeriods.push(period)
      const bars = replayBars(rows, cutoff, 60)
      return period.to == null ? bars : bars.filter(bar => bar.time < period.to * 1000)
    },
  })
  const serverTime = await new Promise(resolve => item.datafeed.getServerTime(resolve))
  assert.equal(serverTime, cutoff)
  const initial = await getBars(item.datafeed, { from: rows[0].timestamp, to: cutoff, countBack: 6, firstDataRequest: true }, '1')
  assert.equal(seenPeriods[0].to, undefined)
  assert.equal(initial.bars.at(-1).time, cutoff * 1000)
  const older = await getBars(item.datafeed, { from: rows[0].timestamp, to: cutoff, countBack: 6, firstDataRequest: false }, '1')
  assert.equal(older.bars.at(-1).time, rows[4].timestamp * 1000)
  item.dispose()
})

test('nextLondonOpenUtc and nextEuStepCount skip weekends and stay within the 1000-bar step cap', () => {
  const thurs1445Vn = Date.parse('2014-11-20T07:45:00Z') / 1000
  const fri1400Vn = Date.parse('2014-11-21T07:00:00Z') / 1000
  assert.equal(nextLondonOpenUtc(thurs1445Vn), fri1400Vn)
  assert.equal(nextEuStepCount(thurs1445Vn, fri1400Vn, 60), 1000)
  const fri1500Vn = Date.parse('2014-11-21T08:00:00Z') / 1000
  const mon1400Vn = Date.parse('2014-11-24T07:00:00Z') / 1000
  assert.equal(nextLondonOpenUtc(fri1500Vn), mon1400Vn)
  assert.equal(nextEuStepCount(fri1500Vn, mon1400Vn, 60), 1000)
  const thu0900Vn = Date.parse('2014-11-20T02:00:00Z') / 1000
  const thu1400Vn = Date.parse('2014-11-20T07:00:00Z') / 1000
  assert.equal(nextLondonOpenUtc(thu0900Vn), thu1400Vn)
  assert.equal(nextEuStepCount(thu0900Vn, thu1400Vn, 60), 300)
})

test('trading sessions indicator maps fixed UTC hours to VN bands, drops break label, and adapts to zoom width', () => {
  const utcHour = (day, h) => Date.UTC(2014, 10, day, h, 0, 0)
  assert.equal(tradingSessionBandIndex(utcHour(5, 0)), 0)
  assert.equal(tradingSessionBandIndex(utcHour(5, 6)), 0)
  assert.equal(tradingSessionBandIndex(utcHour(5, 7)), 1)
  assert.equal(tradingSessionBandIndex(utcHour(5, 12)), 1)
  assert.equal(tradingSessionBandIndex(utcHour(5, 13)), 2)
  assert.equal(tradingSessionBandIndex(utcHour(5, 15)), 2)
  assert.equal(tradingSessionBandIndex(utcHour(5, 16)), 3)
  assert.equal(tradingSessionBandIndex(utcHour(5, 21)), 3)
  assert.ok(Number.isNaN(tradingSessionBandIndex(utcHour(5, 22))))
  assert.ok(Number.isNaN(tradingSessionBandIndex(utcHour(5, 7), { showLondon: false })))
  assert.equal(isIntradayResolution('15'), true)
  assert.equal(isIntradayResolution('60'), true)
  assert.equal(isIntradayResolution('1D'), false)
  assert.equal(isIntradayResolution('W'), false)

  // Zoomed in: full labels, daily break (22:00 UTC / 05:00 VN) unlabeled.
  const wide = [
    { x: 0, timeMs: utcHour(5, 21) },
    { x: 40, timeMs: utcHour(5, 22) },
    { x: 100, timeMs: utcHour(6, 0) },
    { x: 240, timeMs: utcHour(6, 7) },
    { x: 360, timeMs: utcHour(6, 13) },
    { x: 450, timeMs: utcHour(6, 16) },
    { x: 560, timeMs: utcHour(6, 22) },
  ]
  assert.deepEqual(collectSessionLabelMarks(wide, {}, 600).map(m => [m.x, m.text]), [
    [100, 'Á 07h'],
    [240, 'Âu 14h'],
    [360, 'Âu–Mỹ 20h'],
    [450, 'Mỹ 23h'],
  ])

  // Medium zoom: labels step down cleanly to fit inside each band without overlapping.
  const medium = [
    { x: 0, timeMs: utcHour(5, 22) },
    { x: 40, timeMs: utcHour(6, 0) },
    { x: 80, timeMs: utcHour(6, 7) },
    { x: 120, timeMs: utcHour(6, 13) },
    { x: 150, timeMs: utcHour(6, 16) },
    { x: 190, timeMs: utcHour(6, 22) },
  ]
  assert.deepEqual(collectSessionLabelMarks(medium, {}, 240).map(m => [m.x, m.text]), [
    [40, 'Á'],
    [80, 'Âu'],
    [120, 'ÂM'],
    [150, 'Mỹ'],
  ])

  // Far zoom: bands too narrow (< 24-32px) hide text cleanly so only color bands remain.
  const far = [
    { x: 0, timeMs: utcHour(5, 22) },
    { x: 10, timeMs: utcHour(6, 0) },
    { x: 24, timeMs: utcHour(6, 7) },
    { x: 36, timeMs: utcHour(6, 13) },
    { x: 44, timeMs: utcHour(6, 16) },
    { x: 56, timeMs: utcHour(6, 22) },
  ]
  assert.deepEqual(collectSessionLabelMarks(far, {}, 120), [])
})
