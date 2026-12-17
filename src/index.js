// Bot paper migrasi pump.fun dari nol, terpisah dari ov.
// Trigger: PumpPortal subscribeMigration (gratis). Semua migrasi dicatat
// denominator, dinilai di menit ke-5: filter + security wajib + trade
// config, entry hanya lewat quote Jupiter + probe bisa-dijual.
// PAPER DIPAKSA: tidak ada wallet/signing/swap/live di kode ini.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG, ROOT_DIR } from './config.js';
import { evaluateFilter, evaluateSecurity, evaluateTrade, shadowLabels } from './gates.js';
import { fetchGmgn, fetchDex, fetchMintSecurity, fetchLargestWalletPct, fetchCurveBuyers, gmgnEnabled, gmgnStats } from './data.js';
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
  return {
    mint, symbol: msg.symbol || mint.slice(0, 4) + '…' + mint.slice(-4),
    name: msg.name || null, pool: msg.pool || null, signature: msg.signature || null,
    trigger: 'pumpportal_migration', migratedAt: now,
    mayhem: /mayhem/i.test(JSON.stringify(msg)) ? true : null,
  };
}

function recordMigration(mig) {
  rollDay(state);
  state.counters.migrations += 1;
  state.counters.byTrigger[mig.trigger] = (state.counters.byTrigger[mig.trigger] || 0) + 1;
  state.feed.lastMigrationAt = mig.migratedAt;
  state.migrations.push(mig);
  if (state.migrations.length > cfg.ops.maxStoredMigrations) state.migrations = state.migrations.slice(-cfg.ops.maxStoredMigrations);
  const already = state.pending.some(p => p.mint === mig.mint)
    || state.open.some(p => p.mint === mig.mint) || state.seenMints[mig.mint];
  if (!already) {
    state.pending.push({ ...mig, dueAt: mig.migratedAt + cfg.trigger.entryDelayMin * 60_000 });
  }
  log(`migrasi tercatat #${state.counters.migrations}: ${mig.symbol} ${mig.mint}${already ? ' (duplikat/sudah dilihat, tidak antre lagi)' : ` · evaluasi menit ke-${cfg.trigger.entryDelayMin}`}`);
  saveState();
}

async function buildCandidate(mig) {
  const c = { mint: mig.mint, symbol: mig.symbol, trigger: mig.trigger, migratedAt: mig.migratedAt,
    mayhem: mig.mayhem, marketCapUsd: null, liquiditySol: null, liquidityUsd: null,
    volume5mUsd: null, pc1mPct: null, pc5mPct: null, migrationAgeMin: null,
    devPct: null, bundlerPct: null, sniperPct: null, top10Pct: null,
    largestWalletPct: null, curveBuyers: null, holderCountGmgn: null, globalFeeSol: null,
    security: {}, errors: [] };
  let baseVault = null, supplyRaw = null;
  try {
    const { info, security } = await fetchGmgn(mig.mint, mig.migratedAt, { cfg });
    state.feed.gmgnRequests = gmgnStats.requests;
    if (info) { Object.assign(c, info, { mint: mig.mint, trigger: mig.trigger, migratedAt: mig.migratedAt,
      mayhem: mig.mayhem ?? info.mayhem }); baseVault = info.baseVault; }
    if (security) c.security = { ...c.security, ...security };
    if (c.top10Pct == null && security?.top10PctSecurity != null) c.top10Pct = security.top10PctSecurity;
  } catch (e) { c.errors.push(`gmgn:${e.message}`); }
  try {
    const dex = await fetchDex(mig.mint, { cfg });
    if (dex) {
      c.symbol = c.symbol || dex.symbol;
      c.marketCapUsd ??= dex.marketCapUsd;
      c.liquidityUsd ??= dex.liquidityUsd;
      c.liquiditySol ??= dex.liquiditySolNow;
      c.volume5mUsd ??= dex.volume5mUsd;
      c.pc5mPct ??= dex.pc5mPct;
    }
  } catch (e) { c.errors.push(`dexscreener:${e.message}`); }
  try {
    const mintSec = await fetchMintSecurity(mig.mint, { cfg });
    if (mintSec) { c.security = { ...c.security, ...mintSec }; supplyRaw = mintSec.supplyRaw; }
  } catch (e) { c.errors.push(`rpc_mint:${e.message}`); }
  c.volume5mToMc = c.volume5mUsd != null && c.marketCapUsd > 0 ? c.volume5mUsd / c.marketCapUsd : null;
  c._baseVault = baseVault; c._supplyRaw = supplyRaw;
  return c;
}

