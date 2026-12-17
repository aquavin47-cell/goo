import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { CONFIG } from '../src/config.js';
import { evaluateFilter, evaluateStaticFilter, evaluateSecurity, evaluateTrade, estimatedRoundtripCostSol } from '../src/gates.js';
import { parseGmgnInfo, parseGmgnSecurity, parseDexPair, parseMintAccount, largestWalletPctFromAccounts, fetchCurveBuyers, rpcCall, _resetDataForTest } from '../src/data.js';
import { entryWithSellProbe, _resetJupiterForTest } from '../src/jupiter.js';
import { freshState, normalizeState, DEMO_MINT, openPosition, exitDecision, applyPartialSell, rawFractionOf, finalizePosition, stats } from '../src/paper.js';
import { summaryText, MINIAPP_PAGE } from '../src/miniapp.js';
import { parseMigrationMessage, isMainModule } from '../src/index.js';

let n = 0;
const ok = (name, fn) => { fn(); n += 1; console.log(`PASS ${name}`); };
const cfg = CONFIG;
const good = () => ({ mint: 'X'.repeat(40), symbol: 'GOOD', trigger: 'pumpportal_migration', mayhem: null,
  liquiditySol: 67, migrationAgeMin: 90, bundlerPct: 3, devPct: 2, top10Pct: 30,
  largestWalletPct: 8, curveBuyers: 40, pc5mPct: 10, pc1mPct: 2, marketCapUsd: 60000,
  volume5mUsd: 5000, volume5mToMc: 0.08, sniperPct: 5, globalFeeSol: 12, holderCountGmgn: 200,
  security: { gmgnMeasured: true, honeypot: false, canNotSell: false, canSellRaw: false, blacklist: false,
    buyTaxPct: 0, sellTaxPct: 0, renouncedMintGmgn: true, renouncedFreezeGmgn: true,
    mintAuthorityRpc: null, freezeAuthorityRpc: null,
    tokenProgram: cfg.security.allowedTokenPrograms[0], extensions: [] } });

