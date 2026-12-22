# QuantForge · DeepSeek 量化策略工坊

用 DeepSeek 批量生成**可回测、可执行**的量化策略：T+0 日内做T、T+1 短线、趋势跟踪、均值回归，以及「实时题材挖掘 → 提炼题材龙头策略」。所有策略都落到一套无 `eval` 的策略 DSL 上，并用真实历史行情逐条回测排名，而不是纸上谈兵。

> 仅用于策略研究与学习，不构成任何投资建议。历史回测不代表未来收益。

- 仓库：<https://github.com/wubangxiong/quant-forge>
- 静态介绍页：<https://wubangxiong.github.io/quant-forge/>（GitHub Pages 仅为静态介绍页，完整量化策略工坊需在本地运行 `node server.js`）

## 快速开始

1. 安装 Node.js 18+（本项目零 npm 依赖）。
2. 双击 `start.bat`，或命令行执行 `node server.js`，浏览器打开 `http://127.0.0.1:8787/`。
3. 配置 DeepSeek Key（三选一）：
   - 点击页面顶栏 **API** 或右上角「设置」填写（仅保存在本机 `localStorage`，经本地服务转发，不落盘、不打印）；
   - 启动前设置环境变量 `DEEPSEEK_API_KEY`；
   - 只想看界面/联调：`set LLM_MOCK=1` 后启动，走内置模拟数据，不消耗真实额度。

可选环境变量：`PORT`（默认 8787）、`DEEPSEEK_BASE_URL`、`LLM_MOCK=1`。

## 顶栏入口：自备 Key / 专业量化

- **API**：点击顶栏「API」打开自备 DeepSeek Key 弹窗，支持格式校验、保存、清除、V3 通用 / R1 推理模型切换与申请链接；保存后顶栏变为 **API ✓**，模型选择记忆在 `localStorage`（`qf_deepseek_model`）。
- **专业量化**：点击顶栏金色「专业量化」打开弹窗，展示 QQ 群二维码、自制软件截图、B 站教学视频链接（<https://b23.tv/bprFPZA>）、合规说明与风险提示；首次进入页面约 1.2 秒自动弹出一次，同一会话不重复弹出（`sessionStorage`）。

## 四个工作区

| 工作区 | 能做什么 |
| --- | --- |
| 策略工厂 | 选标的（内置 9 只 + 自定义 6 位代码）与策略方向，选模型/条数/温度 → DeepSeek 批量生成策略 JSON → DSL 校验 → 真实行情回测 → 按综合评分排名；点击任一行看评分指标、入场/出场规则、风控配置、生成逻辑，以及资金曲线 / K 线买卖点图与逐笔交易明细 |
| 题材掘金 | 拉取东财概念/行业板块与热股榜 → DeepSeek 研判题材热度、催化、龙头与观察信号 → 一键基于龙头股生成 3 条题材策略并回测 |
| 策略库 | 收藏工厂或题材策略（`localStorage`，上限 200 条）；点卡片用最新行情重跑回测、查看详情；支持导出 JSON、清空 |
| 设置 | 保存/测试/清除 DeepSeek Key；查看 DSL 函数速查表 |

## 策略 DSL 速查

- 字段：`open / close / high / low / volume`（别名 `o / c / h / l / vol`）
- 运算：`+ - * / %`、比较、`and / or / not`（也支持 `&& || !`）、括号
- 指标函数（大小写不敏感）：

| 函数 | 说明 |
| --- | --- |
| `ma(x, n)` / `sma(x, n)` / `ema(x, n)` | 简单/指数移动平均 |
| `ref(x, n)` | n 根前的值 |
| `hhv(x, n)` / `llv(x, n)` | n 周期最高/最低 |
| `std(x, n)` | n 周期标准差 |
| `volma(n)` / `volma(x, n)` | 成交量均线（或任意序列均线） |
| `rsi(n)` / `rsi(x, n)` | RSI |
| `roc(x, n)` | n 周期涨跌幅 |
| `macd_dif(fast, slow)` / `macd_dea(fast, slow, sig)` | MACD 快慢线与信号线（缺省 12/26/9） |
| `boll_mid / boll_low / boll_up(n, k)` | 布林带（缺省 20, 2） |
| `atr(n)` | 平均真实波幅 |
| `crossOver(a, b)` / `crossUnder(a, b)` | 上穿 / 下穿 |
| `abs / sqrt / max / min` | 基础数学 |

