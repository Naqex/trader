import { formatAmount } from './moneyFormat.js'
export const finiteNumber = value => value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value)

export function replayAtCutoff(replay) {
  const execution = replay?.payload?.execution
  const cursor = replay?.view_cursor_index ?? replay?.payload?.cursor_index
  if (!execution || execution.cursor_index === cursor) return replay
  return { ...replay, payload: { ...replay.payload, execution: null }, execution_view_status: 'unavailable' }
}

// Use the same quote rules before the first order, without treating a preview
// as persisted execution. Tick quotes remain unavailable until initialized.
export function replayOrderPreview(replay, instrument, costs, spread) {
  if (!replay || replay.payload?.execution || !instrument || !costs || finiteNumber(spread) === null) return replay
  return { ...replay, payload: { ...replay.payload, execution: {
    cursor_index: replay.view_cursor_index ?? replay.payload.cursor_index,
    instrument_spec: instrument, cost_model: costs, spread_price: String(spread),
  } } }
}

export function orderDraft(replay, instrument, side = 'BUY', orderType = 'market') {
  replay = replayAtCutoff(replay)
  const active = replay?.payload?.execution?.position || replay?.payload?.execution?.pending_market_order
  if (active) return { ...(active.take_profits?.length ? { takeProfits:active.take_profits.map(target => ({ id:target.target_id, price:String(target.price), quantity:String(target.quantity), percent:String(Number(target.quantity) / Number(active.quantity) * 100) })) } : {}), side: active.side, quantity: String(active.quantity), stopLoss: active.stop_loss == null ? '' : String(active.stop_loss), takeProfit: active.take_profit == null ? '' : String(active.take_profit), protectionEnabled: { stopLoss: active.stop_loss != null, takeProfit: active.take_profit != null }, ...(active.order_type ? { orderType: active.order_type, entryPrice: String(active.entry_price) } : {}) }
  const quotes = marketQuotes(replay)
  let entry = replay?.payload?.execution ? (side === 'BUY' ? quotes.ask : quotes.bid) : finiteNumber(replay?.visible_rows?.at(-1)?.close)
  const pip = finiteNumber(instrument?.pip_size)
  const distance = pip > 0 ? pip * 20 : null
  if (orderType !== 'market' && entry > 0 && distance) {
    const direction = (side === 'BUY' ? 1 : -1) * (orderType === 'limit' ? -1 : 1)
    entry = Number((entry + direction * distance / 2).toFixed(8))
  }
  return { side, quantity: instrument?.quantity_min == null ? '' : String(instrument.quantity_min),
    ...(orderType !== 'market' ? { orderType, entryPrice: entry > 0 ? String(entry) : '' } : {}),
    stopLoss: '', takeProfit: '', protectionEnabled: { stopLoss: false, takeProfit: false } }
}

export function validateEntry(draft, quotes, instrument) {
  const kind = draft.orderType || 'market'
  if (kind === 'market') return null
  if (!['limit', 'stop'].includes(kind)) return 'Loại lệnh không hợp lệ.'
  const level = finiteNumber(draft.entryPrice), quote = draft.side === 'BUY' ? quotes.ask : quotes.bid
  if (!(level > 0)) return 'Nhập giá vào lệnh lớn hơn 0.'
  if (!(quote > 0)) return 'Chưa có giá tham chiếu tại cutoff này.'
  const tick = finiteNumber(instrument?.tick_size), units = level / tick
  if (!(tick > 0) || Math.abs(units - Math.round(units)) > Number.EPSILON * Math.max(1, Math.abs(units)) * 4) return 'Giá vào lệnh phải đúng bước giá của tài sản.'
  const below = (draft.side === 'BUY') === (kind === 'limit')
  if (below ? level >= quote : level <= quote) return below ? 'Giá lệnh này phải thấp hơn giá thị trường hiện tại.' : 'Giá lệnh này phải cao hơn giá thị trường hiện tại.'
  return null
}