ok('config semua angka ada', () => {
  assert.equal(cfg.filter.minLiquiditySol, 20);
  assert.equal(cfg.filter.minMigrationAgeMin, 60);
  assert.equal(cfg.filter.maxBundlerPct, 7.05);
  assert.equal(cfg.filter.maxDevPct, 10);
  assert.equal(cfg.filter.maxTop10Pct, 50);
  assert.equal(cfg.filter.maxLargestWalletPct, 25);
  assert.equal(cfg.filter.minCurveBuyers, 20);
  assert.equal(cfg.trade.maxOpenPositions, 2);
  assert.equal(cfg.trade.sizeSolPerTrade, 0.03);
  assert.equal(cfg.trade.maxSlippageBps, 100);
  assert.ok(cfg.trade.dailyLossLimitSol > 0 && cfg.trade.dailyProfitLimitSol > 0);
  assert.ok(cfg.trade.priorityFeeSolPerTx > 0 && cfg.trade.maxTxCostSol > 0);
  assert.deepEqual(cfg.exit.tpLadder.map(s => s.triggerPct), [10, 20, 30]);
  assert.equal(cfg.exit.stopLossPct, -20);
  assert.ok(cfg.exit.positionPollSec >= 2 && cfg.exit.positionPollSec <= 5);
  for (const k of ['marketCapUsdMin','volume5mUsdMin','sniperPctMax','pc1mPctMin','globalFeeSolMin']) assert.ok(k in cfg.shadow);
});
ok('filter lolos dan tiap gerbang menolak', () => {
  assert.deepEqual(evaluateFilter(good(), cfg), []);
  const cases = [['mayhem', true], ['liquiditySol', 10], ['migrationAgeMin', 30],
    ['bundlerPct', 7.05], ['devPct', 11], ['top10Pct', 51], ['largestWalletPct', 26],
    ['curveBuyers', 19], ['pc5mPct', 60], ['pc5mPct', -21], ['bundlerPct', null]];
  for (const [k, v] of cases) { const c = good(); c[k] = v; assert.ok(evaluateFilter(c, cfg).length, k); }
});
ok('security wajib gagal satu skip', () => {
  assert.deepEqual(evaluateSecurity(good(), cfg), []);
  const muts = [
    c => c.security.honeypot = true, c => c.security.canNotSell = true, c => c.security.mintAuthorityRpc = 'abc',
    c => c.security.renouncedFreezeGmgn = false, c => c.security.sellTaxPct = 99,
    c => c.security.tokenProgram = 'ProgramLain', c => c.security.extensions = ['transferHook'],
    c => c.security.extensions = ['ekstensiAneh'], c => c.security.gmgnMeasured = false,
  ];
  for (const m of muts) { const c = good(); m(c); assert.ok(evaluateSecurity(c, cfg).length); }
  const safe = good(); safe.security.extensions = ['tokenMetadata'];
  assert.deepEqual(evaluateSecurity(safe, cfg), []);
});
ok('trade config: batas harian dan biaya', () => {
  const s = freshState(cfg);
  assert.deepEqual(evaluateTrade(s, cfg).reasons, []);
  assert.ok(estimatedRoundtripCostSol(cfg) <= cfg.trade.maxTxCostSol);
  s.pnlTodaySol = -cfg.trade.dailyLossLimitSol;
  assert.ok(evaluateTrade(s, cfg).reasons.includes('batas_rugi_harian'));
  s.pnlTodaySol = cfg.trade.dailyProfitLimitSol;
  assert.ok(evaluateTrade(s, cfg).reasons.includes('batas_profit_harian'));
});
ok('parser GMGN info/security', () => {
  const info = parseGmgnInfo({ symbol: 'ABC', total_supply: '1000000000', liquidity: '12000',
    creation_timestamp: 1000, migrated_timestamp: 1000 + 7200, total_fee: '9.5', holder_count: 123,
    price: { price: '0.00006', price_1m: '0.00005', price_5m: '0.00004', volume_5m: '4000' },
    stat: { dev_team_hold_rate: '0.02', top_bundler_trader_percentage: '0.03',
      top70_sniper_hold_rate: '0.05', top_10_holder_rate: '0.3' },
    pool: { initial_quote_reserve: '67.4', quote_reserve: '70', base_vault_address: 'VaultX' } }, (1000 + 7200) * 1000);
  assert.equal(info.migrationAgeMin, 120);
  assert.equal(info.liquiditySol, 67.4);
  assert.equal(info.bundlerPct, 3);
  assert.ok(Math.abs(info.pc5mPct - 50) < 0.01);
  // Bentuk nyata GMGN Solana: honeypot/can_sell/blacklist selalu 0.
  const sec = parseGmgnSecurity({ honeypot: 0, can_sell: 0, can_not_sell: 0, blacklist: 0, renounced_mint: true, renounced_freeze_account: true, buy_tax: '0.01', sell_tax: '0' });
  assert.equal(sec.honeypot, false); assert.equal(sec.canNotSell, false);
  assert.equal(sec.canSellRaw, false); assert.equal(sec.buyTaxPct, 1);
});
ok('parser DexScreener dan mint RPC', () => {
  const dex = parseDexPair({ pairs: [{ baseToken: { address: 'MINT', symbol: 'D' }, quoteToken: { symbol: 'SOL' },
    marketCap: 50000, liquidity: { usd: 10000, quote: 80 }, volume: { m5: 3000 }, priceChange: { m5: 5 } }] }, 'MINT');
  assert.equal(dex.liquiditySolNow, 80);
  const mint = parseMintAccount({ value: { owner: cfg.security.allowedTokenPrograms[1],
    data: { parsed: { info: { mintAuthority: null, freezeAuthority: null, decimals: 6, supply: '1000',
      extensions: [{ extension: 'transferHook' }] } } } } });
  assert.deepEqual(mint.extensions, ['transferHook']);
  assert.equal(largestWalletPctFromAccounts(
    [{ address: 'vault', amount: '200' }, { address: 'w1', amount: '100' }], '1000', ['vault']), 10);
});
ok('parse pesan migrasi', () => {
  const m = parseMigrationMessage(JSON.stringify({ mint: 'A'.repeat(40), symbol: 'MIG', txType: 'migrate' }));
  assert.equal(m.trigger, 'pumpportal_migration');
  // is_mayhem_mode=false BUKAN mayhem (bug lama: cari kata di JSON).
  assert.equal(parseMigrationMessage({ mint: 'A'.repeat(40), txType: 'migrate', is_mayhem_mode: false }).mayhem, false);
  assert.equal(parseMigrationMessage({ mint: 'A'.repeat(40), txType: 'migrate', is_mayhem_mode: true }).mayhem, true);
  assert.equal(parseMigrationMessage(JSON.stringify({ mint: 'A'.repeat(40), txType: 'buy' })), null);
  assert.equal(parseMigrationMessage('bukan json'), null);
});
ok('tangga TP, SL, max hold', () => {
  const s = freshState(cfg);
  const pos = openPosition(s, { candidate: good(), entryQuote: { tokenAmount: 1000,
    tokenAmountRaw: '1000000000', impliedSolPerToken: 0.00003, priceImpactPct: 0.5 }, roundtripLossPct: 2 }, cfg);
  assert.equal(exitDecision(pos, 1.05, Date.now(), cfg), null);
  const d1 = exitDecision(pos, 1.11, Date.now(), cfg);
  assert.equal(d1.reason, 'tp1_+10%'); assert.equal(d1.full, false);
  applyPartialSell(pos, rawFractionOf(pos.entryQuote.tokenAmountRaw, d1.fractionOfOriginal), 0.011, d1);
  assert.equal(exitDecision(pos, 1.21, Date.now(), cfg).reason, 'tp2_+20%');
  assert.equal(exitDecision(pos, 0.79, Date.now(), cfg).reason, 'hard_stop_loss');
  const pos2 = openPosition(s, { candidate: { ...good(), mint: 'Y'.repeat(40) },
    entryQuote: { tokenAmount: 1, tokenAmountRaw: '1000', impliedSolPerToken: 1 }, roundtripLossPct: 1 }, cfg);
  assert.equal(exitDecision(pos2, 1.0, Date.now() + cfg.exit.maxHoldMin * 60_000, cfg).reason, 'max_hold');
});
ok('statistik lengkap dan per trigger', () => {
  const s = freshState(cfg);
  s.counters.byTrigger = { pumpportal_migration: 100 };
  s.signals = [{ trigger: 'pumpportal_migration', opened: true }, { trigger: 'pumpportal_migration', opened: false }];
  const mk = (mint, proceeds) => {
    const pos = openPosition(s, { candidate: { ...good(), mint },
      entryQuote: { tokenAmount: 1000, tokenAmountRaw: '1000000000', impliedSolPerToken: 0.00003, priceImpactPct: 1 },
      roundtripLossPct: 3 }, cfg);
    return finalizePosition(s, pos, proceeds, 'test', Date.now(), cfg, { priceImpactPct: 2 });
  };
  mk('A'.repeat(40), 0.04); mk('B'.repeat(40), 0.02);
  const st = stats(s);
  assert.equal(st.closed, 2); assert.equal(st.wr, 50);
  assert.ok(st.realizedProfitSol > 0); assert.ok(st.largestLoss.pnlSol < 0);
  assert.ok(st.totalCostsSol > 0);
  assert.equal(st.slippage.avgRoundtripLossPct, 3);
  assert.equal(st.byTrigger[0].migrations, 100);
  assert.equal(st.byTrigger[0].closed, 2);
  const txt = summaryText(s, cfg);
  for (const w of ['win rate', 'Realized profit', 'Kerugian terbesar', 'Slippage', 'Biaya transaksi', 'Trigger pumpportal_migration', 'BELUM SIAP LIVE']) assert.ok(txt.includes(w), w);
  assert.ok(MINIAPP_PAGE.includes('execCommand'));
});
await (async () => {
  _resetJupiterForTest();
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/price/v3')) return { ok: true, json: async () => ({ MINT: { decimals: 6 } }) };
    if (u.includes('outputMint=MINT')) return { ok: true, json: async () => ({ outAmount: '1000000000', router: 'demo', priceImpact: '0.5' }) };
    return { ok: true, json: async () => ({ outAmount: '29000000', router: 'demo', priceImpact: '0.6' }) };
  };
  const res = await entryWithSellProbe({ mint: 'MINT', cfg, env: { JUPITER_API_KEY: 'test' }, fetchImpl });
  assert.equal(res.ok, true);
  assert.ok(Math.abs(res.roundtripLossPct - (1 - 0.029 / cfg.trade.sizeSolPerTrade) * 100) < 0.01);
  const noKey = await entryWithSellProbe({ mint: 'MINT', cfg, env: {}, fetchImpl });
  assert.equal(noKey.ok, false);
  n += 1; console.log('PASS probe jual Jupiter');
})();
ok('deteksi main tahan pm2 fork (log kosong di VPS)', () => {
  const url = 'file:///home/ubuntu/migrasi-paper/src/index.js';
  // jalan langsung: node src/index.js
  assert.equal(isMainModule(['node', '/home/ubuntu/migrasi-paper/src/index.js'], {}, url), true);
  // di bawah pm2 fork: argv[1] wrapper pm2, env pm_id terisi -> main jalan
  assert.equal(isMainModule(['node', '/usr/lib/pm2/lib/ProcessContainerFork.js'], { pm_id: '21' }, url), true);
  // diimpor test: bukan main
  assert.equal(isMainModule(['node', '/home/ubuntu/migrasi-paper/test/run.js'], {}, url), false);
  assert.equal(isMainModule(['node'], {}, url), false);
});
ok('record demo dibuang dari state, PnL dikembalikan', () => {
  const s = freshState(cfg);
  s.closed.push({ mint: DEMO_MINT, symbol: 'DEMO', pnlSol: -0.0008, netPct: -2.67 });
  s.balanceSol -= 0.0008; s.realizedPnlSol -= 0.0008; s.pnlTodaySol -= 0.0008;
  s.tradesToday = 1; s.counters.opened = 1; s.seenMints[DEMO_MINT] = 1;
  const out = normalizeState(s, cfg);
  assert.equal(out.closed.length, 0);
  assert.ok(Math.abs(out.balanceSol - cfg.paper.capitalSol) < 1e-9);
  assert.equal(out.realizedPnlSol, 0);
  assert.equal(out.tradesToday, 0);
  assert.equal(out.counters.opened, 0);
  assert.equal(out.seenMints[DEMO_MINT], undefined);
});
ok('tidak ada jalur live di src', () => {
  const banned = ['sendTransaction', 'Keypair', 'signTransaction', 'trade-local', 'privateKey'];
  for (const f of readdirSync(new URL('../src/', import.meta.url))) {
    const text = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    for (const b of banned) assert.ok(!text.includes(b), `${f} mengandung ${b}`);
  }
});