async function evaluateMigration(mig, now = Date.now()) {
  state.counters.evaluated += 1;
  const finish = (opened, reasons, candidate) => {
    const signal = { at: now, mint: mig.mint, symbol: candidate?.symbol || mig.symbol,
      trigger: mig.trigger, opened, reasons, candidate: candidate ? stripCandidate(candidate) : null,
      shadow: candidate ? shadowLabels(candidate, cfg) : null };
    state.signals.push(signal);
    if (state.signals.length > cfg.ops.maxStoredSignals) state.signals = state.signals.slice(-cfg.ops.maxStoredSignals);
    if (!opened) countReject(state, reasons);
    log(`${signal.symbol} ${mig.mint} ${opened ? 'DIBUKA paper' : 'skip: ' + reasons.join(', ')}`);
    saveState();
    return signal;
  };
  const lateSec = (now - mig.dueAt) / 1000;
  if (lateSec > cfg.trigger.maxEntryLateSec) return finish(false, ['evaluasi_terlambat'], null);
  const c = await buildCandidate(mig);
  // RPC mahal (largest + buyer curve) hanya bila gerbang lain sudah lolos.
  let reasons = evaluateFilter(c, cfg);
  const cheapReasons = reasons.filter(r => !['wallet_terbesar_tidak_terukur', 'buyer_curve_tidak_terukur'].includes(r));
  if (!cheapReasons.length) {
    try { c.largestWalletPct = await fetchLargestWalletPct(mig.mint, c._supplyRaw, [c._baseVault], { cfg }); }
    catch (e) { c.errors.push(`rpc_largest:${e.message}`); }
    try { c.curveBuyers = await fetchCurveBuyers(mig.mint, mig.migratedAt, { cfg }); }
    catch (e) { c.errors.push(`rpc_curve:${e.message}`); }
    reasons = evaluateFilter(c, cfg);
  }
  if (reasons.length) return finish(false, reasons, c);
  state.counters.filterPassed += 1;
  const secReasons = evaluateSecurity(c, cfg);
  if (secReasons.length) return finish(false, secReasons, c);
  state.counters.securityPassed += 1;
  rollDay(state, now);
  const trade = evaluateTrade(state, cfg, now);
  c.estimatedRoundtripCostSol = trade.estimatedRoundtripCostSol;
  if (trade.reasons.length) return finish(false, trade.reasons, c);
  const res = await entryWithSellProbe({ mint: mig.mint, cfg, now });
  if (!res.ok) {
    state.feed.jupiterFailed += 1;
    state.feed.jupiterLastError = res.probe?.error || res.entry?.error || res.stage;
    const reason = res.stage === 'sell_probe' ? 'probe_jual_gagal'
      : res.stage === 'roundtrip_loss' ? 'roundtrip_loss_>_batas' : 'quote_entry_gagal';
    return finish(false, [reason], c);
  }
  state.feed.jupiterOk += 1;
  const pos = openPosition(state, { candidate: stripCandidate(c), entryQuote: res.entry,
    roundtripLossPct: res.roundtripLossPct, now }, cfg);
  if (!pos) return finish(false, ['posisi_tidak_bisa_dibuka'], c);
  return finish(true, [], c);
}
function stripCandidate(c) {
  const { _baseVault, _supplyRaw, ...rest } = c;
  return rest;
}

let evaluating = false;
async function evaluationTick() {
  if (evaluating) return;
  evaluating = true;
  try {
    const now = Date.now();
    const due = state.pending.filter(p => p.dueAt <= now).slice(0, cfg.ops.maxEvaluationsPerTick);
    for (const mig of due) {
      state.pending = state.pending.filter(p => p !== mig);
      await evaluateMigration(mig);
    }
  } catch (e) { state.feed.lastError = e.message; logErr(`evaluasi error: ${e.message}`); }
  finally { evaluating = false; saveState(); }
}

