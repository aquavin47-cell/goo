# Migrasi Paper — bot paper token migrate pump.fun

Bot baru dari nol (17 Des 2026), **terpisah dari ov**. PAPER dipaksa:
tidak ada wallet, signing, swap, atau jalur live di kode. Fill paper dari
quote Jupiter; entry hanya token yang lolos trigger + filter + security,
dan hanya sesudah probe quote jual kembali berhasil.

**Semua angka ada di `config.json`** — ubah di sana, restart, tanpa
utak-atik kode. Provenance tiap angka ditulis di config:
`[Riset]` aturan skip riset migrasi, `[Kita]` ambang buatan kita,
`[User]` dari user.

## Alur

1. Trigger: PumpPortal `subscribeMigration` (gratis, satu WebSocket).
   **Semua migrasi dicatat sebagai denominator**, termasuk yang skip.
2. Saat migrasi tercatat, field statis di-prefetch (GMGN info, mint
   security, buyer curve) selagi menunggu. Yang gagal gerbang statis
   terukur (Mayhem, liquidity pembuka, umur migrasi) ditolak lebih
   awal dengan ambang yang sama — definisi tidak berubah, funnel
   terbaca lebih cepat. Sisanya dinilai di menit ke-5:
   - Filter wajib: bukan Mayhem, liquidity pembuka ≥20 SOL, umur saat
     migrasi ≥60 menit, bundler <7,05% (proksi GMGN
     `top_bundler_trader_percentage`, definisi belum tentu identik
     bundler awal on-chain), dev ≤10%, top10 ≤50%, tidak ada wallet
     >25% di luar vault pool (RPC), buyer curve ≥20 (proksi unique
     fee-payer transaksi mint sebelum migrasi, scan RPC dibatasi),
     pc5m −20% s.d. +50%. Tidak terukur = skip.
   - Security wajib, gagal satu langsung skip: flag positif
     honeypot/can_not_sell/blacklist, pajak token (GMGN security;
     `can_sell` GMGN adalah field EVM yang di Solana selalu 0, jadi
     bisa-dijual dibuktikan probe quote jual Jupiter), mint/freeze authority
     renounced (RPC + GMGN harus sepakat), program token dikenal,
     ekstensi Token-2022 berisiko/tidak dikenal ditolak.
   - Trade config: maks posisi, nominal, slippage quote, batas rugi dan
     profit harian, priority fee, batas estimasi biaya round-trip.
   - Probe Jupiter: quote beli lalu quote jual kembali jumlah yang sama;
     gagal jual = skip.
   - Shadow (label saja, bukan gerbang): MC, volume5m, volume/MC,
     sniper %, pc1m, global fee, holder count GMGN.
3. Exit [User]: tangga TP +10% jual 34%, +20% jual 33%, +30% jual sisa
   33% (fraksi tafsir [Kita], user menyebut trigger-nya saja), hard SL
   −20%, max hold 60 menit [Kita], posisi dipantau tiap 3 detik dari
   quote jual Jupiter. Trailing +10%/jarak 5% ada di config tapi
   nonaktif (`trailingEnabled`) karena tangga TP menggantikannya.
4. Dicatat dan ditampilkan di Mini App + keterangan: win rate, realized
   profit/loss, kerugian terbesar, slippage (price impact quote entry/
   exit + roundtrip loss probe), biaya transaksi, hasil per trigger,
   denominator dan alasan tolak terbanyak.

Ekspektasi jujur: kohort populasi terdekat aturan ini −27,5%/trade pada
horizon 1 jam. Paper menguji apakah seleksi + exit cepat bisa menutupnya;
belum ada bukti bisa. BELUM SIAP LIVE.

## Deploy di VPS

Butuh Node ≥22 (WebSocket bawaan). Key ditulis user sendiri di `.env`
folder ini di VPS, tidak pernah lewat chat. GMGN dan Jupiter key yang
sama dengan ov boleh disalin user sendiri antar-folder di VPS.

```bash
cd ~/migrasi-paper && npm test
```
```bash
cp .env.example .env
```
Isi `.env` (GMGN_API_KEY, JUPITER_API_KEY), lalu:
```bash
pm2 start src/index.js --name migrasi
```
```bash
pm2 logs migrasi --lines 30 --nostream | grep -a migrasi
```
Mini App read-only di port 8794 (config `ops.miniappPort`), reset data
dengan mengetik RESET. Versi state naik ke `migrasi-paper-2` pada
perbaikan 17 Des 2026 malam (semantik security + hitungan tolak yang
salah), jadi deploy-nya memulai sampel bersih dari nol otomatis. Tanpa GMGN key semua kandidat skip tidak terukur
(denominator tetap jalan); tanpa Jupiter key tidak ada posisi dibuka.

Log pm2 harus langsung berisi baris `[migrasi … WIB] startup …`,
status PumpPortal WS, tiap migrasi tercatat, dan heartbeat tiap
`ops.heartbeatSec` detik. Log kosong = bot tidak jalan (bug deteksi
main di bawah pm2 fork sudah diperbaiki; `npm test` mencetak demo
berlabel `[DEMO]` yang tidak dicatat ke state bot).

## File

- `config.json` — semua angka filter/trigger/security/trade/exit/ops.
- `src/gates.js` — gerbang filter/security/trade + label shadow.
- `src/data.js` — GMGN info/security, DexScreener, RPC (authority,
  ekstensi, largest wallet, buyer curve).
- `src/jupiter.js` — quote fill paper + probe bisa-dijual.
- `src/paper.js` — state, tangga TP/SL/max hold, statistik per trigger.
- `src/miniapp.js` — Mini App + keterangan siap salin (fallback HTTP).
- `src/index.js` — stream migrasi, antrean evaluasi, poll posisi.
- `test/run.js` — `npm test`.