ok('security GMGN Solana nyata: can_sell=0 tidak menolak semua', () => {
  const c = good();
  c.security = { ...c.security, ...parseGmgnSecurity({ honeypot: 0, can_sell: 0, can_not_sell: 0,
    blacklist: 0, renounced_mint: true, renounced_freeze_account: true, buy_tax: '0', sell_tax: '0' }) };
  assert.deepEqual(evaluateSecurity(c, cfg), []);
  c.security.canNotSell = true;
  assert.ok(evaluateSecurity(c, cfg).includes('tidak_bisa_dijual'));
});
ok('mayhem/liquidity/umur statis dan quote non-SOL', () => {
  const base = { symbol: 'X', total_supply: '1000000000', creation_timestamp: 1000,
    migrated_timestamp: 1000 + 7200, price: { price: '0.00006' }, stat: {},
    pool: { initial_quote_reserve: '67.4', quote_symbol: 'SOL' }, launchpad_platform: 'Pump.fun' };
  assert.equal(parseGmgnInfo(base).mayhem, false);
  assert.equal(parseGmgnInfo({ ...base, launchpad_platform: 'pump_mayhem' }).mayhem, true);
  // Pool quote USDC: initial_quote_reserve bukan SOL, tidak boleh lolos.
  assert.equal(parseGmgnInfo({ ...base, pool: { initial_quote_reserve: '12349007', quote_symbol: 'USDC' } }).liquiditySol, null);
  // Umur dari timestamp GMGN, bukan waktu terima WS yang terlambat.
  assert.equal(parseGmgnInfo(base, (1000 + 99999) * 1000).migrationAgeMin, 120);
  assert.deepEqual(evaluateStaticFilter({ mayhem: false, liquiditySol: 67, migrationAgeMin: 30 }, cfg),
    ['umur_migrasi_<60mnt']);
  assert.deepEqual(evaluateStaticFilter({ mayhem: null, liquiditySol: null, migrationAgeMin: null }, cfg), []);
});
await (async () => {
  // Buyer curve: halaman pertama penuh transaksi pasca-migrasi,
  // paginasi mundur harus mencapai era pra-migrasi.
  _resetDataForTest();
  const migSec = 2000000;
  const page1 = Array.from({ length: 1000 }, (_, i) => ({ signature: 'post' + i, blockTime: migSec + 100 - (i % 50), err: null }));
  const page2 = Array.from({ length: 30 }, (_, i) => ({ signature: 'pre' + i, blockTime: migSec - 100 - i, err: null }));
  let sigCalls = 0;
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    if (Array.isArray(payload)) {
      return { ok: true, json: async () => payload.map(x => ({ id: x.id,
        result: { transaction: { message: { accountKeys: ['buyer' + x.params[0].slice(3)] } } } })) };
    }
    sigCalls += 1;
    return { ok: true, json: async () => ({ result: sigCalls === 1 ? page1 : page2 }) };
  };
  const buyers = await fetchCurveBuyers('MINT', migSec * 1000, { cfg, fetchImpl });
  assert.equal(buyers, 20); // berhenti di target minCurveBuyers
  assert.equal(sigCalls, 2);
  n += 1; console.log('PASS buyer curve paginasi pra-migrasi');
})();
await (async () => {
  // RPC failover: endpoint pertama 429, kedua menjawab.
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, json: async () => ({ result: 'sah' }) };
  };
  assert.equal(await rpcCall('getHealth', [], { cfg, fetchImpl }), 'sah');
  assert.equal(calls, 2);
  n += 1; console.log('PASS RPC failover 429');
})();

console.log(`\n${n} check PASS`);