let pollingPositions = false;
async function positionTick() {
  if (pollingPositions || !state.open.length) return;
  pollingPositions = true;
  try {
    for (const pos of [...state.open]) {
      const q = await jupiterQuote({ mint: pos.mint, side: 'exit', tokenAmountRaw: pos.remainingRaw, cfg });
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
        log(`tutup ${rec.symbol} ${decision.reason} net ${rec.netPct.toFixed(2)}% PnL ${rec.pnlSol.toFixed(4)} SOL`);
      } else {
        const sellRaw = rawFractionOf(pos.entryQuote.tokenAmountRaw, decision.fractionOfOriginal);
        const capped = BigInt(sellRaw) > BigInt(pos.remainingRaw) ? pos.remainingRaw : sellRaw;
        const sq = await jupiterQuote({ mint: pos.mint, side: 'exit', tokenAmountRaw: capped, cfg });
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

function connectPumpPortal() {
  const key = process.env.PUMPPORTAL_API_KEY?.trim();
  const url = key ? `${cfg.trigger.pumpportalWsUrl}?api-key=${encodeURIComponent(key)}` : cfg.trigger.pumpportalWsUrl;
  let backoffSec = cfg.trigger.reconnectMinSec;
  const connect = () => {
    let ws;
    log(`PumpPortal WS menyambung ke ${cfg.trigger.pumpportalWsUrl}${key ? ' (dengan api-key dari env)' : ' (tanpa api-key)'}…`);
    try { ws = new WebSocket(url); } catch (e) { logErr(`PumpPortal WS gagal dibuat: ${e.message}`); schedule(e); return; }
    ws.addEventListener('open', () => {
      state.feed.wsConnected = true; backoffSec = cfg.trigger.reconnectMinSec;
      ws.send(JSON.stringify({ method: 'subscribeMigration' }));
      log('PumpPortal WS terhubung, subscribeMigration terkirim');
      saveState();
    });
    ws.addEventListener('message', (ev) => {
      state.feed.wsMessages += 1;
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
      state.feed.wsConnected = false;
      logErr(`PumpPortal WS tertutup code=${ev?.code ?? '?'} reason=${ev?.reason || '-'}`);
      schedule();
    });
  };
  const schedule = (e) => {
    state.feed.wsConnected = false;
    if (e) state.feed.lastError = e.message;
    log(`PumpPortal WS putus, reconnect dalam ${backoffSec}dtk`);
    setTimeout(connect, backoffSec * 1000);
    backoffSec = Math.min(cfg.trigger.reconnectMaxSec, backoffSec * 2);
    saveState();
  };
  connect();
}

function demo() {
  const s = freshState(cfg);
  const candidate = { mint: DEMO_MINT, symbol: 'DEMO', trigger: 'pumpportal_migration',
    mayhem: null, liquiditySol: 67, migrationAgeMin: 90, bundlerPct: 3, devPct: 2, top10Pct: 30,
    largestWalletPct: 8, curveBuyers: 40, pc5mPct: 10, pc1mPct: 2, marketCapUsd: 60000,
    volume5mUsd: 5000, volume5mToMc: 0.08, sniperPct: 5, globalFeeSol: 12, holderCountGmgn: 200,
    security: { gmgnMeasured: true, honeypot: false, canSell: true, blacklist: false,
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
  log(`PAPER dipaksa, tanpa jalur live. Trigger migrasi pump.fun, entry menit ke-${cfg.trigger.entryDelayMin}, size ${cfg.trade.sizeSolPerTrade} SOL maks ${cfg.trade.maxOpenPositions} posisi, exit: ${exitPlanText(cfg)}`);
  log(`GMGN key ${gmgnEnabled() ? 'ada' : 'TIDAK ADA'} · Jupiter key ${jupiterEnabled() ? 'ada' : 'TIDAK ADA'} (key hanya dari .env VPS)`);
  log(`state ${statePath}: migrasi ${state.counters.migrations} · dievaluasi ${state.counters.evaluated} · dibuka ${state.counters.opened} · tertutup ${state.closed.length} · posisi terbuka ${state.open.length} · antre evaluasi ${state.pending.length}`);
  startMiniApp(() => state, () => { state = resetState(cfg); saveState(); log('data direset dari Mini App'); }, cfg, log);
  connectPumpPortal();
  setInterval(evaluationTick, cfg.ops.evaluationTickSec * 1000);
  setInterval(positionTick, cfg.exit.positionPollSec * 1000);
  const heartbeatSec = cfg.ops.heartbeatSec > 0 ? cfg.ops.heartbeatSec : 60;
  setInterval(() => {
    log(`heartbeat: WS ${state.feed.wsConnected ? 'terhubung' : 'PUTUS'} · pesan WS ${state.feed.wsMessages} · migrasi ${state.counters.migrations} · antre ${state.pending.length} · posisi terbuka ${state.open.length} · GMGN req ${state.feed.gmgnRequests} · Jupiter ${state.feed.jupiterOk} sah/${state.feed.jupiterFailed} gagal${state.feed.lastError ? ` · error terakhir: ${state.feed.lastError}` : ''}`);
  }, heartbeatSec * 1000);
  log(`startup selesai: Mini App port ${cfg.ops.miniappPort}, heartbeat tiap ${heartbeatSec}dtk`);
}
