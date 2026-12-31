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
export function tradingSessionStartMarks(prevBand, curBand, curHourUtc) {
  const isStart = target => curBand === target && prevBand !== target ? 1 : NaN
  const curSlot = Number.isNaN(curBand) && curHourUtc >= 22 && curHourUtc < 24 ? 4 : curBand
  const offStart = curSlot === 4 && prevBand !== 4 ? 1 : NaN
  return [isStart(0), isStart(1), isStart(2), isStart(3), offStart]
}

const SESSION_META = [
  { id: 'asia', title: 'Nhãn Á', text: 'Á 07h', color: '#475569' },
  { id: 'london', title: 'Nhãn Âu', text: 'Âu 14h', color: '#2563EB' },
  { id: 'overlap', title: 'Nhãn Âu–Mỹ', text: 'Âu–Mỹ 20h', color: '#D97706' },
  { id: 'ny', title: 'Nhãn Mỹ', text: 'Mỹ 23h', color: '#7C3AED' },
  { id: 'off', title: 'Nhãn ngoài phiên', text: 'Nghỉ 05h', color: '#334155' },
]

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
        plots: [
          { id: 'bg', type: 'bg_colorer', palette: 'sessionPalette' },
          ...SESSION_META.map(item => ({ id: item.id, type: 'shapes' })),
        ],
        styles: Object.fromEntries(SESSION_META.map(item => [
          item.id,
          { title: item.title, text: item.text, histogramBase: 0, joinPoints: false, isHidden: false },
        ])),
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
          styles: {
            bg: { transparency: 88, visible: true },
            ...Object.fromEntries(SESSION_META.map(item => [
              item.id,
              {
                plottype: 'shape_label_up',
                location: 'Bottom',
                color: item.color,
                textColor: '#F8FAFC',
                transparency: 20,
                size: 'tiny',
                visible: true,
              },
            ])),
          },
          inputs: { showAsia: true, showLondon: true, showOverlap: true, showNewYork: true },
        },
      },
      constructor: function () {
        this.main = function main(context, inputCallback) {
          this._context = context
          this._input = inputCallback
          if (!PineJS.Std.isintraday(context)) return [NaN, NaN, NaN, NaN, NaN, NaN]
          const timeMs = PineJS.Std.time(context)
          const hour = Number.isFinite(timeMs) ? new Date(timeMs).getUTCHours() : NaN
          const index = tradingSessionBandIndex(timeMs, {
            showAsia: Boolean(this._input(0)),
            showLondon: Boolean(this._input(1)),
            showOverlap: Boolean(this._input(2)),
            showNewYork: Boolean(this._input(3)),
          })
          const slot = Number.isNaN(index) && hour >= 22 && hour < 24 ? 4 : index
          const slotVar = context.new_var(slot)
          const prevSlot = slotVar.get(1)
          return [index, ...tradingSessionStartMarks(prevSlot, index, hour)]
        }
      },
    },
  ]
}
