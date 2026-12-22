/* assets/js/tquant.js · 日内做T（从源项目移植，接入目标 /api/kline 与 /api/llm） */
(function(){
"use strict";

/* =====================================================================
   日内做T量化器  —  单文件前端
   数据: 新浪JSONP(1分钟为主) + 东方财富 + 腾讯(补充) / 本地CSV·JSON导入 / 模拟降级
   模型: 16套做T策略 + 参数网格寻优 + 逐bar回放 + 日志判断 + 策略导出
   ===================================================================== */
const $ = id => { const r = document.getElementById('view-intraday'); return (r && r.querySelector('#' + id)) || document.getElementById(id); };
const clamp = (v,a,b) => v<a?a:v>b?b:v;
const num = (v,d=2) => (v==null||isNaN(v))?'—':Number(v).toFixed(d);
const esc = s => String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const pad = (n,l=2)=>String(n).padStart(l,'0');

/* ---------------- 全局状态 ---------------- */
const S = {
  bars: [], meta:{code:'',name:'',src:'',days:0,from:'',to:''},
  features:null, models:[], sel:null, sim:null,
  idx:0, playing:false, speed:10, raf:null, acc:0, lastTs:0,
  tradeOnly:false, revealed:0, simDone:false
};
const SESSION = { am:['09:30','11:30'], pm:['13:00','15:00'] };

/* =====================================================================
   工具: 统一JSONP加载器 (兼容 cb=fn / _var=x= / var x= 三种形式)
   ===================================================================== */
/* ---------------- 行情数据源：目标项目 /api/kline（period=m1, count=800） ---------------- */
function normCode(input){
  let s = String(input||'').trim().toLowerCase().replace(/[^0-9a-z]/g,'');
  let mkt = null, digits = '';
  const m = s.match(/^(sh|sz|bj)(\d{6})$/);
  if(m){ mkt = m[1]; digits = m[2]; }
  else if(/^\d{6}$/.test(s)){ digits = s; }
  else return null;
  if(!mkt){
    const c = digits[0];
    if(c==='6'||c==='9'||c==='5') mkt='sh';
    else if(c==='0'||c==='3'||c==='1'||c==='2') mkt='sz';
    else if(c==='4'||c==='8') mkt='bj';
    else mkt='sh';
  }
  return { sym: mkt+digits, code: digits, mkt, secid: (mkt==='sh'?'1.':'0.')+digits };
}
function mkBar(t,o,h,l,c,v,a){
  if(!t || !isFinite(o) || !isFinite(c) || o<=0 || c<=0) return null;
  if(h<=0||l<=0) return null;
  const ts = Date.parse(t.replace(/-/g,'/'));
  return { t, ts, day:t.slice(0,10), hm:t.slice(11,16), o, h:Math.max(h,o,c), l:Math.min(l,o,c), c, v:(isFinite(v)?v:0), a:(isFinite(a)?a:0) };
}
function parseEM(list){
  if(!Array.isArray(list)) return [];
  return list.map(s=>{
    const p = String(s).split(',');
    const t = String(p[0]).slice(0,16);
    const o=+p[1], c=+p[2], h=+p[3], l=+p[4], v=+p[5], a=+p[6];
    return mkBar(t,o,h,l,c,v,a);
  }).filter(Boolean);
}
function inSession(bar){
  const hm = bar.hm;
  return (hm>='09:30'&&hm<='11:30') || (hm>='13:00'&&hm<='15:00');
}
function dedupeSort(bars){
  const map = new Map();
  for(const b of bars){ if(!b) continue; if(!map.has(b.t)) map.set(b.t,b); }
  return Array.from(map.values()).sort((x,y)=>x.ts-y.ts);
}
function barFromApi(b){
  const t = String(b.t || '').replace('T',' ').slice(0,16);
  return mkBar(t, +b.o, +b.h, +b.l, +b.c, +b.v, +(b.a || 0));
}
async function doFetch(){
  const info = normCode($('codeInp').value);
  if(!info){ toast('股票代码无效，请输入 6 位代码，如 600519 / 000001'); return; }
  const days = +$('daysSel').value;
  setBtnLoading('btnFetch', true);
  const chips = [];
  renderSrcChips(chips);
  setStatus('正在请求本地行情接口…');
  let bars = [], src = '在线抓取·/api/kline';
  try{
    const res = await fetch('/api/kline?code=' + encodeURIComponent(info.code) + '&period=m1&count=800');
    const j = await res.json();
    if(!res.ok || !j || !j.ok || !Array.isArray(j.bars) || !j.bars.length) throw new Error((j && j.error) || '接口无数据');
    bars = j.bars.map(barFromApi).filter(Boolean);
    chips.push({ n:'本机API·1min', ok:bars.length>0, c:bars.length });
    logLine('info','数据','/api/kline 返回 <b>' + bars.length + '</b> 根 1 分钟K线');
  }catch(e){
    chips.push({ n:'本机API·1min', ok:false, c:0 });
    logLine('warn','数据','在线行情获取失败：' + esc(e.message));
  }
  renderSrcChips(chips);
  bars = dedupeSort(bars).filter(inSession);
  if(!bars.length){
    const mb = mockBars(info.code, days);
    logLine('warn','数据','在线行情不可用，已自动降级为「模拟行情」用于功能演示。');
    toast('在线行情不可用，已切换为模拟数据演示');
    applyBars(mb, { code:info.code, name:'模拟·'+info.code, src:'模拟行情(降级)', days:days, from:mb[0].day, to:mb[mb.length-1].day });
    setBtnLoading('btnFetch', false);
    setStatus('⚠ 在线源不可用 · 已载入 ' + mb.length + ' 根模拟1分钟K线');
    buildAll();
    return;
  }
  const dayList = Array.from(new Set(bars.map(b=>b.day))).sort();
  const keepDays = dayList.slice(-days);
  const daySet = new Set(keepDays);
  bars = bars.filter(b=>daySet.has(b.day));
  applyBars(bars, { code:info.code, name:info.code, src:src, days:keepDays.length, from:keepDays[0], to:keepDays[keepDays.length-1] });
  setBtnLoading('btnFetch', false);
  setStatus('✔ 已加载 ' + bars.length + ' 根 / ' + keepDays.length + ' 个交易日');
  logLine('info','数据','合并去重完成，共 <b>' + bars.length + '</b> 根K线，' + keepDays.length + ' 个交易日');
  buildAll();
}
/* ---------------- CSV / JSON 导入 ---------------- */
function parseAny(text, fname){
  const t = text.trim();
  if(t.startsWith('[') || t.startsWith('{')){
    let j; try{ j = JSON.parse(t); }catch(e){ throw new Error('JSON 解析失败'); }
    const arr = Array.isArray(j) ? j : (j.data || j.klines || j.bars || []);
    if(!Array.isArray(arr)) throw new Error('JSON 结构中未找到K线数组');
    if(typeof arr[0] === 'string') return parseEM(arr);
    return arr.map(r=>{
      const T = r.day||r.time||r.datetime||r.date||r.t||r['时间']||r['日期'];
      const O = r.open!=null?r.open:(r['开盘']!=null?r['开盘']:r.o);
      const H = r.high!=null?r.high:(r['最高']!=null?r['最高']:r.h);
      const L = r.low!=null?r.low:(r['最低']!=null?r['最低']:r.l);
      const C = r.close!=null?r.close:(r['收盘']!=null?r['收盘']:r.c);
      const V = r.volume!=null?r.volume:(r['成交量']!=null?r['成交量']:r.v);
      return mkBar(String(T).replace('T',' ').slice(0,16), +O,+H,+L,+C, +V, +(r.amount||r['成交额']||0));
    }).filter(Boolean);
  }
  // CSV / TSV
  const lines = t.split(/\r?\n/).filter(l=>l.trim());
  if(!lines.length) throw new Error('文件为空');
  let sep = ',';
  if(lines[0].split('\t').length > lines[0].split(',').length) sep = '\t';
  else if(lines[0].split(';').length > lines[0].split(',').length) sep = ';';
  let head = lines[0].split(sep).map(s=>s.trim().replace(/^["']|["']$/g,''));
  const isHead = /time|date|day|open|high|low|close|vol|时间|日期|开盘|最高|最低|收盘|成交量/i.test(lines[0]);
  let idx = null;
  let start = 0;
  if(isHead){
    const find = (...keys)=>{
      for(let i=0;i<head.length;i++){ const h=head[i].toLowerCase(); for(const k of keys) if(h.includes(k)) return i; }
      return -1;
    };
    idx = {
      t: find('time','date','day','时间','日期'),
      o: find('open','开盘','开'),
      h: find('high','最高','高'),
      l: find('low','最低','低'),
      c: find('close','收盘','收'),
      v: find('volume','vol','成交量','量'),
      a: find('amount','成交额','额')
    };
    if(idx.t<0 || idx.o<0 || idx.c<0) idx = null;   // 表头不认识 → 退回位置解析
    start = 1;
  }
  if(!idx) idx = {t:0,o:1,h:2,l:3,c:4,v:5,a:-1};
  const out = [];
  for(let i=start;i<lines.length;i++){
    const p = lines[i].split(sep).map(s=>s.trim().replace(/^["']|["']$/g,''));
    if(p.length < 5) continue;
    const g = k => (k>=0 && p[k]!==undefined) ? p[k] : '';
    const b = mkBar(String(g(idx.t)).replace('T',' ').replace(/\//g,'-').slice(0,16),
      +g(idx.o), +g(idx.h), +g(idx.l), +g(idx.c), +(g(idx.v)||0), +(g(idx.a)||0));
    if(b) out.push(b);
  }
  if(!out.length) throw new Error('未解析出有效K线，请检查列顺序');
  return out;
}

function doImport(file){
  const rd = new FileReader();
  rd.onload = ()=>{
    try{
      let bars = parseAny(String(rd.result), file.name);
      const hasTime = bars.filter(b=>b.hm && b.hm!=='').length > bars.length*0.5;
      bars = dedupeSort(hasTime ? bars.filter(inSession) : bars);
      if(bars.length < 30) throw new Error('有效K线过少 ('+bars.length+')');
      const days = Array.from(new Set(bars.map(b=>b.day))).sort();
      const unit = hasTime ? '1分钟' : '日线(非分钟!)';
      applyBars(bars, { code:'FILE', name:file.name.replace(/\.[^.]+$/,''), src:'本地导入·'+unit, days:days.length, from:days[0], to:days[days.length-1] });
      setStatus('✔ 导入 '+bars.length+' 根 / '+days.length+' 日');
      logLine('info','数据','导入 <b>'+esc(file.name)+'</b> · '+bars.length+' 根 · '+(hasTime?'含时分→按1分钟处理':'未识别到时分，可能为日线'));
      buildAll();
    }catch(e){ toast('导入失败：'+e.message); logLine('warn','数据','导入失败: '+e.message); }
  };
  rd.readAsText(file, 'utf-8');
}

/* ---------------- 应用数据 ---------------- */
function applyBars(bars, meta){
  S.bars = bars; S.meta = meta;
  S.idx = 0; S.revealed = 0; S.sim = null; S.models = []; S.sel = null; S.tradeOnly=false;
  $('hSym').textContent = maskSym(meta.name||meta.code) + ' ' + maskSym(meta.code);
  $('hBars').textContent = bars.length;
  $('hRange').textContent = meta.from + ' ~ ' + meta.to;
  $('hSrc').textContent = meta.src;
  $('dataNote').textContent = '样本 ' + bars.length + ' 根 · ' + meta.days + ' 个交易日 · ' + meta.src + ' · ' + meta.from + ' ~ ' + meta.to;
  clearLog();
  renderTrades([]); renderStats(null);
  updateSetHint();
  renderModels([]);
  $('modelCount').textContent = '0 个模型';
  resetPlaybackUI();
  setTimeout(()=>{ initChart(); renderChart(0); }, 40);
}

/* =====================================================================
   特征分析 (供 AI 顾问使用)
   ===================================================================== */
function analyzeFeatures(bars){
  const N = bars.length, closes = bars.map(b=>b.c), vols = bars.map(b=>b.v);
  const rets = [];
  for(let i=1;i<N;i++) rets.push((closes[i]-closes[i-1])/closes[i-1]);
  const mean = a=>a.reduce((x,y)=>x+y,0)/(a.length||1);
  const sd = a=>{ const m=mean(a); return Math.sqrt(a.reduce((s,x)=>s+(x-m)*(x-m),0)/(a.length||1)); };
  const mr = mean(rets), sr = sd(rets);

  // 日均振幅 & 日内高低差
  const byDay = groupByDay(bars);
  let rangeSum=0, rngCount=0, dayMoves=[];
  for(const d of byDay){
    const hi = Math.max(...d.bars.map(b=>b.h)), lo = Math.min(...d.bars.map(b=>b.l));
    const base = d.bars[0].o || d.bars[0].c;
    rangeSum += (hi-lo)/base*100; rngCount++;
    dayMoves.push((d.bars[d.bars.length-1].c-base)/base*100);
  }
  const avgRange = rngCount ? rangeSum/rngCount : 0;

  // 均值回归强度: lag-1 自相关 (负=回归, 正=动量)
  let ac1 = 0;
  if(rets.length > 10){
    const m = mean(rets);
    let nu=0, de=0;
    for(let i=1;i<rets.length;i++) nu += (rets[i]-m)*(rets[i-1]-m);
    for(let i=0;i<rets.length;i++) de += (rets[i]-m)*(rets[i]-m);
    ac1 = de? nu/de : 0;
  }

  // 趋势效率 ER = |净变动| / Σ|变动|
  let net = closes[N-1]-closes[0], path = 0;
  for(let i=1;i<N;i++) path += Math.abs(closes[i]-closes[i-1]);
  const er = path? Math.abs(net)/path : 0;

  // 量价相关: corr(|ret|, Δvol%)
  let vpCorr = 0;
  {
    const xs=[], ys=[];
    for(let i=1;i<N;i++){
      const pv = vols[i-1]||1;
      xs.push(Math.abs(rets[i-1]||0));
      ys.push((vols[i]-vols[i-1])/pv);
    }
    const mx=mean(xs), my=mean(ys);
    let a=0,b=0,c=0;
    for(let i=0;i<xs.length;i++){ const dx=xs[i]-mx, dy=ys[i]-my; a+=dx*dy; b+=dx*dx; c+=dy*dy; }
    vpCorr = (b>0&&c>0)? a/Math.sqrt(b*c) : 0;
  }

  // 日内周期 (半小时成交额占比)
  const buckets = {};
  let amtAll = 0;
  for(const b of bars){ const k = b.hm.slice(0,5).replace(/:(0[0-9]|[1-5][0-9])$/,(m)=>m); if(b.a>0) amtAll += b.a; }
  const half = {'09':0,'10':0,'11':0,'13':0,'14':0};
  for(const b of bars){ const h = b.hm.slice(0,2); if(half[h]!==undefined) half[h] += (b.a||b.v*b.c); }
  const halfTot = Object.values(half).reduce((x,y)=>x+y,0)||1;

  // 流动性 & 波动
  const avgAmt = mean(bars.map(b=>b.a||b.v*b.c));
  const volBps = sr*10000;

  // 做T空间: 每分钟波动超过阈值的次数 / 单日
  const thr = 0.35; // %
  let swingCnt = 0;
  for(let i=1;i<N;i++) if(Math.abs((closes[i]-closes[i-1])/closes[i-1]*100) >= thr) swingCnt++;
  const swingPerDay = byDay.length ? swingCnt/byDay.length : 0;

  return { N, days:byDay.length, avgRange, volBps, ac1, er, vpCorr, half, halfTot, avgAmt, swingPerDay,
           retMean:mr*10000, price: closes[N-1], priceFrom: closes[0],
           dayMoveAvg: dayMoves.length? mean(dayMoves.map(Math.abs)) : 0 };
}
function groupByDay(bars){
  const m = new Map();
  for(const b of bars){ if(!m.has(b.day)) m.set(b.day, {day:b.day, bars:[]}); m.get(b.day).bars.push(b); }
  return Array.from(m.values()).sort((a,b)=>a.day<b.day?-1:1);
}

function fmtAmt(v){
  if(!isFinite(v)||v<=0) return '—';
  if(v>=1e8) return (v/1e8).toFixed(2)+' 亿';
  if(v>=1e4) return (v/1e4).toFixed(1)+' 万';
  return v.toFixed(0);
}
/* 界面脱敏：代码最后两位用 ** 代替 */
function maskSym(s){
  const t = String(s==null ? '' : s).trim();
  if(!t) return t;
  return t.length <= 2 ? '**' : t.slice(0, -2) + '**';
}

/* =====================================================================
   基础指标
   ===================================================================== */
function sma(a,n){ const r=new Array(a.length).fill(null); let s=0; for(let i=0;i<a.length;i++){ s+=a[i]; if(i>=n) s-=a[i-n]; if(i>=n-1) r[i]=s/n; } return r; }
function stddev(a,n){ const r=new Array(a.length).fill(null); for(let i=n-1;i<a.length;i++){ let s=0,m=0; for(let j=i-n+1;j<=i;j++){ s+=a[j]; } m=s/n; let v=0; for(let j=i-n+1;j<=i;j++) v+=(a[j]-m)*(a[j]-m); r[i]=Math.sqrt(v/n); } return r; }
function rsi(a,n){ const r=new Array(a.length).fill(null); let g=0,l=0; for(let i=1;i<a.length;i++){ const d=a[i]-a[i-1]; const up=d>0?d:0, dn=d<0?-d:0; if(i<=n){ g+=up; l+=dn; if(i===n){ g/=n; l/=n; r[i]= l===0?100:100-100/(1+g/l); } } else { g=(g*(n-1)+up)/n; l=(l*(n-1)+dn)/n; r[i]= l===0?100:100-100/(1+g/l); } } return r; }
function rollingMax(a,n){ const r=new Array(a.length).fill(null); for(let i=n-1;i<a.length;i++){ let m=-Infinity; for(let j=i-n+1;j<=i;j++) if(a[j]>m) m=a[j]; r[i]=m; } return r; }
function rollingMin(a,n){ const r=new Array(a.length).fill(null); for(let i=n-1;i<a.length;i++){ let m=Infinity; for(let j=i-n+1;j<=i;j++) if(a[j]<m) m=a[j]; r[i]=m; } return r; }
function intradayVwap(bars){
  const r = new Array(bars.length).fill(null);
  let pv=0, vv=0, curDay='';
  for(let i=0;i<bars.length;i++){
    const b=bars[i];
    if(b.day!==curDay){ curDay=b.day; pv=0; vv=0; }
    const tp=(b.h+b.l+b.c)/3;
    const vol=b.v>0?b.v:1;
    pv+=tp*vol; vv+=vol;
    r[i]=vv>0? pv/vv : b.c;
  }
  return r;
}
function baseIndicators(bars){
  const c=bars.map(b=>b.c), v=bars.map(b=>b.v);
  return {
    c, v,
    ma5: sma(c,5), ma20: sma(c,20), ma60: sma(c,60),
    rsi14: rsi(c,14),
    vwap: intradayVwap(bars),
    volma20: sma(v,20),
    hh20: rollingMax(c,20), ll20: rollingMin(c,20),
    dayOpen: dayOpenMap(bars),
    minuteIdx: bars.map(b=>minuteOfDay(b.hm))
  };
}
function minuteOfDay(hm){
  const [h,m] = hm.split(':').map(Number);
  let x = h*60+m;
  if(x > 11*60+30+60) x -= 90;          // 午休压缩
  return x;
}
function dayOpenMap(bars){
  const r=new Array(bars.length).fill(null);
  let cur='', open=null;
  for(let i=0;i<bars.length;i++){
    if(bars[i].day!==cur){ cur=bars[i].day; open=bars[i].o; }
    r[i]=open;
  }
  return r;
}

/* =====================================================================
   做T量化模型库  (16 套策略 + 参数网格)
   ===================================================================== */
function cartesian(space){
  const keys = Object.keys(space);
  let out = [{}];
  for(const k of keys){
    const nxt = [];
    for(const o of out) for(const val of space[k]) nxt.push(Object.assign({}, o, {[k]:val}));
    out = nxt;
  }
  return out;
}
const MODELS = [
  {
    id:'grid', name:'网格做T', cat:'网格',
    desc:'以最近一次成交价为锚，每下跌一格买入、每上涨一格卖出，赚取震荡差价。',
    space:{ g:[0.3,0.5,0.8,1.2,1.8] },
    ptext:p=>'网格 '+p.g.toFixed(1)+'%',
    risk:p=>({tp:p.g, sl:p.g*2.2}),
    init:(bars,p,cfg,ind)=>({ anchor: bars[0].c }),
    sig:(i,st,bars,p)=>{ const c=bars[i].c; if(!st.anchor) st.anchor=c;
      if(c <= st.anchor*(1-p.g/100)) return 1;
      if(c >= st.anchor*(1+p.g/100)) return -1; return 0; },
    onFill:(st,dir,price)=>{ st.anchor = price; }
  },
  {
    id:'ma_rev', name:'均线偏离回归', cat:'均值回归',
    desc:'价格相对 N 周期均线偏离 k 倍标准差时反向开T仓，回归均线附近止盈。',
    space:{ n:[10,20,30,60], k:[1.0,1.5,2.0] },
    ptext:p=>'MA'+p.n+' ±'+p.k.toFixed(1)+'σ',
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl*1.2}),
    init:(bars,p,cfg,ind)=>{ const c=ind.c; return { ma:sma(c,p.n), sd:stddev(c,p.n) }; },
    sig:(i,st,bars,p)=>{ const ma=st.ma[i], sd=st.sd[i]; if(ma==null||!sd) return 0;
      const d=(bars[i].c-ma)/sd; if(d<=-p.k) return 1; if(d>=p.k) return -1; return 0; }
  },
  {
    id:'boll', name:'布林带反转', cat:'均值回归',
    desc:'触及布林带下轨买入、上轨卖出，博取向中轨的回归行情。',
    space:{ n:[20,30], m:[1.5,2.0,2.5] },
    ptext:p=>'BOLL'+p.n+' ×'+p.m.toFixed(1),
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl*1.3}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c); const mid=sma(c,p.n), sd=stddev(c,p.n);
      return { up: mid.map((m,i)=> m==null?null:m+p.m*sd[i]), dn: mid.map((m,i)=> m==null?null:m-p.m*sd[i]) }; },
    sig:(i,st,bars)=>{ const u=st.up[i], d=st.dn[i]; if(u==null) return 0;
      if(bars[i].c<=d) return 1; if(bars[i].c>=u) return -1; return 0; }
  },
  {
    id:'rsi', name:'RSI超买超卖', cat:'均值回归',
    desc:'RSI 跌破超卖阈值买入、升破超买阈值卖出，经典短线反转信号。',
    space:{ n:[7,14,21], lo:[20,25,30], hi:[70,75,80] },
    ptext:p=>'RSI'+p.n+' '+p.lo+'/'+p.hi,
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl*1.2}),
    init:(bars,p)=>({ r: rsi(bars.map(b=>b.c), p.n) }),
    sig:(i,st,bars,p)=>{ const r=st.r[i]; if(r==null) return 0;
      if(r<=p.lo) return 1; if(r>=p.hi) return -1; return 0; }
  },
  {
    id:'vwap', name:'VWAP均价回归', cat:'均值回归',
    desc:'价格显著低于当日均价线时买入、显著高于时卖出，跟随主力成本线做T。',
    space:{ k:[0.3,0.5,0.8,1.2] },
    ptext:p=>'VWAP ±'+p.k.toFixed(1)+'%',
    risk:(p,cfg)=>({tp:cfg.tp*0.8, sl:cfg.sl}),
    init:(bars,p,cfg,ind)=>({ vw: ind.vwap }),
    sig:(i,st,bars,p)=>{ const vw=st.vw[i]; if(!vw) return 0;
      const d=(bars[i].c-vw)/vw*100; if(d<=-p.k) return 1; if(d>=p.k) return -1; return 0; }
  },
  {
    id:'mom', name:'动量突破', cat:'趋势',
    desc:'价格突破近 N 周期最高价顺势做多、跌破最低价顺势做空（趋势型做T）。',
    space:{ n:[10,20,30,45] },
    ptext:p=>'突破'+p.n+'周期高低点',
    risk:(p,cfg)=>({tp:cfg.tp*1.4, sl:cfg.sl*0.9}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c); return { hh: rollingMax(c,p.n), ll: rollingMin(c,p.n) }; },
    sig:(i,st,bars,p)=>{ const hh=st.hh[i-1], ll=st.ll[i-1]; if(hh==null||ll==null) return 0;
      if(bars[i].c>hh) return 1; if(bars[i].c<ll) return -1; return 0; }
  },
  {
    id:'orb', name:'开盘区间突破', cat:'趋势',
    desc:'以开盘前 W 分钟的高低点为区间，向上突破做多、向下突破做空，日内仅做当日。',
    space:{ w:[15,30,45], k:[0.0,0.15] },
    ptext:p=>'ORB'+p.w+'分 ±'+p.k.toFixed(2)+'%',
    risk:(p,cfg)=>({tp:cfg.tp*1.5, sl:cfg.sl*1.1}),
    init:(bars,p)=>{
      const hi=new Array(bars.length).fill(null), lo=new Array(bars.length).fill(null);
      const byDay = groupByDay(bars);
      const idx = new Map(); bars.forEach((b,i)=>idx.set(b.t,i));
      for(const d of byDay){
        const seg = d.bars.slice(0,p.w);
        const h = Math.max(...seg.map(b=>b.h)), l = Math.min(...seg.map(b=>b.l));
        d.bars.forEach((b,i)=>{ if(i>=p.w){ hi[idx.get(b.t)]=h; lo[idx.get(b.t)]=l; } });
      }
      return { hi, lo };
    },
    sig:(i,st,bars,p)=>{ const h=st.hi[i], l=st.lo[i]; if(h==null) return 0;
      if(bars[i].c>=h*(1+p.k/100)) return 1; if(bars[i].c<=l*(1-p.k/100)) return -1; return 0; }
  },
  {
    id:'vpdiv', name:'量价背离', cat:'量价',
    desc:'价格创新高但量能萎缩（顶背离）卖出；价格创新低但量能萎缩（底背离）买入。',
    space:{ n:[20,30,45], vd:[0.7,0.85] },
    ptext:p=>'背离'+p.n+'周期 量比<'+p.vd,
    risk:(p,cfg)=>({tp:cfg.tp*1.2, sl:cfg.sl}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c); return { hh:rollingMax(c,p.n), ll:rollingMin(c,p.n), vm:sma(bars.map(b=>b.v),20) }; },
    sig:(i,st,bars,p)=>{ const hh=st.hh[i-1], ll=st.ll[i-1], vm=st.vm[i]; if(hh==null||ll==null||!vm) return 0;
      const vol=bars[i].v;
      if(bars[i].c>=hh && vol < p.vd*vm) return -1;
      if(bars[i].c<=ll && vol < p.vd*vm) return 1; return 0; }
  },
  {
    id:'late', name:'尾盘均值回归', cat:'日内',
    desc:'仅在尾盘时段(14:00后)对当日均价偏离过大的品种做反向回归，规避日内趋势风险。',
    space:{ t:[30,45,60], k:[0.4,0.6,0.9] },
    ptext:p=>'尾盘'+p.t+'分 ±'+p.k.toFixed(1)+'%',
    risk:(p,cfg)=>({tp:cfg.tp*0.9, sl:cfg.sl*0.8}),
    init:(bars,p,cfg,ind)=>({ vw: ind.vwap, m: ind.minuteIdx }),
    sig:(i,st,bars,p)=>{ const vw=st.vw[i]; if(!vw) return 0;
      if(st.m[i] < 14*60 - p.t) return 0;
      const d=(bars[i].c-vw)/vw*100; if(d<=-p.k) return 1; if(d>=p.k) return -1; return 0; }
  },
  {
    id:'ma_cross', name:'双均线金叉', cat:'趋势',
    desc:'快线MA上穿慢线MA做多、下穿做空，捕捉日内方向切换。',
    space:{ f:[3,5], s:[15,20,30] },
    ptext:p=>'MA'+p.f+'/MA'+p.s,
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl*1.3}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c); return { f:sma(c,p.f), s:sma(c,p.s) }; },
    sig:(i,st,bars)=>{ if(i<1) return 0;
      const f=st.f[i], s=st.s[i], fp=st.f[i-1], sp=st.s[i-1];
      if(f==null||s==null||fp==null||sp==null) return 0;
      if(fp<=sp && f>s) return 1; if(fp>=sp && f<s) return -1; return 0; }
  },
  {
    id:'open_rev', name:'开盘价回归', cat:'日内',
    desc:'价格相对当日开盘价偏离 k% 时反向开T仓，向开盘价回归时止盈。',
    space:{ k:[0.5,0.8,1.2,1.8] },
    ptext:p=>'开盘 ±'+p.k.toFixed(1)+'%',
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl}),
    init:(bars,p,cfg,ind)=>({ op: ind.dayOpen }),
    sig:(i,st,bars,p)=>{ const o=st.op[i]; if(!o) return 0;
      const d=(bars[i].c-o)/o*100; if(d<=-p.k) return 1; if(d>=p.k) return -1; return 0; }
  },
  {
    id:'vol_break', name:'放量突破', cat:'量价',
    desc:'价格放量突破近N周期高低点顺势开仓，量价配合捕捉突破行情。',
    space:{ n:[10,20], k:[1.5,2.0,2.5] },
    ptext:p=>'量×'+p.k.toFixed(1)+'破'+p.n,
    risk:(p,cfg)=>({tp:cfg.tp*1.1, sl:cfg.sl}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c), v=bars.map(b=>b.v); return { hh:rollingMax(c,p.n), ll:rollingMin(c,p.n), vma:sma(v,20) }; },
    sig:(i,st,bars)=>{ if(i<1) return 0;
      const hh=st.hh[i-1], ll=st.ll[i-1], vma=st.vma[i];
      if(hh==null||ll==null||vma==null||!vma) return 0;
      const vol=bars[i].v > vma*p.k;
      if(bars[i].c>hh && vol) return 1; if(bars[i].c<ll && vol) return -1; return 0; }
  },
  {
    id:'roc', name:'ROC动量', cat:'趋势',
    desc:'价格相对 N 根K线前的变动率超过阈值顺势开仓，捕捉短线动量方向。',
    space:{ n:[5,10,15], k:[0.4,0.8,1.2] },
    ptext:p=>'ROC'+p.n+' >'+p.k.toFixed(1)+'%',
    risk:(p,cfg)=>({tp:cfg.tp*1.3, sl:cfg.sl}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c); const roc=new Array(c.length).fill(null);
      for(let i=p.n;i<c.length;i++) roc[i]=(c[i]-c[i-p.n])/c[i-p.n]*100; return { roc }; },
    sig:(i,st,bars,p)=>{ const r=st.roc[i]; if(r==null) return 0;
      if(r>=p.k) return 1; if(r<=-p.k) return -1; return 0; }
  },
  {
    id:'kdj', name:'KDJ随机反转', cat:'均值回归',
    desc:'KDJ 的 K 值低于超卖阈值买入、高于超买阈值卖出，捕捉随机指标的均值回归。',
    space:{ n:[9,14], lo:[20,30], hi:[70,80] },
    ptext:p=>'KDJ'+p.n+' '+p.lo+'/'+p.hi,
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl*1.1}),
    init:(bars,p)=>{
      const c=bars.map(b=>b.c), h=bars.map(b=>b.h), l=bars.map(b=>b.l);
      const k=new Array(c.length).fill(null);
      let pk=50;
      for(let i=0;i<c.length;i++){
        const s=Math.max(0,i-p.n+1); let hh=-Infinity, ll=Infinity;
        for(let j=s;j<=i;j++){ hh=Math.max(hh,h[j]); ll=Math.min(ll,l[j]); }
        const rsv = hh===ll ? 50 : (c[i]-ll)/(hh-ll)*100;
        pk = pk*2/3 + rsv/3; k[i]=pk;
      }
      return { k };
    },
    sig:(i,st,bars,p)=>{ const k=st.k[i]; if(k==null) return 0;
      if(k<=p.lo) return 1; if(k>=p.hi) return -1; return 0; }
  },
  {
    id:'bias', name:'乖离率BIAS回归', cat:'均值回归',
    desc:'价格相对 N 周期均线的乖离率超过阈值时反向开仓，向均线回归时止盈。',
    space:{ n:[10,20,30], k:[0.3,0.6,1.0] },
    ptext:p=>'BIAS'+p.n+' ±'+p.k.toFixed(1)+'%',
    risk:(p,cfg)=>({tp:cfg.tp, sl:cfg.sl*1.1}),
    init:(bars,p)=>{ const c=bars.map(b=>b.c); return { ma:sma(c,p.n) }; },
    sig:(i,st,bars,p)=>{ const ma=st.ma[i]; if(ma==null) return 0;
      const d=(bars[i].c-ma)/ma*100; if(d<=-p.k) return 1; if(d>=p.k) return -1; return 0; }
  },
  {
    id:'atr_break', name:'ATR波动突破', cat:'趋势',
    desc:'以前一根收盘价为基准，突破 N 倍 ATR 区间顺势开仓，捕捉波动放大的趋势行情。',
    space:{ n:[14,20], k:[0.5,1.0,1.5] },
    ptext:p=>'ATR'+p.n+' ×'+p.k.toFixed(1),
    risk:(p,cfg)=>({tp:cfg.tp*1.6, sl:cfg.sl}),
    init:(bars,p)=>{
      const h=bars.map(b=>b.h), l=bars.map(b=>b.l), c=bars.map(b=>b.c);
      const tr=new Array(c.length).fill(0), atr=new Array(c.length).fill(null);
      for(let i=0;i<c.length;i++){
        tr[i] = i===0 ? h[i]-l[i] : Math.max(h[i]-l[i], Math.abs(h[i]-c[i-1]), Math.abs(l[i]-c[i-1]));
      }
      for(let i=p.n-1;i<c.length;i++){ let s=0; for(let j=i-p.n+1;j<=i;j++) s+=tr[j]; atr[i]=s/p.n; }
      return { atr };
    },
    sig:(i,st,bars,p)=>{ if(i<1) return 0;
      const a=st.atr[i-1]; if(!a) return 0;
      const ref=bars[i-1].c;
      if(bars[i].c > ref + p.k*a) return 1;
      if(bars[i].c < ref - p.k*a) return -1; return 0; }
  }
];

