import test from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateM1RowsToH1Bars,
  analyzeH1Context,
  closedH1Bars,
  distanceToZonePips,
  mergeH1Bars,
  pipUnitFromTickSize,
  sessionWindowStatus,
} from '../src/h1CoachZones.js'

const H1 = 3600 * 1000
const START = Date.UTC(2026, 0, 5, 0, 0, 0)

function makeSeries(prices) {
  return prices.map(([o, h, l, c], i) => ({
    time: START + i * H1,
    open: o,
    high: h,
    low: l,
    close: c,
  }))
}

test('pipUnitFromTickSize maps FX, JPY and gold ticks cleanly', () => {
  assert.equal(pipUnitFromTickSize(0.00001, 1.25), 0.0001)
  assert.equal(pipUnitFromTickSize(0.001, 162.5), 0.01)
  assert.equal(pipUnitFromTickSize(0.01, 2600), 0.1)
})

test('closedH1Bars drops forming candle and future bars strictly', () => {
  const bars = makeSeries([
    [1.1000, 1.1010, 1.0990, 1.1005],
    [1.1005, 1.1015, 1.1000, 1.1010],
    [1.1010, 1.1020, 1.1005, 1.1015],
  ])
  const cutoffSec = (START + 2 * H1 + 15 * 60 * 1000) / 1000
  const closed = closedH1Bars(bars, cutoffSec)
  assert.equal(closed.length, 2)
  assert.equal(closed.at(-1).time, START + H1)
})

test('analyzeH1Context detects uptrend, caps spike wicks, filters broken zones, and limits to 3 boxes', () => {
  const bars = makeSeries([
    [1.2400, 1.2410, 1.2395, 1.2405],
    [1.2405, 1.2415, 1.2400, 1.2412],
    [1.2412, 1.2420, 1.2408, 1.2418], // swing high 1 (1.2420) - later broken
    [1.2418, 1.2418, 1.2402, 1.2404],
    [1.2404, 1.2408, 1.2398, 1.2406], // swing low 1 (1.2398)
    [1.2406, 1.2424, 1.2405, 1.2422],
    [1.2422, 1.2435, 1.2420, 1.2432],
    [1.2432, 1.2442, 1.2430, 1.2440], // swing high 2 (1.2442) - later broken
    [1.2440, 1.2441, 1.2422, 1.2426],
    [1.2426, 1.2430, 1.2418, 1.2428], // swing low 2 (1.2418) -> HL
    [1.2428, 1.2446, 1.2427, 1.2444],
    [1.2444, 1.2460, 1.2442, 1.2458],
    [1.2458, 1.2488, 1.2450, 1.2455], // swing high 3 with 30-pip freak spike above body 1.2458
    [1.2455, 1.2457, 1.2441, 1.2443],
    [1.2443, 1.2448, 1.2435, 1.2445], // swing low 3 (1.2435) -> intact demand
    [1.2445, 1.2452, 1.2442, 1.2450],
    [1.2450, 1.2454, 1.2446, 1.2451],
  ])
  const cutoffSec = (START + bars.length * H1) / 1000
  const ctx = analyzeH1Context(bars, cutoffSec, 1.2451, 0.00001)

  assert.equal(ctx.trend.direction, 'up')
  assert.ok(ctx.zones.length <= 3)
  assert.ok(ctx.nearestSupply)
  // Long 30-pip wick caps at 15 pip anchored to the actual swing high (1.2473 -> 1.2488).
  assert.ok(Math.abs((ctx.nearestSupply.zone.top - ctx.nearestSupply.zone.bottom) / ctx.pip - 15) < 1e-6)
  assert.ok(Math.abs(ctx.nearestSupply.zone.top - 1.2488) < 1e-6)
  assert.equal(ctx.nearestSupply.zone.cappedSpike, true)
  // Broken swing highs (1.2420, 1.2442) must never appear as intact supply.
  assert.ok(ctx.zones.filter(z => z.side === 'supply').every(z => z.top > 1.2451))
  assert.ok(ctx.nearestDemand)
  assert.equal(distanceToZonePips(ctx.nearestDemand.zone, 1.2440, ctx.pip), 0)
})

test('sessionWindowStatus matches VN intraday trading rules', () => {
  assert.equal(sessionWindowStatus(Date.UTC(2026, 0, 5, 2, 0, 0) / 1000).state, 'off')    // 09:00 VN
  assert.equal(sessionWindowStatus(Date.UTC(2026, 0, 5, 8, 0, 0) / 1000).state, 'active') // 15:00 VN
  assert.equal(sessionWindowStatus(Date.UTC(2026, 0, 5, 14, 0, 0) / 1000).state, 'active') // 21:00 VN
  assert.equal(sessionWindowStatus(Date.UTC(2026, 0, 5, 15, 30, 0) / 1000).state, 'warn') // 22:30 VN
  assert.equal(sessionWindowStatus(Date.UTC(2026, 0, 5, 17, 0, 0) / 1000).state, 'off')   // 00:00 VN
})

test('aggregateM1RowsToH1Bars skips leading partial hour and trailing forming hour', () => {
  const base = Date.UTC(2026, 0, 5, 0, 0, 0) / 1000
  const rows = [
    { timestamp: base + 1800, open: 1.20, high: 1.25, low: 1.19, close: 1.21 }, // partial 00:xx -> dropped
    { timestamp: base + 3600, open: 1.21, high: 1.23, low: 1.20, close: 1.22 },
    { timestamp: base + 5400, open: 1.22, high: 1.26, low: 1.21, close: 1.24 }, // full 01:xx
    { timestamp: base + 7200, open: 1.24, high: 1.28, low: 1.23, close: 1.27 }, // forming 02:xx -> dropped
  ]
  const h1 = aggregateM1RowsToH1Bars(rows, base + 7200 + 900)
  assert.equal(h1.length, 1)
  assert.deepEqual(h1[0], { time: (base + 3600) * 1000, open: 1.21, high: 1.26, low: 1.20, close: 1.24 })
})

test('mergeH1Bars keeps older H1 history while appending newly closed bars without duplicates', () => {
  const older = makeSeries([[1.20, 1.21, 1.19, 1.20], [1.20, 1.22, 1.19, 1.21]])
  const newer = [
    { time: START + H1, open: 1.20, high: 1.23, low: 1.19, close: 1.22 },
    { time: START + 2 * H1, open: 1.22, high: 1.24, low: 1.21, close: 1.23 },
  ]
  const merged = mergeH1Bars(older, newer, 96)
  assert.equal(merged.length, 3)
  assert.equal(merged[1].close, 1.22)
  assert.equal(merged[2].close, 1.23)
  assert.equal(mergeH1Bars(older, newer, 2).length, 2)
})
