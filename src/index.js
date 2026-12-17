// Bot paper migrasi pump.fun dari nol, terpisah dari ov.
// Trigger: PumpPortal subscribeMigration (gratis). Semua migrasi dicatat
// denominator. Field statis (mayhem, liquidity pembuka, umur migrasi)
// di-prefetch saat migrasi tercatat dan yang gagal ditolak lebih awal;
// sisanya dinilai di menit ke-5: filter + security wajib + trade config,
// entry hanya lewat quote Jupiter + probe bisa-dijual.
// PAPER DIPAKSA: tidak ada wallet/signing/swap/live di kode ini.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG, ROOT_DIR } from './config.js';
import { evaluateFilter, evaluateStaticFilter, evaluateSecurity, evaluateTrade, shadowLabels } from './gates.js';
import { fetchGmgn, fetchGmgnInfo, fetchDex, fetchMintSecurity, fetchLargestWalletPct,
  fetchCurveBuyers, gmgnEnabled, gmgnStats, boolOrNull } from './data.js';
import { entryWithSellProbe, jupiterQuote, jupiterEnabled } from './jupiter.js';
import { freshState, normalizeState, resetState, rollDay, countReject, openPosition,
  exitDecision, applyPartialSell, rawFractionOf, finalizePosition, DEMO_MINT } from './paper.js';
import { startMiniApp, summaryText, exitPlanText } from './miniapp.js';

const cfg = CONFIG;
const stamp = () => new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false });
const log = (...a) => console.log(`[migrasi ${stamp()} WIB]`, ...a);
const logErr = (...a) => console.error(`[migrasi ${stamp()} WIB] ERROR`, ...a);
const statePath = join(ROOT_DIR, cfg.ops.stateFile);
// State hanya dimuat saat bot benar-benar jalan (main), bukan saat
// --demo/--smoke/test mengimpor modul ini. Demo tidak menyentuh state file.
let state = freshState(cfg);
let saveTimer = null;
function loadState() {
  try {
    if (existsSync(statePath)) return normalizeState(JSON.parse(readFileSync(statePath, 'utf8')), cfg);
  } catch (e) { logErr(`state tidak terbaca, mulai bersih: ${e.message}`); }
  return freshState(cfg);
}
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(`${statePath}.tmp`, JSON.stringify(state));
      renameSync(`${statePath}.tmp`, statePath);
    } catch (e) { logErr(`gagal simpan state: ${e.message}`); }
  }, 500);
}