export function protectionReference(replay) {
  replay = replayAtCutoff(replay)
  const execution = replay?.payload?.execution
  const close = finiteNumber(replay?.visible_rows?.at(-1)?.close)
  if (close === null) return null
  if (execution?.pending_market_order?.entry_price) return finiteNumber(execution.pending_market_order.entry_price)
  const active = execution?.position || (execution?.quote_source === 'broker_bid_ask' ? execution.pending_market_order : null)
  if (!active) return close
  const quote = marketQuotes(replay)
  return active.side === 'BUY' ? quote.bid : quote.ask
}

export function orderLevels(replay, draft, scalperPreview = null, closeableReference = null, instrument = null, pendingOrder = null) {
  replay = replayAtCutoff(replay)
  const execution = replay?.payload?.execution
  const active = execution?.position || execution?.pending_market_order
  // Form drafts and optimistic submissions are not accepted chart orders.
  if (!active) return null
  const quotes = marketQuotes(replay)
  const side = active?.side || draft.side
  const entry = finiteNumber(execution?.position?.entry_fill ?? execution?.pending_market_order?.entry_price ?? pendingOrder?.entry ?? (draft.orderType && draft.orderType !== 'market' ? draft.entryPrice : execution ? (side === 'BUY' ? quotes.ask : quotes.bid) : replay?.visible_rows?.at(-1)?.close))
  // Once an order exists, the simulator's protection values are authoritative.
  // The draft can still contain the previous order's values for one render while
  // the execution response is being applied; letting it win makes the native
  // chart briefly show a stale SL/TP line.
  const stop = active ? finiteNumber(active.stop_loss) : finiteNumber(draft.stopLoss)
  const target = active ? finiteNumber(active.take_profit) : finiteNumber(draft.takeProfit)
  if (!(entry > 0) || (!active && !['BUY', 'SELL'].includes(draft.side))) return null
  const modified = active && (stop !== finiteNumber(active.stop_loss) || target !== finiteNumber(active.take_profit))
  // FXReplay keeps unset protection handles on the entry level. Once a
  // Scalper preset exists, its enabled legs become the preview positions until
  // the user drags them or the queued order receives real protection values.
  const ghostStop = stop === null && active ? Number(scalperPreview?.stopLoss || entry) : null
  const ghostTarget = target === null && active ? Number(scalperPreview?.takeProfit || entry) : null
  const spec = execution?.instrument_spec || instrument || null
  const costs = execution?.cost_model || null
  const targets = active?.take_profits?.map(target => ({ id:target.target_id, price:Number(target.price), quantity:target.quantity })) || []
  return { targets, ...Object.fromEntries(targets.map(target => [`target:${target.id}`,target.price])), entry, reference: finiteNumber(closeableReference) ?? entry, stop, target, ghostStop, ghostTarget, quantity: active?.quantity || draft.quantity, side, state: pendingOrder && !execution?.position && !execution?.pending_market_order ? 'submitting' : modified ? 'edit' : execution?.position ? 'position' : active ? 'queued' : 'draft',
    orderType: execution?.pending_market_order?.order_type || draft.orderType || 'market', floating: execution?.position ? execution.floating_pl : null, currency: costs?.account_ccy || spec?.account_ccy,
    quoteAsk: finiteNumber(quotes?.ask), quoteBid: finiteNumber(quotes?.bid),
    originalQuantity: active?.original_quantity ?? active?.quantity, realizedPnl: active?.realized_pnl ?? '0',
    partialCloseSupported: replay?.execution_capabilities?.partial_close === true,
    quantityMin: spec?.quantity_min, quantityStep: spec?.quantity_step, assetClass: spec?.asset_class,
    pipSize: finiteNumber(spec?.pip_size), tickSize: finiteNumber(spec?.tick_size), contractSize: finiteNumber(spec?.contract_size), quoteToAccountRate: finiteNumber(costs?.quote_to_account_rate), quoteCurrency: spec?.quote_ccy,
    timestamp: execution?.position?.opened_time_utc ?? replay?.visible_rows?.at(-1)?.timestamp }
}

