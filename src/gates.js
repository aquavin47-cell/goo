// Gerbang murni dari config.json. Kandidat = field terukur (null = tidak
// terukur). Gerbang wajib: tidak terukur = skip. Shadow: label saja.
const miss = (v) => v == null || !Number.isFinite(Number(v));

export function evaluateFilter(c, cfg) {
  const f = cfg.filter, reasons = [];
  if (c.mayhem === true && f.rejectMayhem) reasons.push('mayhem');
  else if (c.mayhem == null && f.requireMayhemKnown) reasons.push('mayhem_tidak_terukur');
  if (miss(c.liquiditySol)) reasons.push('liquidity_tidak_terukur');
  else if (c.liquiditySol < f.minLiquiditySol) reasons.push(`liquidity_<${f.minLiquiditySol}SOL`);
  if (miss(c.migrationAgeMin)) reasons.push('umur_migrasi_tidak_terukur');
  else if (c.migrationAgeMin < f.minMigrationAgeMin) reasons.push(`umur_migrasi_<${f.minMigrationAgeMin}mnt`);
  if (miss(c.bundlerPct)) reasons.push('bundler_tidak_terukur');
  else if (f.bundlerStrictLessThan ? c.bundlerPct >= f.maxBundlerPct : c.bundlerPct > f.maxBundlerPct) reasons.push(`bundler_>=${f.maxBundlerPct}%`);
  if (miss(c.devPct)) reasons.push('dev_tidak_terukur');
  else if (c.devPct > f.maxDevPct) reasons.push(`dev_>${f.maxDevPct}%`);
  if (miss(c.top10Pct)) reasons.push('top10_tidak_terukur');
  else if (c.top10Pct > f.maxTop10Pct) reasons.push(`top10_>${f.maxTop10Pct}%`);
  if (miss(c.largestWalletPct)) reasons.push('wallet_terbesar_tidak_terukur');
  else if (c.largestWalletPct > f.maxLargestWalletPct) reasons.push(`wallet_terbesar_>${f.maxLargestWalletPct}%`);
  if (miss(c.curveBuyers)) reasons.push('buyer_curve_tidak_terukur');
  else if (c.curveBuyers < f.minCurveBuyers) reasons.push(`buyer_curve_<${f.minCurveBuyers}`);
  if (miss(c.pc5mPct)) reasons.push('pc5m_tidak_terukur');
  else if (c.pc5mPct < f.minPc5mPct || c.pc5mPct > f.maxPc5mPct) reasons.push(`pc5m_di_luar_${f.minPc5mPct}_sd_${f.maxPc5mPct}%`);
  return reasons;
}

// Gerbang statis: field yang nilainya tidak berubah sesudah migrasi
// (mayhem, liquidity pembuka, umur saat migrasi). Hanya alasan TERUKUR
// yang dikembalikan, supaya kandidat bisa ditolak lebih awal tanpa
// menunggu menit ke-5 dan tanpa mengarang alasan tidak-terukur.
export function evaluateStaticFilter(c, cfg) {
  const f = cfg.filter, reasons = [];
  if (c.mayhem === true && f.rejectMayhem) reasons.push('mayhem');
  if (!miss(c.liquiditySol) && c.liquiditySol < f.minLiquiditySol) reasons.push(`liquidity_<${f.minLiquiditySol}SOL`);
  if (!miss(c.migrationAgeMin) && c.migrationAgeMin < f.minMigrationAgeMin) reasons.push(`umur_migrasi_<${f.minMigrationAgeMin}mnt`);
  return reasons;
}

