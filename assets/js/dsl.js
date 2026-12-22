/*
 * QuantForge · 策略 DSL 编译器（零 eval）
 * 词法 → 递归下降语法树 → 指标/信号向量求值
 * 所有指标只依赖当前及历史 K 线，不使用未来数据。
 */
(function () {
  'use strict';
  const QF = (window.QF = window.QF || {});

  /* ---------------- 词法分析 ---------------- */
  function tokenize(src) {
    const toks = [];
    const n = src.length;
    let i = 0;
    while (i < n) {
      const ch = src[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] || ''))) {
        let j = i;
        while (j < n && /[0-9.]/.test(src[j])) j++;
        const txt = src.slice(i, j);
        const num = Number(txt);
        if (!Number.isFinite(num)) throw new Error(`数字格式错误 "${txt}"（位置 ${i}）`);
        toks.push({ t: 'num', v: num, p: i });
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
        toks.push({ t: 'id', v: src.slice(i, j), p: i });
        i = j;
        continue;
      }
      const two = src.slice(i, i + 2);
      if (two === '>=' || two === '<=' || two === '==' || two === '!=' || two === '&&' || two === '||') {
        const v = two === '&&' ? 'and' : two === '||' ? 'or' : two;
        toks.push({ t: 'op', v, p: i });
        i += 2;
        continue;
      }
      if (ch === '!') { toks.push({ t: 'op', v: 'not', p: i }); i++; continue; }
      if (ch === '(' || ch === ')' || ch === ',') { toks.push({ t: ch, v: ch, p: i }); i++; continue; }
      if ('+-*/%<>'.includes(ch)) { toks.push({ t: 'op', v: ch, p: i }); i++; continue; }
      throw new Error(`无法识别的字符 "${ch}"（位置 ${i}）`);
    }
    toks.push({ t: 'eof', v: '', p: n });
    return toks;
  }

  /* ---------------- 语法分析 ---------------- */
  function Parser(toks) {
    this.toks = toks;
    this.i = 0;
  }
  Parser.prototype.peek = function () { return this.toks[this.i]; };
  Parser.prototype.next = function () { return this.toks[this.i++]; };
  Parser.prototype.isOp = function (v) {
    const t = this.peek();
    return (t.t === 'op' || t.t === 'id') && t.v === v;
  };
  Parser.prototype.expect = function (type, v) {
    const t = this.next();
    if (t.t !== type || (v !== undefined && t.v !== v)) {
      throw new Error(`语法错误：期望 "${v || type}"，实际 "${t.v || t.t}"（位置 ${t.p}）`);
    }
    return t;
  };
  Parser.prototype.parse = function () {
    const node = this.parseOr();
    const t = this.peek();
    if (t.t !== 'eof') throw new Error(`语法错误：多余的 "${t.v || t.t}"（位置 ${t.p}）`);
    return node;
  };
  Parser.prototype.parseOr = function () {
    let a = this.parseAnd();
    while (this.isOp('or')) { this.next(); a = { k: 'bin', op: 'or', a, b: this.parseAnd() }; }
    return a;
  };
  Parser.prototype.parseAnd = function () {
    let a = this.parseNot();
    while (this.isOp('and')) { this.next(); a = { k: 'bin', op: 'and', a, b: this.parseNot() }; }
    return a;
  };
  Parser.prototype.parseNot = function () {
    if (this.isOp('not')) { this.next(); return { k: 'un', op: 'not', a: this.parseNot() }; }
    return this.parseCmp();
  };
  Parser.prototype.parseCmp = function () {
    let a = this.parseAdd();
    const t = this.peek();
    if (t.t === 'op' && ['>', '<', '>=', '<=', '==', '!='].includes(t.v)) {
      this.next();
      a = { k: 'bin', op: t.v, a, b: this.parseAdd() };
    }
    return a;
  };
  Parser.prototype.parseAdd = function () {
    let a = this.parseMul();
    for (;;) {
      const t = this.peek();
      if (t.t === 'op' && (t.v === '+' || t.v === '-')) { this.next(); a = { k: 'bin', op: t.v, a, b: this.parseMul() }; }
      else return a;
    }
  };
  Parser.prototype.parseMul = function () {
    let a = this.parseUnary();
    for (;;) {
      const t = this.peek();
      if (t.t === 'op' && (t.v === '*' || t.v === '/' || t.v === '%')) { this.next(); a = { k: 'bin', op: t.v, a, b: this.parseUnary() }; }
      else return a;
    }
  };
  Parser.prototype.parseUnary = function () {
    const t = this.peek();
    if (t.t === 'op' && t.v === '-') { this.next(); return { k: 'un', op: '-', a: this.parseUnary() }; }
    if (t.t === 'op' && t.v === '+') { this.next(); return this.parseUnary(); }
    return this.parsePrimary();
  };
  Parser.prototype.parsePrimary = function () {
    const t = this.next();
    if (t.t === 'num') return { k: 'num', v: t.v, p: t.p };
    if (t.t === '(') {
      const e = this.parseOr();
      this.expect(')');
      return e;
    }
    if (t.t === 'id') {
      const lower = t.v.toLowerCase();
      if (this.peek().t === '(') {
        this.next();
        const args = [];
        if (this.peek().t !== ')') {
          args.push(this.parseOr());
          while (this.peek().t === ',') { this.next(); args.push(this.parseOr()); }
        }
        this.expect(')');
        return { k: 'call', name: lower, args, p: t.p };
      }
      if (lower === 'true') return { k: 'num', v: 1, p: t.p };
      if (lower === 'false') return { k: 'num', v: 0, p: t.p };
      return { k: 'var', name: lower, p: t.p };
    }
    throw new Error(`语法错误：意外的 "${t.v || t.t}"（位置 ${t.p}）`);
  };

  /* ---------------- 指标计算 ---------------- */
  const fillNaN = (n) => new Float64Array(n).fill(NaN);
  function needWindow(n, w, tag) {
    if (!Number.isFinite(w) || w < 1) throw new Error(`${tag} 的周期参数无效`);
    return Math.min(1000, Math.round(w));
  }
  function sma(x, w) {
    const n = x.length, out = fillNaN(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += x[i];
      if (i >= w) sum -= x[i - w];
      if (i >= w - 1) out[i] = sum / w;
    }
    return out;
  }
  function ema(x, w) {
    const n = x.length, out = fillNaN(n), k = 2 / (w + 1);
    let started = false, prev = 0;
    for (let i = 0; i < n; i++) {
      const v = x[i];
      if (!Number.isFinite(v)) continue;
      if (!started) { prev = v; started = true; }
      else prev = v * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }
  function ref(x, w) {
    const n = x.length, out = fillNaN(n);
    for (let i = w; i < n; i++) out[i] = x[i - w];
    return out;
  }
  function hhv(x, w) {
    const n = x.length, out = fillNaN(n);
    for (let i = w - 1; i < n; i++) {
      let m = -Infinity, ok = true;
      for (let j = i - w + 1; j <= i; j++) { const v = x[j]; if (!Number.isFinite(v)) { ok = false; break; } if (v > m) m = v; }
      if (ok) out[i] = m;
    }
    return out;
  }
  function llv(x, w) {
    const n = x.length, out = fillNaN(n);
    for (let i = w - 1; i < n; i++) {
      let m = Infinity, ok = true;
      for (let j = i - w + 1; j <= i; j++) { const v = x[j]; if (!Number.isFinite(v)) { ok = false; break; } if (v < m) m = v; }
      if (ok) out[i] = m;
    }
    return out;
  }
  function rsi(x, w) {
    const n = x.length, out = fillNaN(n);
    if (n <= w) return out;
    let ag = 0, al = 0;
    for (let i = 1; i <= w; i++) {
      const d = x[i] - x[i - 1];
      if (d > 0) ag += d; else al -= d;
    }
    ag /= w; al /= w;
    out[w] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    for (let i = w + 1; i < n; i++) {
      const d = x[i] - x[i - 1];
      ag = (ag * (w - 1) + (d > 0 ? d : 0)) / w;
      al = (al * (w - 1) + (d < 0 ? -d : 0)) / w;
      out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    }
    return out;
  }
  function roc(x, w) {
    const n = x.length, out = fillNaN(n);
    for (let i = w; i < n; i++) {
      const p = x[i - w];
      if (p) out[i] = (x[i] / p - 1) * 100;
    }
    return out;
  }
  function bollStd(x, w) {
    const n = x.length, out = fillNaN(n);
    for (let i = w - 1; i < n; i++) {
      let s = 0;
      for (let j = i - w + 1; j <= i; j++) s += x[j];
      const mean = s / w;
      let v = 0;
      for (let j = i - w + 1; j <= i; j++) { const d = x[j] - mean; v += d * d; }
      out[i] = Math.sqrt(v / w);
    }
    return out;
  }

  /* ---------------- 函数注册表 ---------------- */
  // 每个函数接收 (vals, lits, ctx)：vals 为各参数求值后的数组，lits 标记参数是否为数字字面量
  const FN = {
    ma: (v, l) => { const w = needWindow(v[0].length, v[1][0], 'ma'); return sma(v[0], w); },
    sma: (v) => { const w = needWindow(v[0].length, v[1][0], 'sma'); return sma(v[0], w); },
    ema: (v) => { const w = needWindow(v[0].length, v[1][0], 'ema'); return ema(v[0], w); },
    ref: (v) => { const w = Math.max(0, Math.round(v[1][0])); return ref(v[0], w); },
    hhv: (v) => { const w = needWindow(v[0].length, v[1][0], 'hhv'); return hhv(v[0], w); },
    llv: (v) => { const w = needWindow(v[0].length, v[1][0], 'llv'); return llv(v[0], w); },
    volma: (v, l, ctx) => {
      if (v.length === 1) return sma(ctx.volume, needWindow(ctx.n, v[0][0], 'volma'));
      return sma(v[0], needWindow(ctx.n, v[1][0], 'volma'));
    },
    rsi: (v, l, ctx) => {
      if (v.length === 1) return rsi(ctx.close, needWindow(ctx.n, v[0][0], 'rsi'));
      return rsi(v[0], needWindow(ctx.n, v[1][0], 'rsi'));
    },
    roc: (v, l, ctx) => {
      if (v.length === 1) return roc(ctx.close, Math.round(v[0][0]));
      return roc(v[0], Math.max(1, Math.round(v[1][0])));
    },
    macd_dif: (v, l, ctx) => {
      let series = ctx.close, nums = [];
      for (let i = 0; i < v.length; i++) { if (l[i]) nums.push(v[i][0]); else series = v[i]; }
      const fast = Math.round(nums[0] || 12), slow = Math.round(nums[1] || 26);
      const a = ema(series, needWindow(ctx.n, fast, 'macd_dif'));
      const b = ema(series, needWindow(ctx.n, slow, 'macd_dif'));
      const out = fillNaN(ctx.n);
      for (let i = 0; i < ctx.n; i++) out[i] = a[i] - b[i];
      return out;
    },
    macd_dea: (v, l, ctx) => {
      let series = ctx.close, nums = [];
      for (let i = 0; i < v.length; i++) { if (l[i]) nums.push(v[i][0]); else series = v[i]; }
      const fast = Math.round(nums[0] || 12), slow = Math.round(nums[1] || 26), sig = Math.round(nums[2] || 9);
      const a = ema(series, needWindow(ctx.n, fast, 'macd_dea'));
      const b = ema(series, needWindow(ctx.n, slow, 'macd_dea'));
      const dif = fillNaN(ctx.n);
      for (let i = 0; i < ctx.n; i++) dif[i] = a[i] - b[i];
      return ema(dif, needWindow(ctx.n, sig, 'macd_dea'));
    },
    boll_mid: (v, l, ctx) => {
      const w = needWindow(ctx.n, Math.round(v[0][0] || 20), 'boll_mid');
      return sma(ctx.close, w);
    },
    boll_low: (v, l, ctx) => {
      const w = needWindow(ctx.n, Math.round(v[0][0] || 20), 'boll_low');
      const k = Number.isFinite(v[1] ? v[1][0] : NaN) ? v[1][0] : 2;
      const mid = sma(ctx.close, w), sd = bollStd(ctx.close, w), out = fillNaN(ctx.n);
      for (let i = 0; i < ctx.n; i++) out[i] = mid[i] - k * sd[i];
      return out;
    },
    boll_up: (v, l, ctx) => {
      const w = needWindow(ctx.n, Math.round(v[0][0] || 20), 'boll_up');
      const k = Number.isFinite(v[1] ? v[1][0] : NaN) ? v[1][0] : 2;
      const mid = sma(ctx.close, w), sd = bollStd(ctx.close, w), out = fillNaN(ctx.n);
      for (let i = 0; i < ctx.n; i++) out[i] = mid[i] + k * sd[i];
      return out;
    },
    std: (v) => bollStd(v[0], needWindow(v[0].length, v[1][0], 'std')),
    crossOver: (v) => cross(v[0], v[1], true),
    crossover: (v) => cross(v[0], v[1], true),
    cross_over: (v) => cross(v[0], v[1], true),
    crossUnder: (v) => cross(v[0], v[1], false),
    crossunder: (v) => cross(v[0], v[1], false),
    cross_under: (v) => cross(v[0], v[1], false),
    abs: (v) => map1(v[0], Math.abs),
    sqrt: (v) => map1(v[0], (x) => Math.sqrt(x)),
    max: (v) => zip2(v[0], v[1], Math.max),
    min: (v) => zip2(v[0], v[1], Math.min),
    atr: (v, l, ctx) => {
      const n = ctx.n, tr = fillNaN(n);
      for (let i = 1; i < n; i++) tr[i] = Math.max(ctx.high[i] - ctx.low[i], Math.abs(ctx.high[i] - ctx.close[i - 1]), Math.abs(ctx.low[i] - ctx.close[i - 1]));
      const w = needWindow(n, Math.round(v[0] ? v[0][0] : 14), 'atr');
      return sma(tr, w);
    },
  };
  function cross(a, b, up) {
    const n = a.length, out = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const a0 = a[i - 1], b0 = b[i - 1], a1 = a[i], b1 = b[i];
      if (![a0, b0, a1, b1].every(Number.isFinite)) continue;
      out[i] = up ? (a1 > b1 && a0 <= b0 ? 1 : 0) : (a1 < b1 && a0 >= b0 ? 1 : 0);
    }
    return out;
  }
  function map1(a, f) {
    const out = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = f(a[i]);
    return out;
  }
  function zip2(a, b, f) {
    const out = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = f(a[i], b[i]);
    return out;
  }
  // 统一小写函数名查询
  const FN_LOWER = {};
  Object.keys(FN).forEach((k) => { FN_LOWER[k.toLowerCase()] = FN[k]; });

  /* ---------------- 求值 ---------------- */
  function scalarArr(n, v) { const a = new Float64Array(n); a.fill(v); return a; }
  function evalNode(node, ctx) {
    const n = ctx.n;
    switch (node.k) {
      case 'num': return scalarArr(n, node.v);
      case 'var': {
        const col = ctx.cols[node.name];
        if (!col) throw new Error(`未知字段 "${node.name}"（可用：open close high low volume）`);
        return col;
      }
      case 'un': {
        const a = evalNode(node.a, ctx);
        if (node.op === '-') return map1(a, (x) => -x);
        if (node.op === 'not') { const out = new Float64Array(n); for (let i = 0; i < n; i++) out[i] = a[i] === a[i] && a[i] !== 0 ? 0 : 1; return out; }
        throw new Error('未知一元运算符 ' + node.op);
      }
      case 'call': {
        const fn = FN_LOWER[String(node.name).toLowerCase()];
        if (!fn) throw new Error(`未知函数 "${node.name}"（可用：${Object.keys(FN).filter((k) => k === k.toLowerCase() || k.startsWith('cross') || k.startsWith('boll') || k.startsWith('macd')).join(' ')}）`);
        const vals = [], lits = [];
        for (const a of node.args) {
          if (a.k === 'num') { vals.push(scalarArr(n, a.v)); lits.push(true); }
          else { vals.push(evalNode(a, ctx)); lits.push(false); }
        }
        const out = fn(vals, lits, ctx);
        if (!(out instanceof Float64Array) || out.length !== n) throw new Error(`函数 ${node.name} 计算出错`);
        return out;
      }
      case 'bin': {
        const a = evalNode(node.a, ctx), b = evalNode(node.b, ctx), out = new Float64Array(n);
        const op = node.op;
        if (op === 'and') { for (let i = 0; i < n; i++) out[i] = a[i] === a[i] && a[i] !== 0 && b[i] === b[i] && b[i] !== 0 ? 1 : 0; return out; }
        if (op === 'or') { for (let i = 0; i < n; i++) out[i] = (a[i] === a[i] && a[i] !== 0) || (b[i] === b[i] && b[i] !== 0) ? 1 : 0; return out; }
        if (['>', '<', '>=', '<=', '==', '!='].includes(op)) {
          for (let i = 0; i < n; i++) {
            const x = a[i], y = b[i];
            if (x !== x || y !== y) { out[i] = 0; continue; }
            let r;
            switch (op) { case '>': r = x > y; break; case '<': r = x < y; break; case '>=': r = x >= y; break; case '<=': r = x <= y; break; case '==': r = x === y; break; default: r = x !== y; }
            out[i] = r ? 1 : 0;
          }
          return out;
        }
        for (let i = 0; i < n; i++) {
          const x = a[i], y = b[i];
          switch (op) {
            case '+': out[i] = x + y; break;
            case '-': out[i] = x - y; break;
            case '*': out[i] = x * y; break;
            case '/': out[i] = y === 0 ? NaN : x / y; break;
            case '%': out[i] = y === 0 ? NaN : x % y; break;
            default: out[i] = NaN;
          }
        }
        return out;
      }
      default: throw new Error('未知语法节点');
    }
  }

  /* ---------------- 对外接口 ---------------- */
  const KNOWN_VARS = ['open', 'close', 'high', 'low', 'volume', 'vol', 'o', 'c', 'h', 'l'];
  const ARITY = {
    ma: [2, 2], sma: [2, 2], ema: [2, 2], ref: [2, 2], hhv: [2, 2], llv: [2, 2], std: [2, 2],
    volma: [1, 2], rsi: [1, 2], roc: [1, 2], macd_dif: [0, 4], macd_dea: [0, 5],
    boll_mid: [0, 2], boll_low: [0, 2], boll_up: [0, 2], atr: [0, 1],
    crossover: [2, 2], crossunder: [2, 2], abs: [1, 1], sqrt: [1, 1], max: [2, 2], min: [2, 2],
  };
  function validate(ast) {
    if (ast.k === 'var') {
      if (!KNOWN_VARS.includes(ast.name)) throw new Error(`未知字段 "${ast.name}"（可用：open close high low volume）`);
      return;
    }
    if (ast.k === 'call') {
      const key = String(ast.name).toLowerCase();
      if (!FN_LOWER[key]) throw new Error(`未知函数 "${ast.name}"`);
      const ar = ARITY[key];
      if (ar && (ast.args.length < ar[0] || ast.args.length > ar[1])) {
        throw new Error(ar[0] === ar[1] ? `函数 ${ast.name} 需要 ${ar[0]} 个参数` : `函数 ${ast.name} 需要 ${ar[0]}–${ar[1]} 个参数`);
      }
      if (!ast.args.length && !ar) throw new Error(`函数 ${ast.name} 缺少参数`);
      ast.args.forEach(validate);
      return;
    }
    if (ast.k === 'bin' || ast.k === 'un') { validate(ast.a); if (ast.b) validate(ast.b); }
  }
  function compile(expr) {
    const src = String(expr == null ? '' : expr).trim();
    if (!src) throw new Error('规则表达式为空');
    if (src.length > 1200) throw new Error('规则表达式过长（上限 1200 字符）');
    return new Parser(tokenize(src)).parse();
  }
  function buildContext(bars) {
    const n = bars.length;
    const cols = {
      open: new Float64Array(n), close: new Float64Array(n), high: new Float64Array(n), low: new Float64Array(n), volume: new Float64Array(n),
    };
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      cols.open[i] = b.o; cols.close[i] = b.c; cols.high[i] = b.h; cols.low[i] = b.l; cols.volume[i] = b.v;
    }
    const alias = { vol: cols.volume, o: cols.open, c: cols.close, h: cols.high, l: cols.low };
    return { n, close: cols.close, open: cols.open, high: cols.high, low: cols.low, volume: cols.volume, cols: Object.assign({}, cols, alias) };
  }
  /**
   * 编译并求值一条规则，返回 0/1 信号数组
   */
  function signals(expr, ctx) {
    const ast = compile(expr);
    validate(ast);
    const vals = evalNode(ast, ctx);
    const out = new Uint8Array(ctx.n);
    for (let i = 0; i < ctx.n; i++) out[i] = vals[i] === vals[i] && vals[i] !== 0 ? 1 : 0;
    return out;
  }
  /** 校验表达式是否合法（语法 + 字段/函数名） */
  function check(expr) {
    try { validate(compile(expr)); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
  }

  QF.dsl = { compile, buildContext, signals, check, functions: Object.keys(FN) };
})();
