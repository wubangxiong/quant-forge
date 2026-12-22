/*
 * QuantForge · 视觉动效引擎
 * 滚动 K 线 tape / 行情 ticker / 实时消息流 / 面板光效 / 数字与入场编排
 */
(function () {
  'use strict';
  const QF = (window.QF = window.QF || {});
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const REDUCE = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const hhmmss = () => { const d = new Date(); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':'); };
  const iconSvg = (name) => `<svg class="ico"><use href="#i-${name}"/></svg>`;

  /* ---------------- 滚动 K 线（canvas） ---------------- */
  function initTape() {
    const cvs = $('#tapeCanvas'); if (!cvs) return;
    const ctx = cvs.getContext('2d');
    const STEP = 10, BODY = 6, SPEED = 30;
    let W = 0, H = 0, candles = [], offset = 0, lastT = 0, raf = 0, rzT = 0, px = 24.6;

    function nextCandle() {
      const o = px;
      const drift = (Math.random() - 0.47) * 0.012;
      const c = Math.max(1, o * (1 + drift));
      const h = Math.max(o, c) * (1 + Math.random() * 0.006);
      const l = Math.min(o, c) * (1 - Math.random() * 0.006);
      px = c;
      return { o, h, l, c };
    }
    function render() {
      if (!W || !H) return;
      const k = Math.floor(offset / STEP), frac = offset - k * STEP;
      const vis = Math.ceil(W / STEP) + 2;
      while (candles.length < k + vis + 6) candles.push(nextCandle());
      const seg = candles.slice(k, k + vis);
      let lo = Infinity, hi = -Infinity;
      for (const b of seg) { if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; }
      const pad = Math.max(6, H * 0.14), span = hi - lo || 1;
      const y = (p) => H - pad - ((p - lo) / span) * (H - pad * 2);
      const x = (i) => i * STEP - frac + STEP / 2;
      ctx.clearRect(0, 0, W, H);
      /* 收盘线 + 渐变面积 */
      const line = new Path2D();
      seg.forEach((b, i) => { const xi = x(i), yi = y(b.c); if (i) line.lineTo(xi, yi); else line.moveTo(xi, yi); });
      const area = new Path2D(line);
      area.lineTo(x(seg.length - 1), H); area.lineTo(x(0), H); area.closePath();
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, 'rgba(57,210,192,.20)'); g.addColorStop(1, 'rgba(57,210,192,0)');
      ctx.fillStyle = g; ctx.fill(area);
      ctx.save();
      ctx.strokeStyle = 'rgba(57,210,192,.72)'; ctx.lineWidth = 1.2; ctx.lineJoin = 'round';
      ctx.shadowBlur = 9; ctx.shadowColor = 'rgba(57,210,192,.65)';
      ctx.stroke(line);
      ctx.restore();
      /* 蜡烛 */
      seg.forEach((b, i) => {
        const up = b.c >= b.o, xi = Math.round(x(i)) + 0.5, col = up ? '#f85149' : '#3fb950';
        ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
        ctx.globalAlpha = 0.85;
        ctx.beginPath(); ctx.moveTo(xi, y(b.h)); ctx.lineTo(xi, y(b.l)); ctx.stroke();
        const yo = y(b.o), yc = y(b.c), top = Math.min(yo, yc), hgt = Math.max(1.4, Math.abs(yo - yc));
        ctx.fillRect(xi - BODY / 2, top, BODY, hgt);
        ctx.globalAlpha = 1;
      });
      /* MA5 */
      ctx.save();
      ctx.strokeStyle = 'rgba(210,153,29,.85)'; ctx.lineWidth = 1.1;
      ctx.shadowBlur = 6; ctx.shadowColor = 'rgba(210,153,29,.5)';
      ctx.beginPath();
      seg.forEach((b, i) => {
        const gi = k + i; let s = 0, n = 0;
        for (let j = Math.max(0, gi - 4); j <= gi; j++) { s += candles[j].c; n++; }
        const xi = x(i), yi = y(s / n);
        if (i) ctx.lineTo(xi, yi); else ctx.moveTo(xi, yi);
      });
      ctx.stroke();
      ctx.restore();
      if (k > 240 && !REDUCE) { candles.splice(0, k); offset -= k * STEP; }
    }
    function resize() {
      const r = cvs.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      W = r.width; H = r.height;
      cvs.width = Math.round(W * dpr); cvs.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const need = Math.ceil(W / STEP) + 8;
      while (candles.length < need) candles.push(nextCandle());
      render();
    }
    function frame(now) {
      const dt = lastT ? Math.min(48, now - lastT) : 16;
      lastT = now;
      if (W && H) { offset += SPEED * dt / 1000; render(); }
      raf = requestAnimationFrame(frame);
    }
    window.addEventListener('resize', () => { clearTimeout(rzT); rzT = setTimeout(resize, 120); });
    window.addEventListener('load', resize);
    resize();
    if (REDUCE) return;
    if (window.ResizeObserver) { const ro = new ResizeObserver(resize); ro.observe(cvs); }
    raf = requestAnimationFrame(frame);
    document.addEventListener('visibilitychange', () => {
      cancelAnimationFrame(raf);
      if (!document.hidden) { lastT = 0; raf = requestAnimationFrame(frame); }
    });
  }

  /* ---------------- 行情 ticker ---------------- */
  const INSTR = [
    ['上证指数', 3368.42], ['深证成指', 10682.5], ['创业板指', 2176.3],
    ['贵州茅台', 1486.0], ['宁德时代', 256.8], ['比亚迪', 278.4],
    ['中国平安', 52.36], ['招商银行', 38.92], ['紫金矿业', 18.67],
    ['五粮液', 136.5], ['东方财富', 22.84], ['中芯国际', 88.6],
    ['恒瑞医药', 45.2], ['隆基绿能', 17.35],
  ].map(([n, ref]) => {
    const pct = (Math.random() - 0.42) * 2.4;
    return { n, ref, pct, p: ref * (1 + pct / 100) };
  });

  function quoteHtml(q, i) {
    const up = q.pct >= 0;
    return `<span class="tk ${up ? 'up' : 'down'}" data-q="${i}"><b>${esc(q.n)}</b><small>${q.p.toFixed(2)}</small><i>${up ? '▲' : '▼'}${Math.abs(q.pct).toFixed(2)}%</i></span>`;
  }
  function initTicker() {
    const track = $('#tapeTrack'); if (!track) return;
    const html = INSTR.map(quoteHtml).join('');
    track.innerHTML = `<div class="tk-group">${html}</div><div class="tk-group" aria-hidden="true">${html}</div>`;
  }
  function refreshTicker(n) {
    if (!$('#tapeTrack')) return;
    const cnt = n || 3;
    for (let c = 0; c < cnt; c++) {
      const i = Math.floor(Math.random() * INSTR.length), q = INSTR[i];
      q.pct = clamp(q.pct + (Math.random() - 0.5) * 1.1, -9.8, 9.8);
      q.p = q.ref * (1 + q.pct / 100);
      const up = q.pct >= 0;
      $$(`#tapeTrack .tk[data-q="${i}"]`).forEach((el) => {
        el.className = 'tk flash ' + (up ? 'up' : 'down');
        const s = $('small', el), b = $('i', el);
        if (s) s.textContent = q.p.toFixed(2);
        if (b) b.textContent = (up ? '▲' : '▼') + Math.abs(q.pct).toFixed(2) + '%';
        setTimeout(() => el.classList.remove('flash'), 700);
      });
    }
  }

  /* ---------------- 实时消息流 ---------------- */
  const MSG_ICON = { ok: 'check', err: 'x', ai: 'spark', market: 'activity', warn: 'warn', info: 'info' };
  let msgTotal = 0, lastMsgAt = 0, lastMsgText = '';

  function msg(text, kind) {
    const list = $('#msgList'), dock = $('#msgDock'); if (!list || !dock) return;
    kind = MSG_ICON[kind] ? kind : 'info';
    const now = Date.now();
    if (text === lastMsgText && now - lastMsgAt < 900) return;
    lastMsgAt = now; lastMsgText = text; msgTotal++;
    const item = document.createElement('div');
    item.className = 'msg-item ' + kind;
    item.innerHTML = `<span class="msg-ic">${iconSvg(MSG_ICON[kind])}</span><div class="msg-body"><p>${esc(text)}</p><time>${hhmmss()}</time></div>`;
    list.insertBefore(item, list.firstChild);
    while (list.children.length > 36) list.removeChild(list.lastChild);
    const cnt = $('#msgCount'); if (cnt) cnt.textContent = String(msgTotal);
    dock.classList.remove('flash'); void dock.offsetWidth; dock.classList.add('flash');
  }
  function initDock() {
    const dock = $('#msgDock'), head = $('#msgHead'); if (!dock) return;
    if (window.innerWidth <= 760) dock.classList.add('collapsed');
    if (head) head.addEventListener('click', () => dock.classList.toggle('collapsed'));
    msg('QuantForge 视觉引擎已就绪', 'info');
    msg('DeepSeek 策略控制台待命 · 等待生成指令', 'ai');
    msg('行情流已接入 · 模拟推送中', 'market');
  }

  /* ---------------- 面板光效 / 数字跳动 / 入场编排 ---------------- */
  function initPanels() {
    let rafP = 0, pend = null;
    document.addEventListener('pointermove', (e) => {
      const t = e.target && e.target.closest ? e.target.closest('.panel') : null;
      if (!t) return;
      pend = { t, x: e.clientX, y: e.clientY };
      if (rafP) return;
      rafP = requestAnimationFrame(() => {
        rafP = 0;
        if (!pend) return;
        const r = pend.t.getBoundingClientRect();
        pend.t.style.setProperty('--mx', (((pend.x - r.left) / Math.max(1, r.width)) * 100).toFixed(1) + '%');
        pend.t.style.setProperty('--my', (((pend.y - r.top) / Math.max(1, r.height)) * 100).toFixed(1) + '%');
      });
    }, { passive: true });
  }
  function bump(el) {
    if (!el) return;
    el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
  }
  function stagger(root, sel) {
    if (!root) return;
    $$(sel || ':scope > *', root).forEach((el, i) => { el.style.setProperty('--i', i); el.classList.add('row-in'); });
  }
  function staggerCards(root, sel) {
    if (!root) return;
    $$(sel || ':scope > *', root).forEach((el, i) => el.style.setProperty('--i', i));
  }

  /* ---------------- 控制台状态 / Toast 图标 ---------------- */
  function genState(text, busy) {
    const el = $('#genLogState'), pg = $('#genProgress');
    if (el) { el.textContent = text; el.classList.toggle('run', !!busy); }
    if (pg) pg.classList.toggle('active', !!busy);
  }
  function toastIcon(kind) { return iconSvg(kind === 'err' ? 'warn' : 'check'); }

  /* ---------------- 环境消息（模拟实时推送） ---------------- */
  const TIPS = ['DSL 引擎心跳正常 · 指标库在线', '策略库已同步 · 可随时回测', '题材热度刷新完成 · 关注资金流向', '风险提示：回测收益不代表未来表现'];
  function startAmbient() {
    setInterval(() => {
      if (document.hidden) return;
      refreshTicker(2);
      if (Math.random() < 0.62) {
        const q = INSTR[Math.floor(Math.random() * (INSTR.length - 3)) + 3];
        const up = q.pct >= 0;
        msg(`${q.n} ${q.p.toFixed(2)} ${up ? '▲' : '▼'}${Math.abs(q.pct).toFixed(2)}%`, 'market');
      } else {
        msg(TIPS[Math.floor(Math.random() * TIPS.length)], Math.random() < 0.5 ? 'info' : 'ai');
      }
    }, 6500);
  }

  QF.fx = { init, msg, bump, stagger, staggerCards, genState, toastIcon, refreshTicker };

  function init() {
    initTicker();
    initTape();
    initDock();
    initPanels();
    if (!REDUCE) startAmbient();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
