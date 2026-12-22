'use strict';
/*
 * QuantForge 本地服务（零依赖）
 * - 静态站点
 * - POST /api/llm        代理 DeepSeek Chat Completions（流式/非流式）
 * - POST /api/llm/test   校验 Key 是否可用
 * - GET  /api/kline      腾讯前复权日 K / 5 分钟 K / 1 分钟 K
 * - GET  /api/market/boards  东财概念/行业板块
 * - GET  /api/market/hot     东财热股（涨幅榜）
 * 密钥仅来自环境变量 DEEPSEEK_API_KEY 或请求头 x-deepseek-key，不落盘、不打印。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8787);
const MOCK = process.env.LLM_MOCK === '1';
const DS_BASE = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.md': 'text/markdown; charset=utf-8' };
const cache = new Map();

function send(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function httpGet(url, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { family: 4, headers: { 'User-Agent': UA, 'Referer': 'https://quote.eastmoney.com/' }, timeout }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); return httpGet(r.headers.location, timeout).then(resolve, reject); }
      const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('上游请求超时')));
    req.on('error', reject);
  });
}
function cachedGet(url, ttl) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.val);
  return httpGet(url).then((r) => { cache.set(url, { at: Date.now(), val: r }); if (cache.size > 120) cache.delete(cache.keys().next().value); return r; });
}

/* ---------------- 行情数据 ---------------- */
function normCode(code) {
  let c = String(code || '').trim().toLowerCase().replace(/^(sh|sz|bj)/, '');
  if (!/^\d{6}$/.test(c)) return null;
  const p = /^(6|5|9)/.test(c) ? 'sh' : /^(4|8)/.test(c) ? 'bj' : 'sz';
  return { code: c, sym: p + c };
}
function tnum(x) { const n = Number(x); return Number.isFinite(n) ? n : NaN; }