/* =====================================================================
   做T模拟引擎 —— 回测与回放共用同一状态机，保证日志与指标一致
   ===================================================================== */
function createSim(bars, model, p, cfg){
  const ind = baseIndicators(bars);
  const st  = model.init ? model.init(bars, p, cfg, ind) : {};
  const risk = cfg.override ? { tp:cfg.tp, sl:cfg.sl } : (model.risk ? model.risk(p, cfg) : { tp:cfg.tp, sl:cfg.sl });
  const q = calcQty(cfg, bars[0] ? bars[0].c : 0);
  const baseQty = q.baseQty, tQty = q.tQty;
  const buyFee  = amt => Math.max(amt*cfg.comm, cfg.minFee) + amt*cfg.transfer;
  const sellFee = amt => Math.max(amt*cfg.comm, cfg.minFee) + amt*cfg.transfer + amt*cfg.stamp;
  const slip = cfg.slippage || 0;
  const buyPx  = c => c*(1+slip);   // 买入成交价：含滑点(买贵)
  const sellPx = c => c*(1-slip);   // 卖出成交价：含滑点(卖便宜)
  const C = { hold:baseQty, cash:0, real:0, lot:null, trades:[], logs:[], equity:[], peak:0, maxDD:0, fees:0, dayFlats:0 };

  const pushLog = (i, kind, text) => C.logs.push({ i, kind, text, t:bars[i].t });

  function openLot(dir, price, i, why){
    const px = dir===1 ? buyPx(price) : sellPx(price);
    const qty = tQty, amt = qty*px;
    let fee;
    if(dir===1){ fee=buyFee(amt);  C.hold += qty; C.cash -= amt + fee; }
    else       { fee=sellFee(amt); C.hold -= qty; C.cash += amt - fee; }
    C.fees += fee;
    C.lot = { dir, qty, entry:px, i, time:bars[i].t, fee, why };
    if(model.onFill) model.onFill(st, dir, price, i, bars);
    const tag = dir===1 ? '买入做多(正T)' : '卖出做空(反T)';
    pushLog(i, dir===1?'buy':'sell',
      '<span class="tg '+(dir===1?'lg-buy':'lg-sell')+'">'+tag+'</span> '
      + '<b>'+px.toFixed(2)+'</b> ×'+qty+'股 · '+why+' · 费用 '+fee.toFixed(1)+'元'
      + ' · 持仓 '+C.hold+' · 已实现 <span class="'+(C.real>=0?'lg-buy':'lg-sell')+'">'+(C.real>=0?'+':'')+C.real.toFixed(0)+'元</span>');
  }
  function closeLot(price, i, why){
    const L = C.lot; if(!L) return;
    const px = L.dir===1 ? sellPx(price) : buyPx(price);   // 平多=卖、平空=买
    const amt = L.qty*px; let fee, pnl;
    if(L.dir===1){ fee=sellFee(amt); C.hold -= L.qty; C.cash += amt - fee; pnl=(px-L.entry)*L.qty - L.fee - fee; }
    else         { fee=buyFee(amt);  C.hold += L.qty; C.cash -= amt + fee; pnl=(L.entry-px)*L.qty - L.fee - fee; }
    C.fees += fee;
    C.real += pnl;
    C.trades.push({ dir:L.dir, entry:L.entry, exit:px, qty:L.qty, pnl, ret:pnl/(L.entry*L.qty)*100,
      inTime:L.time, outTime:bars[i].t, inI:L.i, outI:i, minutes:i-L.i, why, openWhy:L.why, fee:L.fee+fee });
    const cls = pnl>=0 ? 'lg-buy' : 'lg-sell';
    pushLog(i, pnl>=0?'profit':'loss',
      '<span class="tg '+cls+'">平T仓 · '+why+'</span> '+L.entry.toFixed(2)+' → <b>'+px.toFixed(2)+'</b>'
      + ' · 盈亏 <span class="'+cls+'">'+(pnl>=0?'+':'')+pnl.toFixed(0)+'元 ('+(pnl>=0?'+':'')+(pnl/(L.entry*L.qty)*100).toFixed(2)+'%)</span>'
      + ' · 持仓 '+C.hold+' · 已实现 '+((C.real>=0)?'+':'')+C.real.toFixed(0)+'元');
    C.lot = null;
  }
  function scanText(i){
    const b = bars[i], vw = ind.vwap[i], r = ind.rsi14[i], ma = ind.ma20[i];
    const dev = vw ? (b.c-vw)/vw*100 : 0;
    const lm = C.lot ? (C.lot.dir*(b.c-C.lot.entry)*b.c*0+ C.lot.dir*(b.c-C.lot.entry)) : 0;
    return '价格 <b>'+b.c.toFixed(2)+'</b> · 均价偏离 <span class="'+(dev>=0?'lg-sell':'lg-buy')+'">'+(dev>=0?'+':'')+dev.toFixed(2)+'%</span>'
      + ' · RSI14 '+(r==null?'-':r.toFixed(1)) + ' · MA20 '+(ma==null?'-':ma.toFixed(2))
      + (C.lot?(' · 持T仓 '+C.lot.qty+'股 浮盈 <span class="'+(lm>=0?'lg-buy':'lg-sell')+'">'+(lm*C.lot.qty).toFixed(0)+'元</span>'):' · 空仓待机')
      + ' · 已实现 '+((C.real>=0)?'+':'')+C.real.toFixed(0)+'元';
  }
  function step(i){
    const b = bars[i];
    const last = i === bars.length-1;
    const eod = last || bars[i+1].day !== b.day;
    let acted = false;
    if(i===0 || bars[i-1].day !== b.day){
      pushLog(i, 'day', '<span class="tg lg-info">◆ 新交易日</span> '+b.day+' 开盘 <b>'+b.c.toFixed(2)+'</b> · 底仓 '+baseQty+'股 · T仓 '+tQty+'股');
      acted = true;
    }
    if(C.lot){
      const c = b.c, L = C.lot;
      let ex=null, why='';
      if(L.dir===1){
        if(c >= L.entry*(1+risk.tp/100)){ ex=c; why='止盈'; }
        else if(c <= L.entry*(1-risk.sl/100)){ ex=c; why='止损'; }
      }else{
        if(c <= L.entry*(1-risk.tp/100)){ ex=c; why='止盈'; }
        else if(c >= L.entry*(1+risk.sl/100)){ ex=c; why='止损'; }
      }
      if(!ex && eod){ ex=c; why='尾盘平T'; }
      if(ex){ closeLot(ex, i, why); acted = true; if(why==='尾盘平T') C.dayFlats++; }
    }
    if(!C.lot && !eod && !last){
      const s = model.sig(i, st, bars, p, cfg, ind, C) || 0;
      if(s === 1 && C.hold <= baseQty) openLot(1, b.c, i, '信号触发');
      else if(s === -1 && C.hold >= baseQty) openLot(-1, b.c, i, '信号触发');
      else if(s!==0) acted = true;
    }
    if(!acted && i%20===0) pushLog(i, 'scan', scanText(i));
    const mtm = C.lot ? C.lot.dir*(b.c - C.lot.entry)*C.lot.qty : 0;
    const eq = C.real + mtm;
    C.equity.push(eq);
    if(eq > C.peak) C.peak = eq;
    const dd = C.peak - eq; if(dd > C.maxDD) C.maxDD = dd;
  }
  function summary(){
    const tr = C.trades, n = tr.length;
    const wins = tr.filter(t=>t.pnl>0), losses = tr.filter(t=>t.pnl<=0);
    const sum = a => a.reduce((x,y)=>x+y,0);
    const gp = sum(wins.map(t=>t.pnl)), gl = Math.abs(sum(losses.map(t=>t.pnl)));
    const avgWin = wins.length? gp/wins.length : 0, avgLoss = losses.length? gl/losses.length : 0;
    const days = groupByDay(bars).length;
    const first = bars[0].c, last = bars[bars.length-1].c;
    const total = C.cash;
    // 稳健性指标：按日累计盈亏、最大连亏、盈利天数占比
    const dayPnl = new Map();
    for(const t of tr){ const d = t.inTime.slice(0,10); dayPnl.set(d, (dayPnl.get(d)||0)+t.pnl); }
    const dayVals = Array.from(dayPnl.values());
    const winDays = dayVals.filter(v=>v>0).length;
    const dMean = dayVals.length? sum(dayVals)/dayVals.length : 0;
    const dSd = dayVals.length? Math.sqrt(dayVals.reduce((s,v)=>s+(v-dMean)*(v-dMean),0)/dayVals.length) : 0;
    let maxConsecLoss = 0, cur = 0;
    for(const t of tr){ if(t.pnl<0){ cur++; if(cur>maxConsecLoss) maxConsecLoss=cur; } else cur=0; }
    return { id:model.id, name:model.name, cat:model.cat, desc:model.desc, params:p,
      ptext: model.ptext?model.ptext(p):'', risk,
      n, winRate: n? wins.length/n*100 : 0,
      payoff: avgLoss>0? avgWin/avgLoss : (avgWin>0?9.9:0),
      ev: n? total/n : 0, total,
      totalPct: (baseQty*first)? total/(baseQty*first)*100 : 0,
      avgWin, avgLoss, profitFactor: gl>0? gp/gl : (gp>0?9.9:0),
      maxDD: C.maxDD, maxDDPct: (baseQty*first)? C.maxDD/(baseQty*first)*100 : 0,
      perDay: days? total/days : 0, days, fees: C.fees, capitalT: tQty*first,
      calmar: C.maxDD>0? total/C.maxDD : (total>0? 9.9:0),
      maxConsecLoss, dayWinRate: dayVals.length? winDays/dayVals.length*100 : 0, stdPerDay: dSd,
      holdPnl: baseQty*(last-first), holdPct: (last/first-1)*100,
      baseQty, tQty, perDay_: days? n/days : 0,
      equity: C.equity, trades: tr, logs: C.logs, winN: wins.length, lossN: losses.length };
  }
  return { model, params:p, state:C, ind, risk, step, run(){ for(let i=0;i<bars.length;i++) step(i); return summary(); }, summary };
}

