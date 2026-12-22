/*
 * QuantForge · DeepSeek 调用层
 * - 构造「批量生成策略 / 题材研判 / 题材龙头策略」提示词
 * - 调用本机 /api/llm 代理，解析 JSON 并按 DSL 校验、字段归一
 */
(function () {
  'use strict';
  const QF = (window.QF = window.QF || {});
  const KEY_LS = 'qf_deepseek_key';

  const STYLE_LABEL = { t0: 'T+0 日内做T', t1: 'T+1 短线', trend: '趋势跟踪', meanrev: '均值回归' };

  function getKey() {
    try { return localStorage.getItem(KEY_LS) || ''; } catch (_) { return ''; }
  }
  function setKey(k) {
    try { if (k) localStorage.setItem(KEY_LS, k); else localStorage.removeItem(KEY_LS); } catch (_) {}
  }

  /* ---------------- 通用调用 ---------------- */
  async function fetchJson(url, opt) {
    let r;
    try { r = await fetch(url, opt); } catch (e) { throw new Error('无法连接本地服务（请确认 node server.js 正在运行）'); }
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (_) {}
    if (!r.ok) throw new Error((j && (j.error || j.message)) || `请求失败（HTTP ${r.status}）`);
    if (!j) throw new Error('服务返回了无法解析的内容');
    return j;
  }

  async function chat(messages, opt = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const key = getKey();
    if (key) headers['x-deepseek-key'] = key;
    const body = {
      messages,
      model: opt.model || 'deepseek-chat',
      temperature: Number.isFinite(opt.temperature) ? opt.temperature : 0.8,
      max_tokens: opt.maxTokens || 4096,
      json: true,
      meta: opt.meta || undefined,
    };
    const j = await fetchJson('/api/llm', { method: 'POST', headers, body: JSON.stringify(body) });
    const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!content || typeof content !== 'string') throw new Error('DeepSeek 返回内容为空');
    return { obj: parseJsonLoose(content), mock: !!j.mock, model: j.model || body.model };
  }

  function parseJsonLoose(text) {
    let s = String(text).trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) s = fence[1].trim();
    try { return JSON.parse(s); } catch (_) {}
    // 兜底：截取第一个 { 到最后一个 }
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {}
    }
    throw new Error('AI 返回的不是合法 JSON，请重试');
  }

  /* ---------------- 提示词 ---------------- */
  const DSL_DOC = `规则表达式 DSL（所有函数只使用当前及历史数据，无未来函数）：
字段：open close high low volume（可简写 o c h l）
运算：+ - * / %，比较 > < >= <= == !=，逻辑 and or not（也支持 && || !），括号
函数：
 ma(x,n) / ema(x,n) 简单/指数均线；sma(x,n) 同 ma
 ref(x,n) n 根前的值；hhv(x,n) 最近 n 根最大值；llv(x,n) 最近 n 根最小值
 volma(n) n 周期成交量均线（等价 ma(volume,n)）
 rsi(close,n) Wilder RSI；roc(close,n) n 周期涨幅(%)
 macd_dif(12,26) / macd_dea(12,26,9)
 boll_mid(20,2) / boll_low(20,2) / boll_up(20,2)
 crossOver(a,b) 上穿 / crossUnder(a,b) 下穿
 std(x,n) 标准差；atr(14) 真实波幅均值；abs/sqrt/max/min
只能使用上述函数与字段，表达式必须是布尔条件，不含赋值、分号、中文、引号。
示例：
 close > ref(hhv(high,20),1) and volume > volma(5) * 1.5 and close > ma(close,20)
 crossOver(ma(close,5), ma(close,20)) and volume > volma(20) * 1.2
 rsi(close,14) < 30 and close > ma(close,60) * 0.93
 close < boll_low(20,2) and rsi(close,14) < 32`;

  const STRAT_SCHEMA = `严格输出 JSON 对象，格式：
{"strategies":[{
  "name":"策略名（中文，8-16字，带区别度）",
  "style":"t0|t1|trend|meanrev",
  "timeframe":"day|m5",
  "summary":"一句话说明策略做什么（40字内）",
  "entry":"买入规则表达式（DSL）",
  "exit":"卖出规则表达式（DSL）",
  "stopLossPct":6, "takeProfitPct":18, "trailingStopPct":8,
  "maxHoldDays":20, "maxHoldBars":0, "positionPct":100, "closeAtDayEnd":false,
  "rationale":"逻辑依据：为什么这个信号有超额收益（60字内）",
  "edge":"优势来源（40字内）",
  "regime":"适用市场环境（20字内）",
  "risk":"主要风险与失效场景（40字内）",
  "python":"等价的10-20行 Python(伪)参考代码，字符串转义"
}]}`;

  function strategyUserPrompt(cfg) {
    const stocks = cfg.stocks || [];
    const kinds = cfg.kinds && cfg.kinds.length ? cfg.kinds : ['t0', 't1', 'trend', 'meanrev'];
    const count = cfg.count || 6;
    const t0n = kinds.includes('t0') ? Math.max(1, Math.round(count * 0.3)) : 0;
    const lines = [];
    lines.push(`请为以下 A 股标的批量设计 ${count} 条【互不相同、有实战逻辑】的量化策略：`);
    lines.push('回测标的：' + (stocks.length ? stocks.map((s) => `${s.name}(${s.code})`).join('、') : '沪深主板活跃股'));
    lines.push('策略方向：' + kinds.map((k) => `${k}(${STYLE_LABEL[k] || k})`).join('、'));
    if (t0n) lines.push(`其中约 ${t0n} 条为 t0：timeframe 必须为 "m5"，style 为 "t0"，closeAtDayEnd 为 true，maxHoldBars 取 8-20，maxHoldDays 为 0，止损 0.8-2%，止盈 1.5-4%，用 5 分钟级别指标（可参考布林、RSI、5/20 均线、量能）；其余为日线 timeframe "day"。`);
    lines.push('硬性要求：');
    lines.push('1. 每条策略的 entry/exit 必须符合下方 DSL，只用允许的函数和字段；不要写注释、分号、中文。');
    lines.push('2. 日线策略：stopLossPct 3-10，takeProfitPct 8-30，trailingStopPct 0-10，maxHoldDays 5-40，maxHoldBars 0，closeAtDayEnd false，positionPct 80-100。');
    lines.push('3. 策略之间逻辑要有差异：趋势突破、均线金叉、超卖回归、动量加速、MACD、缩量回踩、波动突破等各取所长，不要重复同一表达式。');
    lines.push('4. 避免未来函数；避免使用当日最高价/最低价做收盘买入条件（entry 在收盘确认，次日开盘成交）。');
    lines.push('5. 风格多样、参数合理，追求在不同行情下都有可解释的盈亏比和回撤控制。');
    if (cfg.marketContext) lines.push('当前市场快照（仅作参考）：' + cfg.marketContext);
    lines.push(DSL_DOC);
    lines.push(STRAT_SCHEMA);
    return lines.join('\n');
  }

  function themeUserPrompt(ctx) {
    const boards = (ctx.boards || []).slice(0, 10);
    const hot = (ctx.stocks || []).slice(0, 10);
    const boardLines = boards.map((b, i) => `${i + 1}. ${b.name} 涨幅${Number(b.pct).toFixed(2)}% 主力净流入${(Number(b.mainInflow) / 1e8).toFixed(2)}亿 领涨${b.leaderName || '—'}${b.leaderPct != null ? '(' + Number(b.leaderPct).toFixed(1) + '%)' : ''}`).join('\n');
    const hotLines = hot.map((s) => `${s.name}(${s.code}) 涨${Number(s.pct).toFixed(2)}% 换手${s.turnover != null ? Number(s.turnover).toFixed(1) : '—'}% 量比${s.volRatio != null ? Number(s.volRatio).toFixed(2) : '—'}`).join('\n');
    return `以下是 A 股实时行情快照（东方财富，${ctx.date || '今日'}）。请从涨幅、主力净流入、领涨股、热股分布中挖掘 3-4 个最值得跟踪的热点题材，并做结构化研判。

【板块榜（${ctx.type === 'industry' ? '行业' : '概念'}）】
${boardLines || '（暂无）'}

【热股榜】
${hotLines || '（暂无）'}

要求：
- theme 必须是上述板块中出现过的名称或由其直接归纳的题材名，不要凭空编造。
- heat 为 1-5 的热度评分（结合涨幅、资金、领涨股强度）。
- stage 取「启动 / 发酵 / 高潮 / 分歧 / 退潮」之一。
- logic 解释资金为什么流向该题材（60-90字，引用给出的数据）。
- catalysts 催化因素 2-4 条；leaders 龙头股 1-3 只（name 和 6 位 code 优先从领涨股/热股中选，role 说明是龙头/中军/弹性标的）；watchSignals 后续观察信号 3 条；risks 风险 2-3 条；action 给出参与策略口吻的一句话（如「回踩关注，不追高」）。
- 输出严格 JSON 对象：
{"marketSummary":"一句话概括当前市场情绪与主线（50字内）","themes":[{"theme":"","heat":4,"stage":"发酵","logic":"","catalysts":[""],"leaders":[{"name":"","code":"600000","role":"龙头"}],"watchSignals":[""],"risks":[""],"action":""}]}`;
  }

  function themeStrategyUserPrompt(theme, stocks) {
    const leaders = (theme.leaders || []).map((l) => `${l.name}(${l.code})`).join('、');
    return `围绕热点题材「${theme.theme}」（阶段：${theme.stage}，热度 ${theme.heat}/5），为题材龙头批量设计 3 条可回测的量化策略。
研判逻辑：${theme.logic || '—'}
候选标的：${leaders || (stocks || []).map((s) => s.name + '(' + s.code + ')').join('、') || '题材龙头'}
要求：
1. 3 条策略分别为：龙头放量突破（t1/trend）、强势股缩量回踩（trend）、题材情绪超买/超卖做T或短线（t0 或 meanrev），逻辑要贴合题材催化。
2. 每条 strategy 增加 "universe":["代码1","代码2"]，只填上面候选标的的 6 位代码（1-3 个）。
3. 其余字段、DSL 限制与参数范围同标准策略（t0 用 m5、closeAtDayEnd true）。
4. 不得编造 A 股不存在的函数；输出严格遵循下方 schema。
${DSL_DOC}
${STRAT_SCHEMA}`;
  }

  /* ---------------- 字段归一 ---------------- */
  const num = (x, d) => (Number.isFinite(Number(x)) ? Number(x) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const str = (x, max) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, max || 200);
  const CODE_RE = /^\d{6}$/;

  function normStyle(raw, timeframe) {
    const s = String(raw || '').toLowerCase().replace(/[\s_-]/g, '');
    if (/^(t0|t\+0|intraday|日内|做t|daytrading)$/.test(s)) return 't0';
    if (/^(t1|t\+1|swing|short|短线)$/.test(s)) return 't1';
    if (/^(trend|趋势|趋势跟踪)$/.test(s)) return 'trend';
    if (/^(meanrev|reversion|meanreversion|回归|均值回归|震荡)$/.test(s)) return 'meanrev';
    if (timeframe === 'm5') return 't0';
    return 't1';
  }

  function normalizeStrategy(raw, idx, allowedKinds) {
    if (!raw || typeof raw !== 'object') throw new Error('策略不是对象');
    const entry = String(raw.entry || '').trim();
    const exit = String(raw.exit || '').trim();
    if (!entry || !exit) throw new Error('缺少 entry/exit 规则');
    const style = normStyle(raw.style, raw.timeframe);
    if (allowedKinds && allowedKinds.length && !allowedKinds.includes(style)) throw new Error(`方向 ${style} 不在本次选择范围内`);
    const isT0 = style === 't0';
    const c1 = QF.dsl.check(entry);
    if (!c1.ok) throw new Error('买入规则无法编译：' + c1.error);
    const c2 = QF.dsl.check(exit);
    if (!c2.ok) throw new Error('卖出规则无法编译：' + c2.error);
    if (entry === exit) throw new Error('买入与卖出规则不能相同');
    const s = {
      id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      name: str(raw.name, 24) || `AI策略 ${idx + 1}`,
      style,
      timeframe: isT0 ? 'm5' : 'day',
      summary: str(raw.summary, 120),
      entry, exit,
      stopLossPct: isT0 ? clamp(num(raw.stopLossPct, 1.5), 0.3, 8) : clamp(num(raw.stopLossPct, 6), 0, 30),
      takeProfitPct: isT0 ? clamp(num(raw.takeProfitPct, 2.5), 0.5, 15) : clamp(num(raw.takeProfitPct, 18), 0, 150),
      trailingStopPct: isT0 ? clamp(num(raw.trailingStopPct, 0), 0, 5) : clamp(num(raw.trailingStopPct, 0), 0, 25),
      maxHoldDays: isT0 ? 0 : clamp(Math.round(num(raw.maxHoldDays, 20)), 0, 120),
      maxHoldBars: isT0 ? clamp(Math.round(num(raw.maxHoldBars, 12)), 2, 48) : 0,
      positionPct: clamp(num(raw.positionPct, 100), 10, 100),
      closeAtDayEnd: isT0 ? true : false,
      rationale: str(raw.rationale, 240),
      edge: str(raw.edge, 160),
      regime: str(raw.regime, 80),
      risk: str(raw.risk, 160),
      python: String(raw.python || '').slice(0, 4000),
      source: 'ai',
    };
    if (Array.isArray(raw.universe)) {
      const u = raw.universe.map((c) => String(c).trim()).filter((c) => CODE_RE.test(c));
      if (u.length) s.universe = Array.from(new Set(u)).slice(0, 6);
    }
    return s;
  }

  function normalizeTheme(raw, idx) {
    if (!raw || typeof raw !== 'object') throw new Error('题材不是对象');
    const theme = str(raw.theme, 30);
    if (!theme) throw new Error('题材缺少名称');
    const arr = (x, n) => (Array.isArray(x) ? x.map((v) => str(v, 120)).filter(Boolean).slice(0, n) : []);
    const leaders = (Array.isArray(raw.leaders) ? raw.leaders : []).map((l) => ({
      name: str(l && l.name, 16),
      code: String((l && l.code) || '').replace(/[^0-9]/g, '').slice(0, 6),
      role: str(l && l.role, 12) || '龙头',
    })).filter((l) => l.name || /^\d{6}$/.test(l.code)).slice(0, 4);
    return {
      id: 't' + idx + '_' + Math.random().toString(36).slice(2, 6),
      theme,
      heat: clamp(num(raw.heat, 3), 1, 5),
      stage: str(raw.stage, 8) || '启动',
      logic: str(raw.logic, 300),
      catalysts: arr(raw.catalysts, 4),
      leaders,
      watchSignals: arr(raw.watchSignals, 4),
      risks: arr(raw.risks, 4),
      action: str(raw.action, 60),
    };
  }

  /* ---------------- 高层接口 ---------------- */
  async function generateStrategies(cfg) {
    const messages = [
      { role: 'system', content: '你是资深 A 股量化研究员，擅长把交易思想写成严格可执行的规则表达式，并诚实说明逻辑、优势与风险。只输出 JSON。' },
      { role: 'user', content: strategyUserPrompt(cfg) },
    ];
    const { obj, mock, model } = await chat(messages, { model: cfg.model, temperature: cfg.temperature, maxTokens: 4096, meta: { purpose: 'strategies', kinds: cfg.kinds, count: cfg.count } });
    const list = Array.isArray(obj.strategies) ? obj.strategies : [];
    if (!list.length) throw new Error('AI 未返回任何策略');
    const ok = [], dropped = [];
    list.forEach((raw, i) => {
      try { ok.push(normalizeStrategy(raw, i, cfg.kinds)); }
      catch (e) { dropped.push({ name: str(raw && raw.name, 24) || `第${i + 1}条`, reason: e.message }); }
    });
    return { strategies: ok, dropped, mock, model };
  }

  async function mineThemes(ctx) {
    const messages = [
      { role: 'system', content: '你是 A 股热点题材研究员，只基于给定的实时行情数据做结构化研判，不编造数据。只输出 JSON。' },
      { role: 'user', content: themeUserPrompt(ctx) },
    ];
    const { obj, mock, model } = await chat(messages, { temperature: 0.7, maxTokens: 4096, meta: { purpose: 'themes', boards: (ctx.boards || []).slice(0, 12) } });
    const themes = (Array.isArray(obj.themes) ? obj.themes : []).map(normalizeTheme).filter(Boolean);
    if (!themes.length) throw new Error('AI 未返回任何题材研判');
    return { marketSummary: str(obj.marketSummary, 200), themes, mock, model };
  }

  async function themeStrategies(theme, stocks, model) {
    const messages = [
      { role: 'system', content: '你是资深 A 股量化研究员，擅长围绕题材龙头设计严格可回测的规则策略。只输出 JSON。' },
      { role: 'user', content: themeStrategyUserPrompt(theme, stocks) },
    ];
    const codes = (theme.leaders || []).map((l) => l.code).filter((c) => CODE_RE.test(c));
    const { obj, mock } = await chat(messages, { model, temperature: 0.8, maxTokens: 4096, meta: { purpose: 'theme_strategies', theme: { name: theme.theme, codes } } });
    const list = Array.isArray(obj.strategies) ? obj.strategies : [];
    if (!list.length) throw new Error('AI 未返回题材策略');
    const ok = [], dropped = [];
    list.forEach((raw, i) => {
      try {
        const s = normalizeStrategy(raw, i, null);
        s.source = 'theme';
        if (!s.universe && codes.length) s.universe = codes.slice(0, 3);
        ok.push(s);
      } catch (e) { dropped.push({ name: str(raw && raw.name, 24) || `第${i + 1}条`, reason: e.message }); }
    });
    return { strategies: ok, dropped, mock };
  }

  async function testKey() {
    return fetchJson('/api/llm/test', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(getKey() ? { 'x-deepseek-key': getKey() } : {}) }, body: '{}' });
  }

  QF.llm = { getKey, setKey, chat, generateStrategies, mineThemes, themeStrategies, testKey, normalizeStrategy, STYLE_LABEL };
})();