async function apiKline(u) {
  const nc = normCode(u.searchParams.get('code'));
  if (!nc) return { status: 400, body: { ok: false, error: '股票代码需为 6 位数字' } };
  const period = u.searchParams.get('period') === 'm1' ? 'm1' : u.searchParams.get('period') === 'm5' ? 'm5' : 'day';
  let count = parseInt(u.searchParams.get('count') || '', 10);
  if (period === 'day') {
    count = Math.min(800, Math.max(60, count || 640));
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${nc.sym},day,,,${count},qfq`;
    const r = await cachedGet(url, 30000);
    const j = JSON.parse(r.body || '{}');
    const node = j.data && j.data[nc.sym];
    const raw = node && (node.qfqday || node.day);
    if (!Array.isArray(raw) || !raw.length) return { status: 404, body: { ok: false, error: '未获取到该代码的日 K 数据（代码可能不存在或已退市）' } };
    const bars = raw.map((b) => ({ t: String(b[0]), o: tnum(b[1]), c: tnum(b[2]), h: tnum(b[3]), l: tnum(b[4]), v: tnum(b[5]) }))
      .filter((b) => [b.o, b.c, b.h, b.l].every(Number.isFinite) && b.c > 0);
    return { status: 200, body: { ok: true, source: 'tencent', code: nc.code, sym: nc.sym, period, count: bars.length, bars } };
  }
  count = period === 'm1' ? Math.min(800, Math.max(48, count || 800)) : Math.min(320, Math.max(48, count || 320));
  const url = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${nc.sym},${period},,${count}`;
  const r = await cachedGet(url, 20000);
  const j = JSON.parse(r.body || '{}');
  const raw = j.data && j.data[nc.sym] && j.data[nc.sym][period];
  if (!Array.isArray(raw) || !raw.length) return { status: 404, body: { ok: false, error: `未获取到该代码的 ${period === 'm1' ? '1' : '5'} 分钟 K 数据（仅支持沪深 A 股）` } };
  const bars = raw.map((b) => {
    const t = String(b[0]); const tk = t.length >= 12 ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(8, 10)}:${t.slice(10, 12)}` : t;
    return { t: tk, o: tnum(b[1]), c: tnum(b[2]), h: tnum(b[3]), l: tnum(b[4]), v: tnum(b[5]) };
  }).filter((b) => [b.o, b.c, b.h, b.l].every(Number.isFinite) && b.c > 0);
  return { status: 200, body: { ok: true, source: 'tencent', code: nc.code, sym: nc.sym, period, count: bars.length, bars } };
}

async function apiBoards(u) {
  const type = u.searchParams.get('type') === 'industry' ? 'industry' : 'concept';
  const limit = Math.min(50, Math.max(5, parseInt(u.searchParams.get('limit') || '20', 10) || 20));
  const sortByInflow = u.searchParams.get('sort') === 'inflow';
  const fsStr = type === 'industry' ? 'm:90+t:2+f:!50' : 'm:90+t:3+f:!50';
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&fltt=2&invt=2&fid=${sortByInflow ? 'f62' : 'f3'}&fs=${encodeURIComponent(fsStr)}&fields=f2,f3,f4,f8,f12,f14,f20,f62,f104,f105,f128,f136,f140,f141,f184`;
  const r = await cachedGet(url, 25000);
  const j = JSON.parse(r.body || '{}');
  const diff = (j.data && j.data.diff) || [];
  const boards = diff.map((d) => ({
    code: d.f12, name: d.f14, pct: tnum(d.f3), price: tnum(d.f2), turnover: tnum(d.f8),
    mainInflow: tnum(d.f62), up: tnum(d.f104), down: tnum(d.f105),
    leaderName: d.f128 || '', leaderCode: d.f140 || '', leaderPct: tnum(d.f136),
  })).filter((b) => Number.isFinite(b.pct));
  return { status: 200, body: { ok: true, source: 'eastmoney', type, sort: sortByInflow ? 'inflow' : 'pct', count: boards.length, boards } };
}

async function apiHot(u) {
  const limit = Math.min(30, Math.max(5, parseInt(u.searchParams.get('limit') || '12', 10) || 12));
  const fsStr = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23';
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${encodeURIComponent(fsStr)}&fields=f2,f3,f8,f10,f12,f14,f20,f62,f100,f184`;
  const r = await cachedGet(url, 25000);
  const j = JSON.parse(r.body || '{}');
  const diff = (j.data && j.data.diff) || [];
  const stocks = diff.map((d) => ({
    code: d.f12, name: d.f14, price: tnum(d.f2), pct: tnum(d.f3), turnover: tnum(d.f8), volRatio: tnum(d.f10),
    amount: tnum(d.f20), mainInflow: tnum(d.f62), industry: d.f100 || '',
  })).filter((s) => Number.isFinite(s.pct));
  return { status: 200, body: { ok: true, source: 'eastmoney', count: stocks.length, stocks } };
}

/* ---------------- DeepSeek 代理 + 测试用 Mock ---------------- */
const MOCK_DAYS = [
  { name: '放量突破20日新高', style: 't1', timeframe: 'day', summary: '突破近 20 个交易日高点且量能放大，右侧跟随趋势启动段。', entry: 'close > ref(hhv(high,20),1) and volume > volma(5) * 1.5 and close > ma(close,20)', exit: 'close < ma(close,10) or crossUnder(ma(close,5), ma(close,20))', stopLossPct: 6, takeProfitPct: 18, trailingStopPct: 8, maxHoldDays: 20, maxHoldBars: 0, positionPct: 100, closeAtDayEnd: false, rationale: '突破前高说明套牢盘被消化，放量确认增量资金进场；跌破10日线离场控制回撤。', edge: '经典右侧趋势跟随，以少量胜率换取高盈亏比，适合放量上行的主升行情。', regime: '趋势 / 主升', risk: '假突破与次日低开；震荡市易被反复止损，可叠加指数或行业强度过滤。', python: '# 日线 T+1：收盘确认信号，次日开盘买入\nif close > hhv(high, 20).shift(1) and vol > ma(vol, 5) * 1.5:\n    buy_next_open()\nif close < ma(close, 10) or ma(close, 5) < ma(close, 20):\n    sell_next_open()' },
  { name: '双均线金叉 + 量能确认', style: 'trend', timeframe: 'day', summary: '5/20 日均线金叉叠加放量与中期多头排列，过滤无量假金叉。', entry: 'crossOver(ma(close,5), ma(close,20)) and volume > volma(20) * 1.2 and close > ma(close,60)', exit: 'crossUnder(ma(close,5), ma(close,20)) or close < ma(close,20)', stopLossPct: 5, takeProfitPct: 15, trailingStopPct: 0, maxHoldDays: 30, maxHoldBars: 0, positionPct: 100, closeAtDayEnd: false, rationale: '金叉代表短期动能占优，60日线之上做多只参与中期趋势向上的标的；放量过滤低质量信号。', edge: '结构简单、参数少，不易过拟合；在趋势行情中能吃到主升段中段。', regime: '中期上升趋势', risk: '均线滞后，震荡市连续小亏；止损固定在入场价下方 5% 防止趋势反转。', python: '# 双均线金叉\nif cross_over(ma(close, 5), ma(close, 20)) and vol > ma(vol, 20) * 1.2 and close > ma(close, 60):\n    buy_next_open()\nif cross_under(ma(close, 5), ma(close, 20)):\n    sell_next_open()' },
  { name: 'RSI 超卖 + 长期趋势回归', style: 'meanrev', timeframe: 'day', summary: '长期均线之上的短期超卖均值回归，逆势做修复反弹。', entry: 'rsi(close,14) < 30 and close > ma(close,60) * 0.93', exit: 'rsi(close,14) > 55 or close > ma(close,20)', stopLossPct: 4, takeProfitPct: 8, trailingStopPct: 0, maxHoldDays: 10, maxHoldBars: 0, positionPct: 100, closeAtDayEnd: false, rationale: 'RSI 进入超卖区说明短期抛压释放，标的中期结构未破时存在修复动能。', edge: '高胜率短线均值回归，与趋势策略低相关，适合震荡市。', regime: '宽幅震荡', risk: '单边下跌中会遇到“超卖再超卖”；不可在明显破位时接飞刀。', python: '# 均值回归：收盘确认，次日开盘买\nif rsi(close, 14) < 30 and close > ma(close, 60) * 0.93:\n    buy_next_open()\nif rsi(close, 14) > 55 or close > ma(close, 20):\n    sell_next_open()' },
  { name: '10日动量加速', style: 't1', timeframe: 'day', summary: '10 日涨幅超阈值且短均线多头排列，跟随资金加速段。', entry: 'roc(close,10) > 5 and ma(close,5) > ma(close,20) and close > open', exit: 'close < ma(close,5) or roc(close,10) < 0', stopLossPct: 5, takeProfitPct: 12, trailingStopPct: 6, maxHoldDays: 15, maxHoldBars: 0, positionPct: 100, closeAtDayEnd: false, rationale: '动量效应在 A 股短期仍然显著：强势股在加速初期延续概率更高，配合短均线多头过滤假动量。', edge: '短线抓主升，持有周期短、资金效率高；适合情绪回暖阶段。', regime: '强势上涨', risk: '追高与情绪退潮回撤；需要严格执行止损与移动止盈。', python: '# 动量加速\nif close / close.shift(10) - 1 > 0.05 and ma(close, 5) > ma(close, 20):\n    buy_next_open()\nif close < ma(close, 5):\n    sell_next_open()' },
  { name: 'MACD 零轴上方金叉', style: 'trend', timeframe: 'day', summary: 'MACD 在零轴上方金叉，确认多头动能再起，中期趋势跟随。', entry: 'crossOver(macd_dif(12,26), macd_dea(12,26,9)) and macd_dif(12,26) > 0 and close > ma(close,60)', exit: 'crossUnder(macd_dif(12,26), macd_dea(12,26,9)) and macd_dif(12,26) > 0', stopLossPct: 6, takeProfitPct: 16, trailingStopPct: 0, maxHoldDays: 30, maxHoldBars: 0, positionPct: 100, closeAtDayEnd: false, rationale: '零轴上方的金叉代表趋势处于多头格局中的再次加速点，比零轴下方金叉胜率更高。', edge: '顺势而为，持仓时间较长，交易成本低；适合趋势行情。', regime: '上升趋势', risk: '指标滞后，顶部死叉离场会回吐部分利润；单边下跌时信号稀少。', python: '# MACD 零轴上金叉（dif/dea 为 12,26,9 标准参数）\nif cross_over(dif, dea) and dif > 0 and close > ma(close, 60):\n    buy_next_open()\nif cross_under(dif, dea) and dif > 0:\n    sell_next_open()' },
];
const MOCK_T0 = [
  { name: '5分钟布林下轨回归', style: 't0', timeframe: 'm5', summary: '5 分钟级别跌破布林下轨且 RSI 超卖时低吸，回归中轨离场，日内了结。', entry: 'close < boll_low(20,2) and rsi(close,14) < 32', exit: 'close > boll_mid(20,2) or rsi(close,14) > 60', stopLossPct: 1.5, takeProfitPct: 2.5, trailingStopPct: 0, maxHoldDays: 0, maxHoldBars: 12, positionPct: 100, closeAtDayEnd: true, rationale: '日内情绪急跌常出现短暂超卖，布林下轨提供客观的偏离度锚点，适合底仓做T降低持仓成本。', edge: '持仓时间短、目标收益小，胜率依赖震荡行情；不隔夜，规避消息面风险。', regime: '日内震荡 / 有底仓做T', risk: '单边下跌日会反复触发止损；A股 T+1 需有底仓或用于 ETF/可转债等回转品种。', python: '# 5分钟做T（底仓做T）\nif close < boll_low(20, 2) and rsi(close, 14) < 32:\n    buy_t_lot()\nif close > boll_mid(20, 2) or rsi(close, 14) > 60:\n    sell_t_lot()\nif time() >= "14:55": force_close()' },
  { name: '5分钟放量均线突破', style: 't0', timeframe: 'm5', summary: '5 分钟均线金叉叠加放量突破，捕捉日内脉冲后按均线或尾盘离场。', entry: 'crossOver(ma(close,5), ma(close,20)) and volume > volma(20) * 1.6', exit: 'crossUnder(ma(close,5), ma(close,20)) or rsi(close,14) > 78', stopLossPct: 1.2, takeProfitPct: 2.0, trailingStopPct: 0, maxHoldDays: 0, maxHoldBars: 16, positionPct: 100, closeAtDayEnd: true, rationale: '放量金叉代表短周期资金主动买入，日内动量延续概率较高；尾盘强平控制隔夜风险。', edge: '快进快出，日内最多持仓约 80 分钟，适合盯盘做T或 ETF 日内回转。', regime: '日内趋势脉冲', risk: '冲高回落假突破、流动性差的个股滑点大；需要严格止损和尾盘强平。', python: '# 5分钟动量做T\nif cross_over(ma(close, 5), ma(close, 20)) and vol > ma(vol, 20) * 1.6:\n    buy_t_lot()\nif cross_under(ma(close, 5), ma(close, 20)) or rsi(close, 14) > 78:\n    sell_t_lot()\nif time() >= "14:55": force_close()' },
];
function mockPick(meta) {
  const kinds = (meta && meta.kinds) || ['t0', 't1', 'trend', 'meanrev'];
  const wantM5 = kinds.includes('t0');
  const wantDay = kinds.some((k) => k !== 't0');
  let out = [];
  if (wantM5) out = out.concat(MOCK_T0.map((s) => ({ ...s })));
  if (wantDay) out = out.concat(MOCK_DAYS.filter((s) => kinds.includes('all') || kinds.includes(s.style) || (kinds.includes('t1') && s.style === 't1')).map((s) => ({ ...s })));
  if (!out.length) out = [...MOCK_DAYS, ...MOCK_T0].map((s) => ({ ...s }));
  const n = Math.min(out.length, Math.max(1, Number(meta && meta.count) || out.length));
  return out.slice(0, n);
}
function mockReply(payload) {
  const meta = payload.meta || {};
  const purpose = payload.purpose || meta.purpose || 'strategies';
  let obj;
  if (purpose === 'themes') {
    const boards = (meta.boards || []).slice(0, 3);
    obj = { marketSummary: '模拟模式：基于提供的实时板块快照生成题材研判。', themes: (boards.length ? boards : [{ name: '示例题材', pct: 3.1, turnover: 2.0, mainInflow: 1e8, leaderName: '示例龙头', leaderCode: '600000', up: 30, down: 5 }]).map((b, i) => ({
      theme: b.name, heat: Math.max(2, 5 - i), stage: b.pct > 4 ? '发酵' : '启动',
      logic: `板块当日 ${b.pct >= 0 ? '+' : ''}${Number(b.pct).toFixed(2)}%，成交活跃度 ${Number(b.turnover || 0).toFixed(1)}%，主力净流入 ${Math.round(Number(b.mainInflow || 0) / 1e8 * 100) / 100} 亿元，资金关注度较高。`,
      catalysts: ['政策/事件催化', '龙头公司业绩或订单超预期', '资金面持续净流入'],
      leaders: [{ name: b.leaderName || '龙头股', code: b.leaderCode || '', role: '龙头' }],
      watchSignals: ['板块指数放量站上 5 日线', '龙头不出现放量长阴', '涨停家数维持扩张'],
      risks: ['题材轮动快、次日分化', '高位股兑现回落'],
      action: b.pct > 5 ? '关注（不追高，等分歧回踩）' : '关注（观察龙头承接）',
    })) };
  } else if (purpose === 'theme_strategies') {
    const theme = meta.theme || {};
    const codes = (theme.codes || []).slice(0, 3);
    const base = { ...MOCK_DAYS[0], universe: codes, summary: `围绕「${theme.name || '题材'}」的龙头回踩 / 突破策略（模拟生成）。` };
    obj = { strategies: [
      { ...base, name: `${theme.name || '题材'}·龙头放量突破`, entry: 'close > ref(hhv(high,20),1) and volume > volma(5) * 1.5 and close > ma(close,20)' },
      { ...MOCK_DAYS[2], name: `${theme.name || '题材'}·强势股回踩低吸`, universe: codes },
    ] };
  } else {
    obj = { strategies: mockPick(meta) };
  }
  return { id: 'mock-' + Date.now(), object: 'chat.completion', model: 'mock-deepseek-chat', mock: true,
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(obj) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
}

async function apiLlmTest(req, res) {
  if (MOCK) return send(res, 200, { ok: true, mock: true, message: '模拟模式已启用（LLM_MOCK=1），不校验真实 Key' });
  const key = process.env.DEEPSEEK_API_KEY || req.headers['x-deepseek-key'];
  if (!key) return send(res, 400, { ok: false, error: '未填写 API Key' });
  try {
    const r = await new Promise((resolve, reject) => {
      const rq = https.get(DS_BASE + '/models', { headers: { Authorization: 'Bearer ' + key, 'User-Agent': UA }, timeout: 15000 }, (rsp) => {
        const ch = []; rsp.on('data', (c) => ch.push(c)); rsp.on('end', () => resolve({ status: rsp.statusCode, body: Buffer.concat(ch).toString('utf8') }));
      });
      rq.on('timeout', () => rq.destroy(new Error('请求超时'))); rq.on('error', reject);
    });
    if (r.status === 200) {
      let models = [];
      try { models = (JSON.parse(r.body).data || []).map((m) => m.id); } catch (_) {}
      return send(res, 200, { ok: true, models });
    }
    let msg = 'Key 校验失败';
    try { msg = JSON.parse(r.body).error.message || msg; } catch (_) {}
    return send(res, r.status === 401 ? 401 : 502, { ok: false, error: msg });
  } catch (e) { return send(res, 502, { ok: false, error: '无法连接 DeepSeek：' + e.message }); }
}

async function apiLlm(req, res) {
  let payload;
  try { payload = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: '请求体不是合法 JSON' }); }
  if (!Array.isArray(payload.messages) || !payload.messages.length) return send(res, 400, { error: '缺少 messages' });
  if (MOCK) return send(res, 200, mockReply(payload));
  const key = process.env.DEEPSEEK_API_KEY || req.headers['x-deepseek-key'];
  if (!key) return send(res, 401, { error: '未配置 DeepSeek API Key：请在页面「设置」中填写，或启动前设置环境变量 DEEPSEEK_API_KEY' });
  const model = payload.model === 'deepseek-reasoner' ? 'deepseek-reasoner' : 'deepseek-chat';
  const out = {
    model,
    messages: payload.messages.slice(0, 12).map((m) => ({ role: ['system', 'assistant', 'user'].includes(m.role) ? m.role : 'user', content: String(m.content || '').slice(0, 60000) })),
    temperature: Math.min(1.5, Math.max(0, Number.isFinite(Number(payload.temperature)) ? Number(payload.temperature) : 0.7)),
    max_tokens: Math.min(8192, Math.max(256, parseInt(payload.max_tokens, 10) || 4096)),
    stream: !!payload.stream,
  };
  if (payload.json !== false && model === 'deepseek-chat') out.response_format = { type: 'json_object' };
  const body = Buffer.from(JSON.stringify(out));
  const target = new URL(DS_BASE + '/chat/completions');
  const rq = https.request({ hostname: target.hostname, port: target.port || 443, path: target.pathname + target.search, method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': body.length, 'Accept': out.stream ? 'text/event-stream' : 'application/json', 'User-Agent': UA }, timeout: 180000 }, (rsp) => {
    if (out.stream && rsp.statusCode === 200) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      rsp.pipe(res);
      rsp.on('error', () => res.end());
      return;
    }
    const ch = []; rsp.on('data', (c) => ch.push(c));
    rsp.on('end', () => {
      const text = Buffer.concat(ch).toString('utf8');
      if (rsp.statusCode >= 200 && rsp.statusCode < 300) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(text);
      } else {
        let msg = `DeepSeek 返回 ${rsp.statusCode}`;
        try { msg = JSON.parse(text).error.message || msg; } catch (_) {}
        send(res, rsp.statusCode === 401 ? 401 : 502, { error: msg });
      }
    });
  });
  rq.on('timeout', () => { rq.destroy(new Error('DeepSeek 响应超时（180s）')); });
  rq.on('error', (e) => { if (!res.headersSent) send(res, 502, { error: '调用 DeepSeek 失败：' + e.message }); else res.end(); });
  rq.end(body);
}

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);
  try {
    if (p.startsWith('/api/')) {
      if (p === '/api/health' && req.method === 'GET') return send(res, 200, {
        ok: true, name: 'QuantForge', version: '1.0.0', time: new Date().toISOString(),
        llm: { configured: MOCK || !!process.env.DEEPSEEK_API_KEY, mock: MOCK, model: 'deepseek-chat' },
        data: { kline: 'tencent', market: 'eastmoney', periods: ['day', 'm5', 'm1'] },
      });
      if (p === '/api/llm/test' && req.method === 'POST') return await apiLlmTest(req, res);
      if (p === '/api/llm' && req.method === 'POST') return await apiLlm(req, res);
      if (p === '/api/kline' && req.method === 'GET') { const r = await apiKline(u); return send(res, r.status, r.body); }
      if (p === '/api/market/boards' && req.method === 'GET') { const r = await apiBoards(u); return send(res, r.status, r.body); }
      if (p === '/api/market/hot' && req.method === 'GET') { const r = await apiHot(u); return send(res, r.status, r.body); }
      return send(res, 404, { ok: false, error: '未知接口' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method Not Allowed'); }
    let rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const fp = path.normalize(path.join(ROOT, rel));
    if (!fp.startsWith(ROOT) || /(^|\/)\.[^/]/.test(rel) || rel.startsWith('legacy-game')) { res.writeHead(403); return res.end('Forbidden'); }
    fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(fp).pipe(res);
    });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { ok: false, error: '服务内部错误：' + e.message });
    else res.end();
  }
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`QuantForge 已启动： http://127.0.0.1:${PORT}/`);
  console.log(`DeepSeek：${MOCK ? '模拟模式（LLM_MOCK=1，仅用于联调）' : (process.env.DEEPSEEK_API_KEY ? '已读取环境变量 DEEPSEEK_API_KEY' : '等待在页面「设置」中填写 API Key')}`);
});
