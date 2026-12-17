// Mesin paper migrasi. Exit [User] koreksi: tangga TP +10/+20/+30%
// (fraksi 34/33/33 tafsir [Kita]), hard SL -20%, max hold [Kita].
// Trailing +10%/5% sebelumnya nonaktif di config.
// Multiple dari quote jual Jupiter sisa (proceeds executable), bukan harga
// observasi. PnL dipotong residual cost + priority fee per transaksi.
export function dayKey(ts = Date.now()) {
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}
export function freshState(cfg, now = Date.now()) {
  return {
    version: 'migrasi-paper-2', balanceSol: cfg.paper.capitalSol,
    paperCapitalSol: cfg.paper.capitalSol, realizedPnlSol: 0,
    pnlTodaySol: 0, tradesToday: 0, dayKey: dayKey(now),
    open: [], closed: [], signals: [], migrations: [], pending: [],
    seenMints: {},
    counters: { migrations: 0, evaluated: 0, earlyRejected: 0, duplicates: 0, filterPassed: 0, securityPassed: 0, opened: 0, rejects: {}, byTrigger: {} },
    feed: { wsConnected: false, wsMessages: 0, lastWsMessageAt: null, lastMigrationAt: null, lastError: null,
      gmgnRequests: 0, jupiterOk: 0, jupiterFailed: 0, jupiterLastError: null },
    lastResetAt: null,
  };
}
export const DEMO_MINT = 'DemoMint1111111111111111111111111111111111';
export function normalizeState(raw, cfg) {
  const s = freshState(cfg);
  if (!raw || raw.version !== s.version) return s;
  const out = { ...s, ...raw, counters: { ...s.counters, ...(raw.counters || {}), rejects: { ...(raw.counters?.rejects || {}) }, byTrigger: { ...(raw.counters?.byTrigger || {}) } },
    feed: { ...s.feed, ...(raw.feed || {}) } };
  // Jaga-jaga: record demo tidak boleh pernah masuk sampel. Demo sendiri
  // memakai state terpisah di memori dan tidak menulis state file, tapi
  // bila state lama terlanjur mengandungnya, buang dan kembalikan PnL-nya.
  const demoClosed = (out.closed || []).filter(r => r.mint === DEMO_MINT);
  if (demoClosed.length || (out.open || []).some(p => p.mint === DEMO_MINT)) {
    for (const r of demoClosed) {
      out.balanceSol -= r.pnlSol || 0;
      out.realizedPnlSol -= r.pnlSol || 0;
      out.pnlTodaySol -= r.pnlSol || 0;
      out.tradesToday = Math.max(0, out.tradesToday - 1);
      out.counters.opened = Math.max(0, out.counters.opened - 1);
    }
    out.closed = out.closed.filter(r => r.mint !== DEMO_MINT);
    out.open = out.open.filter(p => p.mint !== DEMO_MINT);
    out.signals = (out.signals || []).filter(x => x.mint !== DEMO_MINT);
    out.migrations = (out.migrations || []).filter(x => x.mint !== DEMO_MINT);
    out.pending = (out.pending || []).filter(x => x.mint !== DEMO_MINT);
    delete out.seenMints?.[DEMO_MINT];
  }
  return out;
}
export function rollDay(state, ts = Date.now()) {
  const k = dayKey(ts);
  if (state.dayKey !== k) { state.dayKey = k; state.pnlTodaySol = 0; state.tradesToday = 0; }
}
export function countReject(state, reasons) {
  for (const r of reasons) state.counters.rejects[r] = (state.counters.rejects[r] || 0) + 1;
}
let seq = 0;
export function openPosition(state, { candidate, entryQuote, roundtripLossPct = null, now = Date.now() }, cfg) {
  if (cfg.trade.onePositionPerMint && state.open.some(p => p.mint === candidate.mint)) return null;
  if (state.open.length >= cfg.trade.maxOpenPositions) return null;
  const reserved = state.open.reduce((a, x) => a + (x.sizeSol || 0), 0);
  if (state.balanceSol - reserved < cfg.trade.sizeSolPerTrade) return null;
  const pos = {
    id: `${now}-${++seq}`, mint: candidate.mint, symbol: candidate.symbol,
    openedAt: now, sizeSol: cfg.trade.sizeSolPerTrade, entry: candidate,
    entryQuote: { tokenAmount: entryQuote.tokenAmount, tokenAmountRaw: entryQuote.tokenAmountRaw,
      impliedSolPerToken: entryQuote.impliedSolPerToken, router: entryQuote.router,
      priceImpactPct: entryQuote.priceImpactPct ?? null, decimals: entryQuote.decimals ?? null },
    roundtripLossPct, remainingRaw: entryQuote.tokenAmountRaw, proceedsSol: 0,
    sells: [], tpStepsDone: [], peakMultiple: 1, lastMultiple: 1, trailingActive: false, exitPending: null,
  };
  state.open.push(pos);
  state.seenMints[candidate.mint] = now;
  state.counters.opened += 1;
  return pos;
}
// Prioritas: hard SL > tangga TP > trailing (bila dihidupkan) > max hold.
// Tangga: satu anak tangga per poll; loncat melewati beberapa trigger
// tetap dieksekusi berurutan poll berikutnya, bukan digabung diam-diam.
export function exitDecision(pos, multiple, now = Date.now(), cfg) {
  const e = cfg.exit;
  pos.peakMultiple = Math.max(pos.peakMultiple, multiple);
  pos.lastMultiple = multiple;
  if (pos.peakMultiple >= 1 + e.trailActivatePct / 100) pos.trailingActive = true;
  if (multiple <= 1 + e.stopLossPct / 100) return { reason: 'hard_stop_loss', full: true };
  for (let i = 0; i < e.tpLadder.length; i++) {
    const step = e.tpLadder[i];
    if (!pos.tpStepsDone.includes(i) && multiple >= 1 + step.triggerPct / 100) {
      const last = i === e.tpLadder.length - 1;
      return { reason: `tp${i + 1}_+${step.triggerPct}%`, stepIndex: i,
        fractionOfOriginal: step.sellFractionOfOriginal, full: last };
    }
  }
  if (e.trailingEnabled && pos.trailingActive
    && multiple <= pos.peakMultiple * (1 - e.trailDistancePct / 100)) {
    return { reason: 'trailing_stop', full: true };
  }
  if ((now - pos.openedAt) / 60_000 >= e.maxHoldMin) return { reason: 'max_hold', full: true };
  return null;
}
export function rawFractionOf(raw, fraction) {
  const r = BigInt(raw);
  if (fraction >= 0.999) return raw;
  const v = (r * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
  return (v > 0n ? v : 1n).toString();
}
// Sell parsial tangga TP: kurangi sisa, akumulasi proceeds.
export function applyPartialSell(pos, sellRaw, proceedsSol, decision, now = Date.now()) {
  pos.remainingRaw = (BigInt(pos.remainingRaw) - BigInt(sellRaw)).toString();
  pos.proceedsSol += proceedsSol;
  pos.sells.push({ at: now, reason: decision.reason, sellRaw, proceedsSol });
  if (decision.stepIndex != null) pos.tpStepsDone.push(decision.stepIndex);
  pos.exitPending = null;
  return pos;
}
export function positionDone(pos) { return BigInt(pos.remainingRaw) <= 0n; }
export function finalizePosition(state, pos, proceedsSol, reason, now = Date.now(), cfg, exitQuote = null) {
  const i = state.open.indexOf(pos);
  if (i < 0) return null;
  state.open.splice(i, 1);
  pos.sells.push({ at: now, reason, proceedsSol });
  const totalProceedsSol = pos.proceedsSol + proceedsSol;
  const txCount = 1 + pos.sells.length; // 1 buy + sell
  const costsSol = pos.sizeSol * cfg.paper.residualCostPct / 100
    + txCount * cfg.trade.priorityFeeSolPerTx;
  const netSol = totalProceedsSol - pos.sizeSol - costsSol;
  const rec = {
    id: pos.id, mint: pos.mint, symbol: pos.symbol, openedAt: pos.openedAt, closedAt: now,
    sizeSol: pos.sizeSol, entry: pos.entry, exitReason: reason,
    netPct: netSol / pos.sizeSol * 100, pnlSol: netSol, proceedsSol: totalProceedsSol, costsSol, sells: pos.sells, tpStepsDone: pos.tpStepsDone,
    peakMultiple: pos.peakMultiple, holdSec: Math.round((now - pos.openedAt) / 1000),
    roundtripLossPct: pos.roundtripLossPct,
    trigger: pos.entry?.trigger || 'pumpportal_migration',
    slippage: {
      entryPriceImpactPct: pos.entryQuote.priceImpactPct ?? null,
      exitPriceImpactPct: exitQuote?.priceImpactPct ?? null,
      roundtripLossPct: pos.roundtripLossPct,
    },
  };
  state.closed.push(rec);
  if (state.closed.length > cfg.ops.maxStoredClosed) state.closed = state.closed.slice(-cfg.ops.maxStoredClosed);
  state.balanceSol += netSol;
  state.realizedPnlSol += netSol;
  rollDay(state, now);
  state.pnlTodaySol += netSol; state.tradesToday += 1;
  return rec;
}
const avgOf = (vals) => {
  const v = vals.filter(x => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
export function stats(state) {
  const rows = state.closed, n = rows.length;
  const pcts = rows.map(r => r.netPct).sort((a, b) => a - b);
  const winRows = rows.filter(r => r.netPct > 0);
  const lossRows = rows.filter(r => r.netPct <= 0);
  const largestLoss = lossRows.length
    ? lossRows.reduce((a, b) => (b.pnlSol < a.pnlSol ? b : a)) : null;
  const largestWin = winRows.length
    ? winRows.reduce((a, b) => (b.pnlSol > a.pnlSol ? b : a)) : null;
  return {
    closed: n, wins: winRows.length, losses: lossRows.length,
    wr: n ? winRows.length / n * 100 : null,
    expectancyPct: n ? pcts.reduce((a, b) => a + b, 0) / n : null,
    medianPct: n ? pcts[Math.floor((n - 1) / 2)] : null,
    withoutTop3Pct: n > 3 ? pcts.slice(0, n - 3).reduce((a, b) => a + b, 0) / (n - 3) : null,
    realizedProfitSol: winRows.reduce((a, r) => a + r.pnlSol, 0),
    realizedLossSol: lossRows.reduce((a, r) => a + r.pnlSol, 0),
    realizedPnlSol: rows.reduce((a, r) => a + r.pnlSol, 0),
    largestLoss: largestLoss ? { symbol: largestLoss.symbol, mint: largestLoss.mint, pnlSol: largestLoss.pnlSol, netPct: largestLoss.netPct } : null,
    largestWin: largestWin ? { symbol: largestWin.symbol, mint: largestWin.mint, pnlSol: largestWin.pnlSol, netPct: largestWin.netPct } : null,
    totalCostsSol: rows.reduce((a, r) => a + (r.costsSol || 0), 0),
    avgCostSol: avgOf(rows.map(r => r.costsSol)),
    slippage: {
      avgEntryPriceImpactPct: avgOf(rows.map(r => r.slippage?.entryPriceImpactPct)),
      avgExitPriceImpactPct: avgOf(rows.map(r => r.slippage?.exitPriceImpactPct)),
      avgRoundtripLossPct: avgOf(rows.map(r => r.slippage?.roundtripLossPct)),
    },
    byTrigger: statsByTrigger(state),
  };
}
// Hasil per trigger: denominator migrasi + dievaluasi + dibuka + tertutup.
export function statsByTrigger(state) {
  const out = {};
  const bucket = (t) => out[t] ||= { trigger: t, migrations: 0, evaluated: 0, opened: 0,
    closed: 0, wins: 0, wr: null, expectancyPct: null, pnlSol: 0 };
  const counted = state.counters?.byTrigger || {};
  if (Object.keys(counted).length) {
    for (const [t, n] of Object.entries(counted)) bucket(t).migrations = n;
  } else {
    for (const m of state.migrations || []) bucket(m.trigger || 'pumpportal_migration').migrations += 1;
  }
  for (const s of state.signals || []) {
    const b = bucket(s.trigger || 'pumpportal_migration');
    b.evaluated += 1;
    if (s.opened) b.opened += 1;
  }
  const pcts = {};
  for (const r of state.closed || []) {
    const t = r.trigger || 'pumpportal_migration', b = bucket(t);
    b.closed += 1; b.pnlSol += r.pnlSol;
    if (r.netPct > 0) b.wins += 1;
    (pcts[t] ||= []).push(r.netPct);
  }
  for (const b of Object.values(out)) {
    b.wr = b.closed ? b.wins / b.closed * 100 : null;
    b.expectancyPct = avgOf(pcts[b.trigger] || []);
  }
  return Object.values(out);
}
export function resetState(cfg, now = Date.now()) {
  const s = freshState(cfg, now);
  s.lastResetAt = now;
  return s;
}