/* ---------- 参数网格寻优（训练段选参 + 样本外验证，防过拟合） ---------- */
/* 按交易日切分：前段用于参数寻优、后段用于样本外验证，避免"挑历史最高收益"的过拟合 */
function splitBarsByDay(bars, ratio){
  const days = Array.from(new Set(bars.map(b=>b.day))).sort();
  const k = Math.min(days.length-1, Math.ceil(days.length*ratio));
  if(days.length < 4 || k < 1 || k >= days.length) return { train:bars, test:[], split:false };
  const trainSet = new Set(days.slice(0,k));
  const testSet  = new Set(days.slice(k));
  return { train: bars.filter(b=>trainSet.has(b.day)), test: bars.filter(b=>testSet.has(b.day)), split:true };
}
/* 稳健综合评分：净收益 × 样本量置信度 × 收益回撤因子 × 胜率/盈亏比稳定因子 */
function robustScore(r){
  if(!r || r.n < 1) return -Infinity;
  const conf = r.n>=15 ? 1 : r.n>=10 ? 0.9 : r.n>=5 ? 0.75 : r.n>=2 ? 0.55 : 0.3;
  const rdd = r.maxDD > 0 ? Math.min(1, Math.abs(r.total)/r.maxDD) : 1;   // 收益回撤比归一化
  const wr = clamp(r.winRate/50, 0.5, 1.2);                              // 胜率因子(50%为基准)
  const pf = 0.4 + clamp(r.profitFactor, 0, 2.5)/2.5;                    // 盈亏比因子
  return r.total * conf * (0.6 + 0.4*rdd) * wr * pf;
}
function runModelGrid(model, cfg){
  const combos = cartesian(model.space);
  const { train, test, split } = splitBarsByDay(S.bars, 0.7);

  // 1) 训练段：对每个参数组合回测，选稳健评分最高者（而非单看收益）
  let bestP = null, bestSc = -Infinity, trainBest = null;
  for(const p of combos){
    let rt; try{ rt = createSim(train, model, p, cfg).run(); }catch(e){ continue; }
    const sc = robustScore(rt);
    if(sc > bestSc){ bestSc = sc; bestP = p; trainBest = rt; }
  }
  if(!bestP) return null;

  // 2) 样本外验证：用训练段选出的参数在验证段回测
  let oosBest = null;
  if(split && test.length){ try{ oosBest = createSim(test, model, bestP, cfg).run(); }catch(e){ oosBest = null; } }

  // 3) 全段回测（用于展示完整明细与指标）
  let rFull; try{ rFull = createSim(S.bars, model, bestP, cfg).run(); }catch(e){ return null; }
  rFull.variants = combos.length;
  rFull.oos = oosBest ? { split:true, trainDays:groupByDay(train).length, testDays:groupByDay(test).length,
    trainNet: trainBest.total, testNet: oosBest.total, testN: oosBest.n, testWinRate: oosBest.winRate } : { split:false };

  // 最终评分：优先用样本外验证段收益；无样本外时用训练段收益打折（降低过拟合高估）
  const oosNet = oosBest ? oosBest.total : (trainBest.total * (split ? 0.5 : 0.85));
  const baseN = oosBest ? oosBest.n : trainBest.n;
  const conf = baseN>=15 ? 1 : baseN>=10 ? 0.9 : baseN>=5 ? 0.75 : baseN>=2 ? 0.55 : 0.3;
  rFull.score = oosNet * conf;
  return rFull;
}

