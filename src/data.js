// Sumber data read-only: GMGN token/info + token/security (key env VPS),
// DexScreener publik, RPC publik. Tidak ada swap/wallet/signing di sini.
import { randomUUID } from 'node:crypto';

export const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const firstNum = (...vals) => { for (const v of vals) { const n = numOrNull(v); if (n != null) return n; } return null; };
export const boolOrNull = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'yes' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'no' || v === 'false') return false;
  return null;
};
const pctFromRate = (v) => { const n = numOrNull(v); return n == null ? null : n * 100; };

let gmgnCooldownUntil = 0, lastGmgnAt = 0, gmgnQueue = Promise.resolve();
export const gmgnStats = { requests: 0, rateLimited: 0, lastError: null };
export function gmgnEnabled(env = process.env) { return Boolean(env.GMGN_API_KEY?.trim()); }
export function _resetDataForTest() { gmgnCooldownUntil = 0; lastGmgnAt = 0; gmgnQueue = Promise.resolve(); }

// Antrean serial: pacing GMGN tetap dihormati walau evaluasi paralel.
function gmgnGet(path, mint, opts = {}) {
  const run = () => gmgnGetNow(path, mint, opts);
  const p = gmgnQueue.then(run, run);
  gmgnQueue = p.catch(() => {});
  return p;
}
async function gmgnGetNow(path, mint, { cfg, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (!gmgnEnabled(env)) throw new Error('tanpa_gmgn_key');
  if (Date.now() < gmgnCooldownUntil) throw new Error('gmgn_cooldown');
  const wait = Math.max(0, lastGmgnAt + (cfg?.ops?.gmgnPacingMs || 0) - Date.now());
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastGmgnAt = Date.now();
  const url = new URL(`https://openapi.gmgn.ai${path}`);
  url.searchParams.set('chain', 'sol');
  url.searchParams.set('address', mint);
  url.searchParams.set('timestamp', String(Math.floor(Date.now() / 1000)));
  url.searchParams.set('client_id', randomUUID());
  gmgnStats.requests += 1;
  const res = await fetchImpl(url, {
    headers: { 'X-APIKEY': String(env.GMGN_API_KEY).trim(), accept: 'application/json' },
    signal: AbortSignal.timeout(cfg?.ops?.httpTimeoutMs || 10000),
  });
  let body = null; try { body = await res.json(); } catch {}
  if (!res.ok || (body?.code != null && Number(body.code) !== 0)) {
    const status = res.ok ? Number(body?.code) || res.status : res.status;
    if ([401, 403, 429].includes(status)) { gmgnCooldownUntil = Date.now() + 10 * 60_000; gmgnStats.rateLimited += 1; }
    const e = new Error(`HTTP ${status} GMGN ${path}`); e.status = status;
    gmgnStats.lastError = e.message;
    throw e;
  }
  return body?.data ?? null;
}

export function parseGmgnInfo(info, migratedAtMs) {
  if (!info || typeof info !== 'object') return null;
  const price = info.price || {}, stat = info.stat || {}, pool = info.pool || {};
  const priceUsd = numOrNull(price.price);
  const totalSupply = numOrNull(info.total_supply);
  const createdSec = firstNum(info.creation_timestamp);
  const migratedSec = firstNum(info.migrated_timestamp, info.open_timestamp);
  // Umur migrasi dari timestamp GMGN (kejadian), bukan waktu terima WS
  // yang bisa terlambat; waktu terima hanya cadangan.
  const migratedMs = migratedSec ? migratedSec * 1000 : (migratedAtMs || null);
  const pc = (past) => {
    const p = numOrNull(past);
    return priceUsd != null && p != null && p > 0 ? (priceUsd / p - 1) * 100 : null;
  };
  // Mayhem eksplisit: launchpad_platform "pump_mayhem" = true,
  // "Pump.fun" = false terukur. Jangan tebak dari teks bebas.
  const platform = String(info.launchpad_platform || info.launchpad || '').toLowerCase();
  const mayhem = platform.includes('mayhem') ? true
    : platform.includes('pump') ? false : null;
  // initial_quote_reserve hanya SOL bila quote pool memang SOL;
  // pool quote lain (mis. USDC) angkanya bukan SOL dan tidak boleh
  // meloloskan gerbang liquidity SOL.
  const quoteIsSol = !pool.quote_symbol || String(pool.quote_symbol).toUpperCase() === 'SOL';
  return {
    symbol: info.symbol || null,
    marketCapUsd: priceUsd != null && totalSupply != null ? priceUsd * totalSupply : null,
    liquidityUsd: firstNum(info.liquidity, pool.liquidity),
    liquiditySol: quoteIsSol ? firstNum(pool.initial_quote_reserve) : null,
    liquiditySolNow: quoteIsSol ? firstNum(pool.quote_reserve) : null,
    volume5mUsd: firstNum(price.volume_5m),
    volume1mUsd: firstNum(price.volume_1m),
    pc1mPct: pc(price.price_1m),
    pc5mPct: pc(price.price_5m),
    migrationAgeMin: createdSec && migratedMs ? (migratedMs - createdSec * 1000) / 60_000 : null,
    tokenAgeMin: createdSec ? (Date.now() - createdSec * 1000) / 60_000 : null,
    devPct: pctFromRate(firstNum(stat.dev_team_hold_rate, stat.creator_hold_rate)),
    bundlerPct: pctFromRate(stat.top_bundler_trader_percentage),
    sniperPct: pctFromRate(stat.top70_sniper_hold_rate),
    top10Pct: pctFromRate(stat.top_10_holder_rate),
    holderCountGmgn: firstNum(info.holder_count, stat.holder_count),
    globalFeeSol: firstNum(info.total_fee),
    baseVault: pool.base_vault_address || null,
    quoteVault: pool.quote_vault_address || null,
    poolAddress: typeof pool.pool_address === 'string' ? pool.pool_address
      : (info.biggest_pool_address || info.migrated_pool || null),
    mayhem,
    createdAtMs: createdSec ? createdSec * 1000 : null,
    migratedAtMs: migratedMs,
  };
}
export function parseGmgnSecurity(sec) {
  if (!sec || typeof sec !== 'object') return null;
  // Semantik GMGN Solana (terverifikasi 101 record nyata lokal):
  // honeypot/can_sell/blacklist adalah field EVM, di Solana selalu 0.
  // can_sell=0 BUKAN "tidak bisa dijual". Yang menolak: flag positif
  // honeypot/is_honeypot, can_not_sell, blacklist. Bisa-dijual dibuktikan
  // positif oleh probe quote jual Jupiter sebelum entry.
  return {
    gmgnMeasured: true,
    honeypot: boolOrNull(sec.honeypot ?? sec.is_honeypot),
    canNotSell: boolOrNull(sec.can_not_sell),
    canSellRaw: boolOrNull(sec.can_sell),
    blacklist: boolOrNull(sec.blacklist ?? sec.is_blacklist),
    buyTaxPct: pctFromRate(sec.buy_tax),
    sellTaxPct: pctFromRate(sec.sell_tax),
    renouncedMintGmgn: boolOrNull(sec.renounced_mint),
    renouncedFreezeGmgn: boolOrNull(sec.renounced_freeze_account),
    top10PctSecurity: pctFromRate(sec.top_10_holder_rate),
  };
}
export async function fetchGmgnInfo(mint, migratedAtMs, opts = {}) {
  return parseGmgnInfo(await gmgnGet('/v1/token/info', mint, opts), migratedAtMs);
}
export async function fetchGmgnSecurity(mint, opts = {}) {
  return parseGmgnSecurity(await gmgnGet('/v1/token/security', mint, opts));
}
export async function fetchGmgn(mint, migratedAtMs, opts = {}) {
  const [infoR, secR] = await Promise.allSettled([
    fetchGmgnInfo(mint, migratedAtMs, opts), fetchGmgnSecurity(mint, opts)]);
  const errors = [];
  if (infoR.status === 'rejected') errors.push(`gmgn_info:${infoR.reason.message}`);
  if (secR.status === 'rejected') errors.push(`gmgn_security:${secR.reason.message}`);
  if (errors.length === 2) throw new Error(errors.join('; '));
  return { info: infoR.status === 'fulfilled' ? infoR.value : null,
    security: secR.status === 'fulfilled' ? secR.value : null, errors };
}

export function parseDexPair(payload, mint) {
  const pairs = payload?.pairs || (Array.isArray(payload) ? payload : []);
  const rows = (Array.isArray(pairs) ? pairs : []).filter(p =>
    p?.baseToken?.address === mint && p?.quoteToken?.symbol === 'SOL');
  rows.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  const p = rows[0];
  if (!p) return null;
  const tx5 = p.txns?.m5;
  return {
    symbol: p.baseToken?.symbol || null,
    marketCapUsd: firstNum(p.marketCap, p.fdv),
    liquidityUsd: firstNum(p.liquidity?.usd),
    liquiditySolNow: firstNum(p.liquidity?.quote),
    // DexScreener menghilangkan volume/priceChange m5 saat nol transaksi:
    // volume terukur 0, pc5m memang tidak terdefinisi (null).
    volume5mUsd: firstNum(p.volume?.m5, tx5 && (tx5.buys || 0) + (tx5.sells || 0) === 0 ? 0 : null),
    pc5mPct: firstNum(p.priceChange?.m5),
    pairAddress: p.pairAddress || null,
    pairCreatedAtMs: firstNum(p.pairCreatedAt),
  };
}
export async function fetchDex(mint, { cfg, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(cfg?.ops?.httpTimeoutMs || 10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} DexScreener`);
  return parseDexPair(await res.json(), mint);
}

// ---- RPC: failover antar endpoint publik pada 429/5xx/network ----
export function rpcUrls(cfg) {
  const list = Array.isArray(cfg?.ops?.rpcUrls) && cfg.ops.rpcUrls.length
    ? cfg.ops.rpcUrls : [cfg?.ops?.solanaRpcUrl];
  return [...new Set(list.filter(Boolean))];
}
async function rpcPost(payload, { cfg, fetchImpl = globalThis.fetch } = {}) {
  let lastErr = null;
  // Dua putaran failover: endpoint publik bergantian 429/400 pada
  // batch; putaran kedua sesudah jeda singkat sering lolos.
  for (let round = 0; round < 2; round++) {
    if (round > 0) await new Promise(r => setTimeout(r, 1500));
    for (const url of rpcUrls(cfg)) {
      try {
        const res = await fetchImpl(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(cfg.ops.rpcTimeoutMs),
        });
        if (!res.ok) { const e = new Error(`RPC HTTP ${res.status}`); e.status = res.status; throw e; }
        return await res.json();
      } catch (e) { lastErr = e; }
    }
  }
  throw lastErr || new Error('RPC gagal');
}
export async function rpcCall(method, params, opts = {}) {
  const body = await rpcPost({ jsonrpc: '2.0', id: 1, method, params }, opts);
  if (body.error) throw new Error(`RPC ${body.error.message || body.error.code}`);
  return body.result;
}
export function parseMintAccount(result) {
  const value = result?.value;
  if (!value) return null;
  const parsed = value.data?.parsed?.info || {};
  const extensions = Array.isArray(parsed.extensions)
    ? parsed.extensions.map(e => e?.extension).filter(Boolean) : [];
  return {
    tokenProgram: value.owner || null,
    mintAuthorityRpc: parsed.mintAuthority ?? null,
    freezeAuthorityRpc: parsed.freezeAuthority ?? null,
    decimals: numOrNull(parsed.decimals),
    supplyRaw: parsed.supply != null ? String(parsed.supply) : null,
    extensions,
  };
}
export async function fetchMintSecurity(mint, opts = {}) {
  const r = await rpcCall('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }], opts);
  return parseMintAccount(r);
}
export function largestWalletPctFromAccounts(accounts, supplyRaw, excludeAddresses = []) {
  if (!Array.isArray(accounts) || !supplyRaw) return null;
  const supply = BigInt(supplyRaw);
  if (supply <= 0n) return null;
  const excl = new Set(excludeAddresses.filter(Boolean));
  let largest = 0n;
  for (const a of accounts) {
    if (excl.has(a?.address)) continue;
    const amt = BigInt(a?.amount || '0');
    if (amt > largest) largest = amt;
  }
  return Number(largest * 1_000_000n / supply) / 10_000;
}
export async function fetchLargestWalletPct(mint, supplyRaw, excludeAddresses, opts = {}) {
  const r = await rpcCall('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }], opts);
  return largestWalletPctFromAccounts(r?.value, supplyRaw, excludeAddresses);
}
// Proksi buyer curve: unique fee-payer transaksi mint SEBELUM migrasi.
// Halaman signature terbaru di menit ke-5 bisa penuh transaksi
// pasca-migrasi, jadi paginasi mundur (before=) sampai ketemu era
// pra-migrasi. Berhenti begitu target tercapai; dibatasi config.
export async function fetchCurveBuyers(mint, migratedAtMs, { cfg, fetchImpl = globalThis.fetch } = {}) {
  const migratedSec = migratedAtMs ? migratedAtMs / 1000 : Infinity;
  const limit = Math.min(1000, cfg.ops.curveSignatureLimit || 1000);
  const maxPages = cfg.ops.curveSignaturePages || 3;
  const pre = [];
  let before = null;
  for (let page = 0; page < maxPages; page++) {
    const params = { limit, commitment: 'confirmed' };
    if (before) params.before = before;
    const sigs = await rpcCall('getSignaturesForAddress', [mint, params], { cfg, fetchImpl });
    if (!Array.isArray(sigs) || !sigs.length) break;
    for (const s of sigs) {
      if (!s.err && s.blockTime != null && s.blockTime < migratedSec) pre.push(s);
    }
    const oldest = sigs[sigs.length - 1];
    // Berhenti bila halaman sudah mencapai era pra-migrasi dan tidak
    // penuh (riwayat habis), atau sudah cukup kandidat untuk target.
    if (sigs.length < limit) break;
    if (pre.length >= 200) break;
    if (oldest.blockTime != null && oldest.blockTime < migratedSec && pre.length > 0 && page > 0) break;
    before = oldest.signature;
  }
  if (!pre.length) return 0;
  const buyers = new Set();
  const batchSize = cfg.ops.curveTxBatchSize || 10;
  for (let i = 0; i < pre.length; i += batchSize) {
    const batch = pre.slice(i, i + batchSize);
    const payload = batch.map((s, j) => ({
      jsonrpc: '2.0', id: j, method: 'getTransaction',
      params: [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }],
    }));
    const body = await rpcPost(payload, { cfg, fetchImpl });
    for (const item of Array.isArray(body) ? body : []) {
      const keys = item?.result?.transaction?.message?.accountKeys;
      const payer = Array.isArray(keys) ? (typeof keys[0] === 'string' ? keys[0] : keys[0]?.pubkey) : null;
      if (payer) buyers.add(payer);
    }
    if (buyers.size >= cfg.filter.minCurveBuyers) break;
  }
  return buyers.size;
}
