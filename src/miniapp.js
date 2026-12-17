import { createServer } from 'node:http';
import { stats } from './paper.js';
// Mini App read-only + reset ketik RESET. Badge PAPER, BELUM SIAP LIVE,
// tanpa tombol live/settings. Pola kita: kartu utama, Orders, keterangan
// siap salin dengan fallback HTTP (textarea + execCommand).
const fmt = (n, d = 4) => n == null || !Number.isFinite(Number(n)) ? '–' : Number(n).toFixed(d).replace('.', ',');
const pct = (n) => n == null ? '–' : `${n >= 0 ? '+' : ''}${fmt(n, 2)}%`;
export function exitPlanText(cfg) {
  const e = cfg.exit;
  const ladder = e.tpLadder.map(st => `+${st.triggerPct}% jual ${Math.round(st.sellFractionOfOriginal * 100)}%`).join(', ');
  return `tangga TP ${ladder} (fraksi tafsir [Kita]), hard SL ${e.stopLossPct}%, trailing ${e.trailingEnabled ? `aktif sesudah +${e.trailActivatePct}% jarak ${e.trailDistancePct}%` : 'nonaktif'}, max hold ${e.maxHoldMin} mnt [Kita], pantau tiap ${e.positionPollSec} dtk`;
}
export function summaryText(state, cfg, ts = Date.now()) {
  const s = stats(state), c = state.counters, f = state.feed;
  const when = new Date(ts).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const rejects = Object.entries(c.rejects || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([k, v]) => `${k}=${v}`).join(', ');
  const lines = [
    `Migrasi Paper pump.fun — ${when} WIB`,
    `Saldo paper: ${fmt(state.balanceSol)} SOL · modal ${fmt(state.paperCapitalSol)} SOL · PnL total ${fmt(state.realizedPnlSol)} SOL · hari ini ${fmt(state.pnlTodaySol)} SOL (${state.tradesToday} trade)`,
    `Denominator: migrasi tercatat ${c.migrations} · dievaluasi ${c.evaluated} (statis lebih awal ${c.earlyRejected || 0}, sisanya menit ke-${cfg.trigger.entryDelayMin}) · duplikat ${c.duplicates || 0} · lolos filter ${c.filterPassed} · lolos security ${c.securityPassed} · dibuka ${c.opened} · menunggu evaluasi ${state.pending.length}`,
    `Tolak terbanyak: ${rejects || '-'}`,
    `Trade tertutup: ${s.closed} (menang ${s.wins} / kalah ${s.losses}) · win rate ${s.wr == null ? '–' : fmt(s.wr, 1) + '%'}`,
    `Expectancy: ${pct(s.expectancyPct)}/trade · median ${pct(s.medianPct)}${s.withoutTop3Pct != null ? ` · tanpa 3 terbaik ${pct(s.withoutTop3Pct)}` : ''}`,
    `Realized profit: ${fmt(s.realizedProfitSol)} SOL · realized loss: ${fmt(s.realizedLossSol)} SOL`,
    `Kerugian terbesar: ${s.largestLoss ? `${s.largestLoss.symbol} ${fmt(s.largestLoss.pnlSol)} SOL (${pct(s.largestLoss.netPct)})` : '–'} · kemenangan terbesar: ${s.largestWin ? `${s.largestWin.symbol} ${fmt(s.largestWin.pnlSol)} SOL (${pct(s.largestWin.netPct)})` : '–'}`,
    `Slippage: price impact entry rata-rata ${pct(s.slippage.avgEntryPriceImpactPct)} · exit ${pct(s.slippage.avgExitPriceImpactPct)} · roundtrip loss probe rata-rata ${pct(s.slippage.avgRoundtripLossPct)}`,
    `Biaya transaksi: total ${fmt(s.totalCostsSol)} SOL · rata-rata ${fmt(s.avgCostSol)} SOL/trade (residual ${cfg.paper.residualCostPct}% + priority fee ${cfg.trade.priorityFeeSolPerTx} SOL/tx [Kita])`,
    ...s.byTrigger.map(b => `Trigger ${b.trigger}: migrasi ${b.migrations} · dievaluasi ${b.evaluated} · dibuka ${b.opened} · tertutup ${b.closed} · WR ${b.wr == null ? '–' : fmt(b.wr, 1) + '%'} · expectancy ${pct(b.expectancyPct)} · PnL ${fmt(b.pnlSol)} SOL`),
    `Posisi terbuka: ${state.open.length}/${cfg.trade.maxOpenPositions} · size ${cfg.trade.sizeSolPerTrade} SOL · slippage maks ${cfg.trade.maxSlippageBps} bps · batas rugi harian ${cfg.trade.dailyLossLimitSol} SOL · batas profit harian ${cfg.trade.dailyProfitLimitSol} SOL [Kita]`,
    ...state.open.map(p => `Posisi: ${p.symbol} ${p.mint} · multiple ${fmt(p.lastMultiple, 2)}x peak ${fmt(p.peakMultiple, 2)}x · TP tangga selesai ${(p.tpStepsDone || []).length}/${cfg.exit.tpLadder.length}${p.exitPending ? ` · exit pending ${p.exitPending.reason}: ${p.exitPending.error}` : ''}`),
    ...(state.signals.length ? [`Sinyal terakhir:\n${[...state.signals].slice(-5).reverse().map(x =>
      `${x.symbol} ${x.mint} · ${x.opened ? 'DIBUKA paper' : 'skip: ' + (x.reasons || []).join(', ')} · MC $${fmt(x.candidate?.marketCapUsd, 0)} · liq ${fmt(x.candidate?.liquiditySol, 1)} SOL · umur migrasi ${fmt(x.candidate?.migrationAgeMin, 0)} mnt · dev ${fmt(x.candidate?.devPct, 1)}% · bundler ${fmt(x.candidate?.bundlerPct, 2)}% · sniper ${fmt(x.candidate?.sniperPct, 1)}% · top10 ${fmt(x.candidate?.top10Pct, 1)}% · pc1m ${pct(x.candidate?.pc1mPct)} · pc5m ${pct(x.candidate?.pc5mPct)} · vol5m $${fmt(x.candidate?.volume5mUsd, 0)}`).join('\n')}`] : []),
    `Feed: PumpPortal WS ${f.wsConnected ? 'terhubung' : 'putus'} · pesan ${f.wsMessages} · GMGN request ${f.gmgnRequests} · quote Jupiter ${f.jupiterOk} sah/${f.jupiterFailed} gagal${f.lastError ? ` · error terakhir ${f.lastError}` : ''}`,
    `Rencana exit: ${exitPlanText(cfg)}`,
    `Kesiapan live: BELUM SIAP LIVE (paper dipaksa, jalur live tidak dibangun, kohort riset terbaik pun negatif)`,
  ];
  return lines.join('\n');
}
export function publicState(state, cfg, ts = Date.now()) {
  return {
    mode: 'PAPER', updatedAt: ts, balanceSol: state.balanceSol,
    paperCapitalSol: state.paperCapitalSol, realizedPnlSol: state.realizedPnlSol,
    pnlTodaySol: state.pnlTodaySol, tradesToday: state.tradesToday,
    counters: state.counters, feed: state.feed, pending: state.pending.length,
    stats: stats(state),
    open: state.open.map(p => ({ ...p, ageSec: Math.round((ts - p.openedAt) / 1000) })),
    closed: [...state.closed].slice(-100).reverse(),
    signals: [...state.signals].slice(-50).reverse(),
    migrations: [...state.migrations].slice(-50).reverse(),
    summary: summaryText(state, cfg, ts),
  };
}
export const MINIAPP_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Migrasi Paper</title>
<style>body{font-family:system-ui;background:#0b0f17;color:#e8edf5;margin:0;padding:16px}
.badge{background:#14532d;color:#bbf7d0;padding:2px 10px;border-radius:99px;font-size:13px}
.warn{background:#713f12;color:#fde68a;padding:2px 10px;border-radius:99px;font-size:13px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0}
.card{background:#141b29;border-radius:14px;padding:14px}.card small{color:#93a4bd}
.card b{font-size:20px;display:block;margin-top:4px}
button{background:#1d2739;color:#e8edf5;border:0;border-radius:99px;padding:8px 18px}
button.on{background:#2563eb}pre{white-space:pre-wrap;background:#141b29;padding:14px;border-radius:14px}
.row{background:#141b29;border-radius:12px;padding:10px 14px;margin:8px 0;font-size:14px;word-break:break-all}
.pos{color:#4ade80}.neg{color:#f87171}input{background:#141b29;color:#fff;border:1px solid #334155;border-radius:8px;padding:8px}</style>
</head><body>
<h2 style="display:inline">Migrasi Paper</h2> <span class="badge">PAPER</span> <span class="warn">BELUM SIAP LIVE</span>
<span id="clock" style="float:right;color:#93a4bd"></span>
<div style="margin:12px 0"><button id="bDash" class="on">Dashboard</button> <button id="bOrd">Orders</button></div>
<div id="dash"></div><div id="orders" style="display:none"></div>
<div id="summaryBox"><h3>Keterangan ringkas</h3><pre id="sum">memuat…</pre>
<button id="copyBtn" onclick="copySummary(this)">Salin keterangan</button>
<span id="copyMsg" role="status" aria-live="polite" style="margin-left:8px;font-size:14px"></span>
<div id="sumManual" style="display:none;margin-top:10px">
<textarea id="sumText" readonly rows="12" style="width:100%;box-sizing:border-box;background:#141b29;color:#e8edf5;border:1px solid #334155;border-radius:12px;padding:12px;font-size:16px;line-height:1.45"></textarea>
<button onclick="selectManual()" style="margin-top:8px">Pilih semua teks</button>
<button onclick="closeManual()" style="margin-top:8px">Tutup kotak salin manual</button></div>
<h3>Reset data</h3><input id="rst" placeholder="ketik RESET"> <button onclick="resetData()">Reset data</button>
<p style="color:#93a4bd;font-size:13px">update terakhir <span id="upd"></span></p></div>
<script>
let data=null;
const f=(n,d=4)=>n==null?'–':Number(n).toFixed(d).replace('.',',');
const pc=n=>n==null?'–':(n>=0?'+':'')+f(n,2)+'%';
const cls=n=>n>=0?'pos':'neg';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function card(l,v){return '<div class="card"><small>'+l+'</small><b>'+v+'</b></div>'}
function render(){ if(!data)return; const s=data.stats,c=data.counters;
 document.getElementById('dash').innerHTML='<div class="grid">'
 +card('Saldo paper',f(data.balanceSol)+' SOL')+card('PnL hari ini',f(data.pnlTodaySol)+' SOL')
 +card('Win rate',(s.wr==null?'–':f(s.wr,1)+'%')+' · '+s.closed+' tertutup')
 +card('Expectancy',pc(s.expectancyPct)+'/trade')
 +card('Realized profit',f(s.realizedProfitSol)+' SOL')
 +card('Kerugian terbesar',s.largestLoss?f(s.largestLoss.pnlSol)+' SOL':'–')
 +card('Biaya transaksi total',f(s.totalCostsSol)+' SOL')
 +card('Slippage roundtrip',pc(s.slippage.avgRoundtripLossPct))
 +card('Posisi terbuka',data.open.length)+card('Migrasi tercatat',c.migrations)+'</div>'
 +'<h3>Denominator</h3><div class="row">migrasi '+c.migrations+' · dievaluasi '+c.evaluated
 +' · lolos filter '+c.filterPassed+' · lolos security '+c.securityPassed+' · dibuka '+c.opened
 +' · menunggu '+data.pending+' · tolak awal statis '+(c.earlyRejected||0)+' · duplikat '+(c.duplicates||0)+'<br>tolak: '+esc(Object.entries(c.rejects||{}).sort((a,b)=>b[1]-a[1]).slice(0,8).map(([k,v])=>k+'='+v).join(', ')||'-')
 +'<br>feed PumpPortal '+(data.feed.wsConnected?'terhubung':'putus')+' · GMGN '+data.feed.gmgnRequests+' request'
 +(data.feed.lastError?'<br><span class="neg">error terakhir: '+esc(data.feed.lastError)+'</span>':'')+'</div>'
 +'<h3>Hasil per trigger</h3>'+(s.byTrigger.map(b=>'<div class="row"><b>'+esc(b.trigger)+'</b>'
   +' · migrasi '+b.migrations+' · dievaluasi '+b.evaluated+' · dibuka '+b.opened+' · tertutup '+b.closed
   +' · WR '+(b.wr==null?'–':f(b.wr,1)+'%')+' · expectancy '+pc(b.expectancyPct)+' · PnL '+f(b.pnlSol)+' SOL</div>').join('')||'<div class="row">belum ada</div>')
 +'<h3>Posisi terbuka</h3>'+(data.open.map(p=>'<div class="row"><b>'+esc(p.symbol)+'</b> '+esc(p.mint)
   +'<br>multiple '+f(p.lastMultiple,2)+'x peak '+f(p.peakMultiple,2)+'x · trailing '+(p.trailingActive?'aktif':'belum')
   +' · TP '+(p.tpStepsDone||[]).length+' tangga · umur '+p.ageSec+'dtk'+(p.exitPending?'<br><span class="neg">exit pending '+esc(p.exitPending.reason)+': '+esc(p.exitPending.error)+'</span>':'')+'</div>').join('')||'<div class="row">belum ada</div>');
 document.getElementById('orders').innerHTML='<h3>Closed</h3>'
 +(data.closed.map(p=>'<div class="row"><b>'+esc(p.symbol)+'</b> '+esc(p.exitReason)
   +' · <span class="'+cls(p.netPct)+'">'+pc(p.netPct)+'</span> · '+f(p.pnlSol)+' SOL · biaya '+f(p.costsSol)
   +' · hold '+p.holdSec+'dtk · peak '+f(p.peakMultiple,2)+'x</div>').join('')||'<div class="row">belum ada</div>')
 +'<h3>Sinyal terakhir</h3>'+data.signals.map(x=>'<div class="row"><b>'+esc(x.symbol)+'</b> '+esc(x.mint)
   +(x.opened?' · DIBUKA paper':' · skip: '+esc((x.reasons||[]).join(', ')))+'</div>').join('');
}
let copyManual=false,copyTimer=null;
function setCopyMsg(m,ok){const e=document.getElementById('copyMsg');e.textContent=m;e.style.color=ok?'#4ade80':'#fbbf24'}
function copyDone(b){b.textContent='Tersalin ✓';setCopyMsg('Keterangan tersalin, siap ditempel.',true);
 clearTimeout(copyTimer);copyTimer=setTimeout(()=>{b.textContent='Salin keterangan'},2500)}
function fallbackCopy(text){let ta=null;try{ta=document.createElement('textarea');ta.value=text;
 ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.opacity='0';ta.style.fontSize='16px';
 document.body.appendChild(ta);ta.focus();ta.select();ta.setSelectionRange(0,text.length);
 return !!document.execCommand('copy')}catch(e){return false}
 finally{if(ta&&ta.parentNode)ta.parentNode.removeChild(ta)}}
async function copySummary(btn){if(!data||!data.summary){setCopyMsg('Data belum termuat.',false);return}
 const text=data.summary;
 if(window.isSecureContext&&navigator.clipboard&&navigator.clipboard.writeText){
  try{await navigator.clipboard.writeText(text);copyDone(btn);return}catch(e){}}
 if(fallbackCopy(text)){copyDone(btn);return}
 copyManual=true;document.getElementById('sumManual').style.display='';
 const ta=document.getElementById('sumText');ta.value=text;ta.focus();ta.select();ta.setSelectionRange(0,text.length);
 setCopyMsg('Salin otomatis ditolak browser (HTTP). Teks terpilih: tekan lama lalu Salin. Refresh dijeda.',false)}
function selectManual(){const ta=document.getElementById('sumText');ta.focus();ta.select();ta.setSelectionRange(0,ta.value.length)}
function closeManual(){copyManual=false;document.getElementById('sumManual').style.display='none';
 setCopyMsg('',true);if(data)document.getElementById('sum').textContent=data.summary}
async function load(){try{data=await (await fetch('/api/state')).json();render();
 if(!copyManual)document.getElementById('sum').textContent=data.summary}catch(e){}}
async function resetData(){const v=document.getElementById('rst').value;
 const r=await fetch('/api/reset',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({confirm:v})});
 if(!r.ok)alert('Reset ditolak: ketik RESET persis');load()}
document.getElementById('bDash').onclick=()=>{dash.style.display='';orders.style.display='none';bDash.className='on';bOrd.className='';summaryBox.style.display=''};
document.getElementById('bOrd').onclick=()=>{dash.style.display='none';orders.style.display='';bOrd.className='on';bDash.className='';summaryBox.style.display='none'};
setInterval(()=>{document.getElementById('clock').textContent=new Date().toLocaleTimeString('id-ID',{timeZone:'Asia/Jakarta'})+' WIB';
 const u=document.getElementById('upd');if(u&&data)u.textContent=Math.max(0,Math.round((Date.now()-data.updatedAt)/1000))+' detik lalu'},1000);
load();setInterval(load,3000);
</script></body></html>`;

export function startMiniApp(getState, onReset, cfg, log = console.log) {
  const server = createServer(async (req, res) => { try {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(MINIAPP_PAGE);
    }
    if (req.method === 'GET' && req.url === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(publicState(getState(), cfg)));
    }
    if (req.method === 'POST' && req.url === '/api/reset') {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 1024) { res.writeHead(413); return res.end('terlalu besar'); } }
      let confirm = null; try { confirm = JSON.parse(body).confirm; } catch {}
      if (confirm !== 'RESET') { res.writeHead(400); return res.end('ketik RESET'); }
      onReset();
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(405); res.end('read-only');
  } catch (e) {
    log(`[miniapp] error request: ${e.message}`);
    if (!res.headersSent) res.writeHead(500);
    res.end('error');
  } });
  server.on('error', (e) => log(`[miniapp] error server (bot lanjut tanpa Mini App): ${e.message}`));
  server.listen(cfg.ops.miniappPort, '0.0.0.0', () => log(`[miniapp] read-only http://0.0.0.0:${cfg.ops.miniappPort}/`));
  return server;
}