/* =====================================================================
   构建: 特征 + 全模型寻优回测
   ===================================================================== */
function readCfg(){
  const capital = Math.max(0, +$('setCapital').value || 0);
  const basePct = Math.min(100, Math.max(0, +$('setBasePct').value || 0));
  const tPct    = Math.min(100, Math.max(0, +$('setTPct').value || 0));
  const tp = +$('setTp').value || 0.6;
  const sl = +$('setSl').value || 0.9;
  return {
    capital, basePct, tPct, tp, sl,
    rr: sl > 0 ? tp/sl : 0,
    override: !!($('setOverride') && $('setOverride').checked),
    comm: ((+$('setComm').value) || 2.5)/10000,
    stamp:((+$('setStamp').value)|| 0.5)/1000,
    minFee: 5, transfer: 0.00001,
    slippage: ((+$('setSlip').value) || 0.5)/1000
  };
}
/* 资金 × 仓位% ÷ 价格 → 股数（按 100 股整手向下取整；不足 1 手时按最低 1 手，并标记告警） */
function calcQty(cfg, price){
  const px = price > 0 ? price : 10;
  const lot = v => Math.floor(Math.max(0, v)/100)*100;
  const rb = cfg.capital*cfg.basePct/100/px, rt = cfg.capital*cfg.tPct/100/px;
  const baseQty = lot(rb), tQty = lot(rt);
  return { baseQty: baseQty || 100, tQty: tQty || 100,
           baseShort: baseQty === 0 && rb > 0, tShort: tQty === 0 && rt > 0 };
}
function updateSetHint(){
  const el = $('setHint'); if(!el) return;
  const cfg = readCfg();
  const px = S.bars.length ? S.bars[Math.min(S.idx, S.bars.length-1)].c : 0;
  if(!px){ el.innerHTML = '预计底仓 — 股 · 单笔 — 股 · 赔率 <b>'+cfg.rr.toFixed(2)+'</b>'; return; }
  const q = calcQty(cfg, px);
  let h = '参考价 '+px.toFixed(2)+' → 底仓 <b>'+q.baseQty+'</b>股(约'+Math.round(q.baseQty*px).toLocaleString()+'元) · 单笔T仓 <b>'+q.tQty+'</b>股 · 赔率 <b>'+cfg.rr.toFixed(2)+'</b>';
  if(q.baseShort || q.tShort) h += ' <span style="color:var(--gold)">⚠ 资金不足1手，已按最低100股执行</span>';
  el.innerHTML = h;
}
function buildAll(){
  if(S.bars.length < 50){ toast('数据太少，至少需要 50 根K线'); return; }
  setBtnLoading('btnBuild', true);
  setStatus('正在分析 1 分钟走势特征…');
  setTimeout(()=>{
    try{
      const f = analyzeFeatures(S.bars);
      S.features = f;   // 供 AI 顾问 advContext() 使用（走势画像面板已删除）
      logLine('info','分析','特征提取完成 · 分钟波动率 '+f.volBps.toFixed(1)+'bp · 均值回归 '+f.ac1.toFixed(3)+' · 趋势效率ER '+f.er.toFixed(3)+' · 日均振幅 '+f.avgRange.toFixed(2)+'%');
      setStatus('正在生成并回测 '+MODELS.length+' 套做T模型…');
      const cfg = readCfg();
      const results = [];
      for(const m of MODELS){ const r = runModelGrid(m, cfg); if(r) results.push(r); }
      results.sort((a,b)=> b.score - a.score);
      S.models = results;
      S.sel = results[0] || null;
      renderModels(results);
      if(S.sel) logLine('info','模型','共生成 <b>'+results.length+'</b> 套模型并完成「训练段寻优 + 样本外验证」；最优: <b>'+S.sel.name+'</b> ('+S.sel.ptext+') 累计 '+sgn(S.sel.total,0)+'元'
        + (S.sel.oos && S.sel.oos.split ? ' · 样本外验证收益 '+sgn(S.sel.oos.testNet,0)+'元' : ' · 样本<4个交易日，未分段验证'));
      setStatus('✔ 模型生成完成（'+results.length+' 套）');
      resetReplay();
    }catch(e){ console.error(e); toast('生成失败：'+e.message); logLine('warn','模型','生成失败: '+e.message); setStatus('生成失败'); }
    finally{ setBtnLoading('btnBuild', false); }
  }, 30);
}
function sgn(v,d=0){ const s = v>=0?'+':''; return s + (isFinite(v)?v.toFixed(d):'—'); }
function pcol(v){ return v>0?'var(--green)':v<0?'var(--red)':'var(--text2)'; }

/* =====================================================================
   模型卡片渲染
   ===================================================================== */
function renderModels(list){
  const box = $('modelBody');
  if(!list || !list.length){
    box.innerHTML = '<div class="hint">点击顶部「分析并生成模型」后，这里会列出生成的做T策略及其回测表现。</div>';
    $('modelCount').textContent = '0 个模型';
    return;
  }
  const TOPN = list.length;            // 展示全部已生成的策略
  const shown = list.slice(0, TOPN);
  $('modelCount').textContent = '共 ' + shown.length + ' 套 · 已寻优';
  const bestScore = list[0] ? Math.abs(list[0].total)||1 : 1;
  let h = '';
  shown.forEach((r,ix)=>{
    const isSel = S.sel && S.sel.id===r.id;
    const wr = clamp(r.winRate,0,100);
    const barW = clamp(Math.abs(r.total)/bestScore*100, 3, 100);
    h += '<div class="mcard'+(isSel?' sel':'')+'" data-id="'+r.id+'">'
      + '<div class="mrow">'
      +   (ix===0 ? '<span class="mflag">BEST</span>' : '')
      +   '<span class="mname">'+esc(r.name)+'</span><span class="mcat">'+esc(r.cat)+'</span>'
      +   '<span class="mpar">'+esc(r.ptext)+' · 止盈'+num(r.risk.tp,2)+'%/止损'+num(r.risk.sl,2)+'% · 寻优'+r.variants+'组'
      +     (r.oos && r.oos.split ? ' · <b style="color:var(--purple)">样本外'+sgn(r.oos.testNet,0)+'元</b>' : '')
      +   '</span>'
      +   '<span class="mtotal" style="color:'+pcol(r.total)+'">'+sgn(r.total,0)+'元</span>'
      + '</div>'
      + '<div class="mrow"><span class="mgrid">'
      +   cell('胜率', num(r.winRate,1)+'%', r.winRate>=50?'var(--green)':'var(--gold)')
      +   cell('盈亏比', (r.payoff>=9?'∞':num(r.payoff,2)), r.payoff>=1.5?'var(--green)':'var(--gold)')
      +   cell('做T次数', r.n, 'var(--cyan)')
      +   cell('收益回撤比', (r.calmar>=9?'∞':num(r.calmar,2)), r.calmar>=1?'var(--green)':'var(--gold)')
      +   cell('最大回撤', '-'+num(r.maxDD,0), 'var(--red)')
      +   cell('日均收益', sgn(r.perDay,0)+'元', pcol(r.perDay))
      + '</span>'
      + '<span class="spark"><i style="width:'+barW.toFixed(0)+'%;background:linear-gradient(90deg,'+(r.total>=0?'var(--green),var(--cyan)':'var(--red),var(--purple)')+')"></i></span>'
      + '</div>'
      + '</div>';
  });
  box.innerHTML = h;
  Array.from(box.querySelectorAll('.mcard')).forEach(c=>{
    c.onclick = ()=>{
      const r = S.models.find(x=>x.id===c.dataset.id);
      if(!r) return;
      S.sel = r; renderModels(S.models); resetReplay();
      logLine('info','模型','切换策略 → <b>'+r.name+'</b> ('+r.ptext+')');
    };
  });
  function cell(l,v,col){ return '<div class="mcell"><div class="l">'+l+'</div><div class="n" style="color:'+col+'">'+v+'</div></div>'; }
}

function toggleModelExpand(btn){
  const g = $('mainGrid');
  const on = g.classList.toggle('eng-expand');
  btn.textContent = on ? '⤡ 收起' : '⤢ 展开';
  setTimeout(()=>{ if(chart) chart.resize(); }, 60);
}

/* =====================================================================
   K线图表
   ===================================================================== */
let chart = null, chartInited = false;
function initChart(){
  if(typeof echarts === 'undefined'){ setStatus('⚠ 图表库(ECharts CDN)加载失败，请联网后刷新'); return; }
  if(chartInited){ chart && chart.resize(); return; }
  const el = $('kchart');
  if(!el || !el.clientWidth) { setTimeout(initChart, 60); return; }
  chart = echarts.init(el, null, { devicePixelRatio: window.devicePixelRatio || 1 });
  chartInited = true;
  window.addEventListener('resize', ()=>{ chart && chart.resize(); });
}
function drawChart(){
  if(!chart) return;
  const bars = S.bars, lastIdx = bars.length-1;
  // 起点显示50根K线：至少渲染到第50根，此后随回放推进形成50根滑动窗口
  const end = clamp(Math.max(S.idx, Math.min(49, lastIdx)), 0, lastIdx);
  const ind = S.sim ? S.sim.ind : null;
  const cats=[], k=[], ma=[], vw=[];
  for(let i=0;i<=end;i++){
    const b = bars[i];
    cats.push(b.t.slice(5,16));
    k.push([b.o, b.c, b.l, b.h]);
    ma.push(ind && ind.ma20[i]!=null ? +ind.ma20[i].toFixed(2) : '-');
    vw.push(ind && ind.vwap[i]!=null ? +ind.vwap[i].toFixed(2) : '-');
  }
  const buyPts=[], sellPts=[];
  if(S.sim){
    for(const t of S.sim.state.trades){
      if(t.outI > end) continue;
      const mark = (dir, idx, price)=>{ (dir===1?buyPts:sellPts).push([idx, price]); };
      mark(t.dir, t.inI, t.entry);
      mark(-t.dir, t.outI, t.exit);
    }
    const L = S.sim.state.lot;
    if(L && L.i <= end && end < bars.length) (L.dir===1?buyPts:sellPts).push([L.i, L.entry]);
  }
  chart.setOption({
    animation:false, backgroundColor:'transparent',
    tooltip:{ trigger:'axis', axisPointer:{type:'cross'}, backgroundColor:'rgba(22,27,34,.96)',
      borderColor:'rgba(88,166,255,.35)', borderWidth:1, textStyle:{color:'#c9d1d9',fontSize:10}, confine:true,
      formatter: ps=>{ const p = ps.find(x=>x.seriesName==='K'); if(!p) return '';
        const b = bars[p.dataIndex]; if(!b) return '';
        return '<b>'+b.t+'</b><br/>开 '+b.o.toFixed(2)+'  高 '+b.h.toFixed(2)+'<br/>低 '+b.l.toFixed(2)+'  收 '+b.c.toFixed(2)
          +'<br/>量 '+fmtAmt(b.v)+'  额 '+fmtAmt(b.a); } },
    grid:{left:54,right:16,top:16,bottom:26},
    xAxis:{type:'category',data:cats,axisTick:{show:false},axisLine:{lineStyle:{color:'rgba(255,255,255,.12)'}},
       axisLabel:{color:'#8b949e',fontSize:9},splitLine:{show:false}},
    yAxis:{scale:true,splitLine:{lineStyle:{color:'rgba(255,255,255,.05)'}},axisLabel:{color:'#8b949e',fontSize:9},axisLine:{show:false}},
    dataZoom:[{type:'inside',xAxisIndex:[0],startValue:Math.max(0,end-49),endValue:end}],
    series:[
      {name:'K',type:'candlestick',data:k,barWidth:'64%',
       itemStyle:{color:'#3fb950',color0:'#f85149',borderColor:'#3fb950',borderColor0:'#f85149'}},
      {name:'MA20',type:'line',data:ma,symbol:'none',smooth:true,lineStyle:{width:1,color:'#d2991d',opacity:.85}},
      {name:'VWAP',type:'line',data:vw,symbol:'none',smooth:true,lineStyle:{width:1,color:'#39d2c0',opacity:.8}},
      {name:'买',type:'scatter',data:buyPts,symbol:'triangle',symbolSize:10,
       itemStyle:{color:'#3fb950',borderColor:'#0d1117',borderWidth:1},z:10},
      {name:'卖',type:'scatter',data:sellPts,symbol:'triangle',symbolRotate:180,symbolSize:10,
       itemStyle:{color:'#f85149',borderColor:'#0d1117',borderWidth:1},z:10}
    ]
  }, { notMerge:false, lazyUpdate:true, silent:true });
}
function renderChart(){
  initChart();
  drawChart();
}

/* =====================================================================
   信号指示灯（做T信号滚轮） + 日志走马灯
   ===================================================================== */
const stripHtml = s => String(s==null?'':s).replace(/<[^>]*>/g,'');
const SLOT_FACES = [
  { id:'idle', txt:'空仓待机', cls:'sig-idle', ico:'○' },
  { id:'buy',  txt:'买入做T', cls:'sig-buy',  ico:'▲' },
  { id:'hold', txt:'持T仓中', cls:'sig-hold', ico:'◆' },
  { id:'sell', txt:'卖出做T', cls:'sig-sell', ico:'▼' }
];
const SLOT_SETS = 5;
const SLOT_H = 68, SLOT_WIN = 88;
const SLOT_OFF = (SLOT_WIN - SLOT_H) / 2;
const SLOT_ACT = { buy:['买入做T','buy'], sell:['卖出做T','sell'], profit:['止盈平仓','win'], loss:['止损平仓','loss'] };

