/*
 * QuantForge · 量化作战大屏引擎
 * 分时 K 线（canvas）/ 实时盈亏演示 / 净值曲线 / AI 信号流
 */
(function () {
  'use strict';
  const QF = (window.QF = window.QF || {});
  const $ = (s) => document.querySelector(s);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const REDUCE = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const MONO = '10px "Cascadia Code", Consolas, monospace';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad2 = (n) => String(n).padStart(2, '0');
  const clockStr = () => { const d = new Date(); return [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad2).join(':'); };

  const PRE = 1486.0;        // 昨收（演示基准）
  const TOTAL = 241;         // 分时分钟数
  const PREFILL = 150;       // 初始推演进度（约 13:29）
  const CAPITAL = 1000000;   // 演示本金
  const STOCK = { code: '600519', name: '贵州茅台' }; // 未选择策略结果时的默认演示标的
  const TF_LABEL = { m5: '5min', day: '日线' };
  const DEMO_STEP = 78;      // 一键演示：每根 K 线回放间隔（ms）

  const fmtMoney = (n) => (n >= 0 ? '+' : '-') + '¥' + Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtPct = (x, d) => (x >= 0 ? '+' : '') + x.toFixed(d == null ? 2 : d) + '%';
  const fmtPx = (x) => x.toFixed(2);
  const fmtVol = (v) => (v >= 10000 ? (v / 10000).toFixed(2) + '万' : String(Math.round(v)));

  function buildTimes() {
    const out = [];
    const range = (h0, m0, h1, m1) => {
      let t = h0 * 60 + m0; const end = h1 * 60 + m1;
      for (; t <= end; t++) out.push(pad2(Math.floor(t / 60)) + ':' + pad2(t % 60));
    };
    range(9, 30, 11, 30);  // 121
    range(13, 1, 15, 0);   // 120
    return out;
  }

  /* ---------------- 数据推演 ---------------- */
  let times = buildTimes();
  let bars = [], idx = 0, price = PRE, trend = 0;
  let nav = 1, dayOpenNav = 1, peak = 1, dd = 0, trades = 12, wins = 8;
  let eqHist = [];
  /* 一键演示状态：IDLE（模拟推演）→ LOADING（拉真实行情+回测）→ REPLAY（逐根回放）→ DONE */
  let refPrice = PRE;          // 涨跌参照：模拟=昨收，演示=首根开盘
  let demoMode = false, demo = null, demoState = 'IDLE';
  let target = null;          // 当前选中的策略结果 { strat, res, codes, theme? }：一键演示优先回放它
  const tfOf = (strat) => (strat && (strat.timeframe === 'm5' || strat.style === 't0') ? 'm5' : 'day');
  let replayTimer = 0, simTimers = [], pulseTimer = 0;
  let demoSeq = 0;             // 演示请求令牌：选择变更/停止时作废未完成的异步加载
  let origTickerHtml = null;
  let simBarSub = '', simPnlSub = '';

  /* 时间轴标签：模拟=分时 HH:MM；演示=真实 5m K 线 MM-DD HH:MM */
  const tLabel = (i) => (demoMode && bars[i] && bars[i].t ? String(bars[i].t).slice(5, 16) : (times[i] || ''));

  function makeBar(prev, i) {
    trend = clamp(trend + (Math.random() - 0.5) * 0.00003, -0.00028, 0.00028);
    const drift = trend + (Math.random() - 0.5) * 0.0019 + 0.000012;
    const o = prev;
    const c = Math.max(PRE * 0.8, o * (1 + drift));
    const h = Math.max(o, c) * (1 + Math.random() * 0.0009);
    const l = Math.min(o, c) * (1 - Math.random() * 0.0009);
    const v = Math.round((900 + Math.random() * 1500) * (1 + Math.abs(drift) * 800) * (i < 15 ? 2.2 : i > 228 ? 1.5 : 1));
    return { o, h, l, c, v };
  }
  function seedDay() {
    bars = []; trend = 0.00005;
    let p = PRE;
    for (let i = 0; i < PREFILL; i++) { const b = makeBar(p, i); bars.push(b); p = b.c; }
    idx = bars.length - 1; price = bars[idx].c;
  }
  function seedEquity() {
    nav = 1; eqHist = []; dayOpenNav = 1.02;
    for (let i = 0; i < 48; i++) {
      const t = i / 47;
      nav = Math.max(0.9, 1 + 0.028 * t + Math.sin(i * 0.42) * 0.0022 + Math.sin(i * 0.17 + 1) * 0.0015);
      eqHist.push(nav);
    }
    peak = Math.max.apply(null, eqHist);
    nav = eqHist[eqHist.length - 1];
    dd = (nav / peak - 1) * 100;
  }

  /* ---------------- DOM 绘制 ---------------- */
  function paintQuote() {
    const pEl = $('#ckPrice'); if (!pEl) return;
    const chgPct = (price - refPrice) / refPrice * 100;
    const up = chgPct >= 0;
    pEl.textContent = fmtPx(price);
    $('#ckChg').textContent = (up ? '+' : '') + fmtPx(price - refPrice) + ' ' + fmtPct(chgPct);
    const q = pEl.parentElement;
    q.classList.toggle('up', up); q.classList.toggle('down', !up);
  }
  /* AIAIAIA 风格：数字缓动（缓出 1-(1-p)^3）+ 变化闪烁 */
  let pnlShown = 0, pnlTarget = 0, pnlRaf = 0;
  function flashPulse(el) {
    if (!el || REDUCE) return;
    el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse');
  }
  function tweenPnl(to, dur) {
    pnlTarget = to;
    if (pnlRaf) return;                       // 已有补间在跑：自动追踪最新目标
    const t0 = performance.now(), start = pnlShown, d = dur || 480;
    const step = (now) => {
      const p = Math.min(1, (now - t0) / d);
      const e = 1 - Math.pow(1 - p, 3);
      pnlShown = start + (pnlTarget - start) * e;
      const el = $('#ckPnl');
      if (el) el.textContent = fmtMoney(p === 1 ? pnlTarget : pnlShown);
      if (p < 1) { pnlRaf = requestAnimationFrame(step); }
      else { pnlRaf = 0; pnlShown = pnlTarget; if (el) el.textContent = fmtMoney(pnlTarget); }
    };
    pnlRaf = requestAnimationFrame(step);
  }
  function paintPnl(animate) {
    const box = $('#ckPnl'); if (!box) return;
    const pnl = CAPITAL * (nav - 1);
    const up = pnl >= 0;
    const panel = box.closest('.ck-pnl');
    if (animate && demoMode && !REDUCE) {
      tweenPnl(pnl, 460);
    } else {
      if (pnlRaf) { cancelAnimationFrame(pnlRaf); pnlRaf = 0; }
      pnlShown = pnl; box.textContent = fmtMoney(pnl);
    }
    panel.classList.toggle('up', up); panel.classList.toggle('down', !up);
    $('#ckPnlPct').textContent = fmtPct((nav - 1) * 100);
    $('#ckPnlToday').textContent = (demoMode ? '区间 ' : '今日 ') + fmtPct((nav / dayOpenNav - 1) * 100);
    $('#ckNav').textContent = nav.toFixed(4);
    $('#ckWin').textContent = trades > 0 ? (wins / Math.max(1, trades) * 100).toFixed(1) + '%' : '—';
    $('#ckDd').textContent = dd.toFixed(2) + '%';
    $('#ckTrades').textContent = String(trades);
    if (animate && !REDUCE) flashPulse(box);
  }

  /* ---------------- 分时 K 线 ---------------- */
  let cvs, ctx, W = 0, H = 0, hoverI = -1, lastReadout = '';
  let geom = { padL: 10, slot: 5, n: 1 };

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

  function renderChart(now) {
    if (!ctx || !W || !H) return;
    const n = idx + 1;
    const padR = 64, padT = 12, padB = 24;
    const volH = Math.round((H - padT - padB) * 0.17);
    const plotT = padT, plotB = H - padB - volH - 8, plotH = plotB - plotT;
    const padL = 10, plotW = W - padL - padR;
    const slot = plotW / Math.max(50, n + 2);
    const bw = Math.max(1.8, slot * 0.62);
    const x = (i) => padL + (i + 0.5) * slot;
    geom = { padL, slot, n };

    let lo = Infinity, hi = -Infinity, maxV = 0;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; if (b.v > maxV) maxV = b.v;
    }
    const padP = (hi - lo) * 0.07 || 0.01; lo -= padP; hi += padP;
    const y = (p) => plotT + (hi - p) / (hi - lo) * plotH;

    ctx.clearRect(0, 0, W, H);

    /* 横向网格 + 右侧价格刻度 */
    ctx.save();
    ctx.font = MONO; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (let j = 0; j <= 4; j++) {
      const p = hi - (hi - lo) * j / 4, gy = Math.round(y(p)) + 0.5;
      ctx.setLineDash([3, 5]); ctx.strokeStyle = 'rgba(139,148,158,.12)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(W - padR, gy); ctx.stroke();
      ctx.fillStyle = '#6e7681'; ctx.fillText(fmtPx(p), W - padR + 6, gy);
    }
    ctx.restore();

    /* 纵向时间网格 + 时间轴 */
    ctx.save();
    ctx.font = MONO; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    [60, 120, 180, 240].forEach((k) => {
      if (k >= n) return;
      const gx = Math.round(x(k)) + 0.5;
      ctx.setLineDash([3, 5]); ctx.strokeStyle = 'rgba(139,148,158,.09)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(gx, plotT); ctx.lineTo(gx, H - padB - 2); ctx.stroke();
      ctx.fillStyle = '#6e7681'; ctx.fillText(tLabel(k), gx, plotB + volH + 12);
    });
    ctx.setLineDash([]); ctx.textAlign = 'left'; ctx.fillStyle = '#6e7681';
    ctx.fillText(tLabel(0), padL, plotB + volH + 12);
    ctx.restore();

    /* 成交量柱 */
    const vTop = plotB + 8, vH = volH;
    for (let i = 0; i < n; i++) {
      const b = bars[i], hgt = Math.max(1, (b.v / (maxV || 1)) * vH);
      ctx.fillStyle = b.c >= b.o ? 'rgba(248,81,73,.42)' : 'rgba(63,185,80,.40)';
      ctx.fillRect(x(i) - bw / 2, vTop + vH - hgt, bw, hgt);
    }

    /* 分时均价线 + 发光面积 */
    const avgs = new Array(n);
    let amt = 0, vol = 0;
    for (let i = 0; i < n; i++) {
      const b = bars[i]; amt += ((b.h + b.l + b.c) / 3) * b.v; vol += b.v; avgs[i] = amt / vol;
    }
    const avgLine = new Path2D();
    for (let i = 0; i < n; i++) { const px = x(i), py = y(avgs[i]); if (i) avgLine.lineTo(px, py); else avgLine.moveTo(px, py); }
    const avgArea = new Path2D(avgLine);
    avgArea.lineTo(x(n - 1), plotB); avgArea.lineTo(x(0), plotB); avgArea.closePath();
    const ag = ctx.createLinearGradient(0, plotT, 0, plotB);
    ag.addColorStop(0, 'rgba(57,210,192,.17)'); ag.addColorStop(1, 'rgba(57,210,192,0)');
    ctx.fillStyle = ag; ctx.fill(avgArea);
    ctx.save();
    ctx.strokeStyle = '#39d2c0'; ctx.lineWidth = 2.4; ctx.lineJoin = 'round';
    ctx.shadowBlur = 12; ctx.shadowColor = 'rgba(57,210,192,.7)';
    ctx.stroke(avgLine);
    ctx.restore();

    /* 蜡烛 */
    for (let i = 0; i < n; i++) {
      const b = bars[i], up = b.c >= b.o, col = up ? '#f85149' : '#3fb950';
      const xi = Math.round(x(i)) + 0.5;
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(xi, y(b.h)); ctx.lineTo(xi, y(b.l)); ctx.stroke();
      const yo = y(b.o), yc = y(b.c), top = Math.min(yo, yc), bh = Math.max(1.5, Math.abs(yo - yc));
      if (i === idx) { ctx.save(); ctx.shadowBlur = 10; ctx.shadowColor = col; }
      ctx.fillRect(x(i) - bw / 2, top, bw, bh);
      if (i === idx) ctx.restore();
    }

    /* MA5 / MA10 粗发光线 */
    const drawMA = (period, color) => {
      ctx.save();
      ctx.strokeStyle = color; ctx.lineWidth = 2.2; ctx.lineJoin = 'round';
      ctx.shadowBlur = 8; ctx.shadowColor = color;
      ctx.beginPath(); let started = false;
      for (let i = period - 1; i < n; i++) {
        let s = 0; for (let j = i - period + 1; j <= i; j++) s += bars[j].c;
        const px = x(i), py = y(s / period);
        if (started) ctx.lineTo(px, py); else { ctx.moveTo(px, py); started = true; }
      }
      ctx.stroke(); ctx.restore();
    };
    drawMA(5, '#d2991d');
    drawMA(10, '#a371f7');

    /* 现价虚线 + 右侧价签 */
    const last = bars[idx];
    const lc = price >= refPrice ? '#f85149' : '#3fb950';
    const yl = y(price);
    ctx.save();
    ctx.setLineDash([4, 4]); ctx.strokeStyle = lc; ctx.globalAlpha = 0.55; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, yl); ctx.lineTo(W - padR + 2, yl); ctx.stroke();
    ctx.restore();
    const tagW = 56, tagH = 18, tx = W - padR + 4, ty = clamp(yl - tagH / 2, 2, H - tagH - 2);
    roundRect(ctx, tx, ty, tagW, tagH, 4); ctx.fillStyle = lc; ctx.fill();
    ctx.fillStyle = '#0d1117'; ctx.font = 'bold 11px "Cascadia Code", Consolas, monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(fmtPx(price), tx + tagW / 2, ty + tagH / 2 + 0.5);

    /* 最新价光点 + 扩散脉冲 */
    const lx = x(idx), ly = y(last.c);
    if (!REDUCE && now) {
      for (let k = 0; k < 2; k++) {
        const ph = ((now / 1100) + k * 0.5) % 1;
        ctx.beginPath(); ctx.arc(lx, ly, 4 + ph * 14, 0, Math.PI * 2);
        ctx.strokeStyle = lc; ctx.globalAlpha = (1 - ph) * 0.55; ctx.lineWidth = 1.4; ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
    ctx.beginPath(); ctx.arc(lx, ly, 3.8, 0, Math.PI * 2); ctx.fillStyle = lc; ctx.fill();
    ctx.beginPath(); ctx.arc(lx, ly, 1.7, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();

    /* 十字光标 + 读数 */
    const ro = $('#ckReadout');
    let roText;
    if (hoverI >= 0 && hoverI < n) {
      const hx = x(hoverI), hb = bars[hoverI];
      ctx.save();
      ctx.setLineDash([3, 3]); ctx.strokeStyle = 'rgba(201,209,217,.38)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hx, plotT); ctx.lineTo(hx, H - padB - 2); ctx.stroke();
      ctx.restore();
      ctx.beginPath(); ctx.arc(hx, y(hb.c), 3.6, 0, Math.PI * 2); ctx.fillStyle = '#c9d1d9'; ctx.fill();
      roText = `${tLabel(hoverI)} 开${fmtPx(hb.o)} 高${fmtPx(hb.h)} 低${fmtPx(hb.l)} 收${fmtPx(hb.c)} 量${fmtVol(hb.v)}`;
    } else {
      roText = `${tLabel(idx)} 开${fmtPx(last.o)} 高${fmtPx(last.h)} 低${fmtPx(last.l)} 收${fmtPx(last.c)} 量${fmtVol(last.v)}`;
    }
    if (ro && roText !== lastReadout) { ro.textContent = roText; lastReadout = roText; }
  }

  function resizeChart() {
    if (!cvs) return;
    const r = cvs.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    W = r.width; H = r.height;
    cvs.width = Math.round(W * dpr); cvs.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderChart(0);
  }

  /* ---------------- 净值曲线 ---------------- */
  let eqCvs, eqCtx, EW = 0, EH = 0;
  function drawEquity(now) {
    if (!eqCtx || !EW || !EH || eqHist.length < 2) return;
    const hist = eqHist;
    eqCtx.clearRect(0, 0, EW, EH);
    let lo = Math.min.apply(null, hist), hi = Math.max.apply(null, hist);
    const pv = Math.max(0.0008, (hi - lo) * 0.18); lo -= pv; hi += pv;
    const padX = 6, padT = 6, padB = 6;
    const X = (i) => padX + i / (hist.length - 1) * (EW - padX * 2);
    const Y = (v) => padT + (hi - v) / (hi - lo) * (EH - padT - padB);
    const profit = nav >= dayOpenNav, col = profit ? '#f85149' : '#3fb950';

    /* 基准虚线 */
    const by = clamp(Y(dayOpenNav), padT, EH - padB);
    eqCtx.save(); eqCtx.setLineDash([3, 4]); eqCtx.strokeStyle = 'rgba(139,148,158,.24)'; eqCtx.lineWidth = 1;
    eqCtx.beginPath(); eqCtx.moveTo(padX, by); eqCtx.lineTo(EW - padX, by); eqCtx.stroke(); eqCtx.restore();

    const line = new Path2D();
    hist.forEach((v, i) => { const px = X(i), py = Y(v); if (i) line.lineTo(px, py); else line.moveTo(px, py); });
    const area = new Path2D(line);
    area.lineTo(X(hist.length - 1), EH); area.lineTo(X(0), EH); area.closePath();
    const g = eqCtx.createLinearGradient(0, 0, 0, EH);
    g.addColorStop(0, profit ? 'rgba(248,81,73,.28)' : 'rgba(63,185,80,.24)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    eqCtx.fillStyle = g; eqCtx.fill(area);
    eqCtx.save();
    eqCtx.strokeStyle = col; eqCtx.lineWidth = 2; eqCtx.lineJoin = 'round';
    eqCtx.shadowBlur = 10; eqCtx.shadowColor = col;
    eqCtx.stroke(line);
    eqCtx.restore();

    /* 末端光点 + 脉冲 */
    const ex = X(hist.length - 1), ey = Y(hist[hist.length - 1]);
    if (!REDUCE && now) {
      const ph = (now / 900) % 1;
      eqCtx.beginPath(); eqCtx.arc(ex, ey, 3 + ph * 9, 0, Math.PI * 2);
      eqCtx.strokeStyle = col; eqCtx.globalAlpha = (1 - ph) * 0.55; eqCtx.lineWidth = 1.2; eqCtx.stroke();
      eqCtx.globalAlpha = 1;
    }
    eqCtx.beginPath(); eqCtx.arc(ex, ey, 3, 0, Math.PI * 2); eqCtx.fillStyle = col; eqCtx.fill();
    eqCtx.beginPath(); eqCtx.arc(ex, ey, 1.3, 0, Math.PI * 2); eqCtx.fillStyle = '#fff'; eqCtx.fill();
  }
  function resizeEquity() {
    if (!eqCvs) return;
    const r = eqCvs.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    EW = r.width; EH = r.height;
    eqCvs.width = Math.round(EW * dpr); eqCvs.height = Math.round(EH * dpr);
    eqCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawEquity(0);
  }

  /* ---------------- 实时推演 ---------------- */
  function tickPrice() {
    if (document.hidden || demoMode) return;
    const b = bars[idx], prev = b.c;
    const drift = (Math.random() - 0.49) * 0.0012 * (Math.random() < 0.06 ? 3 : 1);
    const c = Math.max(PRE * 0.8, prev * (1 + drift));
    b.c = c; if (c > b.h) b.h = c; if (c < b.l) b.l = c;
    b.v += Math.round(20 + Math.random() * 90);
    price = c;
    const pnlStep = (c - prev) / prev * 0.9 + (Math.random() - 0.45) * 0.00035;
    nav = Math.max(0.9, nav * (1 + pnlStep));
    if (nav > peak) peak = nav;
    dd = Math.min(dd, (nav / peak - 1) * 100);
    eqHist.push(nav); if (eqHist.length > 80) eqHist.shift();
    paintQuote(); paintPnl(true);
  }
  function advanceBar() {
    if (document.hidden || demoMode) return;
    if (idx >= TOTAL - 1) {
      seedDay();
      dayOpenNav = nav;
      pushFeed('sys', '交易日', '模拟切换到下一交易日 · 分时样本重置');
      return;
    }
    const i = ++idx, prev = bars[idx - 1].c, b = makeBar(prev, i);
    bars.push(b); price = b.c;
    paintQuote();
  }

  /* ---------------- AI 信号流 ---------------- */
  const FEED_TPL = [
    { k: 'buy', tag: '买入', mk: () => `分时回踩均线企稳 · ${fmtPx(price)} 触发分批建仓` },
    { k: 'ai', tag: 'AI', mk: () => 'DeepSeek 因子权重更新 · 动量 60% / 均值回归 40%' },
    { k: 'sell', tag: '卖出', mk: () => `移动止盈触发 · 锁定 +${(0.4 + Math.random() * 1.2).toFixed(2)}% 收益` },
    { k: 'sys', tag: '风控', mk: () => `组合回撤 ${Math.abs(dd).toFixed(2)}% · 仓位健康度正常` },
    { k: 'buy', tag: '买入', mk: () => `量比 ${(1.2 + Math.random() * 1.8).toFixed(2)} · 分时突破短期高点` },
    { k: 'sell', tag: '卖出', mk: () => '冲高回落跌破分时均价 · 减仓 20%' },
    { k: 'ai', tag: 'AI', mk: () => '题材热度扫描完成 · 关注资金净流入居前板块' },
  ];
  let feedIdx = 0, feedSeq = 0;
  /* 积木色相：买入=红 / 卖出=绿 / AI=紫 / 系统=蓝 */
  const HUE = { buy: 6, sell: 148, ai: 262, sys: 205 };
  function pushFeed(kind, tag, text, quiet, opt) {
    const list = $('#ckFeed'); if (!list) return;
    opt = opt || {};
    const item = document.createElement('div');
    item.className = 'ck-feed-item ' + kind;
    item.style.setProperty('--h', String(opt.hue != null ? opt.hue : (HUE[kind] != null ? HUE[kind] : 210)));
    item.style.setProperty('--i', String(feedSeq++ % 5));
    item.innerHTML = `<span class="ck-fi-tag">${esc(tag)}</span><div class="ck-fi-body"><p>${esc(text)}</p><time>${clockStr()}</time></div>`;
    list.insertBefore(item, list.firstChild);
    while (list.children.length > 14) list.removeChild(list.lastChild);
    if (!quiet && (kind === 'buy' || kind === 'sell')) {
      trades++;
      if (kind === 'sell') wins++;
    }
    const toastKind = opt.toast || (kind === 'buy' ? 'ok' : kind === 'sell' ? 'warn' : kind === 'ai' ? 'ai' : 'info');
    if (QF.fx && QF.fx.msg && (opt.toast || (!quiet && Math.random() < 0.5))) QF.fx.msg(text, toastKind);
  }
  function feedTick() {
    if (document.hidden || demoMode) return;
    const tpl = FEED_TPL[feedIdx++ % FEED_TPL.length];
    pushFeed(tpl.k, tpl.tag, tpl.mk());
    paintPnl(false);
  }

  /* ---------------- 渲染循环 / 生命周期 ---------------- */
  let raf = 0, lastDraw = 0, timers = [];
  function frame(now) {
    if (!document.hidden && now - lastDraw >= 30) {
      lastDraw = now;
      renderChart(now);
      drawEquity(now);
    }
    raf = requestAnimationFrame(frame);
  }
  function updateClock() { const el = $('#ckClock'); if (el) el.textContent = clockStr(); }

  /* ==================== 一键演示：真实 5m 行情 + 真实回测回放 ==================== */
  /* 兜底策略：与 server.js MOCK_T0[0] 同源，LLM 不可用时仍可完整演示 */
  const FALLBACK_STRAT = {
    name: '5分钟布林下轨回归', style: 't0', timeframe: 'm5',
    summary: '5 分钟布林下轨超卖回归，回归中轨或 RSI 修复离场',
    entry: 'close < boll_low(20,2) and rsi(close,14) < 32',
    exit: 'close > boll_mid(20,2) or rsi(close,14) > 60',
    stopLossPct: 1.5, takeProfitPct: 2.5, trailingStopPct: 0,
    maxHoldDays: 0, maxHoldBars: 12, positionPct: 100, closeAtDayEnd: true,
  };
  const MODE_TXT = { IDLE: '模拟推演', LOADING: '拉取真实行情…', REPLAY: '真实回测回放', DONE: '演示完成' };
  const MODE_CLS = { IDLE: '', LOADING: 'is-loading', REPLAY: 'is-replay', DONE: 'is-done' };
  const TAG_TXT = { IDLE: 'SIM', LOADING: 'SYNC', REPLAY: 'LIVE', DONE: 'DONE' };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function setDemoState(st) {
    demoState = st;
    const m = $('#ckMode');
    if (m) { m.className = 'ck-chip ck-chip-mode ' + (MODE_CLS[st] || ''); m.innerHTML = '<svg class="ico"><use href="#i-activity"/></svg> ' + MODE_TXT[st]; }
    const tag = $('#ckTag');
    if (tag) { tag.className = 'tag ck-tag-' + String(st).toLowerCase(); tag.textContent = TAG_TXT[st]; }
    const btn = $('#btnCkDemo');
    if (btn) {
      const busy = st === 'LOADING' || st === 'REPLAY';
      btn.disabled = busy;
      btn.classList.toggle('is-busy', busy);
      const s = btn.querySelector('span');
      if (s) s.textContent = st === 'LOADING' ? '加载中…' : st === 'REPLAY' ? '回放中…' : st === 'DONE' ? '重新演示' : (target ? '演示已选策略' : '一键演示');
      btn.title = st === 'IDLE' && target && target.strat ? '回放已选策略：' + target.strat.name : '';
    }
    const chart = $('.ck-chart');
    if (chart) chart.classList.toggle('glow-border', st === 'REPLAY');
    const pnl = $('#ckPnl') && $('#ckPnl').closest('.ck-pnl');
    if (pnl) pnl.classList.toggle('demo-on', st === 'REPLAY' || st === 'DONE');
  }

  function startSim() {
    if (REDUCE || simTimers.length) return;
    simTimers.push(setInterval(tickPrice, 420));
    simTimers.push(setInterval(advanceBar, 1500));
    simTimers.push(setInterval(feedTick, 2600));
  }
  function stopSim() { simTimers.forEach(clearInterval); simTimers = []; }
  function stopReplay() {
    if (replayTimer) { clearInterval(replayTimer); replayTimer = 0; }
    if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = 0; }
  }

  /* 启动扫描序列（AIAIAIA LaunchSequence 等价） */
  function showLaunch(info) {
    const wrap = $('.ck-canvas-wrap'); if (!wrap) return;
    hideLaunch(true);
    const el = document.createElement('div');
    el.className = 'ck-launch'; el.id = 'ckLaunch';
    const lines = info && info.selected
      ? [`载入已选策略 · ${esc(info.stratName)}`, `${esc(info.name)} <span class="mono">${esc(info.code)}</span> · ${esc(info.tfLabel)}真实行情`, '回测引擎逐根撮合 · 记录每笔盈亏']
      : [`拉取 ${STOCK.code} · 5 分钟真实行情`, 'DeepSeek 构造 T+0 日内策略', '回测引擎逐根撮合 · 记录每笔盈亏'];
    el.innerHTML = `<div class="ck-launch-inner">
      <div class="ck-launch-title"><i class="ck-launch-spin"></i>BACKTEST INITIALIZING</div>
      <div class="ck-launch-cap">初始资金 <b>¥1,000,000.00</b></div>
      <ul class="ck-launch-lines">
        <li style="animation-delay:260ms">${lines[0]}</li>
        <li style="animation-delay:440ms">${lines[1]}</li>
        <li style="animation-delay:620ms">${lines[2]}</li>
      </ul>
    </div>`;
    wrap.appendChild(el);
  }
  function hideLaunch(now) {
    const el = $('#ckLaunch'); if (!el) return;
    if (now) { el.remove(); return; }
    el.classList.add('out');
    setTimeout(() => { if (el.parentNode) el.remove(); }, 300);
  }

  /* 底部流动 lane：演示期间替换为真实回测指标（保持双 .tk-group 结构，fx 刷新自动跳过） */
  function buildTicker() {
    const track = $('#tapeTrack'); if (!track || !demo) return;
    if (origTickerHtml == null && !track.querySelector('[data-dk]')) origTickerHtml = track.innerHTML;
    const m = demo.res.metrics || {};
    const grp = (hidden) => `<div class="tk-group"${hidden ? ' aria-hidden="true"' : ''}>
      <span class="tk"><b>${esc(demo.name)}</b><small class="mono">${esc(demo.code)}</small><i data-dk="px">—</i></span>
      <span class="tk"><b>策略</b><small>${esc(demo.strat.name)}</small><i data-dk="ret">—</i></span>
      <span class="tk"><b>胜率</b><small data-dk="win">—</small><i data-dk="dd">—</i></span>
      <span class="tk"><b>交易</b><small data-dk="tr">0</small><i>笔</i></span>
      <span class="tk"><b>回测区间</b><small>${esc(m.span || '')}</small><i>${esc(demo.tfLabel)} × ${demo.bars.length}</i></span>
      <span class="tk"><b>行情源</b><small>腾讯财经 · 前复权</small><i>REAL FEED</i></span>
    </div>`;
    track.innerHTML = grp(false) + grp(true);
  }
  function restoreTicker() {
    const track = $('#tapeTrack');
    if (track && origTickerHtml != null) { track.innerHTML = origTickerHtml; origTickerHtml = null; }
  }
  function paintTicker() {
    if (!demo) return;
    const all = (k) => document.querySelectorAll('#tapeTrack [data-dk="' + k + '"]');
    const set = (k, txt, cls) => all(k).forEach((el) => { el.textContent = txt; const tk = el.closest('.tk'); if (tk) tk.className = 'tk' + (cls ? ' ' + cls : ''); });
    const i = Math.min(demo.i, demo.eqs.length - 1);
    const eq = demo.eqs[i], chg = (price - refPrice) / refPrice * 100;
    const ret = (eq - 1) * 100;
    set('px', (chg >= 0 ? '▲' : '▼') + Math.abs(chg).toFixed(2) + '%', chg >= 0 ? 'up' : 'down');
    set('ret', (ret >= 0 ? '▲' : '▼') + Math.abs(ret).toFixed(2) + '%', ret >= 0 ? 'up' : 'down');
    set('win', (trades > 0 ? (wins / trades * 100).toFixed(1) : '0.0') + '%', '');
    set('dd', '▼回撤 ' + Math.abs(dd).toFixed(2) + '%', 'down');
    set('tr', String(trades), '');
  }

  /* 成交脉冲环 + 面板闪烁 */
  function pulseTrade() {
    const box = $('#ckPnl'); if (!box) return;
    const panel = box.closest('.ck-pnl'); if (!panel) return;
    flashPulse(box);
    if (REDUCE) return;
    panel.classList.remove('trade-pulse'); void panel.offsetWidth; panel.classList.add('trade-pulse');
    clearTimeout(pulseTimer); pulseTimer = setTimeout(() => panel.classList.remove('trade-pulse'), 950);
  }

  function failDemo(msg) {
    hideLaunch();
    stopDemo();                         /* 完整恢复模拟推演态（含真实 bars 已被替换的边界情况） */
    pushFeed('sys', '演示', '一键演示失败：' + msg, true);
    if (QF.fx && QF.fx.msg) QF.fx.msg('演示失败：' + msg, 'err');
  }

  /* 当前选中策略结果 → 一键演示优先回放它（由策略工厂 / 题材掘金 / 策略库选择时调用） */
  function setTarget(t) {
    target = t && t.strat && t.res ? { strat: t.strat, res: t.res, codes: t.codes || [], theme: t.theme || '' } : null;
    if (demoState !== 'IDLE') stopDemo();
    else setDemoState('IDLE');
    return target;
  }

  /* 演示期间切换图表面板副标题 / 盈亏口径说明，停止时恢复模拟文案 */
  function setDemoChrome(on) {
    const barSub = document.querySelector('.ck-bar-sub');
    if (barSub) {
      if (on && demo) {
        if (!simBarSub) simBarSub = barSub.textContent;
        barSub.textContent = `回测回放 · ${demo.strat.name} · ${demo.tfLabel}`;
      } else if (simBarSub) barSub.textContent = simBarSub;
    }
    const pnlLab = document.querySelector('.ck-pnl-sub .muted');
    if (pnlLab) {
      if (on && demo) {
        if (!simPnlSub) simPnlSub = pnlLab.textContent;
        pnlLab.textContent = demo.origin === 'selected' ? '已选策略回测盈亏' : '实时回测盈亏';
      } else if (simPnlSub) pnlLab.textContent = simPnlSub;
    }
  }

  function pickTarget() {
    if (!target) return null;
    const { strat, res } = target;
    if (!strat || !res || !res.ok || !Array.isArray(res.equity) || !res.equity.length) return null;
    if (!res.price || !Array.isArray(res.price.bars) || res.price.bars.length < 20) return null;
    return target;
  }

  async function startDemo() {
    if (demoState === 'LOADING' || demoState === 'REPLAY') return;
    stopReplay(); stopSim();
    const seq = ++demoSeq;
    const tgt = pickTarget();
    const tf = tgt ? tfOf(tgt.strat) : 'm5';
    const tfLabel = TF_LABEL[tf];
    const tCode = tgt ? ((tgt.res.price && tgt.res.price.code) || (tgt.codes && tgt.codes[0]) || STOCK.code) : STOCK.code;
    const tName = tgt ? ((tgt.res.price && tgt.res.price.name) || tCode) : STOCK.name;
    setDemoState('LOADING');
    showLaunch(tgt ? { selected: true, stratName: tgt.strat.name, code: tCode, name: tName, tfLabel } : { selected: false, tfLabel });

    /* 已选中策略结果：直接回放该结果（行情/净值/交易均来自其结果，不再固定 600519） */
    if (tgt) {
      const t0 = performance.now();
      if (!REDUCE) { const wait = 520 - (performance.now() - t0); if (wait > 0) await sleep(wait); }
      if (seq !== demoSeq) return;
      const eqs = tgt.res.equity;
      const rawBars = tgt.res.price.bars.filter((b) => b && [b.o, b.c, b.h, b.l].every(Number.isFinite) && b.o > 0 && b.c > 0 && b.t);
      const rb = rawBars.slice(0, Math.min(rawBars.length, eqs.length));
      if (rb.length < 20) return failDemo('所选策略的行情样本不足 20 根');
      demo = {
        res: tgt.res, bars: rb, strat: tgt.strat,
        origin: 'selected', usedAi: false, mock: false, theme: tgt.theme || '',
        code: tCode, name: tName, tf, tfLabel,
        i: 0, closed: 0, win: 0, eqs: [], dds: [], buys: new Map(), sells: new Map(),
      };
      hideLaunch();
      startReplay();
      return;
    }

    const t0 = performance.now();
    const kUrl = '/api/kline?code=' + STOCK.code + '&period=m5&count=320';
    const [kl, gen] = await Promise.all([
      fetch(kUrl).then((r) => r.json()).catch((e) => ({ ok: false, error: e.message })),
      (QF.llm && QF.llm.generateStrategies
        ? QF.llm.generateStrategies({ stocks: [STOCK], kinds: ['t0'], count: 1, temperature: 0.6, model: 'deepseek-chat' })
        : Promise.reject(new Error('llm 未就绪'))).catch(() => null),
    ]);
    if (!REDUCE) { const wait = 920 - (performance.now() - t0); if (wait > 0) await sleep(wait); }
    if (seq !== demoSeq) return;

    if (!kl || !kl.ok || !Array.isArray(kl.bars) || kl.bars.length < 20) {
      return failDemo((kl && kl.error) || '未获取到 5 分钟行情');
    }
    const rbars = kl.bars.filter((b) => b && [b.o, b.c, b.h, b.l].every(Number.isFinite) && b.c > 0 && b.t);
    if (rbars.length < 20) return failDemo('行情样本不足 20 根');
    let strat = gen && Array.isArray(gen.strategies) && gen.strategies[0];
    let usedAi = !!strat;
    if (!strat) strat = FALLBACK_STRAT;
    let res;
    try { res = QF.backtest.run(strat, [{ code: STOCK.code, name: STOCK.name, bars: rbars }]); }
    catch (e) { return failDemo('回测异常：' + (e && e.message || e)); }
    if (!res || !res.ok || !Array.isArray(res.equity) || !res.equity.length) {
      return failDemo((res && res.error) || '回测无有效结果');
    }
    demo = {
      res, bars: rbars, strat, origin: 'realtime', usedAi, mock: !!(gen && gen.mock), theme: '',
      code: STOCK.code, name: STOCK.name, tf: 'm5', tfLabel: TF_LABEL.m5,
      i: 0, closed: 0, win: 0, eqs: [], dds: [], buys: new Map(), sells: new Map(),
    };
    hideLaunch();
    startReplay();
  }

  function startReplay() {
    if (!demo) return;
    stopSim(); stopReplay();
    const res = demo.res, rb = demo.bars;
    demoMode = true;
    bars = rb;
    times = rb.map((b) => String(b.t || '').slice(11, 16));

    /* 交易事件 → K 线索引（entryT/exitT 即成交所在 bar 的 t） */
    const timeIdx = (t) => {
      const s = String(t || '');
      let k = rb.findIndex((b) => b.t === s);
      if (k < 0 && s.length >= 16) k = rb.findIndex((b) => String(b.t).slice(0, 16) === s.slice(0, 16));
      return k;
    };
    const buys = new Map(), sells = new Map();
    (res.trades || []).forEach((t) => {
      const e = timeIdx(t.entryT), x = timeIdx(t.exitT);
      if (e >= 0) { if (!buys.has(e)) buys.set(e, []); buys.get(e).push(t); }
      if (x >= 0) { if (!sells.has(x)) sells.set(x, []); sells.get(x).push(t); }
    });
    const eqs = res.equity.map((p) => p.eq);
    const dds = []; let pk = -Infinity;
    eqs.forEach((v) => { if (v > pk) pk = v; dds.push((v / pk - 1) * 100); });
    demo.buys = buys; demo.sells = sells; demo.eqs = eqs; demo.dds = dds;
    demo.i = 0; demo.closed = 0; demo.win = 0;

    /* 回放初始态 */
    idx = 0; refPrice = rb[0].o > 0 ? rb[0].o : rb[0].c; price = rb[0].c;
    dayOpenNav = 1; nav = eqs[0] || 1; peak = nav; dd = dds[0] || 0;
    trades = 0; wins = 0; eqHist = [nav]; hoverI = -1; lastReadout = '';
    if (pnlRaf) { cancelAnimationFrame(pnlRaf); pnlRaf = 0; }    pnlShown = CAPITAL * (nav - 1);

    const cock = $('#cockpit'); if (cock) cock.classList.add('demo-live');
    const symB = document.querySelector('.ck-sym b'), symS = document.querySelector('.ck-sym small');
    if (symB) symB.textContent = demo.name;
    if (symS) symS.textContent = demo.code + ' · ' + demo.tfLabel + ' 真实回测回放';
    setDemoChrome(true);
    const list = $('#ckFeed'); if (list) list.innerHTML = '';
    const m = res.metrics || {};
    if (demo.origin === 'selected') {
      pushFeed('ai', '策略', `已选策略锁定：${demo.strat.name}${demo.theme ? '（题材：' + demo.theme + '）' : ''}${demo.strat.summary ? ' · ' + demo.strat.summary : ''}`, true);
      pushFeed('sys', '回测', `已选回测结果回放 · ${rb[0].t} ~ ${rb[rb.length - 1].t} · 共 ${rb.length} 根 ${demo.tfLabel} K · 本金 ¥1,000,000`, true);
    } else {
      pushFeed('ai', 'AI', `DeepSeek 策略锁定：${demo.strat.name}${demo.usedAi ? (demo.mock ? '（mock 模型）' : '') : '（内置兜底）'}${demo.strat.summary ? ' · ' + demo.strat.summary : ''}`, true);
      pushFeed('sys', '回测', `真实行情已加载 · ${rb[0].t} ~ ${rb[rb.length - 1].t} · 共 ${rb.length} 根 ${demo.tfLabel} K · 本金 ¥1,000,000`, true);
    }
    buildTicker();
    setDemoState('REPLAY');
    resizeChart(); resizeEquity();
    paintQuote(); paintPnl(false); paintTicker();
    demo.replayStartAt = performance.now();
    replayTimer = setInterval(stepReplay, DEMO_STEP);
  }

  function stepReplay() {
    if (!demo || document.hidden) return;
    const rb = demo.bars, eqs = demo.eqs, last = rb.length - 1;
    const step = demo.i < 24 ? 1 : (rb.length > 400 ? 3 : 2); // 开头逐根细看，随后加速
    const target = Math.min(last, demo.i + step);
    for (let k = demo.i + 1; k <= target; k++) {
      idx = k;
      if (demo.buys.has(k)) {
        demo.buys.get(k).forEach((t) => {
          const px = t.entryPx != null ? t.entryPx : rb[k].o;
          pushFeed('buy', '买入', `策略信号触发 · ${demo.code} 买入 @${fmtPx(px)} · 持有计划 ${t.holdBars || demo.strat.maxHoldBars || 12} 根`, true, { toast: 'ok' });
          pulseTrade();
        });
      }
      if (demo.sells.has(k)) {
        demo.sells.get(k).forEach((t) => {
          const px = t.exitPx != null ? t.exitPx : rb[k].c;
          const label = (QF.backtest && QF.backtest.REASON && QF.backtest.REASON[t.reason]) || t.reason || '离场';
          const win = t.retPct >= 0;
          demo.closed++; if (win) demo.win++;
          pushFeed('sell', win ? '止盈' : '止损', `${label} · ${demo.code} 卖出 @${fmtPx(px)} · 收益 ${fmtPct(t.retPct)} · 持有 ${t.holdBars} 根`, true, { toast: win ? 'ok' : 'warn' });
          pulseTrade();
        });
      }
    }
    demo.i = target;
    nav = eqs[target];
    dd = demo.dds[target] || 0;
    trades = demo.closed; wins = demo.win;
    price = rb[target].c;
    eqHist = eqs.slice(0, target + 1);
    if (eqHist.length < 2) eqHist = [eqHist[0], eqHist[0]];
    paintQuote(); paintPnl(true); paintTicker();
    if (target >= last) finishDemo();
  }

  function finishDemo() {
    stopReplay();
    if (!demo) return;
    const res = demo.res, m = res.metrics || {};
    demoMode = true;
    setDemoState('DONE');
    const cock = $('#cockpit'); if (cock) cock.classList.remove('demo-live');
    const symS = document.querySelector('.ck-sym small');
    if (symS) symS.textContent = demo.code + ' · ' + demo.tfLabel + ' 回测区间 ' + (m.span || '');
    const ret = Number(m.totalReturnPct) || 0;
    pushFeed(ret >= 0 ? 'buy' : 'sell', '完成',
      `回测回放完成 · 总收益 ${fmtPct(ret)} · 基准 ${fmtPct(Number(m.benchmarkPct) || 0)} · 超额 ${fmtPct(Number(m.excessPct) || 0)} · 胜率 ${Number(m.winRatePct || 0).toFixed(1)}% · ${m.trades || 0} 笔 · 最大回撤 ${Math.abs(Number(m.maxDrawdownPct) || 0).toFixed(2)}%`,
      true, { toast: 'ai' });
    paintPnl(false); paintTicker(); pulseTrade();
    if (QF.fx && QF.fx.bump) { const el = $('#btnCkDemo'); if (el) QF.fx.bump(el); }
  }

  function stopDemo() {
    demoSeq++;
    stopReplay();
    const cock = $('#cockpit'); if (cock) cock.classList.remove('demo-live');
    demoMode = false; demo = null;
    times = buildTimes();
    restoreTicker();
    setDemoChrome(false);
    const symB = document.querySelector('.ck-sym b'), symS = document.querySelector('.ck-sym small');
    if (symB) symB.textContent = STOCK.name;
    if (symS) symS.textContent = STOCK.code + ' · 分时 1min';
    seedDay(); seedEquity();
    refPrice = PRE; price = bars[idx].c; trades = 12; wins = 8; hoverI = -1; lastReadout = '';
    const list = $('#ckFeed'); if (list) list.innerHTML = '';
    feedIdx = 0; feedSeq = 0;
    FEED_TPL.slice(0, 5).forEach((t) => { pushFeed(t.k, t.tag, t.mk(), true); feedIdx++; });
    setDemoState('IDLE');
    paintQuote(); paintPnl(false); paintTicker();
    resizeChart(); resizeEquity();
    startSim();
  }

  function initCockpit() {
    cvs = $('#ckCanvas'); eqCvs = $('#ckEquity');
    if (!cvs || !eqCvs) return;
    ctx = cvs.getContext('2d'); eqCtx = eqCvs.getContext('2d');

    seedDay(); seedEquity();
    paintQuote(); paintPnl(false);
    updateClock();

    /* 初始信号流 */
    FEED_TPL.slice(0, 5).forEach((t) => { pushFeed(t.k, t.tag, t.mk(), true); feedIdx++; });

    /* 一键演示入口：绑定放在 REDUCE 早退之前，降级环境同样可用（无动画直接回放/同步刷新） */
    const btnDemo = $('#btnCkDemo');
    if (btnDemo) btnDemo.addEventListener('click', startDemo);
    const chipMode = $('#ckMode');
    if (chipMode) {
      chipMode.title = '演示完成后点击可返回模拟推演';
      chipMode.addEventListener('click', () => { if (demoState === 'DONE') stopDemo(); });
    }

    if (REDUCE) {
      resizeChart(); resizeEquity();
      renderChart(0); drawEquity(0);
      return;
    }

    resizeChart(); resizeEquity();
    window.addEventListener('resize', () => { clearTimeout(initCockpit._rz); initCockpit._rz = setTimeout(() => { resizeChart(); resizeEquity(); }, 120); });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => { resizeChart(); resizeEquity(); });
      ro.observe(cvs); ro.observe(eqCvs);
    }

    cvs.addEventListener('mousemove', (e) => {
      const r = cvs.getBoundingClientRect();
      const i = Math.floor((e.clientX - r.left - geom.padL) / geom.slot);
      hoverI = i >= 0 && i < geom.n ? i : -1;
    });
    cvs.addEventListener('mouseleave', () => { hoverI = -1; });

    raf = requestAnimationFrame(frame);
    startSim();
    timers.push(setInterval(updateClock, 1000));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { cancelAnimationFrame(raf); raf = 0; }
      else if (!raf) { lastDraw = 0; raf = requestAnimationFrame(frame); }
    });
  }

  QF.cockpit = { startDemo, stopDemo, setTarget, state: () => demoState, demo: () => demo };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initCockpit);
  else initCockpit();
})();