export function evaluateSecurity(c, cfg) {
  const s = cfg.security, reasons = [], sec = c.security || {};
  if (s.requireGmgnSecurity && !sec.gmgnMeasured) reasons.push('security_gmgn_tidak_terukur');
  // GMGN Solana: honeypot/can_sell field EVM, selalu 0 di Solana
  // (101/101 record nyata). Tolak hanya flag positif; bisa-dijual
  // dibuktikan probe quote jual Jupiter, bukan can_sell=0.
  if (s.rejectHoneypot && sec.honeypot) reasons.push('honeypot');
  if (s.requireCanSell && sec.canNotSell) reasons.push('tidak_bisa_dijual');
  if (s.rejectBlacklist && sec.blacklist) reasons.push('blacklist');
  if (miss(sec.buyTaxPct)) reasons.push('buy_tax_tidak_terukur');
  else if (sec.buyTaxPct > s.maxBuyTaxPct) reasons.push(`buy_tax_>${s.maxBuyTaxPct}%`);
  if (miss(sec.sellTaxPct)) reasons.push('sell_tax_tidak_terukur');
  else if (sec.sellTaxPct > s.maxSellTaxPct) reasons.push(`sell_tax_>${s.maxSellTaxPct}%`);
  // Authority: RPC dan GMGN harus sepakat renounced.
  if (s.requireMintAuthorityRenounced) {
    if (sec.mintAuthorityRpc === undefined || sec.renouncedMintGmgn == null) reasons.push('mint_authority_tidak_terukur');
    else if (sec.mintAuthorityRpc !== null || !sec.renouncedMintGmgn) reasons.push('mint_authority_belum_renounced');
  }
  if (s.requireFreezeAuthorityRenounced) {
    if (sec.freezeAuthorityRpc === undefined || sec.renouncedFreezeGmgn == null) reasons.push('freeze_authority_tidak_terukur');
    else if (sec.freezeAuthorityRpc !== null || !sec.renouncedFreezeGmgn) reasons.push('freeze_authority_belum_renounced');
  }
  // Program token + ekstensi Token-2022.
  if (!sec.tokenProgram) reasons.push('program_token_tidak_terukur');
  else if (!s.allowedTokenPrograms.includes(sec.tokenProgram)) reasons.push('program_token_tidak_dikenal');
  const exts = sec.extensions;
  if (!Array.isArray(exts)) reasons.push('ekstensi_token_tidak_terukur');
  else {
    for (const e of exts) {
      if (s.rejectToken2022Extensions.includes(e)) reasons.push(`ekstensi_berisiko:${e}`);
      else if (s.rejectUnknownExtensions && !KNOWN_SAFE_EXTENSIONS.has(e)) reasons.push(`ekstensi_tidak_dikenal:${e}`);
    }
  }
  return reasons;
}
// Ekstensi metadata/pointer yang tidak bisa menghalangi transfer.
export const KNOWN_SAFE_EXTENSIONS = new Set([
  'metadataPointer', 'tokenMetadata', 'groupPointer', 'groupMemberPointer',
  'mintCloseAuthority', 'interestBearingConfig', 'scaledUiAmountConfig',
]);

export function shadowLabels(c, cfg) {
  const s = cfg.shadow, labels = {};
  const band = (name, v, min, max) => {
    labels[name] = miss(v) ? 'tidak_terukur'
      : (min != null && v < min) ? 'di_bawah_ambang_shadow'
      : (max != null && v > max) ? 'di_atas_ambang_shadow' : 'dalam_ambang_shadow';
  };
  band('marketCapUsd', c.marketCapUsd, s.marketCapUsdMin, s.marketCapUsdMax);
  band('volume5mUsd', c.volume5mUsd, s.volume5mUsdMin, null);
  band('volume5mToMc', c.volume5mToMc, s.volume5mToMcMin, null);
  band('sniperPct', c.sniperPct, null, s.sniperPctMax);
  band('pc1mPct', c.pc1mPct, s.pc1mPctMin, s.pc1mPctMax);
  band('globalFeeSol', c.globalFeeSol, s.globalFeeSolMin, null);
  band('holderCountGmgn', c.holderCountGmgn, s.holderCountMin, null);
  return labels;
}

// Gerbang trade harian/kapasitas/biaya dari config.trade.
export function evaluateTrade(state, cfg, now = Date.now()) {
  const t = cfg.trade, reasons = [];
  if (state.open.length >= t.maxOpenPositions) reasons.push('posisi_penuh');
  const reserved = (state.open || []).reduce((a, p) => a + (p.sizeSol || 0), 0);
  if (state.balanceSol - reserved < t.sizeSolPerTrade) reasons.push('saldo_paper_kurang');
  if (state.pnlTodaySol <= -Math.abs(t.dailyLossLimitSol)) reasons.push('batas_rugi_harian');
  if (state.pnlTodaySol >= Math.abs(t.dailyProfitLimitSol)) reasons.push('batas_profit_harian');
  const estCost = estimatedRoundtripCostSol(cfg);
  if (estCost > t.maxTxCostSol) reasons.push('estimasi_biaya_>_batas');
  return { reasons, estimatedRoundtripCostSol: estCost };
}
export function estimatedRoundtripCostSol(cfg) {
  return cfg.trade.sizeSolPerTrade * cfg.paper.residualCostPct / 100
    + 2 * cfg.trade.priorityFeeSolPerTx;
}