function initSlot(){
  const strip = $('slotStrip'); if(!strip) return;
  const fill = id=>{ const el=$(id); if(!el) return; const C=['#3fb950','#f85149','#39d2c0','#d2991d','#58a6ff']; let h=''; for(let i=0;i<18;i++) h+='<span class="slot-light" style="--c:'+C[i%C.length]+';--i:'+i+'"></span>'; el.innerHTML=h; };
  fill('slotLightsTop'); fill('slotLightsBottom');
  let h = '';
  for(let s=0;s<SLOT_SETS;s++) for(const f of SLOT_FACES) h += '<div class="slot-item '+f.cls+'"><span class="ico">'+f.ico+'</span>'+f.txt+'</div>';
  strip.innerHTML = h;
  const start = Math.floor(SLOT_SETS/2)*4;
  S.slotCur = start; S.lastState = null; S._lastActionKey = -1;
  strip.style.transition = 'none';
  strip.style.transform = 'translateY(' + (SLOT_OFF - start*SLOT_H) + 'px)';
  void strip.offsetHeight;
  strip.style.transition = '';
  $('slotValue').textContent = '空仓待机';
  $('slotValue').className = 'slot-readout-value sig-idle';
  $('slotAction').textContent = '待机中';
  $('slotAction').className = 'slot-action none';
  $('slotHistory').innerHTML = '';
}
function spinSlot(sig){
  const strip = $('slotStrip'); if(!strip) return;
  const idx = SLOT_FACES.findIndex(f=>f.id===sig);
  const N = strip.children.length;
  let cur = (S.slotCur==null) ? Math.floor(SLOT_SETS/2)*4 : S.slotCur;
  let delta = (idx - (cur % 4) + 4) % 4;
  if(delta === 0) delta = 4;
  let next = cur + delta;
  if(next > N - 2){
    strip.style.transition = 'none';
    const mid = Math.floor(SLOT_SETS/2)*4;
    next = mid + idx;
    strip.style.transform = 'translateY(' + (SLOT_OFF - next*SLOT_H) + 'px)';
    void strip.offsetHeight;
    strip.style.transition = '';
  }
  S.slotCur = next;
  strip.style.transform = 'translateY(' + (SLOT_OFF - next*SLOT_H) + 'px)';
}
function flashAction(kind, text){
  const a = $('slotAction'); if(!a) return;
  const m = SLOT_ACT[kind];
  if(!m){ a.textContent = stripHtml(text).slice(0,40); a.className = 'slot-action none'; return; }
  a.textContent = m[0] + ' · ' + stripHtml(text).slice(0,26);
  a.className = 'slot-action ' + m[1];
  const w = $('slotWindow');
  if(w){ w.classList.remove('jack'); void w.offsetWidth; w.classList.add('jack'); }
}
function pushHistory(kind){
  const h = $('slotHistory'); if(!h) return;
  const cls = {buy:'buy', sell:'sell', profit:'win', loss:'loss'}[kind] || 'win';
  h.insertAdjacentHTML('afterbegin', '<span class="slot-dot '+cls+'"></span>');
  while(h.children.length > 18) h.removeChild(h.lastChild);
}
function updateSignal(){
  if(!$('slotStrip')) return;
  const state = (S.sim && S.sim.state.lot) ? 'hold' : 'idle';
  const sub = (S.sim && S.sim.state.lot) ? (S.sim.state.lot.dir===1?'做多':'做空') : '待机';
  if(state !== S.lastState){ S.lastState = state; spinSlot(state); }
  const v = $('slotValue');
  if(state==='hold'){ v.textContent = '持T仓 · '+sub; v.className = 'slot-readout-value sig-hold'; }
  else { v.textContent = '空仓待机'; v.className = 'slot-readout-value sig-idle'; }
  if(S.sim){
    const logs = S.sim.state.logs;
    for(let k=logs.length-1;k>=0;k--){
      const e = logs[k];
      if(e.i > S.idx) continue;
      if(e.kind==='buy'||e.kind==='sell'||e.kind==='profit'||e.kind==='loss'){
        if(k !== S._lastActionKey){ S._lastActionKey = k; flashAction(e.kind, e.text); pushHistory(e.kind); }
        break;
      }
    }
  }
}
function updateMarquee(){
  const el = $('logMarqueeInner'); if(!el) return;
  let txt = '';
  const simLogs = (S.sim && S.sim.state.logs) ? S.sim.state.logs : [];
  let cand = null;
  for(let i=simLogs.length-1;i>=0;i--){ if(simLogs[i].i <= S.idx){ cand = simLogs[i]; break; } }
  if(cand) txt = '[' + ((KIND_TAG[cand.kind]||[''])[0]) + '] ' + stripHtml(cand.text);
  else if(S.ulog.length){ const l = S.ulog[S.ulog.length-1]; txt = '[' + l.tag + '] ' + stripHtml(l.text); }
  else txt = '系统就绪 · 输入股票代码并抓取数据开始复盘';
  if(el.textContent !== txt){
    el.textContent = txt;
    el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
  }
}

/* =====================================================================
   UI 辅助
   ===================================================================== */
S.ulog = [];
let _toastTimer = null;
function toast(msg){
  let el = document.getElementById('toastBox');
  if(!el){
    el = document.createElement('div');
    el.id = 'toastBox';
    el.style.cssText = 'position:fixed;left:50%;bottom:82px;transform:translateX(-50%);z-index:9999;'
      + 'background:var(--panel,#161b22);border:1px solid var(--border,rgba(48,54,61,.9));color:#c9d1d9;font-size:11px;'
      + 'padding:8px 16px;border-radius:3px;box-shadow:0 4px 20px rgba(0,0,0,.5);opacity:0;'
      + 'transition:opacity .25s;pointer-events:none;max-width:70vw;text-align:center;line-height:1.7';
    document.body.appendChild(el);
  }
  el.innerHTML = msg;
  el.style.opacity = '1';
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(()=>{ el.style.opacity = '0'; }, 2800);
}
function setStatus(msg){ const el = $('dataStatus'); if(el) el.textContent = msg; }
function setBtnLoading(id, on){
  const b = $(id); if(!b) return;
  b.classList.toggle('loading', !!on);
  b.disabled = !!on;
}
function renderSrcChips(chips){
  const box = $('srcChips'); if(!box) return;
  box.innerHTML = chips.map(c=>'<span class="srcchip '+(c.ok?'on':'err')+'">'+esc(c.n)+' '+(c.ok?('✔'+c.c):'✕')+'</span>').join('');
}
function openModal(title, html){
  $('modalTitle').innerHTML = title;
  $('modalBody').innerHTML = html;
  $('modal').classList.add('show');
}
function closeModal(){ $('modal').classList.remove('show'); }
$('modal') && ($('modal').onclick = e=>{ if(e.target.id === 'modal') closeModal(); });

function copyTxt(t, btn){
  const done = ()=>{ const o = btn.textContent; btn.textContent = '✓ 已复制'; setTimeout(()=>{ btn.textContent = o; }, 1200); };
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(t).then(done).catch(()=>fallbackCopy(t, done));
  } else { fallbackCopy(t, done); }
}
function fallbackCopy(t, done){
  const ta = document.createElement('textarea'); ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try{ document.execCommand('copy'); done(); }catch(e){}
  document.body.removeChild(ta);
}
function showContact(){
  openModal('专业量化交流',
    `<div style="text-align:center;padding:4px 0 2px">
      <div style="font-size:14px;color:var(--text);font-weight:700">日内做T量化器 · Intraday Quant</div>
      <div style="color:var(--text2);font-size:10.5px;line-height:1.7;margin:4px 0 10px">1 分钟级策略生成与回测演示 · 代码开源可查</div>
      <div style="display:flex;justify-content:center;align-items:stretch;gap:12px;margin:0 auto 20px">
        <div style="position:relative;width:min(190px,46vw);padding:0;background:transparent;border-radius:16px;box-shadow:0 12px 30px rgba(0,0,0,.5)">
          <img src="wechat-qr.png" alt="QQ群二维码" style="display:block;width:100%;height:auto;border-radius:16px">
          <span style="position:relative;display:table;margin:9px auto 0;white-space:nowrap;background:linear-gradient(90deg,#12b7f5,#0a84ff);color:#fff;font-size:9px;padding:3px 9px;border-radius:999px">QQ扫码 · WGG股票量化VIP群</span>
        </div>
        <div style="position:relative;width:min(165px,40vw);border-radius:16px;overflow:hidden;box-shadow:0 12px 30px rgba(0,0,0,.5)">
          <img src="pro-software.jpg" alt="本人自制实战专业量化软件" style="display:block;width:100%;height:100%;object-fit:contain">
          <span style="position:absolute;left:50%;transform:translateX(-50%);bottom:10px;white-space:nowrap;background:linear-gradient(90deg,#12b7f5,#0a84ff);color:#fff;font-size:11px;padding:4px 12px;border-radius:999px;box-shadow:0 3px 10px rgba(0,0,0,.35)">本人自制实战专业量化软件</span>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:7px;margin:-8px 0 14px">
        <a href="https://b23.tv/bprFPZA" target="_blank" rel="noopener" style="display:block;text-align:center;padding:10px;border-radius:8px;font-size:12px;font-weight:700;letter-spacing:.3px;text-decoration:none;color:#fff;background:linear-gradient(100deg,#12b7f5,#0a84ff);box-shadow:0 6px 16px rgba(18,183,245,.3)">B站看教学视频 →</a>
      </div>
      <div style="text-align:left;padding:9px 11px;border-radius:10px;background:rgba(88,166,255,.08);border:1px solid rgba(88,166,255,.24);margin-bottom:9px">
        <b style="display:block;font-size:11.5px;color:var(--text)">想体验专业量化？</b>
        <span style="display:block;margin-top:4px;font-size:9.5px;line-height:1.65;color:var(--text2)">扫码交流，免费体验专业量化。</span>
      </div>
      <div style="text-align:left;padding:9px 11px;border-radius:10px;background:rgba(7,193,96,.06);border:1px solid rgba(7,193,96,.18);margin-bottom:10px;font-size:10px;line-height:1.7;color:var(--text2)">
        <div>✓ 开源代码可查，回测过程可复现</div>
        <div>✓ 可交流策略研究与回测方法（历史案例，仅供研究）</div>
        <div>✓ 如后续提供投顾类服务，由持牌方在合规前提下开展</div>
      </div>
      <div style="font-size:8.5px;line-height:1.65;color:var(--dim)">本项目为开源技术演示，不构成荐股；如需投顾类服务请核验对方持牌资质。本页面不构成任何投资建议，历史回测不代表未来收益，市场有风险。</div>
    </div>`);
}

function showExportMenu(){
  if(!curModel()) return;
  openModal('导出量化策略',
    '<div class="export-row">'
    + '<button class="btn sm" onclick="expJson();closeModal()">JSON</button>'
    + '<button class="btn sm" onclick="expPy();closeModal()">Python</button>'
    + '<button class="btn sm" onclick="expCsv();closeModal()">交易CSV</button>'
    + '<button class="btn sm gold" onclick="expTxt();closeModal()">说明书</button>'
    + '</div>'
    + '<div class="export-row" style="padding-top:0"><button class="btn sm green" style="width:100%" onclick="showAdvisor()">🗒 AI 策略顾问</button></div>'
    + '<div class="export-row" style="padding-top:0"><button class="btn sm" style="width:100%" onclick="showLongDataHelp()">📖 更长历史数据代码</button></div>'
  );
}

/* =====================================================================
   日志流
   ===================================================================== */
const KIND_TAG = {
  day:['日','lg-info'], buy:['买','lg-buy'], sell:['卖','lg-sell'],
  profit:['盈','lg-buy'], loss:['亏','lg-sell'], scan:['判','lg-dim'],
  info:['讯','lg-info'], warn:['警','lg-warn'], data:['据','lg-info'],
  model:['模','lg-info'], replay:['放','lg-info'], done:['终','lg-info']
};
function clockStr(){ const d=new Date(); return pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds()); }
function logRow(i, t, kind, tag, text){
  const k = KIND_TAG[kind] || ['·','lg-dim'];
  const bg = (i % 2 === 0) ? 'rgba(88,166,255,.10)' : 'rgba(248,81,73,.10)';
  return '<div style="background:'+bg+'"><span class="ts">['+esc(t)+']</span> <span class="tg '+k[1]+'">'+esc(tag||k[0])+'</span> '+text+'</div>';
}
function clearLog(){ S.ulog = []; const b=$('logBody'); if(b) b.innerHTML=''; }
function logLine(kind, tag, text){
  S.ulog.push({ kind, tag, text, t:clockStr() });
  if(S.ulog.length > 400) S.ulog.splice(0, S.ulog.length-400);
  renderLog();
  updateMarquee();
}
function renderLog(){
  const box = $('logBody'); if(!box) return;
  const only = S.tradeOnly;
  const isTrade = k => (k==='buy'||k==='sell'||k==='profit'||k==='loss');
  let h = '';
  let li = 0;
  for(const e of S.ulog){
    if(only && !isTrade(e.kind)) continue;
    h += logRow(li++, e.t, e.kind, e.tag, e.text);
  }
  const simLogs = (S.sim && S.sim.state.logs) ? S.sim.state.logs : [];
  for(const e of simLogs){
    if(e.i > S.idx) continue;
    if(only && !isTrade(e.kind)) continue;
    h += logRow(li++, String(e.t).slice(11,16), e.kind, (KIND_TAG[e.kind]||['·'])[0], e.text);
  }
  box.innerHTML = h || '<div class="hint">暂无日志。抓取数据并生成模型后，这里会实时输出每一步的判断依据。</div>';
  box.scrollTop = box.scrollHeight;
}
function setLogFilter(only){
  S.tradeOnly = only;
  $('logFilterAll').classList.toggle('on', !only);
  $('logFilterTrade').classList.toggle('on', only);
  renderLog();
}

/* =====================================================================
   账户统计 / 成交明细
   ===================================================================== */
function bnum(v, d=0){ return '<span style="color:'+pcol(v)+'">'+sgn(v,d)+'</span>'; }
function renderStats(sim){
  const g = $('statGrid'); if(!g) return;
  if(!S.sel || !S.bars.length){ g.innerHTML = ''; return; }
  const st = sim ? sim.state : null;
  const trs = st ? st.trades : [];
  const n = trs.length;
  const wins = trs.filter(t=>t.pnl>0).length;
  const cash = st ? st.real : 0;
  const boxes = [
    ['做T净收益', bnum(cash,0)+'<span style="font-size:12px;color:var(--text2)"> 元</span>'],
    ['胜率', '<span style="color:'+(n&&wins/n>=0.5?'var(--green)':'var(--gold)')+'">'+(n? (wins/n*100).toFixed(1):'0.0')+'<span style="font-size:12px">%</span></span>']
  ];
  g.innerHTML = boxes.map(b=>'<div class="sbox big"><div class="l">'+b[0]+'</div><div class="n">'+b[1]+'</div></div>').join('');
}
function renderTrades(list){
  const w = $('tradesWrap'); if(!w) return;
  if(!list || !list.length){
    w.innerHTML = '<div class="hint" style="padding:8px 10px">回放开始后逐笔记录做T成交。</div>';
    return;
  }
  const rows = list.slice().reverse();
  let h = '<table class="trades-t"><thead><tr><th>方向</th><th>入场</th><th>出场</th><th>股数</th>'
    + '<th>盈亏(元)</th><th>幅度</th><th>时长</th><th>平仓原因</th></tr></thead><tbody>';
  for(const t of rows){
    const up = t.pnl >= 0, col = up ? 'var(--green)' : 'var(--red)';
    h += '<tr>'
      + '<td style="color:'+(t.dir===1?'var(--gold)':'var(--purple)')+'">'+(t.dir===1?'正T·买':'反T·卖')+'</td>'
      + '<td>'+t.entry.toFixed(2)+'</td><td>'+t.exit.toFixed(2)+'</td><td>'+t.qty+'</td>'
      + '<td class="tn" style="color:'+col+'">'+sgn(t.pnl,0)+'</td>'
      + '<td style="color:'+col+'">'+(t.ret>=0?'+':'')+t.ret.toFixed(2)+'%</td>'
      + '<td>'+t.minutes+' 分</td>'
      + '<td style="color:var(--text2)">'+esc(t.why)+'</td></tr>';
  }
  h += '</tbody></table>';
  w.innerHTML = h;
}

