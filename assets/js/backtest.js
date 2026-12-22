/*
 * QuantForge · 回测引擎
 * 日线 T+1：收盘确认信号 → 次日开盘成交；止损/止盈/移动止盈在买入次日之后按 K 线内保守撮合
 * 5 分钟 T+0：次根开盘成交，允许当日买卖，14:55 后尾盘强平
 * 费用：买入 0.03%（佣金），卖出 0.08%（佣金 + 印花税）
 */
(function () {
  'use strict';
  const QF = (window.QF = window.QF || {});
  const BUY_FEE = 0.0003;
  const SELL_FEE = 0.0008;
  const REASON = { signal: '信号离场', stop: '止损', trail: '移动止盈', take: '止盈', time: '持有到期', eod: '尾盘平仓', end: '数据结束' };

  const num = (x, d) => { const v = Number(x); return Number.isFinite(v) ? v : d; };
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const r2 = (x) => Math.round(x * 100) / 100;
  const r4 = (x) => Math.round(x * 10000) / 10000;
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

  function maxDrawdown(pts) {
    let peak = -Infinity, mdd = 0;
    for (const p of pts) {
      if (p.eq > peak) peak = p.eq;
      if (peak > 0) { const dd = (peak - p.eq) / peak * 100; if (dd > mdd) mdd = dd; }
    }
    return mdd;
  }
  function sharpeOf(pts) {
    const days = [];
    let last = '';
    for (const p of pts) {
      const d = String(p.t).slice(0, 10);
      if (d !== last) { days.push(p.eq); last = d; } else days[days.length - 1] = p.eq;
    }
    if (days.length < 6) return null;
    const rets = [];
    for (let i = 1; i < days.length; i++) if (days[i - 1] > 0) rets.push(days[i] / days[i - 1] - 1);
    if (rets.length < 5) return null;
    const m = mean(rets);
    const v = rets.reduce((s, x) => s + (x - m) * (x - m), 0) / (rets.length - 1);
    const sd = Math.sqrt(v);
    if (!(sd > 1e-9)) return null;
    return m / sd * Math.sqrt(252);
  }
  function spanDays(t0, t1) {
    const a = new Date(String(t0).replace(' ', 'T')).getTime();
    const b = new Date(String(t1).replace(' ', 'T')).getTime();
    return Number.isFinite(a) && Number.isFinite(b) ? (b - a) / 86400000 : 0;
  }

  /* ---------------- 单标的回测 ---------------- */
  function runOne(bars, s, code, name) {
    const n = bars.length;
    const isM5 = s.timeframe === 'm5' || s.style === 't0';
    const ctx = QF.dsl.buildContext(bars);
    const entrySig = QF.dsl.signals(s.entry, ctx);
    const exitSig = QF.dsl.signals(s.exit, ctx);

    const posPct = clamp(num(s.positionPct, 100), 10, 100);
    const sl = clamp(num(s.stopLossPct, 0), 0, 50);
    const tp = clamp(num(s.takeProfitPct, 0), 0, 200);
    const tr = clamp(num(s.trailingStopPct, 0), 0, 50);
    const maxDays = Math.max(0, Math.round(num(s.maxHoldDays, 0)));
    const maxBars = Math.max(0, Math.round(num(s.maxHoldBars, 0)));
    const eod = !!s.closeAtDayEnd && isM5;

    let cash = 1, shares = 0, pos = null;
    let pendingEntry = false, pendingExit = false;
    const trades = [], curve = [];

    function buy(px, i) {
      const invest = cash * posPct / 100;
      if (!(invest > 0) || !(px > 0)) return;
      shares = invest / (px * (1 + BUY_FEE));
      cash -= invest;
      pos = { entryPx: px, entryIdx: i, entryT: bars[i].t, peak: px, invested: invest };
    }
    function sell(px, i, reason) {
      if (!(shares > 0) || !(px > 0) || !pos) return;
      const proceeds = shares * px * (1 - SELL_FEE);
      const pnl = proceeds - pos.invested;
      const retPct = ((px * (1 - SELL_FEE)) / (pos.entryPx * (1 + BUY_FEE)) - 1) * 100;
      trades.push({
        code, name, entryT: pos.entryT, entryPx: r4(pos.entryPx), exitT: bars[i].t, exitPx: r4(px),
        retPct, pnl, holdBars: i - pos.entryIdx, holdDays: isM5 ? (i - pos.entryIdx) / 48 : (i - pos.entryIdx), reason,
      });
      cash += proceeds; shares = 0; pos = null; pendingExit = false;
    }

    for (let i = 0; i < n; i++) {
      const b = bars[i];
      if (![b.o, b.c, b.h, b.l].every(Number.isFinite) || b.c <= 0 || b.o <= 0) continue;
      const hm = isM5 ? String(b.t).slice(11, 16) : '';
      const lateNoEntry = eod && hm >= '14:50';
      let exitedThisBar = false;

      /* 1. 开盘执行挂单 */
      if (pendingExit && shares > 0) { sell(b.o, i, 'signal'); exitedThisBar = true; }
      pendingExit = false;
      if (pendingEntry && shares === 0 && !(eod && hm >= '14:55')) buy(b.o, i);
      pendingEntry = false;

      /* 2. 盘中止损 / 止盈（日线 T+1 买入当日不可卖） */
      if (shares > 0 && pos && (isM5 || i > pos.entryIdx)) {
        let stopPx = 0, byTrail = false;
        if (sl > 0) stopPx = pos.entryPx * (1 - sl / 100);
        if (tr > 0) {
          const tPx = pos.peak * (1 - tr / 100);
          if (tPx > stopPx) { stopPx = tPx; byTrail = true; }
        }
        if (stopPx > 0) {
          const reason = byTrail ? 'trail' : 'stop';
          if (b.o <= stopPx) { sell(b.o, i, reason); exitedThisBar = true; }
          else if (b.l <= stopPx) { sell(stopPx, i, reason); exitedThisBar = true; }
        }
        if (shares > 0 && tp > 0) {
          const tpPx = pos.entryPx * (1 + tp / 100);
          if (b.o >= tpPx) { sell(b.o, i, 'take'); exitedThisBar = true; }
          else if (b.h >= tpPx) { sell(tpPx, i, 'take'); exitedThisBar = true; }
        }
        if (shares > 0 && pos && b.h > pos.peak) pos.peak = b.h;
      }

      /* 3. 收盘检查：尾盘平仓 / 持有到期 / 数据结束 */
      if (shares > 0 && pos) {
        let closed = false;
        if (eod && hm >= '14:55') { sell(b.c, i, 'eod'); closed = true; }
        else if (isM5 ? (maxBars > 0 && i - pos.entryIdx >= maxBars) : (maxDays > 0 && i - pos.entryIdx >= maxDays)) { sell(b.c, i, 'time'); closed = true; }
        else if (i === n - 1) { sell(b.c, i, 'end'); closed = true; }
        if (closed) exitedThisBar = true;
      }

      /* 4. 收盘产生次日信号 */
      if (shares === 0) {
        if (!exitedThisBar && entrySig[i] && !lateNoEntry && i < n - 1) pendingEntry = true;
      } else if (exitSig[i] && i < n - 1) {
        pendingExit = true;
      }

      curve.push({ t: b.t, eq: cash + shares * b.c, c: b.c });
    }

    /* 基准曲线：首根收盘买入持有 */
    const baseClose = bars[0].c > 0 ? bars[0].c : 1;
    for (const p of curve) p.bench = p.c > 0 ? p.c / baseClose : 1;
    return { code, name, curve, trades };
  }

  /* ---------------- 多标的汇总 ---------------- */
  function run(strategy, datasets) {
    const errors = [];
    const results = [];
    for (const ds of datasets || []) {
      const label = ds && (ds.code || '标的');
      try {
        if (!ds || !Array.isArray(ds.bars) || ds.bars.length < 20) { errors.push(`${label}: 行情数据不足`); continue; }
        results.push(runOne(ds.bars, strategy, ds.code, ds.name));
      } catch (e) { errors.push(`${label}: ${e.message}`); }
    }
    if (!results.length) return { ok: false, error: errors[0] || '没有可用行情数据，无法回测' };

    /* 平均资金曲线（等权多标的） */
    const L = Math.min.apply(null, results.map((r) => r.curve.length));
    const curve = [];
    for (let i = 0; i < L; i++) {
      let eq = 0, bench = 0;
      for (const r of results) { eq += r.curve[i].eq; bench += r.curve[i].bench; }
      curve.push({ t: results[0].curve[i].t, eq: eq / results.length, bench: bench / results.length });
    }
    const finalEq = curve.length ? curve[curve.length - 1].eq : 1;
    const finalBench = curve.length ? curve[curve.length - 1].bench : 1;
    const totalReturnPct = (finalEq - 1) * 100;
    const benchmarkPct = (finalBench - 1) * 100;
    const excessPct = totalReturnPct - benchmarkPct;
    const days = curve.length ? spanDays(curve[0].t, curve[curve.length - 1].t) : 0;
    const isM5 = strategy.timeframe === 'm5' || strategy.style === 't0';
    const annualizedPct = !isM5 && days >= 20 && finalEq > 0 && finalEq < 1e4
      ? (Math.pow(finalEq, 365 / days) - 1) * 100 : null;

    const trades = [];
    results.forEach((r) => r.trades.forEach((t) => trades.push(t)));
    const wins = trades.filter((t) => t.retPct > 0), losses = trades.filter((t) => t.retPct <= 0);
    const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    let maxConsecLoss = 0, cur = 0;
    for (const t of trades) { if (t.retPct <= 0) { cur++; if (cur > maxConsecLoss) maxConsecLoss = cur; } else cur = 0; }

    const winRatePct = trades.length ? wins.length / trades.length * 100 : 0;
    const maxDD = maxDrawdown(curve);
    const sharpe = sharpeOf(curve);
    const sample = Math.min(1, trades.length / 6);
    const score = Math.round(100 * (
      0.34 * clamp((excessPct + 10) / 45, 0, 1) +
      0.24 * clamp(1 - maxDD / 35, 0, 1) +
      0.24 * clamp((sharpe || 0) / 2.2, 0, 1) +
      0.10 * clamp(winRatePct / 65, 0, 1) +
      0.08 * sample
    ) * (trades.length < 2 ? 0.6 : 1) * 10) / 10;

    /* 主图标的：优先选交易最多的标的 */
    const primary = results.reduce((a, b) => (b.trades.length > a.trades.length ? b : a), results[0]);
    const priceDs = (datasets || []).find((ds) => ds && ds.code === primary.code);
    const priceBars = priceDs ? priceDs.bars : [];
    const marks = primary.trades.map((t) => [
      { t: t.entryT, px: t.entryPx, type: 'buy' },
      { t: t.exitT, px: t.exitPx, type: 'sell' },
    ]).flat();

    return {
      ok: true,
      errors,
      metrics: {
        totalReturnPct: r2(totalReturnPct),
        annualizedPct: annualizedPct == null ? null : r2(annualizedPct),
        benchmarkPct: r2(benchmarkPct),
        excessPct: r2(excessPct),
        maxDrawdownPct: r2(maxDD),
        sharpe: sharpe == null ? null : r2(sharpe),
        trades: trades.length,
        winRatePct: r2(winRatePct),
        profitFactor: grossLoss > 0 ? r2(Math.min(99, grossProfit / grossLoss)) : null,
        avgWinPct: wins.length ? r2(mean(wins.map((t) => t.retPct))) : null,
        avgLossPct: losses.length ? r2(mean(losses.map((t) => t.retPct))) : null,
        avgHoldBars: trades.length ? r2(mean(trades.map((t) => t.holdBars))) : 0,
        maxConsecLoss,
        score,
        days: r2(days),
        span: curve.length ? `${String(curve[0].t).slice(0, 10)} ~ ${String(curve[curve.length - 1].t).slice(0, 10)}` : '',
      },
      equity: curve.map((p) => ({ t: p.t, eq: r4(p.eq), bench: r4(p.bench) })),
      price: { code: primary.code, name: primary.name, bars: priceBars, marks },
      trades,
      perStock: results.map((r) => {
        const last = r.curve.length ? r.curve[r.curve.length - 1].eq : 1;
        return { code: r.code, name: r.name, totalReturnPct: r2((last - 1) * 100), trades: r.trades.length };
      }),
    };
  }

  QF.backtest = { run, BUY_FEE, SELL_FEE, REASON };
})();