表达式上限 1200 字符；保存前由 `QF.dsl.check` 做语法、未知函数、参数个数与变量白名单校验。

示例：

```
entry: crossOver(ma(close,5), ma(close,20)) && volume > volma(20) * 1.5
exit:  crossUnder(ma(close,5), ma(close,20)) || close < ma(close,20) * 0.97
```

## 回测口径

- **T+0（5 分钟 K，最多 320 根）**：信号出现后下一根开盘成交；14:50 后不开新仓，14:55 后强制平仓（`closeAtDayEnd`）；支持 `maxHoldBars` 到期平仓。
- **T+1（前复权日 K，480 根）**：收盘确认信号，次日开盘成交；买入当日不卖；支持 `maxHoldDays` 到期平仓。
- **风控**：`stopLossPct` 止损、`takeProfitPct` 止盈、`trailingStopPct` 移动止盈（盘中触价即离场）。
- **费用**：买入 0.03%，卖出 0.08%（含印花税近似）。
- **评分**：综合收益率、超额收益、最大回撤、夏普（样本足够时）、胜率、盈亏比、交易次数与稳定性计算综合评分；样本过少的部分指标显示为 `—`。
- 行情来源：腾讯前复权日 K / 5 分钟 K；板块与热股来自东方财富公开接口（经本地服务代理）。

## 目录结构

```
server.js               零依赖 Node 服务：静态文件 + DeepSeek 代理 + 行情代理 + mock
start.bat               Windows 一键启动
index.html              单页应用骨架（工厂 / 题材 / 策略库 / 设置）
assets/app.css          深色终端风样式
assets/echarts.min.js   本地化 ECharts
assets/js/dsl.js        策略 DSL 词法/语法/校验/指标库（零 eval）
assets/js/backtest.js   回测引擎（T+1 日线 / T+0 五分钟）
assets/js/llm.js        DeepSeek 提示词、策略/题材结果清洗与校验
assets/js/app.js        全部界面逻辑：工厂、详情图表、题材、策略库、设置、自备 Key 与专业量化弹窗
assets/img/             专业量化弹窗与落地页配图（QQ 群二维码、自制软件截图）
docs/                   GitHub Pages 静态介绍页（.nojekyll + index.html + assets）
legacy-game/            早期娱乐向小游戏归档（非当前功能，已在 .gitignore 中排除）
```

## 服务端接口

- `GET  /api/health` — 服务与 LLM 模式状态
- `POST /api/llm/test` — 校验 DeepSeek Key
- `POST /api/llm` — 代理 DeepSeek Chat Completions
- `GET  /api/kline?code=&period=day|m5&count=` — 前复权日 K / 5 分钟 K
- `GET  /api/market/boards?type=concept|industry&sort=pct|inflow&limit=` — 概念/行业板块
- `GET  /api/market/hot?limit=` — 热股涨幅榜

## 已验证

- `node --check` 全部 JS 通过；DSL 参数个数/未知函数/语法错误/变量白名单校验通过（`close > ma(close)` 等非法表达式被拒）。
- Playwright + Edge 无头端到端（真实腾讯/东财行情 + `LLM_MOCK=1`）：工厂生成 6 条策略并回测 → 详情指标/交易明细/资金曲线/K 线切换 → 保存到策略库 → 策略库重跑回测 → 题材板块/热股加载 → 题材研判 3 条 → 题材龙头策略回测并入库 → 设置保存/测试/清除 Key → 移动端 390px 零横向溢出、控制台零错误零 404。
- 真实 DeepSeek 分支未在本机配置真实 Key，接口与请求格式与官方 Chat Completions 一致，填入有效 Key 后即可使用。

## 安全与隐私

- API Key 只会发给本机 `server.js`，再由其转发到 DeepSeek；不写入项目文件、不打印到日志。
- 策略库保存在浏览器 `localStorage`（`qf_library`）；Key 保存在 `localStorage`（`qf_deepseek_key`）；模型选择保存在 `localStorage`（`qf_deepseek_model`）。
- 专业量化弹窗自动展示去重记录仅存于 `sessionStorage`（`quant-forge.pro.seen`）。