/* =====================================================================
   动画回放引擎 (1 - 100 倍速 / 单步 / 重置)
   ===================================================================== */
const PACE = 620;              // ×1 速度下每根K线的毫秒数
function updatePlayUI(){ const b = $('btnPlay'); if(b) b.innerHTML = S.playing ? '❚❚' : '▶'; }
function updateSpeedUI(){
  $('speedRange').value = S.speed;
  $('speedRange').style.setProperty('--pct', ((S.speed-1)/99*100).toFixed(1)+'%');
  $('spdOut').textContent = '×' + S.speed;
  Array.from($('spdChips').children).forEach(c=> c.classList.toggle('on', +c.dataset.s === S.speed));
}
function setSpeed(v){ S.speed = clamp(Math.round(+v||1), 1, 100); updateSpeedUI(); }
function updateBadge(){
  const bars = S.bars;
  if(!bars.length) return;
  const b = bars[S.idx] || bars[0];
  const ind = S.sim ? S.sim.ind : null;
  const ref = (ind && ind.dayOpen && ind.dayOpen[S.idx]) ? ind.dayOpen[S.idx] : bars[0].c;
  const chg = (b.c/ref - 1)*100, dh = b.c - ref;
  const col = chg > 0 ? 'var(--green)' : chg < 0 ? 'var(--red)' : 'var(--text)';
  $('pbPrice').textContent = b.c.toFixed(2);
  $('pbPrice').style.color = col;
  $('pbChg').textContent = (chg>=0?'+':'') + chg.toFixed(2) + '%   ' + (dh>=0?'+':'') + dh.toFixed(2);
  $('pbChg').style.color = col;
  $('pbTime').textContent = b.t;
  $('progressInner').style.width = ((S.idx+1)/bars.length*100).toFixed(2) + '%';
  $('idxOut').textContent = (S.idx+1) + ' / ' + bars.length + '   ' + (b.hm||'');
}
function doPause(){
  S.playing = false;
  if(S.raf){ cancelAnimationFrame(S.raf); S.raf = null; }
  updatePlayUI();
}
function doPlay(){
  if(!S.bars.length){ toast('请先抓取或导入 1 分钟数据'); return; }
  if(!S.sel){ toast('请先点击「⚙ 分析并生成模型」'); return; }
  if(S.idx >= S.bars.length-1) resetReplay();
  S.playing = true; S.lastTs = 0; S.acc = 0;
  updatePlayUI();
  S.raf = requestAnimationFrame(playLoop);
}
function playLoop(ts){
  if(!S.playing) return;
  if(!S.lastTs) S.lastTs = ts;
  const dt = Math.min(140, ts - S.lastTs);
  S.lastTs = ts;
  S.acc += dt * S.speed / PACE;
  const n = Math.floor(S.acc);
  if(n > 0){ S.acc -= n; advance(n); }
  updateBadge();
  if(S.playing) S.raf = requestAnimationFrame(playLoop);
}
function advance(n){
  if(!S.sim || S.simDone || !S.bars.length) return;
  const last = S.bars.length - 1;
  let moved = 0;
  while(n-- > 0 && S.idx < last){ S.idx++; S.sim.step(S.idx); moved++; }
  if(moved){
    const now = performance.now();
    if(now - (S._tChart||0) > 55){ S._tChart = now; renderChart(); updateSignal(); updateMarquee(); }
    if(now - (S._tLog||0) > 140){
      S._tLog = now;
      renderLog();
      renderTrades(S.sim.state.trades);
      renderStats(S.sim);
    }
  }
  if(S.idx >= last) finishReplay();
}
function finishReplay(){
  if(S.simDone) return;
  S.simDone = true;
  doPause();
  if(S.sim){
    renderChart(); updateBadge(); renderLog();
    renderTrades(S.sim.state.trades); renderStats(S.sim);
    updateSignal(); updateMarquee();
    const sm = S.sim.summary();
    logLine('done','完成','演练结束 · 做T <b>'+sm.n+'</b> 次 · 胜率 <b>'+sm.winRate.toFixed(1)+'%</b> · 做T净收益 '
      + '<b>'+sgn(sm.total,0)+'元</b> · 最大回撤 '+sm.maxDD.toFixed(0)+'元 · 累计费用 '+sm.fees.toFixed(0)+'元');
    setStatus('✔ 演练完成 · 做T '+sm.n+' 次 · 净收益 '+sgn(sm.total,0)+'元');
  }
}
function resetReplay(){
  doPause();
  S.idx = 0; S.acc = 0; S.simDone = false; S._tChart = 0; S._tLog = 0;
  S.sim = null;
  S.lastState = null; S._lastActionKey = -1;
  if(S.sel && S.bars.length){
    const model = MODELS.find(m=>m.id === S.sel.id);
    if(model){
      try{
        S.sim = createSim(S.bars, model, S.sel.params, readCfg());
        S.sim.step(0);
      }catch(e){ console.error(e); S.sim = null; toast('回放初始化失败：'+e.message); }
    }
  }
  updatePlayUI(); updateSpeedUI(); updateBadge();
  if(!S.bars.length){
    $('progressInner').style.width = '0%';
    $('idxOut').textContent = '— / —';
    $('pbPrice').textContent = '—'; $('pbChg').textContent = '—'; $('pbTime').textContent = '—';
  }
  $('chartTip').textContent = S.sel ? (S.sel.name + ' · ' + (S.sel.ptext||'')) : '—';
  renderChart();
  renderLog();
  renderTrades(S.sim ? S.sim.state.trades : []);
  renderStats(S.sim);
  updateSignal(); updateMarquee();
  if(S.sel && S.sim) logLine('replay','回放','载入策略 <b>'+esc(S.sel.name)+'</b>（'+esc(S.sel.ptext||'')+'）· 止盈 '+num(S.sel.risk.tp,2)+'% / 止损 '+num(S.sel.risk.sl,2)+'% · 点击 ▶ 开始演练');
}
function resetPlaybackUI(){
  doPause();
  S.idx = 0; S.acc = 0; S.simDone = false; S._tChart = 0; S._tLog = 0;
  updatePlayUI(); updateSpeedUI();
  const bars = S.bars;
  $('progressInner').style.width = '0%';
  $('idxOut').textContent = bars.length ? ('1 / ' + bars.length) : '— / —';
  if(bars.length) updateBadge();
  else { $('pbPrice').textContent='—'; $('pbChg').textContent='—'; $('pbTime').textContent='—'; }
  $('chartTip').textContent = '—';
}
function doStep(){
  if(!S.bars.length) return;
  if(!S.sel){ toast('请先点击「⚙ 分析并生成模型」'); return; }
  if(S.idx >= S.bars.length-1) resetReplay();
  doPause();
  advance(1);
  renderChart(); updateBadge(); renderLog();
  renderTrades(S.sim ? S.sim.state.trades : []);
  renderStats(S.sim);
  updateSignal(); updateMarquee();
}

/* =====================================================================
   策略导出
   ===================================================================== */
