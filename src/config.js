import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from './env.js';
loadDotEnv();
// Semua angka ada di config.json (akar proyek). Kode tidak meng-hardcode
// ambang filter/trade/exit. Env hanya untuk key dan override operasional.
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export function loadConfig(path = join(ROOT, 'config.json')) {
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  validateConfig(cfg);
  if (process.env.SOLANA_RPC_URL?.trim()) { cfg.ops.solanaRpcUrl = process.env.SOLANA_RPC_URL.trim(); cfg.ops.rpcUrls = [cfg.ops.solanaRpcUrl]; }
  if (process.env.MINIAPP_PORT?.trim()) cfg.ops.miniappPort = Number(process.env.MINIAPP_PORT);
  return cfg;
}
export function validateConfig(cfg) {
  const need = [
    ['paper', 'capitalSol'], ['paper', 'residualCostPct'],
    ['trade', 'maxOpenPositions'], ['trade', 'sizeSolPerTrade'], ['trade', 'maxSlippageBps'],
    ['trade', 'dailyLossLimitSol'], ['trade', 'dailyProfitLimitSol'],
    ['trade', 'priorityFeeSolPerTx'], ['trade', 'maxTxCostSol'],
    ['trigger', 'entryDelayMin'],
    ['filter', 'minLiquiditySol'], ['filter', 'minMigrationAgeMin'], ['filter', 'maxBundlerPct'],
    ['filter', 'maxDevPct'], ['filter', 'maxTop10Pct'], ['filter', 'maxLargestWalletPct'],
    ['filter', 'minCurveBuyers'], ['filter', 'minPc5mPct'], ['filter', 'maxPc5mPct'],
    ['security', 'maxBuyTaxPct'], ['security', 'maxSellTaxPct'],
    ['exit', 'positionPollSec'], ['exit', 'trailActivatePct'],
    ['exit', 'trailDistancePct'], ['exit', 'stopLossPct'], ['exit', 'maxHoldMin'],
    ['ops', 'miniappPort'],
  ];
  for (const [sec, key] of need) {
    if (!cfg?.[sec] || !Number.isFinite(Number(cfg[sec][key]))) throw new Error(`config.json: ${sec}.${key} wajib angka`);
  }
  if (!Array.isArray(cfg.exit.tpLadder) || !cfg.exit.tpLadder.length
    || cfg.exit.tpLadder.some(st => !Number.isFinite(Number(st.triggerPct)) || !Number.isFinite(Number(st.sellFractionOfOriginal)))) {
    throw new Error('config.json: exit.tpLadder wajib array {triggerPct, sellFractionOfOriginal}');
  }
  if (!Array.isArray(cfg.security.allowedTokenPrograms) || !cfg.security.allowedTokenPrograms.length) throw new Error('config.json: security.allowedTokenPrograms wajib array');
  if (!Array.isArray(cfg.security.rejectToken2022Extensions)) throw new Error('config.json: security.rejectToken2022Extensions wajib array');
  return cfg;
}
export const CONFIG = loadConfig();
export const ROOT_DIR = ROOT;
