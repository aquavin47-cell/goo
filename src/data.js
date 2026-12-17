// Sumber data read-only: GMGN token/info + token/security (key env VPS),
// DexScreener publik, RPC publik. Tidak ada swap/wallet/signing di sini.
import { randomUUID } from 'node:crypto';

export const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const firstNum = (...vals) => { for (const v of vals) { const n = numOrNull(v); if (n != null) return n; } return null; };
const boolOrNull = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'yes' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'no' || v === 'false') return false;
  return null;
};
const pctFromRate = (v) => { const n = numOrNull(v); return n == null ? null : n * 100; };

let gmgnCooldownUntil = 0, lastGmgnAt = 0;
export const gmgnStats = { requests: 0, rateLimited: 0, lastError: null };
export function gmgnEnabled(env = process.env) { return Boolean(env.GMGN_API_KEY?.trim()); }
export function _resetDataForTest() { gmgnCooldownUntil = 0; lastGmgnAt = 0; }

async function gmgnGet(path, mint, { cfg, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  if (!gmgnEnabled(env)) throw new Error('tanpa_gmgn_key');
  if (now < gmgnCooldownUntil) throw new Error('gmgn_cooldown');
  const wait = Math.max(0, lastGmgnAt + (cfg?.ops?.gmgnPacingMs || 0) - now);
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
  const migratedMs = migratedAtMs || (migratedSec ? migratedSec * 1000 : null);
  const pc = (past) => {
    const p = numOrNull(past);
    return priceUsd != null && p != null && p > 0 ? (priceUsd / p - 1) * 100 : null;
  };
  const mayhemText = [info.launchpad, info.launchpad_platform, info.launchpad_status, pool.exchange]
    .filter(Boolean).join(' ').toLowerCase();
  return {
    symbol: info.symbol || null,
    marketCapUsd: priceUsd != null && totalSupply != null ? priceUsd * totalSupply : null,
    liquidityUsd: firstNum(info.liquidity, pool.liquidity),
    liquiditySol: firstNum(pool.initial_quote_reserve, pool.quote_reserve),
    liquiditySolNow: firstNum(pool.quote_reserve),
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
    poolAddress: firstNum(pool.pool_address) != null ? null : (pool.pool_address || info.biggest_pool_address || info.migrated_pool || null),
    mayhem: mayhemText.includes('mayhem') ? true : null,
    createdAtMs: createdSec ? createdSec * 1000 : null,
    migratedAtMs: migratedMs,
  };
}
export function parseGmgnSecurity(sec) {
  if (!sec || typeof sec !== 'object') return null;
  return {
    gmgnMeasured: true,
    honeypot: boolOrNull(sec.honeypot),
    canSell: boolOrNull(sec.can_sell),
    blacklist: boolOrNull(sec.blacklist),
    buyTaxPct: pctFromRate(sec.buy_tax) ?? numOrNull(sec.buy_tax),
    sellTaxPct: pctFromRate(sec.sell_tax) ?? numOrNull(sec.sell_tax),
    renouncedMintGmgn: boolOrNull(sec.renounced_mint),
    renouncedFreezeGmgn: boolOrNull(sec.renounced_freeze_account),
    top10PctSecurity: pctFromRate(sec.top_10_holder_rate),
  };
}
export async function fetchGmgn(mint, migratedAtMs, opts = {}) {
  const info = await gmgnGet('/v1/token/info', mint, opts);
  const sec = await gmgnGet('/v1/token/security', mint, opts);
  return { info: parseGmgnInfo(info, migratedAtMs), security: parseGmgnSecurity(sec) };
}

export function parseDexPair(payload, mint) {
  const pairs = payload?.pairs || (Array.isArray(payload) ? payload : []);
  const rows = (Array.isArray(pairs) ? pairs : []).filter(p =>
    p?.baseToken?.address === mint && p?.quoteToken?.symbol === 'SOL');
  rows.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  const p = rows[0];
  if (!p) return null;
  return {
    symbol: p.baseToken?.symbol || null,
    marketCapUsd: firstNum(p.marketCap, p.fdv),
    liquidityUsd: firstNum(p.liquidity?.usd),
    liquiditySolNow: firstNum(p.liquidity?.quote),
    volume5mUsd: firstNum(p.volume?.m5),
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

// ---- RPC ----
export async function rpcCall(method, params, { cfg, fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(cfg.ops.solanaRpcUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(cfg.ops.rpcTimeoutMs),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = await res.json();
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
// Proksi buyer curve: unique fee-payer transaksi mint sebelum migrasi.
// Berhenti begitu target tercapai; scan dibatasi config supaya RPC hemat.
export async function fetchCurveBuyers(mint, migratedAtMs, { cfg, fetchImpl = globalThis.fetch } = {}) {
  const sigs = await rpcCall('getSignaturesForAddress',
    [mint, { limit: cfg.ops.curveSignatureLimit, commitment: 'confirmed' }], { cfg, fetchImpl });
  if (!Array.isArray(sigs)) return null;
  const migratedSec = migratedAtMs ? migratedAtMs / 1000 : Infinity;
  const pre = sigs.filter(s => !s.err && (s.blockTime == null || s.blockTime <= migratedSec));
  const buyers = new Set();
  const batchSize = cfg.ops.curveTxBatchSize;
  for (let i = 0; i < pre.length; i += batchSize) {
    const batch = pre.slice(i, i + batchSize);
    const payload = batch.map((s, j) => ({
      jsonrpc: '2.0', id: j, method: 'getTransaction',
      params: [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }],
    }));
    const res = await fetchImpl(cfg.ops.solanaRpcUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(cfg.ops.rpcTimeoutMs),
    });
    if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
    const body = await res.json();
    for (const item of Array.isArray(body) ? body : []) {
      const keys = item?.result?.transaction?.message?.accountKeys;
      const payer = Array.isArray(keys) ? (typeof keys[0] === 'string' ? keys[0] : keys[0]?.pubkey) : null;
      if (payer) buyers.add(payer);
    }
    if (buyers.size >= cfg.filter.minCurveBuyers) break;
  }
  return buyers.size;
}