function dl(name, text, mime){
  const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); }, 400);
}
function stampName(){
  const d = new Date();
  return pad(d.getFullYear(),4)+pad(d.getMonth()+1)+pad(d.getDate())+'_'+pad(d.getHours())+pad(d.getMinutes());
}
function curModel(){
  if(!S.sel){ toast('请先生成并选择一套模型'); return null; }
  const m = MODELS.find(x=>x.id === S.sel.id);
  if(!m){ toast('未找到策略定义'); return null; }
  return m;
}
function strategyPayload(){
  const m = curModel();
  const cfg = readCfg();
  const q = calcQty(cfg, S.bars.length ? S.bars[0].c : 0);
  return {
    engine: '日内做T量化器 v1.0',
    generated: new Date().toISOString(),
    instrument: { code:S.meta.code, name:S.meta.name, source:S.meta.src, bars:S.bars.length, days:S.meta.days, from:S.meta.from, to:S.meta.to },
    strategy: {
      id:m.id, name:m.name, category:m.cat, description:m.desc,
      params:S.sel.params, paramText:S.sel.ptext,
      stopProfit_pt:S.sel.risk.tp, stopLoss_pt:S.sel.risk.sl,
      riskReward:+(S.sel.risk.tp/(S.sel.risk.sl||1)).toFixed(3),
      capital:cfg.capital, basePct:cfg.basePct, tPct:cfg.tPct,
      baseQty:q.baseQty, tQty:q.tQty,
      override:cfg.override
    },
    cost: { commission:((+$('setComm').value)||2.5)/10000, minFee:5, stamp:((+$('setStamp').value)||0.5)/1000, transfer:0.00001, slippage:((+$('setSlip').value)||0.5)/1000 },
    backtest: {
      trades:S.sel.n, winRate:+S.sel.winRate.toFixed(2), payoff:+S.sel.payoff.toFixed(2), ev:+S.sel.ev.toFixed(2),
      netProfit:+S.sel.total.toFixed(2), netProfitPct:+S.sel.totalPct.toFixed(3),
      maxDrawdown:+S.sel.maxDD.toFixed(2), maxDrawdownPct:+S.sel.maxDDPct.toFixed(3),
      profitFactor:+S.sel.profitFactor.toFixed(2), fees:+S.sel.fees.toFixed(2),
      calmar:+S.sel.calmar.toFixed(2), maxConsecLoss:S.sel.maxConsecLoss, dayWinRate:+S.sel.dayWinRate.toFixed(1),
      perDay:+S.sel.perDay.toFixed(2), days:S.sel.days, candidates:S.sel.variants,
      outOfSample: S.sel.oos || null
    },
    trades: S.sel.trades.map(t=>({
      dir:t.dir===1?'long':'short', inTime:t.inTime, outTime:t.outTime,
      entry:+t.entry.toFixed(3), exit:+t.exit.toFixed(3), qty:t.qty,
      pnl:+t.pnl.toFixed(2), retPct:+t.ret.toFixed(3), minutes:t.minutes, reason:t.why
    }))
  };
}
function expJson(){
  const m = curModel(); if(!m) return;
  dl(S.meta.code+'_'+m.id+'_'+stampName()+'.json', JSON.stringify(strategyPayload(), null, 2), 'application/json');
  toast('已导出策略 JSON');
  logLine('info','导出','策略 JSON 已导出 ('+esc(m.name)+')');
}
function expCsv(){
  const m = curModel(); if(!m) return;
  const rows = [['方向','入场时间','出场时间','入场价','出场价','股数','盈亏(元)','幅度(%)','持仓分钟','平仓原因']];
  for(const t of S.sel.trades){
    rows.push([ (t.dir===1?'正T·买':'反T·卖'), t.inTime, t.outTime, t.entry.toFixed(3), t.exit.toFixed(3),
      t.qty, t.pnl.toFixed(2), t.ret.toFixed(3), t.minutes, t.why ]);
  }
  const csv = '\ufeff' + rows.map(r=>r.map(x=>'"'+String(x).replace(/"/g,'""')+'"').join(',')).join('\r\n');
  dl(S.meta.code+'_'+m.id+'_trades_'+stampName()+'.csv', csv, 'text/csv;charset=utf-8');
  toast('已导出交易明细 CSV');
  logLine('info','导出','交易明细 CSV 已导出（'+S.sel.trades.length+' 笔）');
}
function expPy(){
  const m = curModel(); if(!m) return;
  const p = S.sel.params;
  const _cfg = readCfg();
  const _q = calcQty(_cfg, S.bars.length ? S.bars[0].c : 0);
  const py = `# -*- coding: utf-8 -*-
"""
日内做T量化器 · 策略回测脚本（由「日内做T量化器」自动导出）
=====================================================================
策略名称 : ${m.name}  (id: ${m.id})
策略类别 : ${m.cat}
策略说明 : ${m.desc}
策略参数 : ${JSON.stringify(p)}
历史标的 : ${S.meta.name} ${S.meta.code}  样本 ${S.bars.length} 根 / ${S.meta.days} 个交易日 (${S.meta.from} ~ ${S.meta.to})
回测结果 : 做T ${S.sel.n} 次 · 胜率 ${S.sel.winRate.toFixed(1)}% · 净收益 ${S.sel.total.toFixed(0)} 元 · 最大回撤 ${S.sel.maxDD.toFixed(0)} 元
导出时间 : ${new Date().toLocaleString('zh-CN')}

用法:
    pip install pandas numpy
    准备 1 分钟 CSV（列名: time,open,high,low,close,volume；time 形如 2026-09-18 09:31:00）
    python strategy.py bars.csv
"""
import sys
import numpy as np
import pandas as pd

STRATEGY = "${m.id}"
PARAMS   = ${JSON.stringify(p)}
CAPITAL  = ${_cfg.capital}      # 初始资金(元)
BASE_PCT = ${_cfg.basePct}      # 底仓仓位 %
T_PCT    = ${_cfg.tPct}      # 单笔T仓 %
BASE_QTY = ${_q.baseQty}      # 底仓(股) = 资金 × 底仓% ÷ 价格
T_QTY    = ${_q.tQty}       # 每笔T仓(股) = 资金 × T仓% ÷ 价格
TP       = ${+$('setTp').value||0.6}         # 目标收益 %
SL       = ${+$('setSl').value||0.9}         # 止损 %
RR       = ${(_cfg.rr).toFixed(3)}        # 赔率 R = 目标收益 / 止损
COMM     = ${((+$('setComm').value)||2.5)/10000}   # 佣金
MIN_FEE  = 5.0        # 最低佣金
STAMP    = ${((+$('setStamp').value)||0.5)/1000}   # 印花税(卖出)
TRANSFER = 1e-05      # 过户费


def load(path):
    df = pd.read_csv(path)
    df.columns = [str(c).strip().lower() for c in df.columns]
    tcol = next(c for c in ('time', 'datetime', 'date', 'day') if c in df.columns)
    df['time'] = pd.to_datetime(df[tcol])
    df = df.sort_values('time').drop_duplicates('time')
    df['day'] = df['time'].dt.strftime('%Y-%m-%d')
    df['hm']  = df['time'].dt.strftime('%H:%M')
    df = df[(df['hm'] >= '09:30') & (df['hm'] <= '15:00')]
    return df.reset_index(drop=True)


def minute_of_day(hm):
    x = int(hm[:2]) * 60 + int(hm[3:5])
    if x > 11 * 60 + 90:
        x -= 90
    return x


def _rsi(a, n):
    r = np.full(len(a), np.nan)
    g = l = 0.0
    for i in range(1, len(a)):
        d = a[i] - a[i - 1]
        up, dn = (d if d > 0 else 0.0), (-d if d < 0 else 0.0)
        if i <= n:
            g += up; l += dn
            if i == n:
                g /= n; l /= n
                r[i] = 100.0 if l == 0 else 100 - 100 / (1 + g / l)
        else:
            g = (g * (n - 1) + up) / n
            l = (l * (n - 1) + dn) / n
            r[i] = 100.0 if l == 0 else 100 - 100 / (1 + g / l)
    return r


def build_ind(df):
    c = df['close']
    out = {'c': c.values, 'v': df['volume'].values, 'day': df['day'].values,
           'ma': {}, 'sd': {}, 'hh': {}, 'll': {}, 'rsi': {}}
    for n in (5, 7, 10, 14, 20, 21, 30, 45, 60):
        out['ma'][n] = c.rolling(n).mean().values
        out['sd'][n] = c.rolling(n).std(ddof=0).values
        out['rsi'][n] = _rsi(c.values, n)
    for n in (10, 20, 30, 45, 60):
        out['hh'][n] = c.rolling(n).max().values
        out['ll'][n] = c.rolling(n).min().values
    out['vm20'] = df['volume'].rolling(20).mean().values
    tp = (df['high'] + df['low'] + df['close']) / 3
    gp = df.groupby('day')
    pv = (tp * df['volume']).groupby(df['day']).cumsum()
    vv = df['volume'].groupby(df['day']).cumsum().replace(0, np.nan)
    out['vwap'] = (pv / vv).values
    out['dayopen'] = gp['open'].transform('first').values
    out['mod'] = np.array([minute_of_day(x) for x in df['hm'].values])
    return out


def opening_range(df, w):
    hi = np.full(len(df), np.nan); lo = np.full(len(df), np.nan)
    for _, g in df.groupby('day'):
        idx = g.index.values
        if len(idx) <= w:
            continue
        seg = g.iloc[:w]
        hi[idx[w:]] = seg['high'].max(); lo[idx[w:]] = seg['low'].min()
    return hi, lo


def signal(i, df, ind, st):
    p = PARAMS; c = ind['c'][i]
    if STRATEGY == 'grid':
        if c <= st['anchor'] * (1 - p['g'] / 100): return 1
        if c >= st['anchor'] * (1 + p['g'] / 100): return -1
        return 0
    if STRATEGY == 'ma_rev':
        ma, sd = ind['ma'][p['n']][i], ind['sd'][p['n']][i]
        if np.isnan(ma) or not sd: return 0
        z = (c - ma) / sd
        return 1 if z <= -p['k'] else (-1 if z >= p['k'] else 0)
    if STRATEGY == 'boll':
        ma, sd = ind['ma'][p['n']][i], ind['sd'][p['n']][i]
        if np.isnan(ma) or np.isnan(sd): return 0
        return 1 if c <= ma - p['m'] * sd else (-1 if c >= ma + p['m'] * sd else 0)
    if STRATEGY == 'rsi':
        r = ind['rsi'][p['n']][i]
        if np.isnan(r): return 0
        return 1 if r <= p['lo'] else (-1 if r >= p['hi'] else 0)
    if STRATEGY == 'vwap':
        vw = ind['vwap'][i]
        if np.isnan(vw) or vw <= 0: return 0
        d = (c - vw) / vw * 100
        return 1 if d <= -p['k'] else (-1 if d >= p['k'] else 0)
    if STRATEGY == 'mom':
        n = p['n']
        if i == 0 or np.isnan(ind['hh'][n][i - 1]): return 0
        return 1 if c > ind['hh'][n][i - 1] else (-1 if c < ind['ll'][n][i - 1] else 0)
    if STRATEGY == 'orb':
        h, l = st['orb_hi'][i], st['orb_lo'][i]
        if np.isnan(h): return 0
        return 1 if c >= h * (1 + p['k'] / 100) else (-1 if c <= l * (1 - p['k'] / 100) else 0)
    if STRATEGY == 'vpdiv':
        n = p['n']
        if i == 0 or np.isnan(ind['hh'][n][i - 1]) or np.isnan(ind['vm20'][i]): return 0
        v, vm = ind['v'][i], ind['vm20'][i]
        if c >= ind['hh'][n][i - 1] and v < p['vd'] * vm: return -1
        if c <= ind['ll'][n][i - 1] and v < p['vd'] * vm: return 1
        return 0
    if STRATEGY == 'late':
        vw = ind['vwap'][i]
        if np.isnan(vw) or vw <= 0: return 0
        if ind['mod'][i] < 14 * 60 - p['t']: return 0
        d = (c - vw) / vw * 100
        return 1 if d <= -p['k'] else (-1 if d >= p['k'] else 0)
    return 0


def backtest(df):
    ind = build_ind(df)
    st = {'anchor': float(df['close'].iloc[0]),
          'orb_hi': np.full(len(df), np.nan), 'orb_lo': np.full(len(df), np.nan)}
    if STRATEGY == 'orb':
        st['orb_hi'], st['orb_lo'] = opening_range(df, PARAMS['w'])

    def buy_fee(a):  return max(a * COMM, MIN_FEE) + a * TRANSFER
    def sell_fee(a): return max(a * COMM, MIN_FEE) + a * TRANSFER + a * STAMP

    c, day = ind['c'], ind['day']
    n = len(df)
    cash, hold, lot = 0.0, BASE_QTY, None
    trades, equity = [], []

    for i in range(n):
        price = c[i]
        last = (i == n - 1)
        eod = last or (day[i + 1] != day[i])
        if lot is not None:
            L, ex, why = lot, None, ''
            if L['dir'] == 1:
                if price >= L['entry'] * (1 + TP / 100): ex, why = price, '止盈'
                elif price <= L['entry'] * (1 - SL / 100): ex, why = price, '止损'
            else:
                if price <= L['entry'] * (1 - TP / 100): ex, why = price, '止盈'
                elif price >= L['entry'] * (1 + SL / 100): ex, why = price, '止损'
            if ex is None and eod: ex, why = price, '尾盘平T'
            if ex is not None:
                q = L['qty']
                if L['dir'] == 1:
                    f = sell_fee(q * ex); hold -= q; cash += q * ex - f
                    pnl = (ex - L['entry']) * q - L['fee'] - f
                else:
                    f = buy_fee(q * ex); hold += q; cash -= q * ex + f
                    pnl = (L['entry'] - ex) * q - L['fee'] - f
                trades.append({'dir': L['dir'], 'in': L['time'], 'out': str(df['time'].iloc[i]),
                               'entry': L['entry'], 'exit': ex, 'qty': q, 'pnl': pnl, 'why': why})
                lot = None
        if lot is None and not eod and not last:
            s = signal(i, df, ind, st)
            if s == 1 and hold <= BASE_QTY:
                q = T_QTY; a = q * price; f = buy_fee(a)
                hold += q; cash -= a + f
                lot = {'dir': 1, 'qty': q, 'entry': price, 'fee': f, 'time': str(df['time'].iloc[i])}
            elif s == -1 and hold >= BASE_QTY:
                q = T_QTY; a = q * price; f = sell_fee(a)
                hold -= q; cash += a - f
                lot = {'dir': -1, 'qty': q, 'entry': price, 'fee': f, 'time': str(df['time'].iloc[i])}
            if lot is not None and STRATEGY == 'grid':
                st['anchor'] = price
        mtm = 0.0 if lot is None else lot['dir'] * (price - lot['entry']) * lot['qty']
        equity.append(cash + mtm)

    eq = np.array(equity)
    peak = np.maximum.accumulate(eq)
    dd = float((peak - eq).max()) if len(eq) else 0.0
    n_ = len(trades)
    wins = [t for t in trades if t['pnl'] > 0]
    return {
        'bars': n, 'days': int(df['day'].nunique()), 'trades': n_,
        'win_rate': round(len(wins) / n_ * 100, 2) if n_ else 0.0,
        'net_profit': round(cash, 2), 'max_drawdown': round(dd, 2),
        'profit_factor': round(sum(t['pnl'] for t in wins) / max(1e-9, abs(sum(t['pnl'] for t in trades if t['pnl'] <= 0))), 2),
        'final_hold': int(hold),
    }, trades


if __name__ == '__main__':
    path = sys.argv[1] if len(sys.argv) > 1 else 'bars.csv'
    data = load(path)
    result, trades = backtest(data)
    print('=' * 62)
    print(' 策略: ${m.name} (${m.id})   参数: ${JSON.stringify(p)}')
    print(' 样本: %d 根 / %d 个交易日' % (result['bars'], result['days']))
    print('-' * 62)
    for k, v in result.items():
        print(' %-14s : %s' % (k, v))
    print('=' * 62)
    if trades:
        pd.DataFrame(trades).to_csv('trades_${m.id}.csv', index=False, encoding='utf-8-sig')
        print(' 交易明细已写入 trades_${m.id}.csv')
`;
  dl(S.meta.code+'_'+m.id+'_strategy_'+stampName()+'.py', py, 'text/x-python;charset=utf-8');
  toast('已导出 Python 回测脚本');
  logLine('info','导出','Python 回测脚本已导出 ('+esc(m.name)+')');
}
function expTxt(){
  const m = curModel(); if(!m) return;
  const cfg = readCfg();
  const q = calcQty(cfg, S.bars.length ? S.bars[0].c : 0);
  const L = [];
  L.push('日内做T量化器 · 策略说明书');
  L.push('=================================================');
  L.push('生成时间 : ' + new Date().toLocaleString('zh-CN'));
  L.push('标的     : ' + S.meta.name + ' ' + S.meta.code);
  L.push('数据     : ' + S.bars.length + ' 根 1 分钟K线 / ' + S.meta.days + ' 个交易日 (' + S.meta.from + ' ~ ' + S.meta.to + ')');
  L.push('数据来源 : ' + S.meta.src);
  L.push('');
  L.push('【一、策略】');
  L.push('名称     : ' + m.name + '（' + m.id + '）');
  L.push('类别     : ' + m.cat);
  L.push('逻辑     : ' + m.desc);
  L.push('参数     : ' + (S.sel.ptext || JSON.stringify(S.sel.params)));
  L.push('参数网格 : ' + S.sel.variants + ' 组候选，已按“累计做T收益 × 样本置信度”寻优');
  L.push('');
  L.push('【二、交易与风控】');
  L.push('初始资金   : ' + cfg.capital + ' 元');
  L.push('底仓仓位   : ' + cfg.basePct + '%  →  ' + q.baseQty + ' 股');
  L.push('单笔T仓    : ' + cfg.tPct + '%  →  ' + q.tQty + ' 股');
  L.push('目标收益   : ' + num(S.sel.risk.tp,2) + '%');
  L.push('止损       : ' + num(S.sel.risk.sl,2) + '%');
  L.push('赔率 R     : ' + num(S.sel.risk.tp/(S.sel.risk.sl||1),2) + '  (目标收益 / 止损)');
  L.push('强制执行   : 每个交易日尾盘（最后一根K线）无条件平掉T仓，保持底仓不变');
  L.push('交易时段   : 09:30-11:30 / 13:00-15:00（过滤集合竞价）');
  L.push('');
  L.push('【三、成本假设】');
  L.push('佣金 : ' + num((+$('setComm').value)||2.5,2) + ' 万分之（单边，最低5元）');
  L.push('印花税 : ' + num((+$('setStamp').value)||0.5,2) + ' 千分之（仅卖出）');
  L.push('滑点 : ' + num((+$('setSlip').value)||0.5,2) + ' 千分之（买卖各一侧，已计入成交价）');
  L.push('过户费 : 0.001%（双边）');
  L.push('');
  L.push('【四、历史回测】');
  L.push('做T次数   : ' + S.sel.n);
  L.push('胜率      : ' + num(S.sel.winRate,1) + '%   (' + S.sel.winN + ' 胜 / ' + S.sel.lossN + ' 负)');
  L.push('盈亏比    : ' + (S.sel.payoff>=9?'∞':num(S.sel.payoff,2)) + '   (均盈 ' + num(S.sel.avgWin,1) + ' / 均亏 ' + num(S.sel.avgLoss,1) + ')');
  L.push('单笔期望  : ' + sgn(S.sel.ev,1) + ' 元');
  if(S.sel.oos && S.sel.oos.split) L.push('样本外验证 : ' + sgn(S.sel.oos.testNet,0) + ' 元（后 ' + S.sel.oos.testDays + ' 个交易日，做T ' + S.sel.oos.testN + ' 次）');
  L.push('做T净收益 : ' + sgn(S.sel.total,0) + ' 元  (' + sgn(S.sel.totalPct,2) + '% 相对底仓市值)');
  L.push('日均收益  : ' + sgn(S.sel.perDay,0) + ' 元 / 天');
  L.push('最大回撤  : -' + num(S.sel.maxDD,0) + ' 元  (' + num(S.sel.maxDDPct,2) + '%)');
  L.push('收益回撤比 : ' + (S.sel.calmar>=9?'∞':num(S.sel.calmar,2)));
  L.push('最大连亏  : ' + S.sel.maxConsecLoss + ' 笔');
  L.push('盈利天数占比 : ' + num(S.sel.dayWinRate,1) + '%');
  L.push('累计费用  : ' + num(S.sel.fees,0) + ' 元');
  L.push('同期底仓  : ' + sgn(S.sel.holdPnl,0) + ' 元 (' + sgn(S.sel.holdPct,2) + '%)');
  L.push('');
  L.push('【五、交易明细】');
  L.push('方向  入场时间          出场时间          入场    出场    股数   盈亏    原因');
  for(const t of S.sel.trades){
    L.push((t.dir===1?'正T ': '反T ')+t.inTime.padEnd(18)+t.outTime.padEnd(18)
      + t.entry.toFixed(2).padStart(7)+t.exit.toFixed(2).padStart(8)+String(t.qty).padStart(7)
      + sgn(t.pnl,0).padStart(8)+'  '+t.why);
  }
  L.push('');
  L.push('【六、风险提示】');
  L.push('1. 本策略基于历史 1 分钟数据回测，实盘受流动性、滑点、涨跌停与停牌影响，收益可能显著偏离。');
  L.push('2. 做T仅使用 T 仓资金，务必保留底仓并控制单日做T次数，避免在单边趋势中反复逆势。');
  L.push('3. 回测未包含滑点；建议实盘按“回测收益 × 0.6~0.7”保守估计。');
  L.push('4. 本工具仅用于研究与复盘，不构成任何投资建议。');
  dl(S.meta.code+'_'+m.id+'_策略说明_'+stampName()+'.txt', L.join('\r\n'));
  toast('已导出策略说明书');
  logLine('info','导出','策略说明书已导出 ('+esc(m.name)+')');
}
function showLongDataHelp(){
  const code = 'import akshare as ak\nimport pandas as pd\n\n# pip install akshare pandas\n# 获取 20 个交易日 1 分钟 K 线（东方财富）\ndf = ak.stock_zh_a_hist_min_em(\n    symbol="' + (($('codeInp').value.replace(/[^0-9]/g,'')) || '600519') + '",\n    start_date="2026-08-20 09:30:00",\n    end_date="2026-09-19 15:00:00",\n    period="1",\n    adjust=""\n)\ndf = df.rename(columns={"时间":"time","开盘":"open","最高":"high","最低":"low","收盘":"close","成交量":"volume","成交额":"amount"})\ndf[["time","open","high","low","close","volume"]].to_csv("bars.csv", index=False, encoding="utf-8-sig")\nprint("已导出", len(df), "根 -> bars.csv")\n\n# 然后在复盘器中点击「📂 导入CSV/JSON」载入 bars.csv\n# CSV 列名需包含: time, open, high, low, close, volume';
  const html = '<h4>为什么需要本地抓取？</h4>'
    + '<ul><li>免费公开行情源（新浪/东财/腾讯）的 <b>1 分钟</b> 历史通常只保留 5~7 个交易日；</li>'
    + '<li>想要 10 / 15 / 20 天的 1 分钟数据用于训练与回测，请用下面的本地脚本抓取后导入。</li></ul>'
    + '<h4>本地 Python 抓取（推荐 akshare，免费）</h4>'
    + '<pre class="code">pip install akshare pandas</pre>'
    + '<pre class="code">' + esc(code) + '</pre>'
    + '<h4>导入要求</h4>'
    + '<ul><li>文件格式：<code>CSV</code>（UTF-8）或 <code>JSON</code>（数组）</li>'
    + '<li>必需列：<code>time, open, high, low, close, volume</code>；也支持中文表头 <code>时间/开盘/最高/最低/收盘/成交量</code></li>'
    + '<li>时间格式：<code>2026-09-18 09:31:00</code>；本工具会自动过滤 09:30-11:30 / 13:00-15:00 之外的记录</li>'
    + '<li>导入后点击「⚙ 分析并生成模型」即可重新寻优回测</li></ul>'
    + '<h4>无 Python 环境的替代方案</h4>'
    + '<ul><li>使用行情软件（同花顺/通达信）导出 1 分钟数据为 CSV；</li>'
    + '<li>或直接使用在线抓取的 5~7 天数据做复盘演练（本工具已自动支持）。</li></ul>';
  openModal('📖 获取更长历史 1 分钟数据', html);
}

/* =====================================================================
   模拟行情降级（离线 / 行情源不可用时，保证功能可演示）
   ===================================================================== */
function mockBars(code, days){
  const out = [];
  let price = +(8 + ((parseInt(String(code).slice(-2),10)||10) * 0.9)).toFixed(2);
  const today = new Date();
  for(let d=days-1; d>=0; d--){
    const dt = new Date(today.getTime() - d*86400000);
    const wd = dt.getDay();
    if(wd===0 || wd===6) continue;
    const day = dt.getFullYear()+'-'+pad(dt.getMonth()+1)+'-'+pad(dt.getDate());
    price = +(price*(1 + (Math.random()-0.5)*0.024)).toFixed(2);
    const drift = (Math.random()-0.5)*0.0035;
    for(const seg of [['09:30',121],['13:00',121]]){
      const t0 = (+seg[0].slice(0,2))*60 + (+seg[0].slice(3,5));
      for(let k=0;k<seg[1];k++){
        const mins = t0 + k;
        const hm = pad(Math.floor(mins/60)) + ':' + pad(mins%60);
        const o = price;
        const c = +(o*(1 + drift + Math.sin(k/17)*0.0011 + (Math.random()-0.5)*0.0034)).toFixed(2);
        const h = +(Math.max(o,c)*(1+Math.random()*0.0008)).toFixed(2);
        const l = +(Math.min(o,c)*(1-Math.random()*0.0008)).toFixed(2);
        const v = Math.round(300 + Math.random()*900);
        out.push(mkBar(day+' '+hm, o, h, l, c, v, Math.round(v*c*100)));
        price = c;
      }
    }
  }
  return dedupeSort(out);
}

/* =====================================================================
    AI 策略顾问（OpenAI 兼容接口，配置仅存本地浏览器）
   ===================================================================== */
const ADV_LS = { cfg:'t1k_advcfg', chat:'t1k_advchat' };
let ADV_CHAT = [];

function advLoadChat(){
  try{ ADV_CHAT = JSON.parse(localStorage.getItem(ADV_LS.chat) || '[]') || []; }catch(e){ ADV_CHAT = []; }
}
function advSaveChat(){ try{ localStorage.setItem(ADV_LS.chat, JSON.stringify(ADV_CHAT.slice(-40))); }catch(e){} }
function advEsc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

/* 把当前标的的量化画像整理成上下文，喂给 AI */
function advContext(){
  const f = S.features, P = [];
  P.push('标的：' + (S.meta.name||'未知') + ' ' + (S.meta.code||''));
  P.push('样本：' + S.bars.length + ' 根 1 分钟K线 / ' + S.meta.days + ' 个交易日（' + S.meta.from + ' ~ ' + S.meta.to + '），来源 ' + (S.meta.src||'—'));
  if(S.bars.length) P.push('最新价：' + S.bars[S.bars.length-1].c.toFixed(2));
  if(f){
    P.push('分钟波动率：' + f.volBps.toFixed(1) + ' bp');
    P.push('日均振幅：' + f.avgRange.toFixed(2) + '%');
    P.push('一阶自相关（<0 偏均值回归，>0 偏动量延续）：' + f.ac1.toFixed(3));
    P.push('趋势效率 ER：' + f.er.toFixed(3) + '（≥0.3 偏趋势，<0.3 偏震荡）');
    P.push('量价相关：' + f.vpCorr.toFixed(3));
    P.push('日均成交额：' + fmtAmt(f.avgAmt));
    P.push('日均做T波动次数：' + f.swingPerDay.toFixed(1) + ' 次');
  }
  const cfg = readCfg();
  P.push('当前参数：初始资金 ' + cfg.capital + ' 元 / 底仓 ' + cfg.basePct + '% / 单笔T仓 ' + cfg.tPct + '% / 目标收益 ' + cfg.tp + '% / 止损 ' + cfg.sl + '% / 赔率 R=' + cfg.rr.toFixed(2));
  if(S.sel) P.push('回测寻优最优模型：' + S.sel.name + '（' + S.sel.ptext + '），做T ' + S.sel.n + ' 次 · 胜率 ' + S.sel.winRate.toFixed(1) + '% · 净收益 ' + S.sel.total.toFixed(0) + ' 元 · 最大回撤 ' + S.sel.maxDD.toFixed(0) + ' 元');
  return P.join('\n');
}

const ADV_SYS = '你是一名精通A股T+0（做T）交易与量化回测的策略顾问。用户在用「日内做T量化器」分析个股。'
  + '请基于给定的分钟级统计画像，给出简洁、可执行的策略方向建议：'
  + '① 该股更适合正T（先买后卖）还是反T（先卖后买），或都不适合；'
  + '② 推荐使用的做T模型类型（均值回归/布林/RSI/VWAP/动量/开盘区间/量价背离/尾盘）及理由；'
  + '③ 止损、目标收益、赔率与仓位的具体建议参数；'
  + '④ 主要风险提示。用中文，分点作答，避免废话，不要承诺收益。';

function advRender(){
  const box = $('advChat'); if(!box) return;
  if(!ADV_CHAT.length){
    box.innerHTML = '<div class="adv-msg sys">还没有对话。点击「问 AI 要建议」会先带上当前个股的量化画像，也可以直接提问，例如：“这只票适合做正T还是反T？给我一套止损/目标收益参数。”</div>';
    return;
  }
  box.innerHTML = ADV_CHAT.map(m=>'<div class="adv-msg '+m.role+'">'+(m.role==='user'?'▸ ':'')+advEsc(m.text)+'</div>').join('');
  box.scrollTop = box.scrollHeight;
}
function advPush(role, text){
  ADV_CHAT.push({ role, text });
  advSaveChat(); advRender();
}

function showAdvisor(){
  const key = (window.QF && QF.llm && QF.llm.getKey) ? QF.llm.getKey() : '';
  const html =
    '<div class="adv-wrap">'
    + '<div class="sethint" style="padding:0 0 2px">AI 会自动带上当前个股的量化画像（波动率 / 均值回归 / 趋势效率等）作为上下文；请求经本机 <code>/api/llm</code> 代理，Key 使用「设置」中保存的 DeepSeek Key' + (key ? '（已检测到 Key）' : '（尚未配置，请先到「设置」填写）') + '。</div>'
    + '<div class="adv-chat" id="advChat"></div>'
    + '<div class="adv-send"><input class="inp" id="advInput" placeholder="问点什么…（留空直接点右侧按钮，让 AI 给出策略方向建议）">'
    + '<button class="btn sm green" id="advSend">发送</button></div>'
    + '<div class="export-row" style="padding:0"><button class="btn sm" id="advClear" style="width:100%">清空对话</button></div>'
    + '</div>';
  openModal('🗒 AI 策略顾问', html);
  $('advInput').addEventListener('keydown', e=>{ if(e.key === 'Enter'){ e.preventDefault(); advSend(); } });
  $('advSend').onclick = advSend;
  $('advClear').onclick = ()=>{ ADV_CHAT = []; advSaveChat(); advRender(); };
  advLoadChat(); advRender();
}

async function advSend(){
  const inp = $('advInput'); if(!inp) return;
  const q = (inp.value || '').trim();
  const userText = q || '请基于当前个股画像，给出做T策略方向建议（正T/反T、推荐模型、止损/目标收益/赔率/仓位）。';
  advPush('user', userText);
  advPush('sys', '正在请求模型…');
  inp.value = '';
  const msgs = [{ role:'system', content:ADV_SYS }, { role:'user', content:'【个股画像】\n' + advContext() }];
  for(const m of ADV_CHAT.slice(0, -2)){
    if(m.role === 'user') msgs.push({ role:'user', content:m.text });
    else if(m.role === 'ai') msgs.push({ role:'assistant', content:m.text });
  }
  msgs.push({ role:'user', content:userText });
  const pending = ADV_CHAT[ADV_CHAT.length-1];
  try{
    const key = (window.QF && QF.llm && QF.llm.getKey) ? QF.llm.getKey() : '';
    const headers = { 'Content-Type': 'application/json' };
    if(key) headers['x-deepseek-key'] = key;
    const res = await fetch('/api/llm', {
      method:'POST', headers: headers,
      body: JSON.stringify({ messages: msgs, model:'deepseek-chat', temperature:0.7, max_tokens:2048, json:false })
    });
    const data = await res.json();
    if(!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
    const txt = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if(!txt) throw new Error('返回内容为空');
    pending.text = String(txt).trim(); advSaveChat(); advRender();
    logLine('info','AI顾问','已获取策略方向建议（deepseek-chat）');
  }catch(err){
    pending.text = '请求失败：' + err.message + '\n（常见原因：未配置 DeepSeek Key / Key 错误 / 余额不足 / 服务未启动）';
    pending.role = 'sys'; advSaveChat(); advRender();
    console.warn('[AI顾问]', err);
  }
}

/* =====================================================================
   事件绑定 / 初始化
   ===================================================================== */
function bindEvents(){
  $('btnFetch').onclick = doFetch;
  $('btnBuild').onclick = buildAll;
  $('btnImport').onclick = ()=> $('fileInp').click();
  $('fileInp').onchange = e=>{ const f = e.target.files && e.target.files[0]; if(f) doImport(f); e.target.value = ''; };
  $('tparamToggle').onclick = ()=>{
    const row = $('tparamRow'), caret = $('tparamCaret');
    if(!row) return;
    const show = row.style.display === 'none';
    row.style.display = show ? '' : 'none';
    if(caret) caret.textContent = show ? '▲' : '▼';
  };
  $('btnApplySet').onclick = ()=>{
    if(!S.bars.length){ toast('请先抓取或导入数据'); return; }
    if(!S.sel){ toast('请先生成模型'); return; }
    const c = readCfg();
    logLine('info','参数','应用新参数 · 资金 '+c.capital+'元 / 底仓 '+c.basePct+'% / 单笔T仓 '+c.tPct+'% / 目标收益 '+c.tp+'% / 止损 '+c.sl+'% / 赔率 R='+c.rr.toFixed(2)+(c.override?' · 统一覆盖所有模型':' · 各模型自带风控'));
    buildAll();
  };
  // 参数联动：改「目标收益 / 止损」自动算赔率；改赔率反算目标收益；提示行实时刷新
  const syncRrFromTpSl = ()=>{
    const tp = +$('setTp').value || 0, sl = +$('setSl').value || 0;
    if(sl > 0) $('setRr').value = (tp/sl).toFixed(2);
    updateSetHint();
  };
  $('setTp').oninput = syncRrFromTpSl;
  $('setSl').oninput = syncRrFromTpSl;
  $('setRr').oninput = ()=>{
    const r = +$('setRr').value || 0, sl = +$('setSl').value || 0;
    if(r > 0 && sl > 0) $('setTp').value = (r*sl).toFixed(2);
    updateSetHint();
  };
  ['setCapital','setBasePct','setTPct'].forEach(id=>{ const el = $(id); if(el) el.oninput = updateSetHint; });
  $('btnExport').onclick = showExportMenu;
  $('btnPlay').onclick = ()=> S.playing ? doPause() : doPlay();
  $('btnStep').onclick = doStep;
  $('btnReset').onclick = ()=>{ if(!S.bars.length) return; resetReplay(); setStatus('已重置回放'); };
  $('speedRange').oninput = e=> setSpeed(e.target.value);
  $('spdChips').onclick = e=>{ const c = e.target.closest('.chip'); if(c) setSpeed(c.dataset.s); };
  $('logFilterAll').onclick = ()=> setLogFilter(false);
  $('logFilterTrade').onclick = ()=> setLogFilter(true);
  $('codeInp').addEventListener('keydown', e=>{ if(e.key === 'Enter') doFetch(); });
  document.addEventListener('keydown', e=>{
    const v = document.getElementById('view-intraday');
    if(!v || !v.classList.contains('active')) return;
    if(e.code === 'Space' && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)){ e.preventDefault(); S.playing ? doPause() : doPlay(); }
  });
}
function initAll(){
  bindEvents();
  updateSpeedUI(); updatePlayUI(); resetPlaybackUI();
  clearLog(); renderLog(); renderStats(null); renderTrades([]);
  initSlot();
  updateSignal(); updateMarquee();
  updateSetHint();
  initChart();
  setTimeout(()=>{ initChart(); chart && chart.resize(); }, 120);
  logLine('info','系统','内核就绪 · 数据源: 本机 /api/kline (1分钟) + 模拟降级 · 支持 CSV/JSON 导入');
  logLine('info','系统','操作流程: ① 输入股票代码 → ② 抓取1分钟K线 → ③ 分析并生成模型 → ④ 播放演练 / 单步 / 100倍速 → ⑤ 导出策略');
  setTimeout(()=>{ if(!S.bars.length && $('codeInp').value) doFetch(); }, 400);
}
/* ---------------- 挂载到目标项目（QuantForge） ---------------- */
let tqInited = false;
function activate(){
  if(!tqInited){ tqInited = true; initAll(); }
  else setTimeout(()=>{ if(chart){ chart.resize(); renderChart(S.idx); } }, 80);
}
window.closeModal = closeModal;
window.toggleModelExpand = toggleModelExpand;
window.expJson = expJson;
window.expPy = expPy;
window.expCsv = expCsv;
window.expTxt = expTxt;
window.showAdvisor = showAdvisor;
window.showLongDataHelp = showLongDataHelp;
window.QF = window.QF || {};
QF.tquant = { activate };

})();