export function parseMigrationMessage(raw, now = Date.now()) {
  let msg; try { msg = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  const mint = msg?.mint || msg?.tokenAddress || msg?.address;
  if (!mint || typeof mint !== 'string' || mint.length < 32 || mint.length > 44) return null;
  if (msg.txType && !/migrat/i.test(String(msg.txType))) return null;
  // Mayhem hanya dari field eksplisit bernilai benar; field bernilai
  // false berarti BUKAN mayhem (jangan cari kata "mayhem" di JSON,
  // itu menandai false sebagai mayhem).
  const mayhem = boolOrNull(msg.is_mayhem_mode ?? msg.isMayhemMode ?? msg.mayhem_mode ?? msg.mayhem);
  return {
    mint, symbol: msg.symbol || mint.slice(0, 4) + '…' + mint.slice(-4),
    name: msg.name || null, pool: msg.pool || null, signature: msg.signature || null,
    trigger: 'pumpportal_migration', migratedAt: now, mayhem,
  };
}

function finishSignal(mig, opened, reasons, candidate, { early = false, now = Date.now() } = {}) {
  const signal = { at: now, mint: mig.mint, symbol: candidate?.symbol || mig.symbol,
    trigger: mig.trigger, opened, reasons, early,
    candidate: candidate ? stripCandidate(candidate) : null,
    shadow: candidate ? shadowLabels(candidate, cfg) : null };
  state.signals.push(signal);
  if (state.signals.length > cfg.ops.maxStoredSignals) state.signals = state.signals.slice(-cfg.ops.maxStoredSignals);
  if (!opened) countReject(state, reasons);
  log(`${signal.symbol} ${mig.mint} ${opened ? 'DIBUKA paper' : 'skip: ' + reasons.join(', ')}${early ? ' (statis, lebih awal)' : ''}`);
  saveState();
  return signal;
}
function stripCandidate(c) {
  const { _baseVault, _supplyRaw, ...rest } = c;
  return rest;
}

function recordMigration(mig) {
  rollDay(state);
  const already = state.migrations.some(m => m.mint === mig.mint)
    || state.pending.some(p => p.mint === mig.mint)
    || state.open.some(p => p.mint === mig.mint) || state.seenMints[mig.mint];
  if (already) {
    state.counters.duplicates += 1;
    log(`migrasi duplikat diabaikan (denominator tidak dobel): ${mig.symbol} ${mig.mint}`);
    saveState();
    return;
  }
  state.counters.migrations += 1;
  state.counters.byTrigger[mig.trigger] = (state.counters.byTrigger[mig.trigger] || 0) + 1;
  state.feed.lastMigrationAt = mig.migratedAt;
  state.migrations.push(mig);
  if (state.migrations.length > cfg.ops.maxStoredMigrations) state.migrations = state.migrations.slice(-cfg.ops.maxStoredMigrations);
  const pending = { ...mig, dueAt: mig.migratedAt + cfg.trigger.entryDelayMin * 60_000, prefetch: null };
  state.pending.push(pending);
  log(`migrasi tercatat #${state.counters.migrations}: ${mig.symbol} ${mig.mint} · prefetch statis, evaluasi menit ke-${cfg.trigger.entryDelayMin}`);
  saveState();
  queuePrefetch(pending);
}

// Prefetch saat migrasi tercatat, selagi menunggu menit ke-5:
// GMGN info (field statis), mint security RPC, buyer curve (sebelum
// tertimbun transaksi pasca-migrasi). Gagal statis terukur = tolak
// lebih awal dengan ambang yang sama; definisi tidak berubah.
const prefetchQueue = [];
let prefetchActive = 0;
function queuePrefetch(pending) {
  prefetchQueue.push(pending);
  pumpPrefetch();
}
function pumpPrefetch() {
  while (prefetchActive < (cfg.ops.prefetchConcurrency || 2) && prefetchQueue.length) {
    const pending = prefetchQueue.shift();
    prefetchActive += 1;
    prefetchMigration(pending)
      .catch(e => logErr(`prefetch ${pending.mint} error: ${e.message}`))
      .finally(() => { prefetchActive -= 1; pumpPrefetch(); });
  }
}
async function prefetchMigration(pending) {
  if (!state.pending.includes(pending)) return;
  const [infoR, mintR, curveR] = await Promise.allSettled([
    fetchGmgnInfo(pending.mint, pending.migratedAt, { cfg }),
    fetchMintSecurity(pending.mint, { cfg }),
    fetchCurveBuyers(pending.mint, pending.migratedAt, { cfg }),
  ]);
  state.feed.gmgnRequests = gmgnStats.requests;
  const errors = [];
  if (infoR.status === 'rejected') errors.push(`gmgn_info:${infoR.reason.message}`);
  if (mintR.status === 'rejected') errors.push(`rpc_mint:${mintR.reason.message}`);
  if (curveR.status === 'rejected') errors.push(`rpc_curve:${curveR.reason.message}`);
  pending.prefetch = {
    at: Date.now(), errors,
    info: infoR.status === 'fulfilled' ? infoR.value : null,
    mintSec: mintR.status === 'fulfilled' ? mintR.value : null,
    curveBuyers: curveR.status === 'fulfilled' ? curveR.value : null,
  };
  const info = pending.prefetch.info;
  if (info) {
    const c = { ...info, mayhem: pending.mayhem ?? info.mayhem };
    const reasons = evaluateStaticFilter(c, cfg);
    if (reasons.length && state.pending.includes(pending)) {
      state.pending = state.pending.filter(p => p !== pending);
      state.counters.evaluated += 1;
      state.counters.earlyRejected += 1;
      finishSignal(pending, false, reasons,
        { ...c, mint: pending.mint, symbol: info.symbol || pending.symbol,
          trigger: pending.trigger, curveBuyers: pending.prefetch.curveBuyers, errors },
        { early: true });
      return;
    }
  }
  saveState();
}

async function buildCandidate(mig) {
  const pre = mig.prefetch || {};
  const c = { mint: mig.mint, symbol: mig.symbol, trigger: mig.trigger, migratedAt: mig.migratedAt,
    mayhem: mig.mayhem, marketCapUsd: null, liquiditySol: null, liquidityUsd: null,
    volume5mUsd: null, pc1mPct: null, pc5mPct: null, migrationAgeMin: null,
    devPct: null, bundlerPct: null, sniperPct: null, top10Pct: null,
    largestWalletPct: null, curveBuyers: pre.curveBuyers ?? null,
    holderCountGmgn: null, globalFeeSol: null,
    security: {}, errors: [...(pre.errors || [])] };
  // Mint security prefetch dipakai ulang hanya bila authority sudah
  // renounced (tidak bisa dibatalkan); selain itu cek ulang menit ke-5.
  const reuseMint = pre.mintSec && pre.mintSec.mintAuthorityRpc === null
    && pre.mintSec.freezeAuthorityRpc === null;
  const [gmgnR, dexR, mintR] = await Promise.allSettled([
    fetchGmgn(mig.mint, mig.migratedAt, { cfg }),
    fetchDex(mig.mint, { cfg }),
    reuseMint ? Promise.resolve(pre.mintSec) : fetchMintSecurity(mig.mint, { cfg }),
  ]);
  state.feed.gmgnRequests = gmgnStats.requests;
  let baseVault = null, supplyRaw = null;
  if (gmgnR.status === 'fulfilled') {
    const { info, security, errors } = gmgnR.value;
    c.errors.push(...(errors || []));
    if (info) {
      Object.assign(c, info, { mint: mig.mint, trigger: mig.trigger, migratedAt: mig.migratedAt,
        mayhem: mig.mayhem ?? info.mayhem, curveBuyers: c.curveBuyers });
      baseVault = info.baseVault;
    }
    if (security) c.security = { ...c.security, ...security };
    if (c.top10Pct == null && security?.top10PctSecurity != null) c.top10Pct = security.top10PctSecurity;
  } else c.errors.push(`gmgn:${gmgnR.reason.message}`);
  // Field statis dari prefetch menimpa bacaan menit ke-5 supaya
  // keputusan awal dan akhir konsisten pada nilai yang sama.
  if (pre.info) {
    c.liquiditySol = pre.info.liquiditySol ?? c.liquiditySol;
    c.migrationAgeMin = pre.info.migrationAgeMin ?? c.migrationAgeMin;
    c.mayhem = mig.mayhem ?? pre.info.mayhem ?? c.mayhem;
    baseVault = baseVault || pre.info.baseVault;
  }
  if (dexR.status === 'fulfilled' && dexR.value) {
    const dex = dexR.value;
    c.symbol = c.symbol || dex.symbol;
    c.marketCapUsd ??= dex.marketCapUsd;
    c.liquidityUsd ??= dex.liquidityUsd;
    // liquiditySol TIDAK diisi dari Dex: itu liquidity sekarang,
    // bukan liquidity pembuka yang didefinisikan gerbang.
    c.volume5mUsd ??= dex.volume5mUsd;
    c.pc5mPct ??= dex.pc5mPct;
  } else if (dexR.status === 'rejected') c.errors.push(`dexscreener:${dexR.reason.message}`);
  if (mintR.status === 'fulfilled' && mintR.value) {
    c.security = { ...c.security, ...mintR.value };
    supplyRaw = mintR.value.supplyRaw;
  } else if (mintR.status === 'rejected') c.errors.push(`rpc_mint:${mintR.reason.message}`);
  c.volume5mToMc = c.volume5mUsd != null && c.marketCapUsd > 0 ? c.volume5mUsd / c.marketCapUsd : null;
  c._baseVault = baseVault; c._supplyRaw = supplyRaw;
  return c;
}

async function evaluateMigration(mig, now = Date.now()) {
  state.counters.evaluated += 1;
  const lateSec = (now - mig.dueAt) / 1000;
  if (lateSec > cfg.trigger.maxEntryLateSec) {
    return finishSignal(mig, false, ['evaluasi_terlambat'], null, { now });
  }
  const c = await buildCandidate(mig);
  // RPC mahal (largest wallet) hanya bila gerbang lain sudah lolos.
  // Buyer curve sudah di-prefetch. Alasan tidak-terukur untuk field
  // yang memang tidak dicek TIDAK dihitung sebagai tolak.
  let reasons = evaluateFilter(c, cfg);
  const cheapReasons = reasons.filter(r => r !== 'wallet_terbesar_tidak_terukur');
  if (!cheapReasons.length && c.largestWalletPct == null) {
    try { c.largestWalletPct = await fetchLargestWalletPct(mig.mint, c._supplyRaw, [c._baseVault], { cfg }); }
    catch (e) { c.errors.push(`rpc_largest:${e.message}`); }
    reasons = evaluateFilter(c, cfg);
  } else if (cheapReasons.length) {
    reasons = cheapReasons;
  }
  if (reasons.length) return finishSignal(mig, false, reasons, c, { now });
  state.counters.filterPassed += 1;
  const secReasons = evaluateSecurity(c, cfg);
  if (secReasons.length) return finishSignal(mig, false, secReasons, c, { now });
  state.counters.securityPassed += 1;
  rollDay(state, now);
  const trade = evaluateTrade(state, cfg, now);
  c.estimatedRoundtripCostSol = trade.estimatedRoundtripCostSol;
  if (trade.reasons.length) return finishSignal(mig, false, trade.reasons, c, { now });
  const res = await entryWithSellProbe({ mint: mig.mint, decimals: c.security.decimals ?? null, cfg, now });
  if (!res.ok) {
    state.feed.jupiterFailed += 1;
    state.feed.jupiterLastError = res.probe?.error || res.entry?.error || res.stage;
    const reason = res.stage === 'sell_probe' ? 'probe_jual_gagal'
      : res.stage === 'roundtrip_loss' ? 'roundtrip_loss_>_batas' : 'quote_entry_gagal';
    return finishSignal(mig, false, [reason], c, { now });
  }
  state.feed.jupiterOk += 1;
  const pos = openPosition(state, { candidate: stripCandidate(c), entryQuote: res.entry,
    roundtripLossPct: res.roundtripLossPct, now }, cfg);
  if (!pos) return finishSignal(mig, false, ['posisi_tidak_bisa_dibuka'], c, { now });
  return finishSignal(mig, true, [], c, { now });
}

let evaluating = false;
async function evaluationTick() {
  if (evaluating) return;
  evaluating = true;
  try {
    const now = Date.now();
    const due = state.pending.filter(p => p.dueAt <= now)
      .slice(0, cfg.ops.evalConcurrency || cfg.ops.maxEvaluationsPerTick || 3);
    for (const mig of due) state.pending = state.pending.filter(p => p !== mig);
    await Promise.all(due.map(mig => evaluateMigration(mig).catch(e => {
      state.feed.lastError = e.message;
      logErr(`evaluasi ${mig.mint} error: ${e.message}`);
    })));
  } catch (e) { state.feed.lastError = e.message; logErr(`evaluasi error: ${e.message}`); }
  finally { evaluating = false; saveState(); }
}

let pollingPositions = false;
async function positionTick() {
  if (pollingPositions || !state.open.length) return;
  pollingPositions = true;
  try {
    const positions = [...state.open];
    // Quote semua posisi paralel, terapkan exit berurutan.
    const quotes = await Promise.all(positions.map(pos =>
      jupiterQuote({ mint: pos.mint, side: 'exit', tokenAmountRaw: pos.remainingRaw,
        decimals: pos.entryQuote.decimals ?? null, cfg })));
    for (let i = 0; i < positions.length; i++) {
      const pos = positions[i], q = quotes[i];
      if (!state.open.includes(pos)) continue;
      if (!q.ok) {
        state.feed.jupiterFailed += 1; state.feed.jupiterLastError = q.error || q.skipped;
        pos.exitPending = { reason: 'quote_exit_gagal', error: q.error || q.skipped, at: Date.now() };
        continue;
      }
      state.feed.jupiterOk += 1;
      const remainingFraction = Number(BigInt(pos.remainingRaw)) / Number(BigInt(pos.entryQuote.tokenAmountRaw));
      const multiple = q.proceedsSol / (pos.sizeSol * remainingFraction);
      const decision = exitDecision(pos, multiple, Date.now(), cfg);
      if (!decision) { pos.exitPending = null; continue; }
      if (decision.full) {
        const rec = finalizePosition(state, pos, q.proceedsSol, decision.reason, Date.now(), cfg, q);
        if (rec) log(`tutup ${rec.symbol} ${decision.reason} net ${rec.netPct.toFixed(2)}% PnL ${rec.pnlSol.toFixed(4)} SOL`);
      } else {
        const sellRaw = rawFractionOf(pos.entryQuote.tokenAmountRaw, decision.fractionOfOriginal);
        const capped = BigInt(sellRaw) > BigInt(pos.remainingRaw) ? pos.remainingRaw : sellRaw;
        const sq = await jupiterQuote({ mint: pos.mint, side: 'exit', tokenAmountRaw: capped,
          decimals: pos.entryQuote.decimals ?? null, cfg });
        if (!sq.ok) {
          pos.exitPending = { reason: decision.reason, error: sq.error || sq.skipped, at: Date.now() };
          continue;
        }
        applyPartialSell(pos, capped, sq.proceedsSol, decision);
        log(`jual parsial ${pos.symbol} ${decision.reason} proceeds ${sq.proceedsSol.toFixed(4)} SOL`);
      }
    }
  } catch (e) { state.feed.lastError = e.message; logErr(`poll posisi error: ${e.message}`); }
  finally { pollingPositions = false; saveState(); }
}

let activeWs = null;
function connectPumpPortal() {
  const key = process.env.PUMPPORTAL_API_KEY?.trim();
  const url = key ? `${cfg.trigger.pumpportalWsUrl}?api-key=${encodeURIComponent(key)}` : cfg.trigger.pumpportalWsUrl;
  let backoffSec = cfg.trigger.reconnectMinSec;
  let reconnectTimer = null;
  const schedule = (e) => {
    if (reconnectTimer) return;
    state.feed.wsConnected = false;
    if (e) state.feed.lastError = e.message;
    log(`PumpPortal WS putus, reconnect dalam ${backoffSec}dtk`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, backoffSec * 1000);
    backoffSec = Math.min(cfg.trigger.reconnectMaxSec, backoffSec * 2);
    saveState();
  };
  const connect = () => {
    let ws;
    log(`PumpPortal WS menyambung ke ${cfg.trigger.pumpportalWsUrl}${key ? ' (dengan api-key dari env)' : ' (tanpa api-key)'}…`);
    try { ws = new WebSocket(url); } catch (e) { logErr(`PumpPortal WS gagal dibuat: ${e.message}`); schedule(e); return; }
    activeWs = ws;
    ws.addEventListener('open', () => {
      state.feed.wsConnected = true; backoffSec = cfg.trigger.reconnectMinSec;
      state.feed.lastWsMessageAt = Date.now();
      ws.send(JSON.stringify({ method: 'subscribeMigration' }));
      log('PumpPortal WS terhubung, subscribeMigration terkirim');
      saveState();
    });
    ws.addEventListener('message', (ev) => {
      state.feed.wsMessages += 1;
      state.feed.lastWsMessageAt = Date.now();
      const mig = parseMigrationMessage(ev.data);
      if (mig) recordMigration(mig);
      else if (state.feed.wsMessages === 1 || state.feed.wsMessages % 100 === 0) {
        log(`PumpPortal WS pesan non-migrasi (total pesan ${state.feed.wsMessages}): ${String(ev.data).slice(0, 200)}`);
      }
    });
    ws.addEventListener('error', (ev) => {
      const detail = ev?.message || ev?.error?.message || 'pumpportal_ws_error';
      state.feed.lastError = `pumpportal_ws_error: ${detail}`;
      logErr(`PumpPortal WS error: ${detail}`);
      saveState();
    });
    ws.addEventListener('close', (ev) => {
      if (activeWs === ws) activeWs = null;
      state.feed.wsConnected = false;
      logErr(`PumpPortal WS tertutup code=${ev?.code ?? '?'} reason=${ev?.reason || '-'}`);
      schedule();
    });
  };
  connect();
}
// Watchdog: WS yang putus diam-diam tidak memicu close. Tidak ada
// pesan melewati batas config = tutup paksa, reconnect jalan.
function wsWatchdog() {
  const limitMs = (cfg.ops.wsWatchdogSec || 900) * 1000;
  if (state.feed.wsConnected && state.feed.lastWsMessageAt
    && Date.now() - state.feed.lastWsMessageAt > limitMs && activeWs) {
    logErr(`PumpPortal WS tidak ada pesan ${Math.round((Date.now() - state.feed.lastWsMessageAt) / 1000)}dtk, tutup paksa untuk reconnect`);
    try { activeWs.close(); } catch {}
  }
}

function demo() {
  const s = freshState(cfg);
  const candidate = { mint: DEMO_MINT, symbol: 'DEMO', trigger: 'pumpportal_migration',
    mayhem: false, liquiditySol: 67, migrationAgeMin: 90, bundlerPct: 3, devPct: 2, top10Pct: 30,
    largestWalletPct: 8, curveBuyers: 40, pc5mPct: 10, pc1mPct: 2, marketCapUsd: 60000,
    volume5mUsd: 5000, volume5mToMc: 0.08, sniperPct: 5, globalFeeSol: 12, holderCountGmgn: 200,
    security: { gmgnMeasured: true, honeypot: false, canNotSell: false, canSellRaw: false, blacklist: false,
      buyTaxPct: 0, sellTaxPct: 0, renouncedMintGmgn: true, renouncedFreezeGmgn: true,
      mintAuthorityRpc: null, freezeAuthorityRpc: null,
      tokenProgram: cfg.security.allowedTokenPrograms[0], extensions: [] } };
  const fr = evaluateFilter(candidate, cfg), sr = evaluateSecurity(candidate, cfg);
  const pos = openPosition(s, { candidate, entryQuote: { tokenAmount: 1000, tokenAmountRaw: '1000000000',
    impliedSolPerToken: 0.00003, router: 'demo', priceImpactPct: 0.5 }, roundtripLossPct: 2 }, cfg);
  const d1 = exitDecision(pos, 1.12, Date.now(), cfg);
  applyPartialSell(pos, rawFractionOf(pos.entryQuote.tokenAmountRaw, d1.fractionOfOriginal), 0.011, d1);
  const rec = finalizePosition(s, pos, 0.02, 'demo_close', Date.now(), cfg, { priceImpactPct: 0.7 });
  console.log('=== DEMO SAJA — state demo terpisah di memori, TIDAK dicatat ke state bot ===');
  console.log(JSON.stringify({ demo: 'PASS', filterReasons: fr, securityReasons: sr,
    tpStep: d1.reason, netPct: Number(rec.netPct.toFixed(2)), exitPlan: exitPlanText(cfg) }, null, 2));
  console.log(summaryText(s, cfg).split('\n').map(l => `[DEMO] ${l}`).join('\n'));
  console.log('=== DEMO SELESAI — angka di atas bukan sampel bot ===');
}
function smoke() {
  console.log(JSON.stringify({ smoke: 'PASS', mode: 'PAPER dipaksa',
    gmgnKey: gmgnEnabled() ? 'ada di env' : 'tidak ada (semua skip tidak terukur, denominator tetap dicatat)',
    jupiterKey: jupiterEnabled() ? 'ada di env' : 'tidak ada (tidak ada posisi dibuka)',
    miniappPort: cfg.ops.miniappPort, exitPlan: exitPlanText(cfg),
    trade: cfg.trade, filter: cfg.filter }, null, 2));
}

// Deteksi main yang tahan pm2: di bawah pm2 fork, process.argv[1] menunjuk
// wrapper pm2 (ProcessContainerFork.js), bukan file ini — deteksi lama
// (argv[1] === file ini) membuat blok main tidak pernah jalan di VPS:
// proses online di pm2 tapi tanpa log, tanpa Mini App, tanpa WS.
// pm2 menyetel env pm_id di proses anak; itu penanda main yang sah.
// Import dari test (argv[1] = test/run.js, tanpa pm_id) tidak menjalankan main.
export function isMainModule(argv = process.argv, env = process.env, moduleUrl = import.meta.url) {
  const entry = argv[1] || '';
  if (entry && moduleUrl === new URL(`file://${entry}`).href) return true;
  if (env.pm_id !== undefined && env.pm_id !== '') return true;
  return false;
}
const isMain = isMainModule();
const arg = isMain ? process.argv[2] : '--imported';
if (arg === '--demo') demo();
else if (arg === '--smoke') smoke();
else if (isMain) {
  process.on('unhandledRejection', (e) => logErr(`unhandledRejection: ${e?.stack || e}`));
  process.on('uncaughtException', (e) => {
    logErr(`uncaughtException, proses keluar supaya pm2 restart terlihat: ${e?.stack || e}`);
    process.exit(1);
  });
  state = loadState();
  log(`startup pid=${process.pid} argv1=${process.argv[1] || '-'} pm_id=${process.env.pm_id ?? '-'} node=${process.version}`);
  log(`PAPER dipaksa, tanpa jalur live. Trigger migrasi pump.fun, prefetch statis + evaluasi menit ke-${cfg.trigger.entryDelayMin}, size ${cfg.trade.sizeSolPerTrade} SOL maks ${cfg.trade.maxOpenPositions} posisi, exit: ${exitPlanText(cfg)}`);
  log(`GMGN key ${gmgnEnabled() ? 'ada' : 'TIDAK ADA'} · Jupiter key ${jupiterEnabled() ? 'ada' : 'TIDAK ADA'} (key hanya dari .env VPS)`);
  log(`state ${statePath}: migrasi ${state.counters.migrations} · dievaluasi ${state.counters.evaluated} · dibuka ${state.counters.opened} · tertutup ${state.closed.length} · posisi terbuka ${state.open.length} · antre evaluasi ${state.pending.length}`);
  startMiniApp(() => state, () => { state = resetState(cfg); saveState(); log('data direset dari Mini App'); }, cfg, log);
  connectPumpPortal();
  // Pending dari state lama yang belum di-prefetch: antrekan sekarang.
  for (const p of state.pending) if (!p.prefetch) queuePrefetch(p);
  setInterval(evaluationTick, cfg.ops.evaluationTickSec * 1000);
  setInterval(positionTick, cfg.exit.positionPollSec * 1000);
  setInterval(wsWatchdog, 30_000);
  const heartbeatSec = cfg.ops.heartbeatSec > 0 ? cfg.ops.heartbeatSec : 60;
  setInterval(() => {
    const wsAge = state.feed.lastWsMessageAt ? `${Math.round((Date.now() - state.feed.lastWsMessageAt) / 1000)}dtk lalu` : 'belum ada';
    log(`heartbeat: WS ${state.feed.wsConnected ? 'terhubung' : 'PUTUS'} · pesan WS ${state.feed.wsMessages} (${wsAge}) · migrasi ${state.counters.migrations} · dievaluasi ${state.counters.evaluated} (awal ${state.counters.earlyRejected}) · antre ${state.pending.length} · posisi terbuka ${state.open.length} · GMGN req ${state.feed.gmgnRequests} · Jupiter ${state.feed.jupiterOk} sah/${state.feed.jupiterFailed} gagal${state.feed.lastError ? ` · error terakhir: ${state.feed.lastError}` : ''}`);
  }, heartbeatSec * 1000);
  log(`startup selesai: Mini App port ${cfg.ops.miniappPort}, heartbeat tiap ${heartbeatSec}dtk`);
}
