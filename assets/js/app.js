/*
 * QuantForge · 前端交互
 * 策略工厂（批量生成 → 回测排名 → 详情/图表）、题材掘金、策略库、设置
 */
(function () {
  'use strict';
  const QF = window.QF;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

  /* ---------------- 状态 ---------------- */
  const STOCKS = [
    { code: '600519', name: '贵州茅台' }, { code: '000001', name: '平安银行' }, { code: '300750', name: '宁德时代' },
    { code: '601318', name: '中国平安' }, { code: '000858', name: '五粮液' }, { code: '002594', name: '比亚迪' },
    { code: '600036', name: '招商银行' }, { code: '601899', name: '紫金矿业' }, { code: '000333', name: '美的集团' },
  ];
  const EXTRA_NAMES = { '600000': '浦发银行', '601398': '工商银行', '300059': '东方财富', '002415': '海康威视', '688981': '中芯国际', '600030': '中信证券', '601012': '隆基绿能', '000725': '京东方A', '002475': '立讯精密', '000063': '中兴通讯', '600276': '恒瑞医药' };
  const NAME_MAP = {};
  STOCKS.forEach((s) => { NAME_MAP[s.code] = s.name; });
  Object.assign(NAME_MAP, EXTRA_NAMES);
  const stockName = (code) => NAME_MAP[code] || code;

  const S = {
    view: 'factory', busy: false, genBusy: false,
    selStocks: new Set(['600519', '000001', '300750']),
    kline: new Map(),
    results: [], sel: -1, chartMode: 'equity',
    lib: [], libShown: null,
    boards: { concept: [], industry: [] }, boardType: 'concept', boardSort: 'pct', boardLoaded: false,
    hot: [], themes: null, themeResults: [], mining: false, themeBusy: -1,
  };

  let toastTimer = 0;
  function toast(msg, kind) {
    const t = $('#toast');
    const fx = QF.fx;
    t.innerHTML = (fx ? fx.toastIcon(kind) : '') + '<span>' + esc(msg) + '</span>';
    t.className = 'toast show' + (kind === 'err' ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, kind === 'err' ? 4200 : 2600);
  }

  async function getJson(url) {
    let r;
    try { r = await fetch(url); } catch (e) { throw new Error('无法连接本地服务（请确认 node server.js 正在运行）'); }
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (_) {}
    if (!r.ok) throw new Error((j && (j.error || j.message)) || `请求失败（HTTP ${r.status}）`);
    if (!j) throw new Error('服务返回了无法解析的内容');
    return j;
  }

  /* ---------------- 格式化 ---------------- */
  const clsOf = (x) => (x > 0.0001 ? 'up' : x < -0.0001 ? 'down' : 'flat');
  const fmtPct = (x, d) => (x == null || !Number.isFinite(x) ? '—' : (x > 0 ? '+' : '') + x.toFixed(d == null ? 2 : d) + '%');
  const fmtPx = (x) => (Number.isFinite(x) ? (x >= 100 ? x.toFixed(2) : x.toFixed(3)).replace(/\.?0+$/, '') : '—');
  const fmtInflow = (x) => {
    if (!Number.isFinite(x)) return '—';
    const a = Math.abs(x);
    if (a >= 1e8) return (x / 1e8).toFixed(2) + '亿';
    if (a >= 1e4) return (x / 1e4).toFixed(0) + '万';
    return x.toFixed(0);
  };
  const fmtTime = (sec) => { const d = new Date((sec || 0) * 1000); return d.toTimeString().slice(0, 8); };
  const fmtDate = (ts) => { const d = new Date(ts); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

  /* ---------------- 行情 ---------------- */
  async function getKline(code, period) {
    const key = code + '|' + period;
    if (S.kline.has(key)) return S.kline.get(key);
    const count = period === 'm5' ? 320 : 480;
    const j = await getJson(`/api/kline?code=${code}&period=${period}&count=${count}`);
    if (!j.ok || !Array.isArray(j.bars) || !j.bars.length) throw new Error(j.error || '无行情数据');
    S.kline.set(key, j.bars);
    return j.bars;
  }

  /* ---------------- 视图切换 ---------------- */
  function switchView(name) {
    S.view = name;
    $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    $$('.aux-btn').forEach((b) => b.classList.toggle('active', b.dataset.auxView === name));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    if (name === 'themes' && !S.boardLoaded) loadThemesData(false);
    if (name === 'library') renderLibrary();
    if (name === 'factory' && S.sel >= 0) setTimeout(() => resizeChart(), 30);
    if (name === 'intraday' && window.QF && window.QF.tquant) window.QF.tquant.activate();
  }

  /* ---------------- 健康检查 ---------------- */
  async function checkHealth() {
    const pill = $('#llmPill');
    try {
      const h = await getJson('/api/health');
      S.health = h;
      if (h.llm && h.llm.mock) {
        pill.textContent = '模拟模式 · Mock'; pill.className = 'pill pill-mock';
        $('#llmHint').textContent = '当前为模拟模式（LLM_MOCK=1）：返回内置示例策略，真实行情回测照常运行。';
        $('#setModeTag').textContent = '模拟模式';
      } else if (h.llm && h.llm.configured) {
        pill.textContent = 'DeepSeek 已连接'; pill.className = 'pill pill-ok';
        $('#llmHint').textContent = '已检测到环境变量 DEEPSEEK_API_KEY，可直接批量生成。';
        $('#setModeTag').textContent = '环境变量 Key';
      } else if (QF.llm.getKey()) {
        pill.textContent = 'DeepSeek · 本机 Key'; pill.className = 'pill pill-ok';
        $('#llmHint').textContent = '已检测到本机浏览器保存的 Key（localStorage），生成时经本地 server.js 转发到 DeepSeek。';
        $('#setModeTag').textContent = '本机 Key';
      } else {
        pill.textContent = '未配置 API Key'; pill.className = 'pill pill-warn';
        $('#llmHint').innerHTML = '尚未配置 DeepSeek Key：点击右上角「API Key」填写，或设置环境变量 <b>DEEPSEEK_API_KEY</b> 后重启服务。';
        $('#setModeTag').textContent = '未配置';
      }
    } catch (e) {
      pill.textContent = '本地服务未连接'; pill.className = 'pill pill-err';
      $('#llmHint').innerHTML = '<b>无法连接本地服务</b>：请在本目录运行 node server.js 后刷新页面。';
      $('#setModeTag').textContent = '离线';
    }
  }

  /* ---------------- 股票 chips ---------------- */
  function renderStockChips() {
    $('#stockChips').innerHTML = STOCKS.map((s) =>
      `<button class="chip${S.selStocks.has(s.code) ? ' on' : ''}" data-code="${s.code}" title="${esc(s.name)}">${esc(s.name)}</button>`).join('');
  }
  function collectCodes() {
    const codes = Array.from(S.selStocks);
    const bad = [];
    const raw = ($('#customCodes').value || '').trim();
    if (raw) {
      raw.split(/[\s,，;；、]+/).filter(Boolean).forEach((tok) => {
        const m = tok.toLowerCase().replace(/^(sh|sz|bj)/, '');
        if (/^\d{6}$/.test(m)) { if (!codes.includes(m)) codes.push(m); }
        else bad.push(tok);
      });
    }
    return { codes, bad };
  }

  /* ---------------- 生成日志 ---------------- */
  function clearLog() { $('#genLog').innerHTML = ''; }
  function log(msg, kind) {
    const box = $('#genLog');
    const now = new Date();
    const ts = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
    const div = document.createElement('div');
    div.className = 'ln' + (kind ? ' ' + kind : '');
    div.innerHTML = `<i>${ts}</i><span>${esc(msg)}</span>`;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
    if (QF.fx) QF.fx.msg(msg, kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : kind === 'warn' ? 'warn' : 'ai');
  }
  /* ---------------- 策略工厂：生成与回测 ---------------- */
  function setGenBusy(b) {
    const btn = $('#btnGenerate');
    btn.disabled = b;
    btn.innerHTML = b
      ? '<span class="spark"><svg class="ico spin"><use href="#i-loader"/></svg></span> 正在生成与回测…'
      : '<span class="spark"><svg class="ico"><use href="#i-bolt"/></svg></span> DeepSeek 批量生成策略';
    if (QF.fx && b) QF.fx.genState('RUNNING', true);
  }

  async function buildDatasets(strategy, baseCodes) {
    const useUniverse = Array.isArray(strategy.universe) && strategy.universe.length > 0;
    const codes = useUniverse ? strategy.universe : baseCodes;
    const out = [], errs = [];
    for (const code of codes) {
      try { out.push({ code, name: stockName(code), bars: await getKline(code, strategy.timeframe || 'day') }); }
      catch (e) { errs.push(`${code}: ${e.message}`); }
    }
    if (!out.length && useUniverse) {
      for (const code of baseCodes) {
        if (codes.includes(code)) continue;
        try { out.push({ code, name: stockName(code), bars: await getKline(code, strategy.timeframe || 'day') }); }
        catch (e) { errs.push(`${code}: ${e.message}`); }
      }
    }
    return { datasets: out, errs };
  }

  async function runFactory() {
    if (S.busy) return;
    const { codes, bad } = collectCodes();
    const kinds = $$('#kindChips .chip.on').map((b) => b.dataset.kind);
    if (!codes.length) return toast('请至少选择一个回测标的，或输入 6 位股票代码', 'err');
    if (!kinds.length) return toast('请至少选择一个策略方向', 'err');
    S.busy = true; setGenBusy(true); clearLog();
    if (bad.length) log('忽略非法代码：' + bad.join('、'), 'err');
    try {
      const count = Number($('#genCount').value) || 6;
      const model = $('#modelSel').value;
      const temperature = Number($('#tempRange').value);
      log(`调用 ${model} 生成 ${count} 条策略（${kinds.join('/')}，温度 ${temperature}）…`);
      const t0 = performance.now();
      const out = await QF.llm.generateStrategies({ stocks: codes.map((c) => ({ code: c, name: stockName(c) })), kinds, count, temperature, model });
      log(`收到 ${out.strategies.length + out.dropped.length} 条，DSL 校验通过 ${out.strategies.length} 条（${((performance.now() - t0) / 1000).toFixed(1)}s${out.mock ? ' · 模拟模式' : ''}）`, out.strategies.length ? 'ok' : 'err');
      out.dropped.forEach((d) => log(`剔除「${d.name}」：${d.reason}`, 'err'));
      if (!out.strategies.length) throw new Error('AI 返回的策略均未通过规则校验，请重试或降低温度');
      log('拉取真实历史行情并逐条回测…');
      const items = [];
      for (const st of out.strategies) {
        const { datasets, errs } = await buildDatasets(st, codes);
        errs.forEach((e) => log('行情获取失败 ' + e, 'err'));
        const res = QF.backtest.run(st, datasets);
        if (res.ok) items.push({ strat: st, res, codes: datasets.map((d) => d.code) });
        else log(`「${st.name}」回测失败：${res.error}`, 'err');
      }
      if (!items.length) throw new Error('所有策略均回测失败，请检查股票池或稍后重试');
      items.sort((a, b) => b.res.metrics.score - a.res.metrics.score || b.res.metrics.excessPct - a.res.metrics.excessPct);
      S.results = items; S.sel = 0;
      log(`回测完成：${items.length} 条策略 × ${codes.length} 个标的，已按综合评分排序`, 'ok');
      if (QF.fx) QF.fx.genState('DONE', false);
      renderFactory(); selectResult(0);
      toast(`已生成并回测 ${items.length} 条策略，最佳评分 ${items[0].res.metrics.score.toFixed(1)}`);
    } catch (e) {
      log('失败：' + e.message, 'err');
      if (QF.fx) QF.fx.genState('ERROR', false);
      toast(e.message, 'err');
    } finally {
      S.busy = false; setGenBusy(false);
    }
  }

  /* ---------------- 排名表 ---------------- */
  function resultRowHtml(item, i, selected) {
    const m = item.res.metrics, s = item.strat;
    const rc = i === 0 ? 'rank-1' : i === 1 ? 'rank-2' : i === 2 ? 'rank-3' : '';
    return `<tr class="clickable${selected ? ' selected' : ''}" data-i="${i}">
      <td><span class="rank-badge ${rc}">${i + 1}</span></td>
      <td><div>${esc(s.name)}</div><small class="muted" style="display:block">${esc(s.summary || s.entry)}</small></td>
      <td><span class="style-dot style-${esc(s.style)}"><i></i>${esc(QF.llm.STYLE_LABEL[s.style] || s.style)}${s.timeframe === 'm5' ? '·5m' : ''}</span></td>
      <td class="${clsOf(m.totalReturnPct)}">${fmtPct(m.totalReturnPct)}</td>
      <td class="${clsOf(m.excessPct)}">${fmtPct(m.excessPct)}</td>
      <td>${m.maxDrawdownPct.toFixed(2)}%</td>
      <td>${m.sharpe == null ? '—' : m.sharpe.toFixed(2)}</td>
      <td>${m.winRatePct.toFixed(1)}%</td>
      <td>${m.trades}</td>
      <td><span class="score-pill ${m.score >= 70 ? 'score-hi' : m.score >= 45 ? 'score-mid' : ''}">${m.score.toFixed(1)}</span></td>
    </tr>`;
  }

  function renderFactory() {
    const list = S.results, has = list.length > 0;
    $('#factoryEmpty').hidden = has;
    $('#factoryTableWrap').hidden = !has;
    $('#detailPanel').hidden = !has;
    if (!has) {
      S.sel = -1;
      ['stCount', 'stBest', 'stAvg', 'stBeat'].forEach((k) => { $('#' + k).textContent = '—'; });
      $('#rankMeta').textContent = '尚未生成';
      return;
    }
    const ms = list.map((r) => r.res.metrics);
    const best = Math.max.apply(null, ms.map((m) => m.totalReturnPct));
    const avg = ms.reduce((s, m) => s + m.totalReturnPct, 0) / ms.length;
    const beat = ms.filter((m) => m.excessPct > 0).length;
    $('#stCount').textContent = String(list.length);
    $('#stBest').textContent = fmtPct(best); $('#stBest').className = 'stat-v mono ' + clsOf(best);
    $('#stAvg').textContent = fmtPct(avg); $('#stAvg').className = 'stat-v mono ' + clsOf(avg);
    $('#stBeat').textContent = `${beat} / ${list.length}`; $('#stBeat').className = 'stat-v mono ' + (beat > list.length / 2 ? 'up' : '');
    if (QF.fx) ['stCount', 'stBest', 'stAvg', 'stBeat'].forEach((k) => QF.fx.bump($('#' + k)));
    const lastT = list[0].res.equity[list[0].res.equity.length - 1].t;
    $('#rankMeta').textContent = `${list.length} 条策略 · 按综合评分排序 · 数据截至 ${String(lastT).slice(0, 16)}`;
    $('#factoryTbody').innerHTML = list.map((it, i) => resultRowHtml(it, i, i === S.sel)).join('');
    if (QF.fx) {
      QF.fx.stagger($('#factoryTbody'), 'tr');
      QF.fx.msg(`回测排名已更新 · ${list.length} 条策略，最佳 ${fmtPct(best)}`, 'ok');
    }
  }

  function selectResult(i) {
    if (!S.results[i]) return;
    S.sel = i; S.chartMode = 'equity';
    $$('#factoryTbody tr').forEach((tr) => tr.classList.toggle('selected', Number(tr.dataset.i) === i));
    $$('.chart-tabs .ctab').forEach((b) => b.classList.toggle('active', b.dataset.chart === 'equity'));
    renderDetail('dt', S.results[i], { trades: true });
    drawChart($('#dtChart'), S.results[i].res, 'equity');
    if (QF.cockpit && QF.cockpit.setTarget) QF.cockpit.setTarget(S.results[i]);
  }
  /* ---------------- 详情面板（工厂 dt* / 策略库 lib* 复用） ---------------- */
  const reasonLabel = (r) => ({ signal: '规则离场', stop: '止损', trail: '移动止盈', take: '止盈', time: '到期', eod: '尾盘强平', end: '数据结束' }[r] || r);
  function riskCfgHtml(s) {
    const parts = [`<span><b>止损</b> ${s.stopLossPct}%</span>`, `<span><b>止盈</b> ${s.takeProfitPct}%</span>`];
    if (s.trailingStopPct > 0) parts.push(`<span><b>移动止盈</b> 回撤 ${s.trailingStopPct}%</span>`);
    parts.push(s.timeframe === 'm5' ? `<span><b>最长持有</b> ${s.maxHoldBars || '—'} 根K</span>` : `<span><b>最长持有</b> ${s.maxHoldDays || '不限'} 天</span>`);
    parts.push(`<span><b>仓位</b> ${s.positionPct || 100}%</span>`);
    if (s.closeAtDayEnd) parts.push('<span><b>14:55 尾盘强平</b></span>');
    if (s.anchorSignal) parts.push(`<span><b>题材信号</b> ${esc(s.anchorSignal)}</span>`);
    return parts.join('');
  }
  function metricCells(m) {
    const cells = [
      ['总收益', fmtPct(m.totalReturnPct), clsOf(m.totalReturnPct)],
      ['年化', m.annualizedPct == null ? '—' : fmtPct(m.annualizedPct), clsOf(m.annualizedPct)],
      ['基准持有', fmtPct(m.benchmarkPct), clsOf(m.benchmarkPct)],
      ['超额收益', fmtPct(m.excessPct), clsOf(m.excessPct)],
      ['最大回撤', `-${m.maxDrawdownPct.toFixed(2)}%`, m.maxDrawdownPct > 0 ? 'down' : ''],
      ['夏普', m.sharpe == null ? '—' : m.sharpe.toFixed(2), m.sharpe > 1 ? 'up' : ''],
      ['胜率', m.winRatePct.toFixed(1) + '%', ''],
      ['盈亏比', m.profitFactor == null ? '—' : m.profitFactor.toFixed(2), m.profitFactor > 1.5 ? 'up' : ''],
      ['平均盈利 / 亏损', `${m.avgWinPct == null ? '—' : '+' + m.avgWinPct.toFixed(2) + '%'} / ${m.avgLossPct == null ? '—' : m.avgLossPct.toFixed(2) + '%'}`, ''],
      ['平均持有', `${m.avgHoldBars.toFixed(1)} 根K`, ''],
      ['最大连亏', `${m.maxConsecLoss} 次`, m.maxConsecLoss >= 5 ? 'down' : ''],
      ['交易次数', `${m.trades} 笔 / ${m.days} 根K`, ''],
      ['综合评分', m.score.toFixed(1), m.score >= 70 ? 'up' : ''],
    ];
    return cells.map(([k, v, c]) => `<div class="metric"><span class="mk">${k}</span><span class="mv ${c}">${v}</span></div>`).join('');
  }
  function renderDetail(prefix, item, opt) {
    const s = item.strat || item, m = item.res.metrics, codes = (opt && opt.codes) || item.codes || [];
    $('#' + prefix + 'Name').textContent = s.name;
    const tf = s.timeframe === 'm5' ? '5分钟 · T+0' : '日线 · T+1';
    $('#' + prefix + 'Badges').innerHTML = [
      `<span class="badge badge-cyan">${esc(QF.llm.STYLE_LABEL[s.style] || s.style)}</span>`,
      `<span class="badge badge-violet">${tf}</span>`,
      `<span class="badge badge-amber">评分 ${m.score.toFixed(1)}</span>`,
      codes.length ? `<span class="badge">标的 ${codes.length} 只</span>` : '',
      s.source === 'theme' ? '<span class="badge badge-green">题材龙头</span>' : '',
    ].join('');
    $('#' + prefix + 'Summary').textContent = s.summary || '（无摘要）';
    $('#' + prefix + 'Entry').textContent = s.entry;
    $('#' + prefix + 'Exit').textContent = s.exit;
    $('#' + prefix + 'RiskCfg').innerHTML = riskCfgHtml(s);
    const fill = (id, v, fb) => { $('#' + prefix + id).textContent = v || fb || '—'; };
    fill('Rationale', s.rationale, '（模型未给出逻辑依据）'); fill('Edge', s.edge, '（模型未给出优势来源）');
    fill('Regime', s.regime, '（模型未给出适用环境）'); fill('Risk', s.risk, '（模型未给出风险提示）');
    $('#' + prefix + 'Metrics').innerHTML = metricCells(m);
    if (opt && opt.trades) {
      const tr = item.res.trades || [];
      $('#' + prefix + 'TradeMeta').textContent = tr.length ? `共 ${tr.length} 笔 · 数据区间 ${item.res.equity[0].t} ~ ${item.res.equity[item.res.equity.length - 1].t}` : '该区间内没有触发任何交易';
      $('#' + prefix + 'TradeBody').innerHTML = tr.slice(-120).map((t, i) => `<tr>
        <td>${i + 1}</td><td>${esc(t.name)} <small class="muted">${esc(t.code)}</small></td>
        <td class="mono">${esc(t.entryT)}</td><td class="mono">${fmtPx(t.entryPx)}</td>
        <td class="mono">${esc(t.exitT)}</td><td class="mono">${fmtPx(t.exitPx)}</td>
        <td class="mono ${clsOf(t.retPct)}">${fmtPct(t.retPct)}</td>
        <td>${t.holdBars} 根</td><td>${esc(reasonLabel(t.reason))}</td></tr>`).join('');
      if (QF.fx) QF.fx.stagger($('#' + prefix + 'TradeBody'), 'tr');
    }
  }

  /* ---------------- 图表（ECharts） ---------------- */
  const AXIS_LINE = { lineStyle: { color: 'rgba(139,148,158,.22)' } };
  const AXIS_LABEL = { color: '#8b949e', fontSize: 10.5 };
  const TOOLTIP = { backgroundColor: 'rgba(13,17,23,.96)', borderColor: 'rgba(139,148,158,.25)', textStyle: { color: '#c9d1d9', fontSize: 12 } };
  function maArr(bars, n) {
    const out = []; let sum = 0;
    for (let i = 0; i < bars.length; i++) { sum += bars[i].c; if (i >= n) sum -= bars[i - n].c; out.push(i >= n - 1 ? +(sum / n).toFixed(3) : null); }
    return out;
  }
  function drawChart(el, res, mode) {
    if (!el || !window.echarts || !res || !res.equity || !res.equity.length) return;
    const ec = window.echarts;
    const chart = ec.getInstanceByDom(el) || ec.init(el, { renderer: 'canvas' });
    if (mode === 'price' && res.price && res.price.bars && res.price.bars.length) {
      const bars = res.price.bars, idx = new Map();
      bars.forEach((b, i) => idx.set(b.t, i));
      const marks = (res.price.marks || []).filter((mk) => idx.has(mk.t));
      const zoomStart = bars.length > 140 ? Math.round((1 - 140 / bars.length) * 100) : 0;
      chart.setOption({
        backgroundColor: 'transparent', animationDuration: 500,
        tooltip: Object.assign({ trigger: 'axis', axisPointer: { type: 'cross' }, confine: true }, TOOLTIP),
        legend: { data: ['MA5', 'MA20'], top: 2, right: 8, textStyle: { color: '#8b949e', fontSize: 11 }, itemWidth: 14, itemHeight: 2 },
        grid: { left: 54, right: 16, top: 30, bottom: 46 },
        xAxis: { type: 'category', data: bars.map((b) => b.t), boundaryGap: true, axisLine: AXIS_LINE, axisLabel: AXIS_LABEL },
        yAxis: { scale: true, splitNumber: 4, axisLine: AXIS_LINE, axisLabel: AXIS_LABEL, splitLine: { lineStyle: { color: 'rgba(139,148,158,.1)' } } },
        dataZoom: [{ type: 'inside', start: zoomStart, end: 100 }, { type: 'slider', height: 16, bottom: 8, start: zoomStart, end: 100, borderColor: 'rgba(139,148,158,.2)', textStyle: { color: '#8b949e', fontSize: 10 }, fillerColor: 'rgba(88,166,255,.12)' }],
        series: [
          { name: 'K线', type: 'candlestick', data: bars.map((b) => [b.o, b.c, b.l, b.h]),
            itemStyle: { color: '#f85149', color0: '#3fb950', borderColor: '#f85149', borderColor0: '#3fb950' } },
          { name: 'MA5', type: 'line', data: maArr(bars, 5), showSymbol: false, smooth: true, lineStyle: { width: 1.2, color: '#d2991d' } },
          { name: 'MA20', type: 'line', data: maArr(bars, 20), showSymbol: false, smooth: true, lineStyle: { width: 1.2, color: '#a371f7' } },
          { name: '买入', type: 'scatter', data: marks.filter((mk) => mk.type === 'buy').map((mk) => [idx.get(mk.t), mk.px]),
            symbol: 'triangle', symbolSize: 11, itemStyle: { color: '#f85149', borderColor: '#fff', borderWidth: 0.5 },
            label: { show: false }, tooltip: { formatter: (p) => `买入 @ ${p.value[1]}` } },
          { name: '卖出', type: 'scatter', data: marks.filter((mk) => mk.type === 'sell').map((mk) => [idx.get(mk.t), mk.px]),
            symbol: 'triangle', symbolRotate: 180, symbolSize: 11, itemStyle: { color: '#3fb950', borderColor: '#fff', borderWidth: 0.5 },
            tooltip: { formatter: (p) => `卖出 @ ${p.value[1]}` } },
        ],
      }, true);
      return;
    }
    const eq = res.equity;
    chart.setOption({
      backgroundColor: 'transparent', animationDuration: 500,
      tooltip: Object.assign({ trigger: 'axis', axisPointer: { type: 'line' }, valueFormatter: (v) => (v == null ? '—' : (v > 0 ? '+' : '') + Number(v).toFixed(2) + '%') }, TOOLTIP),
      legend: { data: ['策略资金曲线', '基准（持有）'], top: 2, right: 8, textStyle: { color: '#8b949e', fontSize: 11 }, itemWidth: 14, itemHeight: 2 },
      grid: { left: 50, right: 14, top: 30, bottom: 26 },
      xAxis: { type: 'category', data: eq.map((p) => p.t), boundaryGap: false, axisLine: AXIS_LINE, axisLabel: AXIS_LABEL },
      yAxis: { scale: true, splitNumber: 4, axisLine: AXIS_LINE, axisLabel: Object.assign({ formatter: '{value}%' }, AXIS_LABEL), splitLine: { lineStyle: { color: 'rgba(139,148,158,.1)' } } },
      series: [
        { name: '策略资金曲线', type: 'line', data: eq.map((p) => +((p.eq - 1) * 100).toFixed(2)), showSymbol: false, smooth: true, lineStyle: { width: 2, color: '#58a6ff' },
          areaStyle: { color: new ec.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: 'rgba(88,166,255,.26)' }, { offset: 1, color: 'rgba(88,166,255,0)' }]) } },
        { name: '基准（持有）', type: 'line', data: eq.map((p) => +((p.bench - 1) * 100).toFixed(2)), showSymbol: false, smooth: true, lineStyle: { width: 1.4, type: 'dashed', color: '#8b949e' } },
      ],
    }, true);
  }
  function resizeChart() {
    if (!window.echarts) return;
    ['#dtChart', '#libDtChart'].forEach((sel) => {
      const el = $(sel), inst = el && window.echarts.getInstanceByDom(el);
      if (inst && el.offsetParent !== null) inst.resize();
    });
  }
  /* ---------------- 题材掘金 ---------------- */
  async function loadBoards(force) {
    if (!force && S.boards[S.boardType] && S.boards[S.boardType].length) { renderBoards(); return; }
    if (!force && S.boardType === 'concept' && S.boardTypeLoaded) { renderBoards(); return; }
    S.boardTypeLoaded = true;
    $('#boardsTbody').innerHTML = '<tr><td colspan="4" class="muted pad">加载板块行情…</td></tr>';
    try {
      const j = await getJson(`/api/market/boards?type=${S.boardType}&sort=${S.boardSort}&limit=12`);
      S.boards[S.boardType] = j.boards || [];
      S.boardAt = Date.now();
      renderBoards();
    } catch (e) { $('#boardsTbody').innerHTML = `<tr><td colspan="4" class="muted pad">加载失败：${esc(e.message)}</td></tr>`; }
  }
  function renderBoards() {
    const list = S.boards[S.boardType] || [];
    $('#boardsMeta').textContent = `${S.boardType === 'concept' ? '概念' : '行业'} ${list.length} 个 · ${S.boardSort === 'inflow' ? '按主力净流入' : '按涨幅'} · ${fmtTime((S.boardAt || Date.now()) / 1000)} 更新`;
    if (!list.length) { $('#boardsTbody').innerHTML = '<tr><td colspan="4" class="muted pad">暂无板块数据</td></tr>'; return; }
    $('#boardsTbody').innerHTML = list.map((b) => `<tr>
      <td><b>${esc(b.name)}</b></td>
      <td class="mono ${clsOf(b.pct)}">${fmtPct(b.pct)}</td>
      <td class="mono ${b.mainInflow > 0 ? 'up' : b.mainInflow < 0 ? 'down' : ''}">${fmtInflow(b.mainInflow)}</td>
      <td>${esc(b.leaderName || '—')} <small class="mono ${clsOf(b.leaderPct)}">${fmtPct(b.leaderPct)}</small></td></tr>`).join('');
    if (QF.fx) QF.fx.stagger($('#boardsTbody'), 'tr');
  }
  async function loadHot(force) {
    if (!force && S.hot.length) { renderHot(); return; }
    $('#hotTbody').innerHTML = '<tr><td colspan="5" class="muted pad">加载热股榜…</td></tr>';
    try {
      const j = await getJson('/api/market/hot?limit=12');
      S.hot = j.stocks || [];
      renderHot();
    } catch (e) { $('#hotTbody').innerHTML = `<tr><td colspan="5" class="muted pad">加载失败：${esc(e.message)}</td></tr>`; }
  }
  function renderHot() {
    if (!S.hot.length) { $('#hotTbody').innerHTML = '<tr><td colspan="5" class="muted pad">暂无热股数据</td></tr>'; return; }
    $('#hotTbody').innerHTML = S.hot.map((s) => `<tr>
      <td><b>${esc(s.name)}</b> <small class="mono muted">${esc(s.code)}</small></td>
      <td class="mono ${clsOf(s.pct)}">${fmtPct(s.pct)}</td>
      <td class="mono">${fmtPx(s.price)}</td>
      <td class="mono">${s.turnover.toFixed(2)}%</td>
      <td class="mono">${s.volRatio.toFixed(2)}</td></tr>`).join('');
    if (QF.fx) QF.fx.stagger($('#hotTbody'), 'tr');
  }
  function loadThemesData(force) {
    S.boardLoaded = true;
    loadBoards(force); loadHot(force);
  }
  async function mineThemes() {
    if (S.mining) return;
    S.mining = true;
    const btn = $('#btnMineTheme');
    btn.disabled = true; btn.innerHTML = '<span class="spark"><svg class="ico spin"><use href="#i-loader"/></svg></span> DeepSeek 研判中…';
    if (QF.fx) QF.fx.msg('开始研判热点题材 · 分析板块与热股榜…', 'ai');
    try {
      if (!S.boards[S.boardType].length) await loadBoards(false);
      if (!S.hot.length) await loadHot(false);
      const ctx = { type: S.boardType, date: new Date().toISOString().slice(0, 10), boards: (S.boards[S.boardType] || []).slice(0, 12), stocks: S.hot.slice(0, 12) };
      if (!ctx.boards.length && !ctx.stocks.length) throw new Error('没有可用的板块/热股行情，请先刷新行情');
      const out = await QF.llm.mineThemes(ctx);
      S.themes = out; S.themeResults = []; S.themeBusy = -1;
      $('#themeStratPanel').hidden = true;
      renderThemeCards();
      if (QF.fx) QF.fx.msg(`题材研判完成 · 捕获 ${out.themes.length} 个热点题材`, 'ok');
      toast(`已研判 ${out.themes.length} 个热点题材${out.mock ? '（模拟模式）' : ''}`);
    } catch (e) { toast(e.message, 'err'); }
    finally { S.mining = false; btn.disabled = false; btn.innerHTML = '<svg class="ico"><use href="#i-spark"/></svg> DeepSeek 研判热点题材'; }
  }
  function renderThemeCards() {
    const t = S.themes;
    $('#themeEmpty').hidden = !!t;
    $('#themeCards').hidden = !t;
    if (!t) return;
    $('#themeMeta').textContent = `${t.themes.length} 个题材 · ${t.marketSummary || ''}`;
    $('#themeCards').innerHTML = t.themes.map((th, i) => {
      const dots = [1, 2, 3, 4, 5].map((n) => `<i class="${n <= th.heat ? 'on' : ''}"></i>`).join('');
      const ul = (arr, cls) => (arr && arr.length ? `<ul class="${cls || ''}">${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<span class="muted">—</span>');
      const leaders = th.leaders.length ? th.leaders.map((l) => `<span class="tc-leader">${esc(l.name || l.code)}${l.code ? ` <code>${esc(l.code)}</code>` : ''} <span class="role">${esc(l.role)}</span></span>`).join('') : '<span class="muted">—</span>';
      const busy = S.themeBusy === i;
      return `<article class="theme-card">
        <div class="tc-head"><span class="tc-title">${esc(th.theme)}</span><span class="tc-stage">${esc(th.stage)}</span><span class="tc-heat">热度 ${th.heat}/5 ${dots}</span></div>
        <p class="tc-logic">${esc(th.logic || '—')}</p>
        <div class="tc-grid">
          <div><span class="tc-lab">催化因素</span>${ul(th.catalysts)}</div>
          <div><span class="tc-lab">龙头标的</span><div class="tc-leaders">${leaders}</div></div>
          <div><span class="tc-lab">观察信号</span>${ul(th.watchSignals)}</div>
          <div><span class="tc-lab">风险提示</span>${ul(th.risks, 'risk')}</div>
        </div>
        <div class="tc-actions">
          <span class="tc-action">操作：${esc(th.action || '—')}</span>
          <button class="btn btn-primary btn-sm btn-theme-strat" data-theme="${i}" ${busy ? 'disabled' : ''}>${busy ? '<svg class="ico spin"><use href="#i-loader"/></svg> 生成并回测中…' : '<svg class="ico"><use href="#i-bolt"/></svg> 生成 3 条龙头策略并回测'}</button>
        </div>
      </article>`;
    }).join('');
    if (QF.fx) QF.fx.staggerCards($('#themeCards'), '.theme-card');
  }
  async function runThemeStrategies(i) {
    if (S.themeBusy >= 0 || !S.themes || !S.themes.themes[i]) return;
    const th = S.themes.themes[i];
    S.themeBusy = i; renderThemeCards();
    try {
      const leaders = (th.leaders || []).filter((l) => /^\d{6}$/.test(l.code));
      if (!leaders.length) throw new Error('该题材没有可用的龙头股票代码，无法回测');
      const out = await QF.llm.themeStrategies(th, leaders, $('#modelSel').value);
      const items = [];
      for (const st of out.strategies) {
        const { datasets } = await buildDatasets(st, leaders.map((l) => l.code));
        if (!datasets.length) continue;
        const res = QF.backtest.run(st, datasets);
        if (res.ok) items.push({ strat: st, res, codes: datasets.map((d) => d.code), theme: th.theme });
      }
      if (!items.length) throw new Error('题材策略均回测失败');
      items.sort((a, b) => b.res.metrics.score - a.res.metrics.score);
      S.themeResults = items;
      $('#themeStratPanel').hidden = false;
      $('#themeStratMeta').textContent = `题材「${th.theme}」· ${items.length} 条 · 点击行设为演示策略并加入策略库`;
      $('#themeTbody').innerHTML = items.map((it, k) => resultRowHtml(it, k, k === 0)).join('');
      if (QF.cockpit && QF.cockpit.setTarget) QF.cockpit.setTarget(items[0]);
      if (QF.fx) {
        QF.fx.stagger($('#themeTbody'), 'tr');
        QF.fx.msg(`题材「${th.theme}」生成 ${items.length} 条龙头策略并完成回测`, 'ok');
      }
      $('#themeStratPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      toast(`题材「${th.theme}」生成并回测 ${items.length} 条策略`);
    } catch (e) { toast(e.message, 'err'); }
    finally { S.themeBusy = -1; renderThemeCards(); }
  }
  /* ---------------- 策略库（localStorage） ---------------- */
  const LIB_KEY = 'qf_library';
  function loadLibrary() {
    try {
      const raw = JSON.parse(localStorage.getItem(LIB_KEY) || '[]');
      S.lib = Array.isArray(raw) ? raw.filter((x) => x && x.strat && x.strat.entry && x.strat.exit) : [];
    } catch (_) { S.lib = []; }
    const el = $('#libCount'); if (el) el.textContent = S.lib.length ? String(S.lib.length) : '';
  }
  function saveLibrary() {
    try { localStorage.setItem(LIB_KEY, JSON.stringify(S.lib)); }
    catch (e) { toast('本地存储写入失败：' + e.message, 'err'); }
    const el = $('#libCount'); if (el) el.textContent = S.lib.length ? String(S.lib.length) : '';
  }
  function addToLibrary(item) {
    const s = item.strat, m = item.res.metrics, codes = item.codes || [];
    const sig = [s.name, s.entry, s.exit, codes.join(',')].join('|');
    if (S.lib.some((x) => x.sig === sig)) { toast('该策略已在策略库中'); return false; }
    S.lib.unshift({
      id: 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), sig,
      savedAt: new Date().toISOString(), strat: s, codes,
      snapshot: { totalReturnPct: m.totalReturnPct, excessPct: m.excessPct, maxDrawdownPct: m.maxDrawdownPct, sharpe: m.sharpe, winRatePct: m.winRatePct, trades: m.trades, score: m.score },
    });
    if (S.lib.length > 200) S.lib.length = 200;
    saveLibrary();
    toast(`已加入策略库：${s.name}`);
    return true;
  }
  function renderLibrary() {
    const el = $('#libCount'); if (el) el.textContent = S.lib.length ? String(S.lib.length) : '';
    const grid = $('#libGrid');
    if (!S.lib.length) {
      grid.innerHTML = '<div class="panel lib-empty"><div class="empty-ico"><svg class="ico-xl"><use href="#i-book"/></svg></div><p class="empty-t">策略库还是空的</p><p>在「策略工厂」或「题材掘金」选中满意的策略后点击「加入策略库」，即可长期保存并随时用最新行情重跑回测。</p></div>';
      $('#libDetailPanel').hidden = true; S.libShown = null;
      return;
    }
    if (S.libShown && !S.lib.some((x) => x.id === S.libShown)) { S.libShown = null; $('#libDetailPanel').hidden = true; }
    grid.innerHTML = S.lib.map((x) => {
      const s = x.strat, p = x.snapshot || {};
      const dt = x.savedAt ? new Date(x.savedAt) : null;
      const when = dt && !isNaN(dt) ? `${dt.getMonth() + 1}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}` : '—';
      const badge = x.codes && x.codes.length ? `<span>${x.codes.length} 只</span>` : '';
      return `<article class="lib-card${S.libShown === x.id ? ' selected' : ''}" data-id="${esc(x.id)}">
        <h4>${esc(s.name)}</h4>
        <div class="badges">
          <span class="badge badge-cyan">${esc(QF.llm.STYLE_LABEL[s.style] || s.style)}</span>
          <span class="badge badge-violet">${s.timeframe === 'm5' ? '5分钟 T+0' : '日线 T+1'}</span>
          ${s.source === 'theme' ? '<span class="badge badge-green">题材龙头</span>' : ''}
        </div>
        <p class="lc-sum">${esc(s.summary || s.entry)}</p>
        <div class="lc-stats">
          <span class="${clsOf(p.totalReturnPct)}"><small>总收益</small>${fmtPct(p.totalReturnPct)}</span>
          <span class="${clsOf(p.excessPct)}"><small>超额</small>${fmtPct(p.excessPct)}</span>
          <span><small>评分</small>${p.score == null ? '—' : p.score.toFixed(1)}</span>
          <span><small>交易</small>${p.trades == null ? '—' : p.trades}</span>
        </div>
        <div class="lc-foot"><span class="muted">${when}${badge ? ' · ' + badge.replace(/<[^>]+>/g, '') : ''}</span>
          <button class="btn btn-ghost btn-sm act-view" data-id="${esc(x.id)}">重跑回测</button>
          <button class="btn btn-ghost btn-sm danger act-del" data-id="${esc(x.id)}">删除</button>
        </div>
      </article>`;
    }).join('');
    if (QF.fx) QF.fx.staggerCards($('#libGrid'), '.lib-card');
  }
  async function openLibItem(id) {
    const x = S.lib.find((it) => it.id === id);
    if (!x) return;
    S.libShown = id;
    $$('#libGrid .lib-card').forEach((c) => c.classList.toggle('selected', c.dataset.id === id));
    const panel = $('#libDetailPanel');
    panel.hidden = false;
    $('#libDtName').textContent = x.strat.name;
    $('#libDtSummary').textContent = '正在用最新行情重跑回测…';
    $('#libDtMetrics').innerHTML = '';
    try {
      const codes = (x.codes && x.codes.length) ? x.codes : (x.strat.universe || []);
      if (!codes.length) throw new Error('该策略没有保存标的代码');
      const datasets = [];
      for (const code of codes) datasets.push({ code, name: stockName(code), bars: await getKline(code, x.strat.timeframe || 'day') });
      const res = QF.backtest.run(x.strat, datasets);
      if (!res.ok) throw new Error(res.error || '回测失败');
      if (QF.cockpit && QF.cockpit.setTarget) QF.cockpit.setTarget({ strat: x.strat, res, codes });
      renderDetail('libDt', { strat: x.strat, res, codes }, {});
      drawChart($('#libDtChart'), res, 'equity');
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (x.id === S.libShown) resizeChart();
    } catch (e) {
      $('#libDtSummary').textContent = '重跑回测失败：' + e.message;
      toast(e.message, 'err');
    }
  }
  function exportLibrary() {
    if (!S.lib.length) return toast('策略库为空，没有可导出的内容', 'err');
    const blob = new Blob([JSON.stringify({ app: 'QuantForge', version: 1, exportedAt: new Date().toISOString(), strategies: S.lib }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `quantforge-strategies-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`已导出 ${S.lib.length} 条策略`);
  }
  function clearLibrary() {
    if (!S.lib.length) return toast('策略库已经是空的');
    if (!confirm(`确定清空策略库中的 ${S.lib.length} 条策略？此操作不可恢复（建议先导出 JSON）。`)) return;
    S.lib = []; S.libShown = null; saveLibrary(); $('#libDetailPanel').hidden = true; renderLibrary(); toast('策略库已清空');
  }
  /* ---------------- 设置 ---------------- */
  function showTestOut(text, kind) {
    const el = $('#testOut');
    el.hidden = false; el.className = 'test-out' + (kind ? ' ' + kind : '');
    el.innerHTML = (kind && QF.fx ? QF.fx.toastIcon(kind) : '') + '<span>' + esc(text) + '</span>';
  }
  function saveKey() {
    const v = ($('#keyInput').value || '').trim();
    if (!v) return toast('请先填写 DeepSeek API Key', 'err');
    if (/\s/.test(v)) return toast('API Key 中不应包含空格', 'err');
    QF.llm.setKey(v);
    refreshKeyUi();
    checkHealth();
    showTestOut('Key 已保存到本机浏览器（localStorage），可点击「测试连接」校验。', 'ok');
    toast('API Key 已保存');
  }
  async function testKey() {
    const btn = $('#btnTestKey');
    btn.disabled = true; showTestOut('正在校验 Key…', '');
    try {
      const r = await QF.llm.testKey();
      if (r.mock) showTestOut(r.message || '模拟模式已启用', 'ok');
      else showTestOut(`连接成功 · 可用模型：${(r.models || []).join('、') || 'deepseek-chat'}`, 'ok');
    } catch (e) { showTestOut(e.message, 'err'); }
    finally { btn.disabled = false; }
  }
  function clearKey() {
    QF.llm.setKey(''); $('#keyInput').value = '';
    refreshKeyUi();
    showTestOut('已清除浏览器中保存的 Key。', '');
    checkHealth(); toast('已清除本地 Key');
  }

  /* ---------------- 自备 Key / 专业量化 弹窗 ---------------- */
  const PRO_SEEN_KEY = 'quant-forge.pro.seen';
  const MODEL_LS = 'qf_deepseek_model';
  const KEY_PATTERN = /^sk-[A-Za-z0-9_-]{16,}$/;
  function maskKey(key) {
    const k = String(key || '').trim();
    if (k.length <= 8) return k.slice(0, 2) + '…';
    return k.slice(0, 5) + '…' + k.slice(-4);
  }
  function keyValid(key) { return KEY_PATTERN.test(String(key || '').trim()); }
  function loadModel() {
    let m = '';
    try { m = localStorage.getItem(MODEL_LS) || ''; } catch (_) {}
    return m === 'deepseek-reasoner' ? 'deepseek-reasoner' : 'deepseek-chat';
  }
  function saveModel(model) {
    const m = model === 'deepseek-reasoner' ? 'deepseek-reasoner' : 'deepseek-chat';
    try { localStorage.setItem(MODEL_LS, m); } catch (_) {}
    const sel = $('#modelSel');
    if (sel && sel.value !== m) sel.value = m;
    refreshKeyUi();
  }
  function updateApiBtn() {
    const btn = $('#btn-api-key');
    if (!btn) return;
    const k = QF.llm.getKey();
    const has = !!k;
    btn.classList.toggle('ok', has);
    btn.textContent = has ? 'API ✓' : 'API';
    btn.title = has ? `已配置本机 DeepSeek Key（${maskKey(k)}）· 点击修改` : '配置你自己的 DeepSeek API Key（仅保存在本机）';
  }
  function refreshKeyUi() {
    const k = QF.llm.getKey();
    const input = $('#key-input');
    const state = $('#key-state');
    if (input) input.placeholder = k ? '已保存，粘贴新 Key 可覆盖' : 'sk-... （仅保存在本机浏览器）';
    if (state) {
      if (k) {
        state.className = 'qx-state ok';
        state.textContent = `已设置（${maskKey(k)}）· 本机 Key，生成时经本地服务转发 DeepSeek`;
      } else {
        state.className = 'qx-state';
        state.textContent = '未设置 · 将使用环境变量 Key 或无法调用 DeepSeek';
      }
    }
    const seg = $('#key-model-seg');
    if (seg) {
      const m = loadModel();
      seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.model === m));
    }
    updateApiBtn();
  }
  function setKeyState(cls, text) {
    const state = $('#key-state');
    if (!state) return;
    state.className = 'qx-state' + (cls ? ' ' + cls : '');
    state.textContent = text;
  }
  function modalOpen() {
    const km = $('#key-modal'), pm = $('#pro-modal');
    return !!((km && !km.hidden) || (pm && !pm.hidden));
  }
  function syncModalClass() {
    document.body.classList.toggle('qx-modal-open', modalOpen());
  }
  function openKeyModal() {
    const km = $('#key-modal');
    if (!km) return;
    refreshKeyUi();
    km.hidden = false;
    syncModalClass();
    const input = $('#key-input');
    if (input) {
      input.value = '';
      setTimeout(() => { try { input.focus(); } catch (_) {} }, 60);
    }
  }
  function closeKeyModal() {
    const km = $('#key-modal');
    if (!km) return;
    km.hidden = true;
    syncModalClass();
  }
  function openProModal() {
    const pm = $('#pro-modal');
    if (!pm) return;
    pm.hidden = false;
    syncModalClass();
  }
  function closeProModal() {
    const pm = $('#pro-modal');
    if (!pm) return;
    pm.hidden = true;
    syncModalClass();
  }
  function doSaveKey() {
    const input = $('#key-input');
    const v = String((input && input.value) || '').trim();
    if (!v) { setKeyState('warn', '请先粘贴 DeepSeek API Key（sk- 开头）'); return; }
    if (!keyValid(v)) { setKeyState('err', 'Key 格式不对：应以 sk- 开头，且长度不少于 20 位'); return; }
    QF.llm.setKey(v);
    if (QF.llm.getKey() !== v) { setKeyState('err', '浏览器禁用了本地存储，Key 无法保存'); return; }
    input.value = '';
    refreshKeyUi();
    setKeyState('ok', '已保存到本机 · 全站 AI 生成将走 DeepSeek');
    const kInp = $('#keyInput');
    if (kInp) kInp.value = v;
    checkHealth();
    toast('已保存 DeepSeek Key 到本机（仅浏览器 localStorage）');
  }
  function doClearKey() {
    QF.llm.setKey('');
    const input = $('#key-input');
    if (input) input.value = '';
    refreshKeyUi();
    setKeyState('warn', '已清除本机 Key · 请配置环境变量或在下方重新填写');
    const kInp = $('#keyInput');
    if (kInp) kInp.value = '';
    checkHealth();
    toast('已清除本机 DeepSeek Key');
  }
  function bindKeyProModals() {
    const km = $('#key-modal'), pm = $('#pro-modal');
    if (km) {
      $('#key-modal-close').addEventListener('click', closeKeyModal);
      $('#key-done').addEventListener('click', closeKeyModal);
      $('#key-save').addEventListener('click', doSaveKey);
      $('#key-clear').addEventListener('click', doClearKey);
      $('#key-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); doSaveKey(); }
      });
      km.addEventListener('click', (e) => { if (e.target === km) closeKeyModal(); });
      $('#key-model-seg').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-model]');
        if (!b) return;
        saveModel(b.dataset.model);
        toast(b.dataset.model === 'deepseek-reasoner' ? '已切换 DeepSeek R1 · 推理模型' : '已切换 DeepSeek V3 · 通用模型');
      });
    }
    if (pm) {
      $('#pro-modal-close').addEventListener('click', closeProModal);
      $('#pro-close').addEventListener('click', closeProModal);
      $('#pro-start').addEventListener('click', closeProModal);
      pm.addEventListener('click', (e) => { if (e.target === pm) closeProModal(); });
    }
    if ($('#btn-api-key')) $('#btn-api-key').addEventListener('click', openKeyModal);
    if ($('#btn-pro')) $('#btn-pro').addEventListener('click', openProModal);
    document.addEventListener('keydown', (e) => {
      if (!modalOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeKeyModal();
        closeProModal();
      }
    }, true);
  }
  function bindEvents() {
    $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('.tab'); if (b) switchView(b.dataset.view); });
    const navLib = $('#btnNavLibrary');
    if (navLib) navLib.addEventListener('click', () => switchView('library'));
    const navSet = $('#btnNavSettings');
    if (navSet) navSet.addEventListener('click', () => switchView('settings'));
    $('#btnQuickKey').addEventListener('click', () => { switchView('settings'); $('#keyInput').focus(); });
    $('#stockChips').addEventListener('click', (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      const c = b.dataset.code;
      if (S.selStocks.has(c)) { if (S.selStocks.size <= 1) return toast('至少保留一个标的'); S.selStocks.delete(c); }
      else S.selStocks.add(c);
      b.classList.toggle('on', S.selStocks.has(c));
    });
    $('#kindChips').addEventListener('click', (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      b.classList.toggle('on');
      if (!$$('#kindChips .chip.on').length) b.classList.add('on');
    });
    $('#tempRange').addEventListener('input', (e) => { $('#tempVal').textContent = Number(e.target.value).toFixed(1); });
    $('#btnGenerate').addEventListener('click', runFactory);
    $('#factoryTbody').addEventListener('click', (e) => { const tr = e.target.closest('tr[data-i]'); if (tr) selectResult(Number(tr.dataset.i)); });
    $('#detailPanel').addEventListener('click', (e) => {
      const b = e.target.closest('.chart-tabs .ctab'); if (!b || S.sel < 0 || !S.results[S.sel]) return;
      S.chartMode = b.dataset.chart;
      $$('#detailPanel .chart-tabs .ctab').forEach((x) => x.classList.toggle('active', x === b));
      drawChart($('#dtChart'), S.results[S.sel].res, S.chartMode);
    });
    $('#btnSaveStrat').addEventListener('click', () => { if (S.sel < 0) return; if (addToLibrary(S.results[S.sel])) renderLibrary(); });
    // 题材
    $('#boardTypeSeg').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn'); if (!b) return;
      S.boardType = b.dataset.type;
      $$('#boardTypeSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      loadBoards(false);
    });
    $('#boardSortSeg').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn'); if (!b) return;
      S.boardSort = b.dataset.sort;
      $$('#boardSortSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      delete S.boards[S.boardType]; S.boardTypeLoaded = false; loadBoards(true);
    });
    $('#btnBoardsRefresh').addEventListener('click', () => { delete S.boards[S.boardType]; S.boardTypeLoaded = false; S.hot = []; loadThemesData(true); toast('正在刷新板块与热股行情…'); });
    $('#btnMineTheme').addEventListener('click', mineThemes);
    $('#themeCards').addEventListener('click', (e) => { const b = e.target.closest('.btn-theme-strat'); if (b) runThemeStrategies(Number(b.dataset.theme)); });
    $('#themeTbody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-i]'); if (!tr) return;
      const it = S.themeResults[Number(tr.dataset.i)]; if (!it) return;
      $$('#themeTbody tr').forEach((x) => x.classList.toggle('selected', x === tr));
      if (QF.cockpit && QF.cockpit.setTarget) QF.cockpit.setTarget(it);
      if (addToLibrary(it)) renderLibrary();
    });
    // 策略库
    $('#libGrid').addEventListener('click', (e) => {
      const del = e.target.closest('.act-del');
      if (del) {
        const id = del.dataset.id, x = S.lib.find((it) => it.id === id);
        if (!x || !confirm(`确定删除策略「${x.strat.name}」？`)) return;
        S.lib = S.lib.filter((it) => it.id !== id);
        if (S.libShown === id) { S.libShown = null; $('#libDetailPanel').hidden = true; }
        saveLibrary(); renderLibrary(); toast('已删除'); return;
      }
      const card = e.target.closest('.lib-card'); if (card) openLibItem(card.dataset.id);
    });
    $('#btnLibClose').addEventListener('click', () => { S.libShown = null; $('#libDetailPanel').hidden = true; $$('#libGrid .lib-card').forEach((c) => c.classList.remove('selected')); });
    $('#btnExportLib').addEventListener('click', exportLibrary);
    $('#btnClearLib').addEventListener('click', clearLibrary);
    // 设置
    $('#btnSaveKey').addEventListener('click', saveKey);
    $('#btnTestKey').addEventListener('click', testKey);
    $('#btnClearKey').addEventListener('click', clearKey);
    $('#btnToggleKey').addEventListener('click', () => {
      const inp = $('#keyInput'), show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      $('#btnToggleKey').textContent = show ? '隐藏' : '显示';
    });
    $('#keyInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveKey(); });
    const modelSel = $('#modelSel');
    if (modelSel) modelSel.addEventListener('change', (e) => saveModel(e.target.value));
    bindKeyProModals();
    let rz = 0;
    window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(resizeChart, 120); });
  }

  /* ---------------- 启动 ---------------- */
  function init() {
    renderStockChips();
    $('#tempVal').textContent = Number($('#tempRange').value).toFixed(1);
    $('#keyInput').value = QF.llm.getKey() || '';
    const modelSel = $('#modelSel');
    if (modelSel) modelSel.value = loadModel();
    loadLibrary();
    bindEvents();
    renderFactory();
    refreshKeyUi();
    checkHealth();
    // 首次进入自动弹出一次「专业量化」弹窗（sessionStorage 去重）
    let proSeen = false;
    try { proSeen = sessionStorage.getItem(PRO_SEEN_KEY) === '1'; } catch (_) {}
    if (!proSeen) {
      setTimeout(() => {
        openProModal();
        try { sessionStorage.setItem(PRO_SEEN_KEY, '1'); } catch (_) {}
      }, 1200);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