export function marketQuotes(replay) {
  replay = replayAtCutoff(replay)
  const execution = replay?.payload?.execution
  if (execution?.quote_source === 'broker_bid_ask') {
    const bid = finiteNumber(execution.last_bid)
    const ask = finiteNumber(execution.last_ask)
    return bid > 0 && ask >= bid ? { bid, ask } : { bid: null, ask: null }
  }
  const close = finiteNumber(replay?.visible_rows?.at(-1)?.close)
  const spread = finiteNumber(replay?.payload?.execution?.spread_price)
  const tick = finiteNumber(replay?.payload?.execution?.instrument_spec?.tick_size)
  if (close === null || spread === null || !(tick > 0)) return { bid: null, ask: null }
  if (spread === 0 && ['session-cost-v1','session-cost-v2'].includes(execution?.cost_model?.version)) return { bid: close, ask: close }
  const roundTick = (value, round) => {
    const units = value / tick
    const nearest = Math.round(units)
    // Decimal tick boundaries should not move by a tick due to binary float noise.
    const rounded = Math.abs(units - nearest) <= Number.EPSILON * Math.max(1, Math.abs(units)) * 4 ? nearest : round(units)
    return Number((rounded * tick).toFixed(8))
  }
  return { bid: roundTick(close - spread / 2, Math.floor), ask: roundTick(close + spread / 2, Math.ceil) }
}

export function money(value, currency) {
  const amount = finiteNumber(value)
  if (amount === null || !currency) return '-'
  if (currency === 'USD') return formatAmount(amount, ' USD')
  try { return new Intl.NumberFormat('vi-VN', { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount) } catch { return '-' }
}

// Convert TradingView's long_position / short_position drawing into an order draft.
// TV stores SL/TP distances in integer ticks (stopLevel / profitLevel) relative to points[0].price.
export function positionSetupFromShape(shape, { tickSize, quotes, conditionalOrders = false } = {}) {
  const name = shape?.name
  if (name !== 'long_position' && name !== 'short_position') return null
  const entryRaw = finiteNumber(shape?.points?.[0]?.price)
  const stopTicks = finiteNumber(shape?.properties?.stopLevel)
  const profitTicks = finiteNumber(shape?.properties?.profitLevel)
  const tick = finiteNumber(tickSize)
  if (!(entryRaw > 0) || !(tick > 0)) return null
  const roundTick = value => Number((Math.round(value / tick) * tick).toFixed(8))
  const side = name === 'long_position' ? 'BUY' : 'SELL'
  const entry = roundTick(entryRaw)
  const rawStop = stopTicks > 0 ? roundTick(entry + (side === 'BUY' ? -1 : 1) * stopTicks * tick) : null
  const rawTake = profitTicks > 0 ? roundTick(entry + (side === 'BUY' ? 1 : -1) * profitTicks * tick) : null
  const bid = finiteNumber(quotes?.bid), ask = finiteNumber(quotes?.ask)
  const marketQuote = finiteNumber(side === 'BUY' ? ask : bid)
  // The chart renders mid/close while Buy fills at Ask and Sell at Bid.
  // Treat an entry placed inside [bid, ask] (e.g. snapped onto close) as Market.
  const insideSpread = bid > 0 && ask > 0 && entry >= bid - tick * 0.5 && entry <= ask + tick * 0.5
  let orderType = 'market'
  if (conditionalOrders && marketQuote > 0 && !insideSpread && Math.abs(entry - marketQuote) > tick * 0.5) {
    orderType = side === 'BUY' ? (entry < marketQuote ? 'limit' : 'stop') : (entry > marketQuote ? 'limit' : 'stop')
  }
  const reference = orderType === 'market' ? marketQuote : entry
  const stopLoss = rawStop > 0 && (!(reference > 0) || (side === 'BUY' ? rawStop < reference : rawStop > reference)) ? String(rawStop) : ''
  const takeProfit = rawTake > 0 && (!(reference > 0) || (side === 'BUY' ? rawTake > reference : rawTake < reference)) ? String(rawTake) : ''
  return {
    side,
    orderType,
    entryPrice: orderType === 'market' ? '' : String(entry),
    stopLoss,
    takeProfit,
    source: name,
    drawnEntry: entry,
  }
}
