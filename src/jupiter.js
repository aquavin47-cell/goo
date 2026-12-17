// Fill paper dari quote Jupiter Swap API v2 /order TANPA taker
// (transaction=null): tidak ada swap/signing/wallet. Key hanya env VPS.
// Slippage dari config.trade.maxSlippageBps.
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const BASE = 'https://api.jup.ag';
let cooldownUntil = 0;
const decimalsCache = new Map();
export function jupiterEnabled(env = process.env) { return Boolean(env.JUPITER_API_KEY?.trim()); }
export function _resetJupiterForTest() { cooldownUntil = 0; decimalsCache.clear(); }
async function getJson(url, apiKey, fetchImpl, timeoutMs) {
  const res = await fetchImpl(url, { headers: { 'x-api-key': apiKey, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  let body = null; try { body = await res.json(); } catch {}
  if (!res.ok) { const e = new Error(`HTTP ${res.status} Jupiter`); e.status = res.status; throw e; }
  return body;
}
async function decimalsOf(mint, apiKey, fetchImpl, timeoutMs) {
  if (decimalsCache.has(mint)) return decimalsCache.get(mint);
  const body = await getJson(`${BASE}/price/v3?ids=${encodeURIComponent(mint)}`, apiKey, fetchImpl, timeoutMs);
  const d = body?.[mint]?.decimals;
  if (!Number.isInteger(d) || d < 0 || d > 18) throw new Error('desimal mint tidak terukur');
  decimalsCache.set(mint, d); return d;
}
export async function jupiterQuote({ mint, side, sizeSol, tokenAmountRaw = null, decimals: decimalsHint = null, cfg, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const base = { side, at: now, source: 'jupiter_quote' };
  if (!jupiterEnabled(env)) return { ...base, ok: false, skipped: 'tanpa_key' };
  if (now < cooldownUntil) return { ...base, ok: false, skipped: 'cooldown', error: 'cooldown sesudah 401/429' };
  const apiKey = String(env.JUPITER_API_KEY).trim();
  const timeoutMs = cfg?.ops?.httpTimeoutMs || 10000;
  try {
    const decimals = Number.isInteger(decimalsHint) ? decimalsHint : await decimalsOf(mint, apiKey, fetchImpl, timeoutMs);
    const amountRaw = side === 'entry' ? String(Math.round(sizeSol * 1e9)) : String(tokenAmountRaw);
    if (!/^\d+$/.test(amountRaw) || BigInt(amountRaw) <= 0n) throw new Error('amount quote tidak valid');
    const params = new URLSearchParams({
      inputMint: side === 'entry' ? SOL_MINT : mint,
      outputMint: side === 'entry' ? mint : SOL_MINT,
      amount: amountRaw, slippageBps: String(cfg.trade.maxSlippageBps),
    });
    const q = await getJson(`${BASE}/swap/v2/order?${params}`, apiKey, fetchImpl, timeoutMs);
    const outRaw = q?.outAmount;
    if (!outRaw || !/^\d+$/.test(String(outRaw)) || BigInt(outRaw) <= 0n) throw new Error('outAmount quote kosong');
    let tokenAmount, proceedsSol = null, impliedSolPerToken;
    if (side === 'entry') { tokenAmount = Number(outRaw) / 10 ** decimals; impliedSolPerToken = sizeSol / tokenAmount; }
    else { tokenAmount = Number(amountRaw) / 10 ** decimals; proceedsSol = Number(outRaw) / 1e9; impliedSolPerToken = proceedsSol / tokenAmount; }
    return { ...base, ok: true, router: q.router ?? null, priceImpactPct: Number(q.priceImpact) || 0,
      decimals, tokenAmount, tokenAmountRaw: side === 'entry' ? String(outRaw) : amountRaw,
      proceedsSol, impliedSolPerToken };
  } catch (e) {
    if ([401, 403, 429].includes(e.status)) cooldownUntil = now + 10 * 60_000;
    return { ...base, ok: false, status: e.status ?? null, error: String(e.message || e).slice(0, 160) };
  }
}
// Probe bisa-dijual sebelum entry: quote beli lalu quote jual kembali
// jumlah token yang sama. Gagal jual = skip (honeypot/tidak likuid).
export async function entryWithSellProbe({ mint, decimals = null, cfg, env, fetchImpl, now = Date.now() } = {}) {
  const entry = await jupiterQuote({ mint, side: 'entry', sizeSol: cfg.trade.sizeSolPerTrade, decimals, cfg, env, fetchImpl, now });
  if (!entry.ok) return { ok: false, stage: 'entry_quote', entry };
  if (!cfg.security.requireSellQuoteProbe) return { ok: true, entry, probe: null, roundtripLossPct: null };
  const probe = await jupiterQuote({ mint, side: 'exit', tokenAmountRaw: entry.tokenAmountRaw, decimals: entry.decimals, cfg, env, fetchImpl, now });
  if (!probe.ok) return { ok: false, stage: 'sell_probe', entry, probe };
  const roundtripLossPct = (1 - probe.proceedsSol / cfg.trade.sizeSolPerTrade) * 100;
  if (cfg.security.maxRoundtripLossPct != null && roundtripLossPct > cfg.security.maxRoundtripLossPct) {
    return { ok: false, stage: 'roundtrip_loss', entry, probe, roundtripLossPct };
  }
  return { ok: true, entry, probe, roundtripLossPct };
}
