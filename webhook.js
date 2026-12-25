import "dotenv/config";
import express from "express";
import crypto from "crypto";
import path from "path";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { AsyncLocalStorage } from "async_hooks";

// Persisted state/log live under DATA_DIR. Set DATA_DIR to a mounted Railway Volume path
// (e.g. /data) so symbol-state.json and the trade log survive redeploys/restarts.
// Default "." keeps the old behaviour (current working dir) for local runs.
// O Railway injeta RAILWAY_VOLUME_MOUNT_PATH no serviço a que o Volume está ligado —
// é a única fonte fiável do caminho real. Serve de default quando DATA_DIR não está
// definido, para o estado não ir parar ao contentor por causa de uma variável em falta.
const VOLUME_PATH = process.env.RAILWAY_VOLUME_MOUNT_PATH || "";
const DATA_DIR = process.env.DATA_DIR || VOLUME_PATH || ".";
// DATA_DIR a apontar para um sítio diferente do Volume é silencioso e fatal: escreve ao
// LADO do disco persistente e perde tudo a cada redeploy. Não se corrige sozinho (a
// configuração explícita do utilizador manda), mas grita.
const DATA_DIR_MISMATCH = VOLUME_PATH && DATA_DIR !== VOLUME_PATH
  ? `DATA_DIR=${DATA_DIR} mas o Volume está montado em ${VOLUME_PATH} — o estado NÃO está a ser gravado no disco persistente.`
  : "";
try { if (DATA_DIR !== "." && !existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true }); } catch {}

// Default timeout for every outgoing HTTP call. Node's fetch has NO timeout: a hung
// connection to the exchange would leave a command waiting forever — no reply, no error,
// no recovery. Shadowing fetch module-wide applies the timeout to all call sites at once
// while respecting any explicit `signal` (Telegram's long-poll and sends set their own).
const _rawFetch = globalThis.fetch;
const HTTP_TIMEOUT_MS = parseInt(process.env.HTTP_TIMEOUT_MS || "20000");
function fetch(url, opts = {}) {
  return opts.signal
    ? _rawFetch(url, opts)
    : _rawFetch(url, { ...opts, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
}

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── Config ──────────────────────────────────────────────────────────────────

const CONFIG = {
  bingx: {
    apiKey:    process.env.BINGX_API_KEY,
    secretKey: process.env.BINGX_SECRET_KEY,
    baseUrl:   process.env.BINGX_BASE_URL || "https://open-api.bingx.com",
  },
  webhookSecret:    process.env.WEBHOOK_SECRET     || "",
  paperTrading:     process.env.PAPER_TRADING      !== "false",
  tradeMode:        process.env.TRADE_MODE         || "futures",
  tradeSize:        parseFloat(process.env.MAX_TRADE_SIZE_USD  || "100"),
  leverage:         parseInt(process.env.LEVERAGE              || "100"),
  stopLossPct:      parseFloat(process.env.STOP_LOSS_PCT       || "0.002"),
  takeProfitPct:    parseFloat(process.env.TAKE_PROFIT_PCT     || "0.004"),
  trailingStopPct:        parseFloat(process.env.TRAILING_STOP_PCT        || "0.03"),
  // Trailing-stop distance multiplier — applied to ATR for the trailing distance,
  // independent of ATR_MULTIPLIER (which sets the SL). A smaller value locks profit
  // tighter once the trail activates (gives back less of the move) at the cost of
  // being stopped out by noise more easily. Breakeven guarantee is preserved either
  // way (activation = entry ± distance → initial stop = entry). 0 = use ATR_MULTIPLIER.
  trailingAtrMult:        parseFloat(process.env.TRAILING_ATR_MULT        || "0"),
  // Stable coins (e.g. BTC, SOL, ETH): wider trailing to avoid early stop-outs.
  // STABLE_SYMBOLS = comma-separated list of symbols (e.g. BTCUSDT,SOLUSDT,ETHUSDT)
  // Leave empty to disable the feature (all symbols use the defaults above).
  stableSymbols:              (process.env.STABLE_SYMBOLS || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean),
  stableTrailingStopPct:      parseFloat(process.env.STABLE_TRAILING_STOP_PCT       || "0.05"),
  maxDailyLossPerSymbol:  parseFloat(process.env.MAX_DAILY_LOSS_PER_SYMBOL || "0"),  // 0 = disabled
  maxDailyLossTotal:      parseFloat(process.env.MAX_DAILY_LOSS_TOTAL      || "0"),  // 0 = disabled
  riskPerTradeUSD:        parseFloat(process.env.RISK_PER_TRADE_USD        || "0"),  // 0 = fixed size
  // ATR-based SL: SL is placed at ATR_MULTIPLIER × ATR(ATR_PERIOD) from entry
  // If ATR fetch fails, falls back to STOP_LOSS_PCT
  atrMultiplier:    parseFloat(process.env.ATR_MULTIPLIER  || "1.5"),
  atrPeriod:        parseInt(process.env.ATR_PERIOD        || "14"),
  candleInterval:   process.env.CANDLE_INTERVAL            || "15",  // minutes: 1,3,5,15,30,60,120,240,D
  // Volatility filter: skip trade if ATR-derived SL % exceeds this threshold (0 = disabled)
  maxSlPct:         parseFloat(process.env.MAX_SL_PCT      || "0"),
  // Trend filter: block signals that go considerably against the higher-timeframe trend (0 = disabled)
  trendInterval:    process.env.TREND_INTERVAL              || "60",  // higher TF for trend (minutes)
  trendEmaPeriod:   parseInt(process.env.TREND_EMA_PERIOD   || "50"),
  trendMarginPct:   parseFloat(process.env.TREND_MARGIN_PCT || "0"),  // 0.01 = block if >1% wrong side
  // Chase Limit: try limit order at bid/ask (maker fee 0.02%) before falling back to market (taker 0.055%)
  chaseLimitEnabled:    process.env.CHASE_LIMIT             !== "false",  // true by default
  chaseLimitTimeoutMs:  parseInt(process.env.CHASE_LIMIT_TIMEOUT_MS || "3000"),
  // Saídas maker-first: TP (meia posição), /commit3 e reversões tentam primeiro uma
  // limite post-only no melhor preço do lado passivo (maker ~0.02% em vez de taker
  // ~0.05%). O que não encher em EXIT_MAKER_TIMEOUT_MS fecha a mercado. Não se aplica
  // a fechos de risco (teto de perda, contra-tendência, /close3, timeout) — esses
  // continuam a mercado, porque aí a rapidez vale mais que a taxa.
  exitMakerEnabled:     process.env.EXIT_MAKER_ENABLED !== "false",
  exitMakerTimeoutMs:   parseInt(process.env.EXIT_MAKER_TIMEOUT_MS || "5000"),
  // Break-even SL buffer: on TP1, SL moves to entry ± (ATR × this multiplier) instead of exact entry.
  // Prevents SL from triggering on micro-retracements right after TP1. Set to 0 to disable.
  breakEvenBufferAtr:   parseFloat(process.env.BREAK_EVEN_BUFFER_ATR || "0.3"),
  // Fee viability filter: skip trade if expected TP1 profit < round-trip fees × this threshold (0 = disabled)
  feeViabilityThreshold: parseFloat(process.env.FEE_VIABILITY_THRESHOLD || "1.5"),
  // Cooldown after inferred SL: block same-symbol same-direction re-entry for this many ms (0 = disabled)
  cooldownAfterSlMs:    parseInt(process.env.COOLDOWN_AFTER_SL_MS || "900000"),  // default 15 min
  // Max SL hits per symbol per day before blocking all new entries for that symbol (0 = disabled)
  maxSlPerSymbol:       parseInt(process.env.MAX_SL_PER_SYMBOL || "0"),
  // Minimum Risk:Reward ratio filter (0 = disabled).
  // Since TP is fired by TradingView (not placed on BingX), the TP reference is computed
  // dynamically as SL × minRR (the minimum move TradingView's strategy should target).
  // The filter only blocks if MAX_TP_PCT is set and the implied TP target exceeds it
  // (i.e., the required move is unrealistically large for the current volatility).
  // Example: minRR=1.35, SL=3.79% → implied TP target = 5.12%; blocked only if MAX_TP_PCT < 5.12%
  minRR:                parseFloat(process.env.MIN_RR     || "0"),
  // Maximum implied TP % cap for the dynamic R:R filter (0 = no cap / always pass).
  // Block trade if SL×minRR would require a move larger than this to reach minRR.
  // Example: MAX_TP_PCT=0.12 → block if implied TP > 12% (unrealistically large target)
  maxTpPct:             parseFloat(process.env.MAX_TP_PCT || "0"),
  // TP loss guard: skip TP close if the position's unrealized PnL is below this threshold (USD).
  // Prevents closing half the position at a loss when TradingView's TP fires at a price that is
  // still below the bot's actual entry (e.g. due to slippage or a different entry price).
  // 0 = always execute TP regardless of current PnL (default — no protection).
  // Example: MIN_TP_PNL_USD=-1 → allow TP only if unrealized PnL ≥ -$1 (tiny loss accepted).
  //          MIN_TP_PNL_USD=0  → only execute TP if position is at or above break-even.
  minTpPnlUSD:          parseFloat(process.env.MIN_TP_PNL_USD || "0"),
  // Reversal loss guard: block closing an opposite position if its unrealized loss
  // exceeds this threshold in USD. 0 = always reverse (no protection).
  // Example: MAX_REVERSAL_LOSS_USD=5 → only reverse if open position loss ≤ $5
  maxReversalLossUSD:   parseFloat(process.env.MAX_REVERSAL_LOSS_USD || "0"),
  // Reversal hard cap: if an opposite signal arrives while the open position's
  // unrealized loss exceeds this many USD, force-close it (cut the loss) and skip
  // the new entry — overrides the MAX_REVERSAL_LOSS_USD "hold for recovery" guard.
  // Caps tail risk under Cross margin, where a runaway loser drains the shared balance.
  // 0 = disabled.
  maxReversalHardCapUSD: parseFloat(process.env.MAX_REVERSAL_HARD_CAP_USD || "0"),
  // Dynamic leverage: reduce leverage when ATR is elevated vs its 50-bar average.
  //   ATR ≤ avg        → full leverage
  //   ATR 1.0–1.5× avg → 75% of base leverage
  //   ATR > 1.5× avg   → 50% of base leverage
  // Set DYNAMIC_LEVERAGE=true to enable.
  dynamicLeverage:      process.env.DYNAMIC_LEVERAGE === "true",
  // Time filter: only process buy/sell signals within this UTC hour window (inclusive start, exclusive end).
  // Example: TRADE_HOURS_START=8 TRADE_HOURS_END=22 → only trade 08:00–21:59 UTC
  // Supports overnight: TRADE_HOURS_START=22 TRADE_HOURS_END=6 → 22:00–05:59 UTC
  // Leave both unset (default) to trade 24/7.
  tradeHoursStart: process.env.TRADE_HOURS_START != null ? parseInt(process.env.TRADE_HOURS_START) : null,
  tradeHoursEnd:   process.env.TRADE_HOURS_END   != null ? parseInt(process.env.TRADE_HOURS_END)   : null,
  // Volume filter: skip entry if current bar volume < VOLUME_FILTER_MULT × avg of last N bars.
  // Example: VOLUME_FILTER_MULT=0.5 → skip if volume is below 50% of its 20-bar average.
  // 0 = disabled.
  volumeFilterMult:     parseFloat(process.env.VOLUME_FILTER_MULT    || "0"),
  volumeFilterPeriods:  parseInt(process.env.VOLUME_FILTER_PERIODS   || "20"),
  // Position timeout: close stagnant positions that have been open longer than X hours
  // AND whose unrealized PnL is between PNL_MIN and PNL_MAX (default: -$1 to +$1).
  // 0 = disabled. Checked every 5 minutes in the background.
  positionTimeoutHours:  parseFloat(process.env.POSITION_TIMEOUT_HOURS   || "0"),
  positionTimeoutPnlMin: parseFloat(process.env.POSITION_TIMEOUT_PNL_MIN || "-1"),
  positionTimeoutPnlMax: parseFloat(process.env.POSITION_TIMEOUT_PNL_MAX || "1"),
  // Spread check: skip entry if bid/ask spread exceeds this % of mid price (0 = disabled).
  // Example: MAX_SPREAD_PCT=0.1 → skip if spread > 0.1% (i.e. 10 bps)
  maxSpreadPct: parseFloat(process.env.MAX_SPREAD_PCT || "0"),
  // Trailing-stop re-entry: if a position is closed by the trailing-stop at breakeven/profit
  // (no SL hit, no TP signal), arm a re-entry watch at the exit price. If price later breaks
  // back past that level in the original direction, re-enter — at most once per
  // REENTRY_COOLDOWN_MS (default 1h, i.e. one 1h candle). The watch expires after
  // REENTRY_EXPIRY_HOURS with no breakout, or is cancelled by any new buy/sell signal.
  // 0/false = disabled.
  trailingReentryEnabled: process.env.TRAILING_REENTRY_ENABLED === "true",
  reentryCooldownMs:      parseInt(process.env.REENTRY_COOLDOWN_MS || "3600000"),  // 1h
  reentryExpiryHours:     parseFloat(process.env.REENTRY_EXPIRY_HOURS || "6"),
  // Manual /commit3 Telegram command: close a position (bank the gain) and arm a
  // PULLBACK re-entry — re-enter the same direction once price retraces this % from the
  // exit (buy the dip for a long / sell the rip for a short). Cancelled by an opposite
  // signal; expires after REENTRY_EXPIRY_HOURS (shared with the breakout re-entry).
  // Pullback distance for the /commit3 re-entry. Dynamic: ATR × COMMIT_PULLBACK_ATR_MULT
  // (adapts to each pair's volatility — "half an average candle" of retrace by default).
  // Falls back to the fixed COMMIT_PULLBACK_PCT when ATR can't be fetched.
  commitPullbackAtrMult:  parseFloat(process.env.COMMIT_PULLBACK_ATR_MULT || "0.5"),
  commitPullbackPct:      parseFloat(process.env.COMMIT_PULLBACK_PCT || "0.003"),  // 0.3% fallback
  // Breakout fallback for the commit re-entry: if the resting pullback limit never fills
  // and price instead breaks ATR × this multiplier PAST the exit in the original direction,
  // cancel the limit and re-enter at market (mirroring qty/leverage) so the move isn't lost.
  // 0 = disabled (limit-only, may expire unfilled).
  commitBreakoutAtrMult:  parseFloat(process.env.COMMIT_BREAKOUT_ATR_MULT || "0.5"),
  // Chase da ordem limite de re-entrada (à imagem da "chase limit order" da BingX): se a
  // limite não encher e o preço se tiver afastado, aproxima-a do mercado de tempos a
  // tempos, em vez de a deixar parada até expirar — o caso mais comum de re-entrada
  // falhada é o preço nunca voltar ao pullback nem romper o nível de breakout.
  // O limite duro é COMMIT_CHASE_MAX_PCT: a ordem NUNCA cede mais do que esta fração da
  // distância de pullback original. Perseguir até ao preço de saída seria re-entrar onde
  // se vendeu — encaixava o ganho e pagava duas comissões para ficar na mesma.
  commitChaseEnabled:     process.env.COMMIT_CHASE_ENABLED !== "false",
  // 90s, não 5 min: num par rápido (BEAT) cinco minutos é mais tempo do que o
  // movimento dura — numa re-entrada real o utilizador reajustou à mão aos 3m44,
  // antes do primeiro passo do bot sequer ser elegível. O piso útil é 60s, que é a
  // cadência do checkTrailingReentries.
  commitChaseIntervalMs:  parseInt(process.env.COMMIT_CHASE_INTERVAL_MS || "90000"),
  commitChaseStepPct:     parseFloat(process.env.COMMIT_CHASE_STEP_PCT || "0.33"),     // 1/3 do que falta, por passo
  commitChaseMaxPct:      parseFloat(process.env.COMMIT_CHASE_MAX_PCT || "0.7"),       // cede no máximo 70% do pullback
  commitChaseMaxSteps:    parseInt(process.env.COMMIT_CHASE_MAX_STEPS || "6"),
  // /commit3 with no argument lists one button per open symbol whose unrealized gain
  // exceeds this many USD, so you can bank it with one tap.
  commitMinGainUSD:       parseFloat(process.env.COMMIT_MIN_GAIN_USD || "5"),
  // Auto-commit: automatically bank a position (same flow as /commit3 — close + pullback
  // limit re-entry) once its unrealized gain reaches the threshold. Checked every POSITION_POLL_MS.
  // AUTO_COMMIT_GAIN_PCT: threshold as % of the position's own margin (ROI — e.g. 100 =
  //   gain equals the margin). Scales with position size and leverage, so manual positions
  //   and different leverages are treated proportionally. Takes precedence when > 0.
  // AUTO_COMMIT_GAIN_USD: fixed-USD alternative, used when PCT is 0.
  // Both 0 = disabled (manual /commit3 only).
  autoCommitGainPct:      parseFloat(process.env.AUTO_COMMIT_GAIN_PCT || "0"),
  autoCommitGainUSD:      parseFloat(process.env.AUTO_COMMIT_GAIN_USD || "0"),
  // How often the open positions are polled for auto-commit and /target3 (ms). One
  // getAllOpenPositions call per tick — cheap. Lower = tighter reaction to PnL spikes,
  // but still polling: a spike that comes and goes between two ticks is not seen.
  positionPollMs:         parseInt(process.env.POSITION_POLL_MS || "30000"),
  // Ratchet do SL: acompanha o lucro movendo o PRÓPRIO stop (como fazia a Bybit), nunca
  // para trás. Funciona sobre posições abertas à mão na BingX — lê o SL da API, não do
  // estado interno. NUNCA cria um SL: se a posição não tem stop, é porque foi decisão do
  // utilizador (a mesma regra que o /commit3 já segue ao espelhar protecções).
  trailRatchetEnabled:    process.env.TRAIL_RATCHET_ENABLED !== "false",
  // Só mexe quando a melhoria vale pelo menos esta fração da distância ancorada —
  // sem isto seria um cancelar+repor a cada 30s por frações de tick. Serve de chão
  // quando o ATR não está disponível; com ATR manda o maior dos dois (ver abaixo).
  trailRatchetMinStepPct: parseFloat(process.env.TRAIL_RATCHET_MIN_STEP_PCT || "0.1"),
  // Passo mínimo medido na volatilidade REAL do par, em frações de ATR. Uma fração da
  // distância ancorada não sabe nada do par: 10% de uma distância de 115 dão 11 USD, e
  // o BTC faz 11 USD de máximo novo por acidente num minuto — o stop ia atrás do ruído.
  trailRatchetMinStepAtr: parseFloat(process.env.TRAIL_RATCHET_MIN_STEP_ATR || "0.25"),
  // Portão do lucro: só acompanha quando o preço já passou a entrada por esta fração
  // (0 = basta estar do lado bom). Apertar o stop de uma posição EM PERDA não trava
  // ganho nenhum — só aproxima a saída, e foi assim que um BTC LONG saiu a -235 num
  // stop que o utilizador tinha alargado minutos antes (2026-11-07).
  trailRatchetActivatePct: parseFloat(process.env.TRAIL_RATCHET_ACTIVATE_PCT || "0"),
  // Duas fases, medidas no ATR do par (e não na distância que o stop tinha ao abrir):
  //   A. stop ainda do lado da perda → corre para o break-even, chegando lá quando o
  //      preço avançou TRAIL_BE_ATR × ATR a favor (rácio > 1: o stop anda mais do que
  //      o preço);
  //   B. stop já no break-even ou além → segue o melhor preço a TRAIL_RATCHET_ATR × ATR.
  // Valores escolhidos por simulação dos 43 trades com stop entre 07-11 e 17-11 2026
  // sobre velas de 1m: 0.5 / 2 deu +428 USDT face à distância fixa; trailing mais
  // largo (3–4 ATR) foi PIOR do que 2, e o BE mais lento (1–1.5 ATR) também.
  // Sem ATR disponível, volta à regra antiga (distância ancorada fixa).
  trailBeAtr:             parseFloat(process.env.TRAIL_BE_ATR       || "0.5"),
  trailRatchetAtr:        parseFloat(process.env.TRAIL_RATCHET_ATR  || "2"),
  // Na fase A o stop nunca fica a menos de TRAIL_BE_GAP_ATR × ATR do melhor preço (0 =
  // sem folga). Simulação de 68 trades (07-11 a 22-11): 0.75 deu +169 USDT face a 0,
  // sobretudo em trades que saíam junto da entrada e depois corriam; 0 = regra anterior.
  trailBeGapAtr:          parseFloat(process.env.TRAIL_BE_GAP_ATR   || "0.75"),
  // Cada passo do ratchet fecha no máximo esta fração da distância entre o stop atual e
  // o preço (1 = sem limite). Trava saltos de uma só vez como o do BTC 22-11 (56 092 →
  // 58 267 num tick). Simulação de 121 trades: neutro (−48, sem os 2+2 extremos −9).
  trailMaxStepFrac:       parseFloat(process.env.TRAIL_MAX_STEP_FRAC || "0.5"),
  // O SL novo nunca fica a menos de X USDT do PnL líquido de fechar agora: a diferença
  // entre sair ao preço atual e sair no SL (as duas com comissões) é sempre ≥ X. Se o
  // ratchet quiser ir mais perto, fica nesse limite. 0 = sem limite.
  trailMinGapUsd:         parseFloat(process.env.TRAIL_MIN_GAP_USD   || "10"),
  // Guardas de posição manual. Em 60 dias (set–nov 2026) 15 viagens perderam $11 786 e
  // as outras 241 ganharam $3 621; as 15 tinham stop durante 0–2% do tempo, e 12 das 13
  // liquidações nunca tiveram stop. Todas as guardas de risco do bot viviam no caminho
  // dos alertas do TradingView — desligado — e nenhuma olhava para posições abertas à mão.
  // Por omissão SÓ AVISAM; nada aqui fecha uma posição.
  guardEnabled:       process.env.GUARD_ENABLED !== "false",
  // Tecto de perda por posição. Serve para dizer a que preço ficaria o stop, para avisar
  // quando um stop existente vale mais do que isto, e — só com GUARD_AUTO_STOP=true —
  // para o bot colocar ele próprio o stop numa posição que ficou sem nenhum.
  guardMaxLossUsd:    parseFloat(process.env.GUARD_MAX_LOSS_USD   || "150"),
  // O tecto é o MENOR entre GUARD_MAX_LOSS_USD e esta fração do notional à entrada
  // (preço médio × quantidade). 0.05 = 5%: numa posição de $1000 o tecto é −$50.
  // Os stops postos à mão andavam por 2–9% do notional (mediana ~5%). 0 = só o valor fixo.
  guardMaxLossPct:    parseFloat(process.env.GUARD_MAX_LOSS_PCT   || "0.05"),
  guardNakedMinutes:  parseFloat(process.env.GUARD_NAKED_MINUTES  || "5"),   // tolerância sem stop
  guardRepeatMinutes: parseFloat(process.env.GUARD_REPEAT_MINUTES || "60"),  // repete enquanto durar
  guardAutoStop:      process.env.GUARD_AUTO_STOP === "true",
  // Fração do caminho entrada→liquidação que ainda falta: avisa a 50%, insiste a 25%.
  // Em fração e não em % do preço porque a 100x+ a liquidação nasce a menos de 1%.
  guardLiqWarn:       parseFloat(process.env.GUARD_LIQ_WARN || "0.5"),
  guardLiqCrit:       parseFloat(process.env.GUARD_LIQ_CRIT || "0.25"),
  // BingX API keys without an IP whitelist expire every 3 months. Checked daily; a
  // Telegram warning is sent each day once ≤ this many days remain. 0 = disabled.
  apiKeyExpiryWarnDays:   parseFloat(process.env.API_KEY_EXPIRY_WARN_DAYS || "7"),
};

const LOG_FILE = path.join(DATA_DIR, "webhook-trades.csv");
const CSV_HEADERS = "Timestamp,Symbol,Action,Price,Size USD,Order ID,Mode,Notes";

function initCsv() {
  if (!existsSync(LOG_FILE)) {
    writeFileSync(LOG_FILE, CSV_HEADERS + "\n");
    console.log(`📄 Trade log: ${LOG_FILE}`);
  }
}

function logTrade(symbol, action, price, sizeUSD, orderId, mode, notes) {
  const ts  = new Date().toISOString();
  const row = [ts, symbol, action.toUpperCase(), price, sizeUSD, orderId, mode, `"${notes}"`].join(",");
  appendFileSync(LOG_FILE, row + "\n");
}

// ─── Symbol State (cooldown + SL tracking) ───────────────────────────────────
// Tracks per-symbol: last buy/sell signal time, last TP time, daily SL count.
// Persisted to disk so Railway restarts don't reset the state.

const SYMBOL_STATE_FILE = path.join(DATA_DIR, "symbol-state.json");
let symbolState = {};

function loadSymbolState() {
  try {
    if (existsSync(SYMBOL_STATE_FILE))
      symbolState = JSON.parse(readFileSync(SYMBOL_STATE_FILE, "utf8"));
  } catch { symbolState = {}; }
}

function saveSymbolState() {
  try { writeFileSync(SYMBOL_STATE_FILE, JSON.stringify(symbolState, null, 2)); } catch {}
}

function _getSymState(symbol) {
  if (!symbolState[symbol]) symbolState[symbol] = {};
  return symbolState[symbol];
}

// ─── /target3 — encaixe condicional por posição ──────────────────────────────
// Um target é um /commit3 adiado: "quando o PnL desta posição chegar a X USDT, encaixa
// e arma a re-entrada". Dispara uma vez por posição, mas é HERDADO pela posição que a
// re-entrada abrir (ver rearmCarriedTarget), medido de novo a partir de zero — daí sair
// uma escada de encaixes. Guardado à parte do symbolState e indexado por SYMBOL:SIDE, para
// que em hedge o LONG e o SHORT do mesmo par tenham targets independentes.
// Persistido em DATA_DIR para sobreviver a redeploys.
const TARGETS_FILE = path.join(DATA_DIR, "targets.json");
// Leituras seguidas sem ver a posição antes de dar o target por órfão (3 × 30s = 90s)
const TARGET_MISSES_TO_DROP = 3;
let targets = {}; // "BEATUSDT:LONG" → { usd, createdAt, chatId }

function loadTargets() {
  try { if (existsSync(TARGETS_FILE)) targets = JSON.parse(readFileSync(TARGETS_FILE, "utf8")); } catch { targets = {}; }
  // Re-chaveia targets gravados antes da normalização (ex: "TRUMPSOL-USDT:SHORT")
  let fixed = 0;
  for (const [k, v] of Object.entries(targets)) {
    const [sym, side] = k.split(":");
    const canon = targetKey(sym, side === "SHORT" ? "short" : "long");
    if (canon !== k) { delete targets[k]; targets[canon] = v; fixed++; console.log(`  🚩 Target re-chaveado: ${k} → ${canon}`); }
  }
  if (fixed) saveTargets();
}
function saveTargets() {
  try { writeFileSync(TARGETS_FILE, JSON.stringify(targets, null, 2)); } catch {}
}
// A chave TEM de ser canónica. O mesmo ativo chega aqui com três grafias — o que o
// utilizador escreve no comando ("TRUMPSOL-USDT"), o que a BingX devolve ("TRUMPSOL-USDT")
// e o que o bot usa internamente ("TRUMPSOLUSDT") — e um alias ainda acrescenta uma quarta
// ("LIGHTER-USDT" = "LITUSDT"). Sem normalizar, um target criado por comando com hífen
// ficava com chave diferente da posição e a limpeza de órfãos apagava-o no tick seguinte:
// desaparecia do Telegram e nunca chegava a disparar.
function canonicalSymbol(sym) { return fromBingxSymbol(toBingxSymbol(sym)); }

// ─── Exclusão por símbolo ────────────────────────────────────────────────────
// Alertas do TradingView, comandos do Telegram e os pollers de fundo (auto-commit,
// /target3, ratchet, re-entradas) mexem nas MESMAS posições e ordens. Sem exclusão,
// dois deles podiam ler o mesmo estado e agir os dois — ex.: um alerta a reverter
// enquanto o auto-commit encaixa a mesma posição. Cada operação sobre um símbolo
// espera que a anterior termine (fila, não descarte). Não é reentrante: uma função
// com o lock não pode chamar outra que o peça para o mesmo símbolo.
const _symLocks = new Map();
async function withSymbolLock(symbol, fn) {
  const key  = canonicalSymbol(symbol);
  const prev = _symLocks.get(key) || Promise.resolve();
  let release;
  const mine    = new Promise(r => { release = r; });
  const chained = prev.then(() => mine);
  _symLocks.set(key, chained);
  await prev;
  try { return await fn(); }
  finally {
    release();
    if (_symLocks.get(key) === chained) _symLocks.delete(key);
  }
}

// Há uma operação em curso (ou em fila) neste símbolo? Os pollers que decidem com base
// numa leitura feita ANTES de obter o lock usam isto para saltar em vez de esperar.
function symbolBusy(symbol) { return _symLocks.has(canonicalSymbol(symbol)); }

// Um poller de fundo não arranca uma volta nova enquanto a anterior ainda corre — com
// HTTP a até 20s por pedido, uma volta pode durar mais que o intervalo do setInterval.
function nonOverlapping(name, fn) {
  let running = false;
  return async () => {
    if (running) { console.log(`  ⏭ ${name}: volta anterior ainda a correr — esta saltada`); return; }
    running = true;
    try { await fn(); } finally { running = false; }
  };
}
// ─── Ratchet do SL ───────────────────────────────────────────────────────────
// Por posição (SYMBOL:SIDE): a distância ancorada e o último SL que o BOT colocou.
// O último SL serve para distinguir "o stop está onde eu o pus" de "o utilizador mexeu
// nele na app" — nesse caso o bot re-ancora em vez de lutar contra a decisão dele.
// `extreme` é a marca de água (melhor preço atingido): guardada, o trailing não se
// perde numa retracção a seguir a um redeploy.
const RATCHETS_FILE = path.join(DATA_DIR, "ratchets.json");
let ratchets = {}; // "BEATUSDT:LONG" → { dist, sl, extreme }
// Falhas já comunicadas, por posição — para avisar uma vez e não a cada tick. Em memória
// de propósito: depois de um reinício vale a pena voltar a avisar uma vez.
const _ratchetFail = new Map();
function loadRatchets() {
  try { if (existsSync(RATCHETS_FILE)) ratchets = JSON.parse(readFileSync(RATCHETS_FILE, "utf8")); } catch { ratchets = {}; }
}
function saveRatchets() {
  try { writeFileSync(RATCHETS_FILE, JSON.stringify(ratchets, null, 2)); } catch {}
}

// ─── Guardas de posição manual ───────────────────────────────────────────────
// Por posição (SYMBOL:SIDE): o tamanho e preço médio vistos no tick anterior (para
// detetar reforços), desde quando está sem stop, e o que já foi avisado — para avisar
// uma vez por acontecimento e não a cada 30s.
const GUARDS_FILE = path.join(DATA_DIR, "guards.json");
let guards = {}; // "BTCUSDT:LONG" → { size, avg, losingAdds, addAlertAt, nakedSince, nakedAlertAt, liqLevel, capWarned }
function loadGuards() {
  try { if (existsSync(GUARDS_FILE)) guards = JSON.parse(readFileSync(GUARDS_FILE, "utf8")); } catch { guards = {}; }
}
function saveGuards() {
  try { writeFileSync(GUARDS_FILE, JSON.stringify(guards, null, 2)); } catch {}
}

// ─── Registo de execuções (maker vs taker) ───────────────────────────────────
// Cada entrada/saída que o BOT executa fica registada com a forma como encheu, para o
// /fees3 mostrar quanto está a ser pago como maker vs taker. SL e trailing disparados
// pela BingX não passam por aqui (são sempre taker) — o /fees3 mostra à parte o total
// real de taxas pago, lido do histórico da conta.
//   kind: "entry" | "exit"   how: "maker" | "taker" | "mixed"
const FILLS_FILE = path.join(DATA_DIR, "fills.json");
const FILLS_MAX  = 3000;
let fills = [];
function loadFills() {
  try { if (existsSync(FILLS_FILE)) fills = JSON.parse(readFileSync(FILLS_FILE, "utf8")); } catch { fills = []; }
  if (!Array.isArray(fills)) fills = [];
}
function recordFill(kind, symbol, how, notional, makerNotional = null) {
  fills.push({
    t: Date.now(), kind, symbol: canonicalSymbol(symbol), how,
    notional: +notional || 0,
    // parte que encheu como maker (num "mixed" é só uma fração)
    makerNotional: makerNotional != null ? +makerNotional || 0 : (how === "maker" ? +notional || 0 : 0),
  });
  if (fills.length > FILLS_MAX) fills.splice(0, fills.length - FILLS_MAX);
  try { writeFileSync(FILLS_FILE, JSON.stringify(fills)); } catch {}
}

function targetKey(symbol, side) {  // side: "Buy"/"Sell" (posição) ou "long"/"short"
  const s = normalizeSide(side);
  return `${canonicalSymbol(symbol)}:${s === "Sell" ? "SHORT" : "LONG"}`;
}
// Sinal ANTES do cifrão: "-$0.10", não "$-0.10"
function fmtUsd(v) { return `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`; }

// Resultado da viagem se um stop a `lvl` fechar `qty`: PnL face à entrada menos a comissão
// de entrada (maker) e a de saída (taker — um stop sai a mercado). É a mesma conta do
// break-even do ratchet, por isso o sinal muda exactamente aí: negativo antes, positivo depois.
function stopValue(p, lvl, qty, fees = {}) {
  const maker = Number.isFinite(fees.maker) ? fees.maker : 0.0002;
  const taker = Number.isFinite(fees.taker) ? fees.taker : 0.0005;
  const gross = (p.side === "Buy" ? lvl - p.avgPrice : p.avgPrice - lvl) * qty;
  return gross - p.avgPrice * qty * maker - lvl * qty * taker;
}
// Quantidade que o stop total fecha: o tamanho menos os parciais que disparam antes dele.
function totalStopQty(p, lvl) {
  const before = (p.partialStops || []).filter(x => p.side === "Buy" ? x.price > lvl : x.price < lvl);
  return { before, qty: Math.max(0, +(p.size - before.reduce((s, x) => s + x.qty, 0)).toFixed(8)) };
}

function _todayUTC() { return new Date().toISOString().slice(0, 10); }

// ─── Re-entradas por lado ────────────────────────────────────────────────────
// Antes havia UMA re-entrada por símbolo (state.reentry). Em hedge isso colide: um
// commit no LONG e outro no SHORT do mesmo par — a segunda sobrescrevia a primeira e a
// ordem limite dessa ficava no livro da BingX sem ninguém a seguir (não era cancelada
// por sinal contrário, não expirava, e se enchesse abria uma posição desconhecida do bot).
// Agora vivem em state.reentries, indexadas por LONG/SHORT (BOTH em one-way).
function reentrySlot(action) {
  if (POSITION_MODE !== "hedge") return "BOTH";
  return /^b/i.test(String(action)) ? "LONG" : "SHORT";
}
// Lê as re-entradas de um símbolo, migrando o formato antigo à cabeça.
function getReentries(state) {
  if (state.reentry) {
    (state.reentries ||= {})[reentrySlot(state.reentry.action)] = state.reentry;
    delete state.reentry;
  }
  return state.reentries || {};
}
function setReentry(state, action, r) { (state.reentries ||= {})[reentrySlot(action)] = r; }
function delReentry(state, action)     { const m = getReentries(state); delete m[reentrySlot(action)]; }
// Todas as re-entradas de um símbolo, como [slot, r]. Usado pelos caminhos que têm de
// varrer tudo (cancelar por orderId, fechar o símbolo inteiro).
function reentryList(state) { return Object.entries(getReentries(state)); }

// Called after a BUY/SELL order is successfully placed.
function recordSignalPlaced(symbol, action, price = null, leverage = null, interval = null) {
  const s = _getSymState(symbol);
  if (action === "buy") s.lastBuyTime = Date.now();
  else                  s.lastSellTime = Date.now();
  s.positionOpenTime = Date.now(); // for position timeout tracking
  s.lastAction       = action;     // for trailing-stop re-entry direction
  s.lastEntryPrice   = price;
  if (leverage != null && leverage > 0) s.lastLeverage = leverage; // so a re-entry mirrors this leverage
  if (interval) s.lastInterval = interval; // so re-entry ATR uses the same candle interval as the entry
  delReentry(s, action);            // a fresh entry supersedes the re-entry watch OF THAT SIDE
  saveSymbolState();
}

// Called when a TP signal is processed (position closed naturally, not by SL).
function recordTpReceived(symbol) {
  const s = _getSymState(symbol);
  s.lastTpTime      = Date.now();
  s.positionOpenTime = null; // position closed — stop timeout tracking
  saveSymbolState();
}

// Check if a new entry should be blocked due to cooldown or daily SL limit.
// Logic:
//   SL inferred when: no open position + recently placed same-dir signal + no TP received after it.
//   Then confirmed against the actual closed-pnl: a breakeven/profit exit (trailing-stop)
//   is NOT an SL and must not trigger cooldown — otherwise winning trailing exits would
//   block the very re-entry the re-entry watcher wants to make.
//   If SL confirmed → increment daily counter → check cooldown and daily limit.
// Returns { blocked, reason } — side-effect: persists SL count if SL is confirmed.
async function checkCooldownAndSlLimit(symbol, action, hasOpenPosition) {
  const s     = _getSymState(symbol);
  const today = _todayUTC();
  const now   = Date.now();

  // Reset daily counter on new UTC day
  if (s.slDate !== today) { s.slCountToday = 0; s.slDate = today; }

  const lastSameDir = action === "buy" ? s.lastBuyTime : s.lastSellTime;
  if (!lastSameDir) return { blocked: false }; // no previous signal → nothing to infer

  const elapsed       = now - lastSameDir;
  const tpAfterSignal = s.lastTpTime && s.lastTpTime > lastSameDir;

  // SL inferred: no open position + same-dir signal within 24h + no TP received after it
  const slInferred = !hasOpenPosition && elapsed < 24 * 60 * 60 * 1000 && !tpAfterSignal;
  if (!slInferred) return { blocked: false };

  // Confirm against actual closed PnL: if the position that followed lastSameDir was
  // closed at breakeven/profit (closedPnl ≥ 0 → trailing-stop, not an SL), do NOT count
  // it as an SL and do NOT apply cooldown. (Fee-sized negative closes may still be read
  // as SL — acceptable, as a real ATR×mult SL loss is far larger than round-trip fees.)
  try {
    const last = await getLastClosedPnl(symbol);
    if (last && parseFloat(last.updatedTime) >= lastSameDir && parseFloat(last.closedPnl) >= 0) {
      console.log(`  ✅ ${symbol} (${action}): última saída foi ganho/breakeven ($${parseFloat(last.closedPnl).toFixed(2)}) — trailing-stop, não SL → sem cooldown`);
      return { blocked: false };
    }
  } catch (e) {
    console.log(`  ⚠️  ${symbol}: verificação closed-pnl falhou (${e.message}) — a assumir SL`);
  }

  // Increment SL counter
  s.slCountToday = (s.slCountToday || 0) + 1;
  saveSymbolState();
  console.log(`  📊 SL inferido em ${symbol} (${action}) — ${s.slCountToday}× hoje`);

  // Check daily SL limit
  if (CONFIG.maxSlPerSymbol > 0 && s.slCountToday >= CONFIG.maxSlPerSymbol) {
    return {
      blocked: true,
      reason: `🛑 ${symbol} bloqueado — ${s.slCountToday} SL hoje (limite: ${CONFIG.maxSlPerSymbol}/dia)`,
    };
  }

  // Check cooldown
  if (CONFIG.cooldownAfterSlMs > 0 && elapsed < CONFIG.cooldownAfterSlMs) {
    const remainingMin = Math.ceil((CONFIG.cooldownAfterSlMs - elapsed) / 60000);
    return {
      blocked: true,
      reason: `⏸ Cooldown após SL em ${symbol} (${action}) — aguarda ${remainingMin}min`,
    };
  }

  return { blocked: false }; // SL inferred but cooldown already passed — allow entry
}

// ─── Telegram Notifications ──────────────────────────────────────────────────

// Captura das respostas de um comando, para o /command as poder devolver por HTTP.
// AsyncLocalStorage (e não uma variável global) porque um comando disparado por HTTP
// pode correr ao mesmo tempo que um vindo do Telegram: cada um fica com o seu contexto.
const _reply = new AsyncLocalStorage();
function captureReply(message) {
  const cap = _reply.getStore();
  if (!cap) return false;
  cap.messages.push(message);
  return cap.silent;   // true = não repetir no Telegram, a resposta vai pelo HTTP
}

async function sendTelegram(message, chatId = null) {
  if (captureReply(message)) return;
  const token  = process.env.TELEGRAM_BOT_TOKEN;
  const target = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!token || !target) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: target, text: message, parse_mode: "HTML" }),
    signal: AbortSignal.timeout(15000),  // sem timeout, um envio podia ficar pendurado
  }).catch((e) => console.log("Telegram error:", e.message));
}

// Send a message with a one-time reply keyboard. `rows` is an array of rows, each a
// list of button labels (strings). Tapping a button sends its label as a normal message,
// so labels like "/commit3 BTCUSDT" route straight through handleTelegramCommand.
async function sendTelegramKeyboard(message, rows, chatId = null) {
  if (captureReply(message)) return;   // por HTTP não há teclado, só o texto
  const token  = process.env.TELEGRAM_BOT_TOKEN;
  const target = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!token || !target) return;
  const keyboard = rows.map(row => row.map(label => ({ text: label })));
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: target, text: message, parse_mode: "HTML",
      reply_markup: { keyboard, one_time_keyboard: true, resize_keyboard: true },
    }),
    signal: AbortSignal.timeout(15000),
  }).catch((e) => console.log("Telegram error:", e.message));
}

// Returns all open perpetual positions with size > 0 (across all symbols).
// BingX returns everything in one call (no settleCoin split needed).
async function getAllOpenPositions() {
  const data = await bxRequest("GET", "/openApi/swap/v2/user/positions", {});
  const out = [];
  for (const p of (Array.isArray(data) ? data : [])) {
    const size = Math.abs(parseFloat(p.positionAmt || "0"));
    if (size > 0) {
      out.push({
        symbol:        fromBingxSymbol(p.symbol),
        side:          p.positionSide === "SHORT" || parseFloat(p.positionAmt) < 0 ? "Sell" : "Buy",
        size,
        avgPrice:      parseFloat(p.avgPrice || "0"),
        markPrice:     parseFloat(p.markPrice || "0"),  // current price
        unrealizedPnl: parseFloat(p.unrealizedProfit || p.unrealisedProfit || "0"),
        // Já realizado nesta posição (funding pago/recebido, fechos parciais). Não entra
        // no unrealizedPnl e por isso não conta para o /target3 — só para a estimativa líquida.
        realisedPnl:   parseFloat(p.realisedProfit || p.realizedProfit || "0"),
        leverage:      parseFloat(p.leverage || "0"),   // for margin/ROI calc
        liquidationPrice: parseFloat(p.liquidationPrice || "0"),  // 0 = sem liquidação à vista
        // SL/TP/trailing vivem em ordens separadas na BingX — ficam a 0 aqui e são
        // preenchidos por attachProtections() quem precisar deles (ver /pos3).
        stopLoss:      0,
        takeProfit:    0,
        trailingStop:  0,
      });
    }
  }
  return out;
}

// Comissões da conta (taker/maker). Só muda com o nível VIP — cache longa.
const _feeCache = { taker: null, maker: null, at: 0 };
const FEE_TTL = 6 * 60 * 60 * 1000;
async function getCommissionRates() {
  if (_feeCache.taker !== null && Date.now() - _feeCache.at < FEE_TTL) return _feeCache;
  try {
    const d = await bxRequest("GET", "/openApi/swap/v2/user/commissionRate", {});
    const c = d?.commission || d;
    const taker = parseFloat(c?.takerCommissionRate);
    const maker = parseFloat(c?.makerCommissionRate);
    if (taker >= 0) { _feeCache.taker = taker; _feeCache.maker = maker >= 0 ? maker : taker; _feeCache.at = Date.now(); }
  } catch (e) {
    console.log(`  ⚠️  getCommissionRates: ${e.message}`);
  }
  return _feeCache;
}

// Estimativa do resultado LÍQUIDO de uma posição aberta: PnL não realizado menos as
// comissões de entrada (já paga) e de saída (ainda por pagar), mais o que já foi
// realizado na posição (funding, fechos parciais).
// É MERAMENTE INDICATIVA e não é usada por mais nada — o /target3, o auto-commit e o
// hard cap continuam a decidir pelo unrealizedPnl, que é o valor oficial da BingX.
// Assume taker nos dois lados (pior caso); uma entrada por limite paga menos (maker).
function estimateNetPnl(p, taker) {
  if (!(taker >= 0)) return null;
  const entryFee = p.size * p.avgPrice  * taker;
  const exitFee  = p.size * p.markPrice * taker;
  return {
    net:   p.unrealizedPnl + (p.realisedPnl || 0) - entryFee - exitFee,
    fees:  entryFee + exitFee,
    realised: p.realisedPnl || 0,
  };
}

// Uma posição pode ter VÁRIOS stops: um TOTAL (closePosition — fecha tudo, seja qual for
// o tamanho; ou com quantidade ≥ ao tamanho) e PARCIAIS (reduceOnly com uma quantidade).
// Escolher "o primeiro STOP_MARKET da lista" apanhava o parcial quando vinha à frente:
// o /pos3 mostrava-o como se fosse o SL da posição, e o ratchet ia substituí-lo por um
// stop de posição inteira — que a BingX recusa ("Position SL order already exists")
// DEPOIS de o cancelReplace ter cancelado o parcial, que se perdia.
// `size` = tamanho da posição; sem ele só closePosition/quantidade 0 contam como total.
function splitStops(orders, size = 0) {
  const stops  = orders.filter(o => o.type === "STOP_MARKET" || o.type === "STOP");
  const qty    = o => parseFloat(o.origQty || "0");
  const total  = stops.find(o => String(o.closePosition) === "true")
              || stops.find(o => size > 0 && qty(o) >= size * 0.999)
              || stops.find(o => qty(o) === 0)
              || null;
  const partials = stops.filter(o => o !== total)
    .map(o => ({ price: parseFloat(o.stopPrice || o.price || "0"), qty: qty(o), orderId: o.orderId }))
    .sort((a, b) => b.price - a.price);
  return { total, partials };
}

// O mesmo para os TPs: um total e parciais. O total é o que fecha tudo; não havendo, o mais
// distante da entrada (o último a disparar) — é esse nível que uma re-entrada herda.
function splitTps(orders, size = 0, isLong = true) {
  const qty   = o => parseFloat(o.origQty || "0");
  const price = o => parseFloat(o.stopPrice || o.price || "0");
  const all   = orders.filter(o => o.type === "TAKE_PROFIT_MARKET" || o.type === "TAKE_PROFIT")
    .sort((a, b) => isLong ? price(a) - price(b) : price(b) - price(a));   // o primeiro a disparar à frente
  const total = all.find(o => String(o.closePosition) === "true" || qty(o) === 0 || (size > 0 && qty(o) >= size * 0.999))
             || all.at(-1) || null;
  return { total, all: all.map(o => ({ price: price(o), qty: o === total && (String(o.closePosition) === "true" || qty(o) === 0) ? 0 : qty(o) })) };
}

// Na BingX o SL/TP/trailing NÃO são atributos da posição — são ordens condicionais
// separadas, e por isso /user/positions não os traz (getAllOpenPositions devolve-os
// vazios). Isto enche-os para uma LISTA de posições com UMA só chamada a openOrders
// (sem símbolo), em vez de uma por símbolo como faz getProtectionOrders.
// Em hedge a associação é por símbolo + positionSide; em one-way só por símbolo.
async function attachProtections(positions) {
  if (positions.length === 0) return positions;
  let orders = [];
  try {
    const data = await bxRequest("GET", "/openApi/swap/v2/trade/openOrders", {});
    orders = data?.orders || (Array.isArray(data) ? data : []);
  } catch (e) {
    console.log(`  ⚠️  attachProtections: ${e.message}`);
    return positions;   // sem protecções conhecidas — melhor "—" do que um número errado
  }
  const key = (sym, pside) => `${sym}|${POSITION_MODE === "hedge" ? String(pside || "").toUpperCase() : ""}`;
  const byKey = new Map();
  for (const o of orders) {
    const k = key(fromBingxSymbol(o.symbol), o.positionSide);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(o);
  }
  for (const p of positions) {
    const mine  = byKey.get(key(p.symbol, p.side === "Sell" ? "SHORT" : "LONG")) || [];
    const { total: sl, partials } = splitStops(mine, p.size);
    const { total: tp, all: tpsAll } = splitTps(mine, p.size, p.side === "Buy");
    const trail = mine.find(o => o.type === "TRAILING_STOP_MARKET");
    // stopLoss é SEMPRE o stop total: é esse que o ratchet move e as guardas avaliam.
    p.stopLoss     = sl ? parseFloat(sl.stopPrice || sl.price || "0") : 0;
    p.partialStops = partials;
    p.takeProfits  = tpsAll;
    p.takeProfit   = tp ? parseFloat(tp.stopPrice || tp.price || "0") : 0;
    p.trailingStop = trail ? 1 : 0;
    p.slOrderId    = sl?.orderId ?? null;   // o ratchet precisa dele para substituir o stop
    // Lido com sucesso. Sem isto, uma falha do openOrders (que devolve as posições com
    // stopLoss a 0) é indistinguível de "esta posição não tem stop".
    p.protKnown    = true;
  }
  return positions;
}

// Pending (still unfilled) orders across all symbols: resting limit entries — e.g. the
// /commit3 re-entry orders — and untriggered conditional orders (SL/TP/trailing).
async function getPendingOrders() {
  try {
    const data = await bxRequest("GET", "/openApi/swap/v2/trade/openOrders", {});
    const orders = data?.orders || (Array.isArray(data) ? data : []);
    return orders.map(o => ({
      symbol:       fromBingxSymbol(o.symbol),
      orderId:      o.orderId,
      side:         o.side === "BUY" ? "Buy" : "Sell",
      orderType:    o.type,
      qty:          o.origQty,
      price:        parseFloat(o.price     || "0"),
      triggerPrice: parseFloat(o.stopPrice || "0"),
      stopLoss:     o.stopLoss?.stopPrice   ? String(o.stopLoss.stopPrice)   : "",
      takeProfit:   o.takeProfit?.stopPrice ? String(o.takeProfit.stopPrice) : "",
      status:       o.status,
      createdTime:  parseInt(o.time || o.updateTime || "0"),
      // BingX marca as ordens de fecho por reduceOnly/closePosition; os tipos
      // condicionais (STOP/TAKE_PROFIT/TRAILING) são sempre protecções da posição.
      reduceOnly:   !!o.reduceOnly || String(o.closePosition) === "true" ||
                    /STOP|TAKE_PROFIT|TRAILING/i.test(o.type || ""),
    }));
  } catch (e) {
    console.log(`  ⚠️  getPendingOrders: ${e.message}`);
    return [];
  }
}

// A reduce-only conditional order is NOT a queued trade — it is the stop/target
// protecting an open position. Cancelling one silently leaves that position naked,
// so these are marked apart and excluded from /closewait3 unless explicitly asked for.
function isProtectiveOrder(o) {
  return o.reduceOnly && (o.triggerPrice > 0 || /untriggered/i.test(o.status || ""));
}

// Current price for every symbol in a list of orders, fetched in parallel.
// Returns a { SYMBOL: price } map; symbols whose price can't be read are omitted.
async function fetchPricesFor(orders) {
  const symbols = [...new Set(orders.map(o => o.symbol))];
  const prices  = await Promise.all(symbols.map(s => fetchCurrentPrice(s).catch(() => null)));
  const map = {};
  symbols.forEach((s, i) => { if (prices[i]) map[s] = prices[i]; });
  return map;
}

// Human-readable line for a pending order, flagging protective stops and the ones the
// bot itself is tracking as /commit3 re-entries (so a manual cancel is an informed decision).
// `prices` (optional) adds the current price and how far it still is from triggering —
// the number that actually says whether an order is about to fill or is parked far away.
function describePendingOrder(o, prices = {}) {
  const isReentry = Object.values(symbolState).some(s => reentryList(s).some(([, r]) => r.orderId === o.orderId));
  const prot      = isProtectiveOrder(o);
  const ageMin    = o.createdTime ? Math.round((Date.now() - o.createdTime) / 60000) : null;
  const level     = o.triggerPrice > 0 ? o.triggerPrice : o.price;
  const dir       = prot ? "PROTEÇÃO da posição" : o.reduceOnly ? "fecho" : "abertura";

  const cur = prices[o.symbol];
  let curLine = "";
  if (cur > 0 && level > 0) {
    const diffPct = ((level - cur) / cur) * 100;
    const arrow   = diffPct > 0 ? "▲" : "▼";           // para onde o preço tem de ir
    curLine = `\n   atual $${formatPrice(cur, o.symbol)} · ${arrow} ${Math.abs(diffPct).toFixed(2)}% para executar`;
  } else if (cur > 0) {
    curLine = `\n   atual $${formatPrice(cur, o.symbol)}`;
  }

  return `${prot ? "🛡" : o.reduceOnly ? "📤" : "📥"} <b>${o.symbol}</b> ${o.side} ${o.orderType} (${dir})\n` +
         `   qty=${o.qty} @ $${formatPrice(level, o.symbol)}${o.triggerPrice > 0 ? " (gatilho)" : ""}` +
         `${o.stopLoss ? ` | SL $${o.stopLoss}` : ""}${o.takeProfit ? ` | TP $${o.takeProfit}` : ""}` +
         curLine +
         `\n   ${o.status}${ageMin !== null ? ` · há ${ageMin < 60 ? `${ageMin}min` : `${(ageMin / 60).toFixed(1)}h`}` : ""}` +
         `${isReentry ? " · 🔁 re-entrada do bot" : ""}`;
}

// ─── Telegram Command Polling ─────────────────────────────────────────────────
// Polls getUpdates in a loop so the bot can respond to commands sent in the chat.
// Supported commands:
//   /pnl3  — daily closed PnL (total + per symbol)
//   /pos3  — open positions summary

// Fetch all realized-PnL records in [startTime, endTime], shaped like Bybit's closed-pnl
// entries ({ symbol, closedPnl, updatedTime }) so the stats renderer stays unchanged.
//
// A BingX LIMITA este endpoint a ~31 dias e NÃO o diz: com startTime de há um ano
// devolve, sem erro e sem aviso, apenas o último mês. Medido contra a conta:
//   pedido 365d -> devolvidos 31d (986 registos)   pedido 90d/60d/45d -> os mesmos 31d
// A versão anterior fazia uma chamada única e só dividia se a página viesse cheia
// (1000 registos). Como vinham 986, nunca dividia — e o /stats365 reportava o PnL de
// um mês (-$1.078) em vez do ano (-$8.234). Daí: dividir SEMPRE em janelas de 30 dias,
// nunca confiar na contagem para detetar truncagem.
// As janelas são disjuntas (to = from + 30d - 1ms) para não contar duas vezes um
// registo que caia exatamente na fronteira.
const INCOME_PAGE_LIMIT = 1000;
const INCOME_MAX_RANGE_MS = 30 * 86_400_000;   // abaixo do tecto real de ~31 dias
const INCOME_SPLIT_GAP_MS = 800;               // espaçadas: 13 chamadas seguidas disparam o code 100410
// A truncagem NÃO se manifesta como uma página de 1000: medido contra a conta, uma
// janela de 30 dias devolveu 988 registos cobrindo apenas os últimos 20 dias — os
// 195 registos mais antigos ($88.30) desapareceram sem erro. Por isso qualquer janela
// que se aproxime do limite é suspeita e vai a metades até ficar folgada.
const INCOME_TRUNCATION_HINT = 900;
const INCOME_MIN_SPAN_MS = 3_600_000;          // 1h: chão da recursão
const INCOME_MAX_DEPTH = 6;

let _incomeNetCalls = 0;  // para espaçar só as chamadas que vão mesmo à rede

async function fetchIncomeWindow(from, to, depth = 0) {
  if (!_incomeCached(from, to) && _incomeNetCalls++ > 0)
    await new Promise(r => setTimeout(r, INCOME_SPLIT_GAP_MS));
  const chunk = await fetchIncomeRange(from, to);

  const suspect = chunk.length >= INCOME_TRUNCATION_HINT;
  if (!suspect || depth >= INCOME_MAX_DEPTH || to - from <= INCOME_MIN_SPAN_MS) {
    if (suspect) console.log(`  ⚠️  Janela ${new Date(from).toISOString().slice(0, 10)}→${new Date(to).toISOString().slice(0, 10)}: ${chunk.length} registos e já não dá para dividir — pode estar incompleta`);
    return chunk;
  }
  // Metades disjuntas (mid+1), para nenhum registo ser contado duas vezes
  const mid = from + Math.floor((to - from) / 2);
  const a = await fetchIncomeWindow(from, mid, depth + 1);
  const b = await fetchIncomeWindow(mid + 1, to, depth + 1);
  const joined = [...a, ...b];
  console.log(`  ↳ ${new Date(from).toISOString().slice(0, 10)}→${new Date(to).toISOString().slice(0, 10)}: ${chunk.length} registos truncados → ${joined.length} após dividir`);
  return joined;
}

async function fetchClosedPnlRange(startTime, endTime) {
  // Errors propagate on purpose: reporting $0.00 because the fetch failed would be
  // indistinguishable from a genuinely flat period.
  _incomeNetCalls = 0;
  const records = [];
  for (let from = startTime; from < endTime; from += INCOME_MAX_RANGE_MS) {
    const to = Math.min(from + INCOME_MAX_RANGE_MS - 1, endTime);
    records.push(...await fetchIncomeWindow(from, to));
  }
  return records;
}

// Renders the N-day PnL summary + bar chart, bucketed by `groupDays` days per row
// (1 = daily rows for /stats7; 7 = weekly rows for /stats30)
async function sendPnlStats(nDays, chatId, groupDays = 1) {
  try {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (nDays - 1)); // today + previous nDays-1 days
    const startTime = start.getTime();
    const now       = Date.now();

    const records = await fetchClosedPnlRange(startTime, now);

    // Buckets of groupDays days (server-local midnight, same convention as /pnl3)
    const fmt = (ms) => {
      const d = new Date(ms);
      return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
    };
    const bucketMs = groupDays * 86_400_000;
    const nBuckets = Math.ceil(nDays / groupDays);
    const buckets  = [];
    for (let i = 0; i < nBuckets; i++) {
      const from = startTime + i * bucketMs;
      const to   = Math.min(from + bucketMs - 86_400_000, now); // last day of the bucket
      buckets.push({
        label: groupDays === 1 ? fmt(from) : `${fmt(from)}–${fmt(to)}`,
        pnl: 0, trades: 0,
      });
    }
    let total = 0;
    for (const r of records) {
      const idx = Math.floor((parseInt(r.updatedTime) - startTime) / bucketMs);
      if (idx < 0 || idx >= nBuckets) continue;
      const pnl = parseFloat(r.closedPnl || 0);
      buckets[idx].pnl    += pnl;
      buckets[idx].trades += 1;
      total += pnl;
    }

    // Períodos sem qualquer atividade ANTES do primeiro com dados são cortados: numa
    // vista de um ano seriam várias linhas vazias antes de a conta sequer existir.
    const firstActive = buckets.findIndex(b => b.trades > 0);
    const shown  = firstActive > 0 ? buckets.slice(firstActive) : buckets;
    const hidden = buckets.length - shown.length;

    // Bar chart: blocks scaled to the biggest bucket (🟩 gain / 🟥 loss / — no trades)
    const maxAbs = Math.max(...shown.map(b => Math.abs(b.pnl)), 0.01);
    const lines = shown.map(b => {
      const blocks = b.pnl === 0 ? 0 : Math.max(1, Math.round((Math.abs(b.pnl) / maxAbs) * 6));
      const bar    = b.trades === 0 && b.pnl === 0 ? "—" : (b.pnl >= 0 ? "🟩" : "🟥").repeat(blocks) || "·";
      return `${b.label} ${bar} ${b.pnl >= 0 ? "+" : ""}$${b.pnl.toFixed(2)}${b.trades > 0 ? ` (${b.trades})` : ""}`;
    });

    const period = groupDays === 1 ? "" : groupDays === 7 ? " <i>(por semana)</i>" : ` <i>(por ${groupDays} dias)</i>`;
    const emoji  = total >= 0 ? "🟢" : "🔴";
    const nTrades = buckets.reduce((s, b) => s + b.trades, 0);
    await sendTelegram(
      `${emoji} <b>PnL últimos ${nDays} dias — Bot v3</b>${period}\n` +
      `<b>Total: ${total >= 0 ? "+" : ""}$${total.toFixed(2)}</b>${nTrades ? ` · ${nTrades} registos` : ""}\n\n` +
      lines.join("\n") +
      (hidden ? `\n\n<i>(${hidden} período(s) anteriores sem atividade omitidos)</i>` : ""),
      chatId
    );
  } catch (e) {
    await sendTelegram(`❌ Erro ao obter stats: ${e.message}`, chatId);
  }
}

async function handleTelegramCommand(text, chatId) {
  const cmd = (text || "").trim().split(/\s+/)[0].toLowerCase().replace(/@\S+/, "");

  if (cmd === "/pnl3") {
    try {
      // Fetch all closed trades today (no symbol filter) and group by symbol
      const todayMidnight = new Date();
      todayMidnight.setHours(0, 0, 0, 0);
      const list = await fetchIncomeRange(todayMidnight.getTime(), Date.now(), { fresh: true });

      // Group by symbol and by income type (liquidations/fees/funding are separate
      // records on BingX — the breakdown shows WHY the total is what it is)
      const bySymbol = {};
      const byType   = {};
      let total = 0;
      for (const item of list) {
        const sym = item.symbol;
        const pnl = parseFloat(item.closedPnl || 0);
        if (sym) bySymbol[sym] = (bySymbol[sym] || 0) + pnl;
        byType[item.incomeType || "?"] = (byType[item.incomeType || "?"] || 0) + pnl;
        total += pnl;
      }

      const TYPE_LABEL = {
        REALIZED_PNL:    "💵 Trades fechadas",
        INSURANCE_CLEAR: "💥 Liquidações",
        TRADING_FEE:     "🧾 Taxas",
        FUNDING_FEE:     "⏳ Funding",
      };

      const todayStr = new Date().toISOString().slice(0, 10);
      const lines = Object.entries(bySymbol)
        .sort((a, b) => b[1] - a[1])
        .map(([sym, pnl]) => `  ${sym}: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`);
      const typeLines = Object.entries(byType)
        .sort((a, b) => a[1] - b[1])
        .map(([t, v]) => `  ${TYPE_LABEL[t] || t}: ${v >= 0 ? "+" : ""}$${v.toFixed(2)}`);

      const emoji = total >= 0 ? "🟢" : "🔴";
      const msg = [
        `${emoji} <b>PnL do dia — Bot v3</b> (${todayStr})`,
        `<b>Total: ${total >= 0 ? "+" : ""}$${total.toFixed(2)}</b>`,
        typeLines.length > 0 ? "\nDecomposição:\n" + typeLines.join("\n") : "",
        lines.length > 0 ? "\nPor símbolo:\n" + lines.join("\n") : "\nNenhuma trade fechada hoje.",
      ].filter(Boolean).join("\n");

      await sendTelegram(msg, chatId);
    } catch (e) {
      await sendTelegram(`❌ Erro ao obter PnL: ${e.message}`, chatId);
    }
    return;
  }

  // /stats7 (por dia) e /stats30 (agregado por semana)
  // /stats7 (linha por dia) · /stats30 (por semana) · /stats365 (por mês)
  if (cmd === "/stats7" || cmd === "/stats30" || cmd === "/stats365") {
    const spec = { "/stats7": [7, 1], "/stats30": [30, 7], "/stats365": [365, 30] }[cmd];
    if (cmd === "/stats365") {
      // ~12 chamadas à API: avisar que demora, senão parece que o bot não respondeu
      await sendTelegram(`⏳ A juntar 365 dias de histórico… (pode demorar alguns segundos)`, chatId);
    }
    await sendPnlStats(spec[0], chatId, spec[1]);
    return;
  }

  // /fees3 — quanto das execuções do bot enche como maker vs taker, quanto isso poupou,
  // e o total de taxas efetivamente pago (histórico da BingX, inclui SL/trailing).
  if (cmd === "/fees3") {
    try {
      const fees = await getFeeRates("BTCUSDT");
      const now  = Date.now();
      const since = fills.length ? fills[0].t : null;

      const block = (days) => {
        const from = now - days * 86_400_000;
        const win  = fills.filter(f => f.t >= from);
        const ent  = win.filter(f => f.kind === "entry");
        const ext  = win.filter(f => f.kind === "exit");
        const cnt  = (arr, how) => arr.filter(f => f.how === how).length;
        const pctOf = (n, d) => d ? ` (${Math.round(n / d * 100)}%)` : "";
        const saved = win.reduce((s, f) => s + (f.makerNotional || 0), 0) * Math.max(0, fees.taker - fees.maker);
        if (!win.length) return `<b>Últimos ${days} dias</b>: sem execuções registadas`;
        return `<b>Últimos ${days} dias</b>\n` +
          `  📥 Entradas: ${ent.length} — maker ${cnt(ent, "maker")}${pctOf(cnt(ent, "maker"), ent.length)} | taker ${cnt(ent, "taker")}\n` +
          `  📤 Saídas: ${ext.length} — maker ${cnt(ext, "maker")}${pctOf(cnt(ext, "maker"), ext.length)}${cnt(ext, "mixed") ? ` | misto ${cnt(ext, "mixed")}` : ""} | taker ${cnt(ext, "taker")}\n` +
          `  💚 Poupado por encher como maker: ~$${saved.toFixed(2)}`;
      };

      // Taxas realmente pagas, do histórico da conta (TRADING_FEE é negativo)
      let paidLine = "";
      try {
        const recs = await fetchClosedPnlRange(now - 30 * 86_400_000, now);
        const feeSum = (from) => recs
          .filter(r => /TRADING_FEE/i.test(r.incomeType || "") && parseInt(r.updatedTime) >= from)
          .reduce((s, r) => s + parseFloat(r.closedPnl || 0), 0);
        paidLine = `\n\n💸 <b>Taxas pagas (BingX)</b>: 7d ${fmtUsd(feeSum(now - 7 * 86_400_000))} | 30d ${fmtUsd(feeSum(now - 30 * 86_400_000))}\n` +
          `<i>Inclui SL e trailing, que disparam na BingX (sempre taker) e não entram nas contagens acima.</i>`;
      } catch (e) {
        paidLine = `\n\n⚠️ Não consegui ler as taxas pagas: ${e.message}`;
      }

      await sendTelegram(
        `🧾 <b>Taxas — Bot v3</b>\n` +
        `Conta: maker ${pct(fees.maker)} | taker ${pct(fees.taker)} (${fees.source})\n` +
        `Saídas maker-first: ${CONFIG.exitMakerEnabled ? `ativo (${CONFIG.exitMakerTimeoutMs / 1000}s)` : "desativado"}\n\n` +
        `${block(7)}\n\n${block(30)}` +
        paidLine +
        (since ? `\n<i>Registo de execuções desde ${new Date(since).toISOString().slice(0, 10)}.</i>` : ""),
        chatId
      );
    } catch (e) {
      await sendTelegram(`❌ Erro ao obter taxas: ${e.message}`, chatId);
    }
    return;
  }

  if (cmd === "/pos3") {
    try {
      const positions = await getAllOpenPositions(); // USDT + USDC settled

      if (positions.length === 0) {
        await sendTelegram(`📭 <b>Bot v3</b> — Sem posições abertas`, chatId);
        return;
      }

      // SL/TP/trailing são ordens condicionais separadas na BingX — sem isto viriam vazios
      await attachProtections(positions);
      const feesNow   = await getCommissionRates();
      const { taker } = feesNow;

      const lines = positions.map(p => {
        const emoji = p.unrealizedPnl >= 0 ? "🟢" : "🔴";
        const t = targets[targetKey(p.symbol, p.side)];
        // Distância até ao SL/TP: o número que diz se a protecção está perto de disparar
        const dist = lvl => p.markPrice > 0 && lvl > 0 ? ` (${(Math.abs(lvl - p.markPrice) / p.markPrice * 100).toFixed(2)}%)` : "";
        // Quanto vale cada stop se disparar: PnL face à entrada da quantidade que ele fecha,
        // menos a comissão taker da saída (um stop sai sempre a mercado). Os parciais que
        // disparam ANTES do total (entre o preço e ele) já fecharam a sua parte — o total
        // só fecha o resto.
        const isLong = p.side === "Buy";
        const atStop = (lvl, qty) => stopValue(p, lvl, qty, feesNow);
        const val    = (lvl, qty) => lvl > 0 && qty > 0 && p.avgPrice > 0 ? ` → <b>${fmtUsd(atStop(lvl, qty))}</b>` : "";
        const parts  = p.partialStops || [];
        const { before, qty: restQty } = p.stopLoss > 0 ? totalStopQty(p, p.stopLoss) : { before: [], qty: p.size };
        const worst  = p.stopLoss > 0 && parts.length ? atStop(p.stopLoss, restQty) + before.reduce((s, x) => s + atStop(x.price, x.qty), 0) : null;
        const prot = [
          `🛡 SL${parts.length ? " total" : ""}: ${p.stopLoss > 0 ? `$${formatPrice(p.stopLoss, p.symbol)}${dist(p.stopLoss)}${val(p.stopLoss, restQty)}${before.length ? ` <i>(${restQty} que sobra)</i>` : ""}` : "—"}`,
          ...parts.map(x => `🛡 SL parcial ${p.size > 0 ? `${Math.round(100 * x.qty / p.size)}% (${x.qty})` : x.qty}: $${formatPrice(x.price, p.symbol)}${dist(x.price)}${val(x.price, x.qty)}`),
          ...(worst !== null ? [`Σ se todos dispararem: <b>${fmtUsd(worst)}</b>`] : []),
          ...((p.takeProfits || []).length > 1
            ? p.takeProfits.map((x, i, a) => {
                const q = x.qty || Math.max(0, +(p.size - a.slice(0, i).reduce((s, y) => s + y.qty, 0)).toFixed(8));
                return `🎯 TP${i + 1} ${p.size > 0 ? `${Math.round(100 * q / p.size)}% ` : ""}(${q}): $${formatPrice(x.price, p.symbol)}${dist(x.price)}${val(x.price, q)}`;
              })
            : [`🎯 TP: ${p.takeProfit > 0 ? `$${formatPrice(p.takeProfit, p.symbol)}${dist(p.takeProfit)}` : "—"}`]),
          ...(p.trailingStop ? ["📉 trailing ativo"] : []),
        ].join(" | ");
        const est = estimateNetPnl(p, taker);
        return `${emoji} <b>${p.symbol}</b> ${p.side} | qty=${p.size} | entry=$${formatPrice(p.avgPrice, p.symbol)} | atual=$${formatPrice(p.markPrice, p.symbol)}\n` +
               `   PnL: ${p.unrealizedPnl >= 0 ? "+" : ""}$${p.unrealizedPnl.toFixed(2)}${t ? ` | 🚩 target ${fmtUsd(t.usd)}` : ""}\n` +
               (est ? `   ≈ líquido: ${fmtUsd(est.net)} <i>(−$${est.fees.toFixed(2)} fees${est.realised ? `, ${fmtUsd(est.realised)} já realizado` : ""})</i>\n` : "") +
               `   ${prot}`;
      });

      const totalPnl   = positions.reduce((s, p) => s + p.unrealizedPnl, 0);
      const totalEmoji = totalPnl >= 0 ? "🟢" : "🔴";
      const ests       = positions.map(p => estimateNetPnl(p, taker)).filter(Boolean);
      const totalNet   = ests.length === positions.length
        ? ests.reduce((s, e) => s + e.net, 0) : null;
      const totalLine  = `${totalEmoji} <b>Total (${positions.length} posições): ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}</b>` +
        (totalNet !== null
          ? `\n≈ <b>líquido: ${fmtUsd(totalNet)}</b> <i>(−$${ests.reduce((s, e) => s + e.fees, 0).toFixed(2)} em fees, taker ${(taker * 100).toFixed(3)}% entrada+saída)</i>\n` +
            `<i>Estimativa indicativa. O valor oficial — e o que o /target3, auto-commit e hard cap usam — é o PnL acima.</i>`
          : "");

      await sendTelegram(`📊 <b>Posições abertas — Bot v3</b>\n\n${lines.join("\n\n")}\n\n${totalLine}`, chatId);
    } catch (e) {
      await sendTelegram(`❌ Erro ao obter posições: ${e.message}`, chatId);
    }
    return;
  }

  // /commit3          → list one button per symbol with unrealized gain > COMMIT_MIN_GAIN_USD
  // /commit3 SYMBOL   → close that position (bank the gain) + arm a pullback re-entry
  if (cmd === "/commit3") {
    if (CONFIG.paperTrading) {
      await sendTelegram(`📋 <b>Bot v3</b> — /commit3 só funciona em modo LIVE (atual: paper)`, chatId);
      return;
    }
    // Sintaxe: /commit3 [SYMBOL] [long|short] — o lado desambigua em hedge mode
    const cParts = (text || "").trim().split(/\s+/);
    const argSym = (cParts[1] || "").toUpperCase();
    const cSide  = cParts.slice(2).map(p => p.toLowerCase()).find(p => ["long", "short"].includes(p)) || null;

    if (argSym) {
      await commitSymbol(argSym, chatId, "/commit3", cSide);
      return;
    }

    // No argument → build the dynamic menu of winners above the threshold
    try {
      const positions = await getAllOpenPositions();
      const winners   = positions
        .filter(p => p.unrealizedPnl > CONFIG.commitMinGainUSD)
        .sort((a, b) => b.unrealizedPnl - a.unrealizedPnl);

      if (winners.length === 0) {
        await sendTelegram(`📭 <b>Bot v3</b> — nenhum símbolo com ganho > $${CONFIG.commitMinGainUSD}`, chatId);
        return;
      }

      // Em hedge o mesmo par pode aparecer duas vezes (LONG e SHORT). Nesse caso o botão
      // leva o lado, senão os dois botões seriam idênticos e não se saberia qual foi.
      const dup = new Set(winners.filter((p, i, a) => a.findIndex(x => x.symbol === p.symbol) !== i).map(p => p.symbol));
      const sideOf = p => p.side === "Buy" ? "long" : "short";
      const listText = winners.map(p => `• <b>${p.symbol}</b> ${dup.has(p.symbol) ? `<b>${sideOf(p).toUpperCase()}</b> ` : ""}${p.side}: +$${p.unrealizedPnl.toFixed(2)} | preço $${formatPrice(p.markPrice, p.symbol)} (entrada $${formatPrice(p.avgPrice, p.symbol)})`).join("\n");
      const rows     = winners.map(p => [`/commit3 ${p.symbol}${dup.has(p.symbol) ? ` ${sideOf(p)}` : ""}`]);
      await sendTelegramKeyboard(
        `💰 <b>Encaixar ganho</b> — símbolos com PnL > $${CONFIG.commitMinGainUSD}:\n${listText}\n\nToca para encaixar 👇`,
        rows,
        chatId
      );
    } catch (e) {
      await sendTelegram(`❌ Erro ao listar ganhos: ${e.message}`, chatId);
    }
    return;
  }

  // /buy3 | /sell3 SYMBOL USDT market|limit PREÇO|stop PREÇO [sl PREÇO] [tp PREÇO]
  if (cmd === "/prot3") {
    await handleProt(text, chatId);
    return;
  }

  if (cmd === "/buy3" || cmd === "/sell3") {
    await handleManualOrder(text, chatId);
    return;
  }

  // /close3                    → list one button per open position (any PnL)
  // /close3 SYMBOL             → ask for confirmation (guards against accidental taps)
  // /close3 SYMBOL confirmar   → actually close, NO re-entry (also cancels any pending
  //                              re-entry watch/limit order for the symbol)
  if (cmd === "/close3") {
    if (CONFIG.paperTrading) {
      await sendTelegram(`📋 <b>Bot v3</b> — /close3 só funciona em modo LIVE (atual: paper)`, chatId);
      return;
    }
    // Sintaxe: /close3 [SYMBOL] [quantidade] [confirmar]
    //   /close3                    → menu com as posições abertas
    //   /close3 BTCUSDT            → pede confirmação (fecho TOTAL)
    //   /close3 BTCUSDT 10         → pede confirmação (fecho PARCIAL de 10 unidades)
    //   /close3 BTCUSDT confirmar  → executa o fecho total
    //   /close3 BTCUSDT 10 confirmar → executa o fecho parcial
    //   /close3 BTCUSDT long       → escolhe o lado (hedge mode; sem isto, se houver
    //                                LONG e SHORT no mesmo par o bot pergunta qual)
    const parts  = (text || "").trim().split(/\s+/);
    const argSym = (parts[1] || "").toUpperCase();
    const rest   = parts.slice(2).map(p => p.toLowerCase());
    const confirmed = rest.includes("confirmar");
    const sideArg   = rest.find(p => ["long", "short"].includes(p)) || null;
    const qtyArg    = rest.find(p => !["confirmar", "long", "short"].includes(p));
    const qtyNum    = qtyArg !== undefined ? parseFloat(qtyArg.replace(",", ".")) : null;

    if (argSym) {
      if (qtyArg !== undefined && !(qtyNum > 0)) {
        await sendTelegram(`⚠️ Quantidade inválida: <code>${qtyArg}</code>\nUso: <code>/close3 ${argSym} 10</code> (10 unidades) ou <code>/close3 ${argSym}</code> (fecho total)`, chatId);
        return;
      }
      // Second step: only close when explicitly confirmed
      if (confirmed) {
        await closeSymbol(argSym, chatId, qtyNum, sideArg);
        return;
      }
      // First step: show the position and ask for confirmation. The "Cancelar" button
      // sends plain text (no leading /), which the command poller simply ignores.
      try {
        // Em hedge, resolve (ou pergunta) qual das posições antes de confirmar
        const pos = await resolvePositionOrAsk(argSym, sideArg, chatId, "/close3", "fechar", qtyNum > 0 ? ` ${qtyNum}` : "");
        if (!pos) return;
        const sideTag = sideArg ? ` ${sideArg}` : "";
        const partial = qtyNum > 0 && qtyNum < pos.size;
        if (qtyNum > pos.size) {
          await sendTelegram(`⚠️ <b>${argSym}</b> — pediste ${qtyNum} mas a posição só tem ${pos.size}. Usa <code>/close3 ${argSym}${sideTag}</code> para fechar tudo.`, chatId);
          return;
        }
        const cmdConfirm = `/close3 ${argSym}${partial ? ` ${qtyNum}` : ""}${sideTag} confirmar`;
        await sendTelegramKeyboard(
          `⚠️ <b>Confirmas ${partial ? `fechar ${qtyNum} de ${argSym}` : `fechar ${argSym}`}${sideArg ? ` (${sideArg.toUpperCase()})` : ""}?</b>\n` +
          `${pos.side} qty=${pos.size} | entrada $${formatPrice(pos.avgPrice, argSym)}\n` +
          `PnL atual: ${pos.unrealizedPnl >= 0 ? "+" : ""}$${pos.unrealizedPnl.toFixed(2)}\n` +
          (partial
            ? `Fecho PARCIAL a mercado — restam ${(pos.size - qtyNum).toFixed(8).replace(/\.?0+$/, "")} (posição mantém-se aberta).`
            : `Fecha a mercado, SEM re-entrada (cancela re-entradas pendentes).`),
          [[cmdConfirm], ["❌ Cancelar"]],
          chatId
        );
      } catch (e) {
        await sendTelegram(`❌ <b>Bot v3 ${argSym}</b> — erro ao obter posição\n${e.message}`, chatId);
      }
      return;
    }

    // No argument → list ALL open positions (closing a loser is a valid use here)
    try {
      const positions = (await getAllOpenPositions()).sort((a, b) => b.unrealizedPnl - a.unrealizedPnl);
      if (positions.length === 0) {
        await sendTelegram(`📭 <b>Bot v3</b> — Sem posições abertas para fechar`, chatId);
        return;
      }
      // Em hedge o mesmo par pode ter LONG e SHORT — o botão leva o lado nesse caso,
      // senão os dois seriam idênticos.
      const dupC   = new Set(positions.filter((p, i, a) => a.findIndex(x => x.symbol === p.symbol) !== i).map(p => p.symbol));
      const sideOfC = p => p.side === "Buy" ? "long" : "short";
      const listText = positions.map(p => `${p.unrealizedPnl >= 0 ? "🟢" : "🔴"} <b>${p.symbol}</b> ${dupC.has(p.symbol) ? `<b>${sideOfC(p).toUpperCase()}</b> ` : ""}${p.side}: ${p.unrealizedPnl >= 0 ? "+" : ""}$${p.unrealizedPnl.toFixed(2)} | preço $${formatPrice(p.markPrice, p.symbol)} (entrada $${formatPrice(p.avgPrice, p.symbol)})`).join("\n");
      const rows     = positions.map(p => [`/close3 ${p.symbol}${dupC.has(p.symbol) ? ` ${sideOfC(p)}` : ""}`]);
      await sendTelegramKeyboard(
        `✂️ <b>Fechar posição</b> (sem re-entrada):\n${listText}\n\nToca para fechar 👇`,
        rows,
        chatId
      );
    } catch (e) {
      await sendTelegram(`❌ Erro ao listar posições: ${e.message}`, chatId);
    }
    return;
  }

  // /target3 — encaixe condicional: faz o mesmo que /commit3, mas só quando o PnL da
  // posição chegar a X USDT (verificado a cada POSITION_POLL_MS). Herdado pela re-entrada.
  //   /target3                      → targets ativos + botões por posição aberta
  //   /target3 SYMBOL               → pede o valor (próxima mensagem)
  //   /target3 SYMBOL 20            → define target de +20 USDT
  //   /target3 SYMBOL short 20      → com lado (hedge, quando há LONG e SHORT)
  //   /target3 SYMBOL off           → remove o target
  if (cmd === "/target3") {
    if (CONFIG.paperTrading) {
      await sendTelegram(`📋 <b>Bot v3</b> — /target3 só funciona em modo LIVE (atual: paper)`, chatId);
      return;
    }
    const parts  = (text || "").trim().split(/\s+/);
    const argSym = (parts[1] || "").toUpperCase();
    const rest   = parts.slice(2).map(p => p.toLowerCase());
    const sideArg = rest.find(p => ["long", "short"].includes(p)) || null;
    const off     = rest.includes("off");
    const valArg  = rest.find(p => !["long", "short", "off"].includes(p));
    const valNum  = valArg !== undefined ? parseFloat(valArg.replace(",", ".").replace(/[€$]/g, "")) : null;

    if (argSym) {
      if (valArg !== undefined && !(valNum > 0)) {
        await sendTelegram(`⚠️ Valor inválido: <code>${valArg}</code>\nUso: <code>/target3 ${argSym} 20</code> (encaixa quando o PnL chegar a +$20)`, chatId);
        return;
      }
      try {
        // Em hedge, resolve (ou pergunta) qual das posições; o valor/off vai nos botões
        const extra = off ? " off" : valNum > 0 ? ` ${valNum}` : "";
        const pos = await resolvePositionOrAsk(argSym, sideArg, chatId, "/target3", "definir o target", extra);
        if (!pos) return;
        const key = targetKey(argSym, pos.side);

        if (off) {
          if (!targets[key]) { await sendTelegram(`ℹ️ <b>${argSym} ${pos.side === "Buy" ? "LONG" : "SHORT"}</b> — não tinha target`, chatId); return; }
          delete targets[key]; saveTargets();
          await sendTelegram(`🎯 <b>${argSym} ${pos.side === "Buy" ? "LONG" : "SHORT"}</b> — target removido`, chatId);
          return;
        }

        if (!(valNum > 0)) {
          // Sem valor: fica à espera da próxima mensagem deste chat
          pendingInput.set(chatId, { kind: "target", symbol: argSym, side: pos.side, expires: Date.now() + PENDING_INPUT_TTL_MS });
          await sendTelegramKeyboard(
            `🎯 <b>${argSym} ${pos.side === "Buy" ? "LONG" : "SHORT"}</b> — PnL atual ${fmtUsd(pos.unrealizedPnl)}\n` +
            `Envia o valor em USDT a partir do qual encaixo (ex: <code>20</code>)`,
            [["❌ Cancelar"]], chatId
          );
          return;
        }

        await setTarget(argSym, pos, valNum, chatId);
      } catch (e) {
        await sendTelegram(`❌ <b>Bot v3 ${argSym}</b> — /target3 falhou\n${e.message}`, chatId);
      }
      return;
    }

    // Sem argumentos → targets ativos + um botão por posição aberta
    try {
      const positions = (await getAllOpenPositions()).sort((a, b) => b.unrealizedPnl - a.unrealizedPnl);
      const byKey = new Map(positions.map(p => [targetKey(p.symbol, p.side), p]));
      const active = Object.entries(targets).map(([k, t]) => {
        const p = byKey.get(k);
        return `• <b>${k.replace(":", " ")}</b> → ${fmtUsd(t.usd)}${p ? ` (PnL atual ${fmtUsd(p.unrealizedPnl)})` : " (posição fechada — será removido)"}`;
      });
      if (positions.length === 0) {
        await sendTelegram(`📭 <b>Bot v3</b> — Sem posições abertas${active.length ? `\n\n🎯 Targets:\n${active.join("\n")}` : ""}`, chatId);
        return;
      }
      const dupT   = new Set(positions.filter((p, i, a) => a.findIndex(x => x.symbol === p.symbol) !== i).map(p => p.symbol));
      const sideOfT = p => p.side === "Buy" ? "long" : "short";
      const listText = positions.map(p => {
        const t = targets[targetKey(p.symbol, p.side)];
        return `${p.unrealizedPnl >= 0 ? "🟢" : "🔴"} <b>${p.symbol}</b> ${dupT.has(p.symbol) ? `<b>${sideOfT(p).toUpperCase()}</b> ` : ""}${p.side}: ${fmtUsd(p.unrealizedPnl)}${t ? ` | 🎯 ${fmtUsd(t.usd)}` : ""}`;
      }).join("\n");
      const rows = positions.map(p => [`/target3 ${p.symbol}${dupT.has(p.symbol) ? ` ${sideOfT(p)}` : ""}`]);
      await sendTelegramKeyboard(
        `🎯 <b>Target de encaixe</b> — fecha + re-entrada (como /commit3) quando o PnL chegar ao valor.\n` +
        (active.length ? `Ativos:\n${active.join("\n")}\n\n` : "") +
        `Posições:\n${listText}\n\nToca para definir 👇 (ou <code>/target3 SYMBOL 20</code> / <code>/target3 SYMBOL off</code>)`,
        rows, chatId
      );
    } catch (e) {
      await sendTelegram(`❌ Erro ao listar posições: ${e.message}`, chatId);
    }
    return;
  }

  // /wait3 [SYMBOL] — ordens pendentes (por encher/disparar), opcionalmente de um par
  if (cmd === "/wait3") {
    try {
      const filterSym = ((text || "").trim().split(/\s+/)[1] || "").toUpperCase();
      let orders = await getPendingOrders();
      if (filterSym) orders = orders.filter(o => o.symbol === filterSym);

      if (orders.length === 0) {
        await sendTelegram(`📭 <b>Bot v3</b> — Sem ordens pendentes${filterSym ? ` em ${filterSym}` : ""}`, chatId);
        return;
      }
      orders.sort((a, b) => b.createdTime - a.createdTime);
      const prices = await fetchPricesFor(orders);
      const nProt  = orders.filter(isProtectiveOrder).length;
      const nEntry = orders.filter(o => !o.reduceOnly).length;
      const nExit  = orders.length - nEntry - nProt;
      await sendTelegram(
        `⏳ <b>Ordens pendentes — Bot v3</b> (${orders.length})\n` +
        `📥 abertura: ${nEntry}${nExit ? ` | 📤 fecho: ${nExit}` : ""}${nProt ? ` | 🛡 proteção: ${nProt}` : ""}\n\n` +
        orders.map(o => describePendingOrder(o, prices)).join("\n\n") +
        (nProt ? `\n\n🛡 <i>As ordens de proteção são os stops das posições abertas — o /closewait3 não lhes toca.</i>` : "") +
        `\n\n<i>Cancelar: /closewait3${filterSym ? ` ${filterSym}` : ""}</i>`,
        chatId
      );
    } catch (e) {
      await sendTelegram(`❌ Erro ao listar ordens pendentes: ${e.message}`, chatId);
    }
    return;
  }

  // /closewait3 [SYMBOL] [confirmar] — cancela as ordens pendentes (todas ou de um par)
  if (cmd === "/closewait3") {
    if (CONFIG.paperTrading) {
      await sendTelegram(`📋 <b>Bot v3</b> — /closewait3 só funciona em modo LIVE (atual: paper)`, chatId);
      return;
    }
    try {
      // Sintaxe: /closewait3 [SYMBOL] [all] [confirmar]
      //   "all" inclui as ordens de proteção (stops de posições abertas), que por
      //   omissão são preservadas — cancelá-las deixaria a posição sem stop.
      const parts     = (text || "").trim().split(/\s+/).slice(1).map(p => p.trim()).filter(Boolean);
      const lower     = parts.map(p => p.toLowerCase());
      const confirmed = lower.includes("confirmar");
      const inclProt  = lower.includes("all");
      const filterSym = (parts.find(p => !["confirmar", "all"].includes(p.toLowerCase())) || "").toUpperCase();

      let orders = await getPendingOrders();
      if (filterSym) orders = orders.filter(o => o.symbol === filterSym);

      const protective = orders.filter(isProtectiveOrder);
      if (!inclProt) orders = orders.filter(o => !isProtectiveOrder(o));

      if (orders.length === 0) {
        await sendTelegram(
          `📭 <b>Bot v3</b> — Sem ordens pendentes para cancelar${filterSym ? ` em ${filterSym}` : ""}` +
          (protective.length && !inclProt ? `\n\n🛡 ${protective.length} ordem(ns) de proteção preservada(s). Para as cancelar também: <code>/closewait3${filterSym ? ` ${filterSym}` : ""} all</code>` : ""),
          chatId
        );
        return;
      }

      // Primeiro passo: mostrar o que vai ser cancelado e pedir confirmação
      if (!confirmed) {
        const suffix = `${filterSym ? ` ${filterSym}` : ""}${inclProt ? " all" : ""}`;
        const prices = await fetchPricesFor(orders);
        await sendTelegramKeyboard(
          `⚠️ <b>Cancelar ${orders.length} ordem(ns) pendente(s)${filterSym ? ` de ${filterSym}` : ""}?</b>\n\n` +
          orders.map(o => describePendingOrder(o, prices)).join("\n\n") +
          `\n\n<i>As posições ABERTAS não são afetadas — só ordens por executar.</i>` +
          (protective.length && !inclProt
            ? `\n🛡 <b>${protective.length} ordem(ns) de proteção NÃO serão canceladas</b> (stops de posições abertas). Para as incluir: <code>/closewait3${filterSym ? ` ${filterSym}` : ""} all</code>`
            : "") +
          (inclProt && protective.length ? `\n\n🚨 <b>ATENÇÃO: inclui ${protective.length} stop(s) de proteção — as posições ficam SEM stop.</b>` : ""),
          [[`/closewait3${suffix} confirmar`], ["❌ Cancelar"]],
          chatId
        );
        return;
      }

      // Segundo passo: cancelar uma a uma (só as que foram listadas, em vez de um
      // cancel-all cego que poderia apanhar ordens criadas entretanto)
      let ok = 0;
      const failed = [];
      for (const o of orders) {
        // cancelOrder devolve null quando falha (não lança) — retCode era da Bybit
        const r = await cancelOrder(o.symbol, o.orderId);
        if (!r) { failed.push(`${o.symbol}: cancelamento recusado (ver logs)`); continue; }
        ok++;
        // Se era uma re-entrada vigiada pelo bot, limpar o estado para o poller não
        // ficar a consultar uma ordem que já não existe (só quando o cancel resultou)
        for (const [sym, st] of Object.entries(symbolState)) {
          for (const [slot, r] of reentryList(st)) {
            if (r.orderId === o.orderId) { delete st.reentries[slot]; console.log(`  ✖ ${sym} ${slot}: watch de re-entrada removida (/closewait3)`); }
          }
        }
      }
      saveSymbolState();

      console.log(`  ✖ /closewait3: ${ok}/${orders.length} ordens canceladas${filterSym ? ` (${filterSym})` : ""}`);
      await sendTelegram(
        `✖️ <b>Bot v3</b> — Ordens pendentes canceladas\n` +
        `${ok} de ${orders.length}${filterSym ? ` em ${filterSym}` : ""}` +
        (protective.length && !inclProt ? `\n🛡 ${protective.length} ordem(ns) de proteção preservada(s)` : "") +
        (failed.length ? `\n\n⚠️ Falhas:\n${failed.join("\n")}` : ""),
        chatId
      );
    } catch (e) {
      await sendTelegram(`❌ Erro ao cancelar ordens pendentes: ${e.message}`, chatId);
    }
    return;
  }
}

// Close a symbol's position with NO re-entry — /close3.
// qty = null (default) closes the whole position: also cancels any pending re-entry
// (software watch or resting BingX limit order) and clears positionOpenTime so the
// breakout auto-detector doesn't re-arm a watch for this closure.
// qty > 0 closes only that many contracts: the position stays open, so the state,
// SL/trailing and any pending re-entry are deliberately left untouched.
function closeSymbol(argSym, ...rest) {
  return withSymbolLock(argSym, () => _closeSymbol(argSym, ...rest));
}
async function _closeSymbol(argSym, chatId, qty = null, side = null) {
  try {
    if (nonCryptoBlocked(argSym)) {
      await sendTelegram(`🚫 <b>Bot v3 ${prettySymbol(argSym)}</b> — ${NON_CRYPTO_MSG}`, chatId);
      return;
    }
    const tradable = await checkSymbolTradable(argSym, "close");
    if (!tradable.ok) {
      await sendTelegram(`🚫 <b>Bot v3 ${argSym}</b> — ${tradable.reason}.\nSe tens posição aberta, terás de a gerir na app da BingX.`, chatId);
      return;
    }
    const pos = await resolvePositionOrAsk(argSym, side, chatId, "/close3", "fechar", qty > 0 ? ` ${qty}` : "");
    if (!pos) return;   // sem posição, lado inválido, ou pergunta enviada
    const pnl       = pos.unrealizedPnl;
    const exitPrice = (await fetchCurrentPrice(argSym)) || pos.avgPrice;
    const partial   = qty > 0 && qty < pos.size;

    // ── Fecho PARCIAL ────────────────────────────────────────────────────────
    if (partial) {
      const result = await closePartialPosition(argSym, pos, qty);
      const pnlShare = pnl * (parseFloat(result.closedQty) / pos.size); // PnL proporcional
      console.log(`  ✂️ /close3 ${argSym}: fecho parcial ${result.closedQty}/${pos.size} @ $${exitPrice} (PnL ~$${pnlShare.toFixed(2)}) — ${result.orderId}`);
      logTrade(argSym, pos.side === "Buy" ? "sell" : "buy", exitPrice, "", result.orderId, "LIVE", `/close3 parcial — ${result.closedQty} de ${pos.size} (PnL ~$${pnlShare.toFixed(2)})`);
      await sendTelegram(
        `${pnlShare >= 0 ? "🟢" : "🔴"} <b>Bot v3 ${argSym}</b> — Fecho parcial (/close3)\n` +
        `Fechado: ${result.closedQty} de ${pos.size} ${pos.side} @ $${formatPrice(exitPrice, argSym)}\n` +
        `PnL da parte fechada: ~${pnlShare >= 0 ? "+" : ""}$${pnlShare.toFixed(2)}\n` +
        `📌 Resta ${result.remainingQty} aberto (SL/trailing mantidos)`,
        chatId
      );
      return;
    }

    // ── Fecho TOTAL ──────────────────────────────────────────────────────────
    const result = await closePosition(argSym, pos);
    console.log(`  ✂️ /close3 ${argSym}: ${pos.side} fechado @ $${exitPrice} (PnL ~$${pnl.toFixed(2)}) — ${result.orderId}`);

    const s = _getSymState(argSym);
    s.positionOpenTime = null; // prevents the breakout auto-detector from arming a watch
    // Só a re-entrada DESTE lado — em hedge, fechar o LONG não deve matar a do SHORT
    let cancelledReentry = false;
    const rClose = getReentries(s)[reentrySlot(pos.side === "Buy" ? "buy" : "sell")];
    if (rClose) {
      if (rClose.type === "limit" && rClose.orderId) {
        cancelledReentry = !!(await cancelOrder(argSym, rClose.orderId));
      } else {
        cancelledReentry = true;
      }
      delReentry(s, pos.side === "Buy" ? "buy" : "sell");
    }
    saveSymbolState();

    logTrade(argSym, pos.side === "Buy" ? "sell" : "buy", exitPrice, "", result.orderId, "LIVE", `/close3 — fechado sem re-entrada (PnL ~$${pnl.toFixed(2)})`);
    await sendTelegram(
      `${pnl >= 0 ? "🟢" : "🔴"} <b>Bot v3 ${argSym}</b> — Posição fechada (/close3)\n` +
      `${pos.side} fechada @ $${formatPrice(exitPrice, argSym)} | PnL ~${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}\n` +
      `Sem re-entrada${cancelledReentry ? " | re-entrada pendente cancelada" : ""}`,
      chatId
    );
  } catch (e) {
    await sendTelegram(`❌ <b>Bot v3 ${argSym}</b> — /close3 falhou\n${e.message}`, chatId);
  }
}

// Resolve QUAL posição um comando deve tratar. Em hedge o mesmo par pode ter LONG e
// SHORT; em vez de adivinhar (o utilizador pode querer a outra), o bot pergunta e
// oferece um botão por lado. Devolve a posição, ou null se já respondeu ao utilizador.
//   cmd  — "/commit3" | "/close3" (para construir os botões)
//   verb — texto para a mensagem ("encaixar", "fechar")
async function resolvePositionOrAsk(symbol, side, chatId, cmd, verb, extraArgs = "") {
  const open = await getOpenPositionsFor(symbol);
  if (open.length === 0) {
    await sendTelegram(`⚠️ <b>Bot v3 ${symbol}</b> — sem posição aberta para ${verb}`, chatId);
    return null;
  }
  const want = normalizeSide(side);
  if (want) {
    const p = open.find(x => x.side === want);
    if (!p) {
      await sendTelegram(`⚠️ <b>Bot v3 ${symbol}</b> — não há posição ${want === "Buy" ? "LONG" : "SHORT"} aberta.\nAbertas: ${open.map(x => x.side === "Buy" ? "LONG" : "SHORT").join(", ")}`, chatId);
      return null;
    }
    return p;
  }
  if (open.length === 1) return open[0];

  // Ambíguo: duas posições no mesmo par e nenhum lado indicado
  const lines = open.map(p =>
    `${p.unrealizedPnl >= 0 ? "🟢" : "🔴"} <b>${p.side === "Buy" ? "LONG" : "SHORT"}</b> qty=${p.size} | entrada $${formatPrice(p.avgPrice, p.symbol)} | PnL ${p.unrealizedPnl >= 0 ? "+" : ""}$${p.unrealizedPnl.toFixed(2)}`).join("\n");
  await sendTelegramKeyboard(
    `⚠️ <b>${symbol}</b> tem ${open.length} posições abertas (hedge mode).\n${lines}\n\nQual queres ${verb}?`,
    open.map(p => [`${cmd} ${symbol}${extraArgs} ${p.side === "Buy" ? "long" : "short"}`]).concat([["❌ Cancelar"]]),
    chatId
  );
  return null;
}

// ─── /buy3 e /sell3 — abrir uma posição pelo Telegram ────────────────────────
// O tamanho é o NOTIONAL em USDT. A alavancagem não é tocada: usa-se a que está definida
// na BingX para o par e o lado, e a margem consumida é notional ÷ alavancagem.
// Nada é enviado sem confirmação. O código de confirmação vale 60s e UMA vez: um segundo
// toque no botão (ou uma mensagem repetida) não pode abrir a posição duas vezes.
const MANUAL_CONFIRM_TTL_MS = 60_000;
const MANUAL_MAKER_MS       = 8_000;  // tempo da limite maker antes de ir a mercado
const MANUAL_MAX_MOVE       = 0.01;   // preço mexeu >1% desde o resumo → pede de novo
const manualOrders = new Map();       // código → { spec, plan, chatId, expires }

const escHtml = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function manualUsage(cmd) {
  const up = cmd === "/buy3";
  return `<b>${up ? "🟢 Comprar (LONG)" : "🔴 Vender (SHORT)"}</b>\n` +
    `<code>${cmd} BTCUSDT 1000 market</code> — tenta limite (maker), depois mercado\n` +
    `<code>${cmd} BTCUSDT 1000 limit PREÇO</code> — limite à espera ${up ? "abaixo" : "acima"} do mercado\n` +
    `<code>${cmd} BTCUSDT 1000 stop PREÇO</code> — entra a mercado se o preço ${up ? "subir" : "descer"} até lá\n` +
    `Opcional no fim: <code>sl PREÇO</code> e <code>tp PREÇO</code> (fecha tudo)\n` +
    `Ou vários TPs: <code>tp1 P tp2 P tp3 P tp4 P</code> — fecham 30%, 40%, 15% e 15% (sem tp4, o tp3 fecha 30%)\n` +
    `<i>1000 = valor da posição em USDT. A margem depende da alavancagem definida na BingX.</i>`;
}

function manualNum(s, what) {
  if (!/^\d+([.,]\d+)?$/.test(s || "")) throw new Error(`${what} inválido: "${s ?? ""}" (escreve 1500 ou 0.25, sem separador de milhares)`);
  const v = parseFloat(s.replace(",", "."));
  if (!(v > 0)) throw new Error(`${what} tem de ser maior que zero`);
  return v;
}

// "/buy3 BTCUSDT 1000 limit 58000 sl 57000" → { action, symbol, usd, type, price, sl, tp }.
// Lança um erro legível em tudo o que não perceber: numa ordem, adivinhar é pior que recusar.
function parseManualOrder(text) {
  const parts  = String(text || "").trim().split(/\s+/);
  const action = /^\/buy3/i.test(parts[0]) ? "buy" : "sell";
  const num = manualNum;
  const symbol = (parts[1] || "").toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(symbol)) throw new Error(`par inválido: "${parts[1] ?? ""}"`);
  const out = { action, symbol, usd: num(parts[2], "tamanho"), type: null, price: null, sl: null, tp: null, tps: [] };
  const TYPES = { market: "market", mercado: "market", limit: "limit", limite: "limit", stop: "stop" };
  for (let i = 3; i < parts.length; i++) {
    const w = parts[i].toLowerCase();
    if (TYPES[w]) {
      if (out.type) throw new Error("indica só um tipo: market, limit ou stop");
      out.type = TYPES[w];
      if (out.type !== "market") out.price = num(parts[++i], `preço do ${out.type}`);
    } else if (w === "sl" || w === "tp") {
      if (out[w]) throw new Error(`${w} repetido`);
      out[w] = num(parts[++i], w.toUpperCase());
    } else if (/^tp[1-4]$/.test(w)) {
      const k = +w[2] - 1;
      if (out.tps[k]) throw new Error(`${w} repetido`);
      out.tps[k] = num(parts[++i], w.toUpperCase());
    } else throw new Error(`não percebi "${parts[i]}"`);
  }
  if (out.tps.length && out.tp) throw new Error("usa tp (fecha tudo) ou tp1/tp2/tp3/tp4, não os dois");
  for (let k = 0; k < out.tps.length; k++) if (!out.tps[k]) throw new Error(`falta o tp${k + 1}`);
  return out;
}

// O par escrito pelo utilizador → o símbolo que o bot usa, se existir e estiver aberto à API.
async function resolveManualSymbol(raw) {
  await getContracts();   // sem a lista em cache, os nomes de exibição não resolvem
  let sym = canonicalSymbol(raw);
  let ok  = await checkSymbolTradable(sym, "open");
  if (!ok.ok && !/USD[TC]$/.test(sym)) {            // "BTC" → BTCUSDT
    const alt = canonicalSymbol(`${raw}USDT`);
    const r   = await checkSymbolTradable(alt, "open");
    if (r.ok) { sym = alt; ok = r; }
  }
  if (!ok.ok) throw new Error(ok.reason);
  if (nonCryptoBlocked(sym)) throw new Error(NON_CRYPTO_MSG);
  return sym;
}

// Lê o mercado e a conta e devolve tudo o que o resumo e a execução precisam. Só leituras.
async function buildManualPlan(spec) {
  const contracts = await getContracts();
  const sym = await resolveManualSymbol(spec.symbol);
  const bx = toBingxSymbol(sym);
  // Sem os dados do contrato a precisão seria inventada — numa ordem nova não se arrisca.
  if (!contracts.some(c => c.symbol === bx)) throw new Error("dados do contrato indisponíveis — tenta de novo");

  const isBuy = spec.action === "buy", side = isBuy ? "Buy" : "Sell";
  const { minQty, qtyStep, tickSize, minNotional } = await getInstrumentInfo(sym);
  const { bid, ask } = await fetchBidAsk(sym);
  const market = isBuy ? ask : bid;
  const px = v => `$${formatPrice(v, sym)}`;

  let price = null;
  if (spec.type !== "market") {
    price = parseFloat(roundToTick(spec.price, tickSize));
    if (Math.abs(price - market) / market > 0.5) throw new Error(`preço ${px(price)} está a mais de 50% do mercado (${px(market)}) — engano?`);
    if (spec.type === "limit" && (isBuy ? price >= ask : price <= bid))
      throw new Error(`uma limite de ${isBuy ? "compra" : "venda"} a ${px(price)} executava já (mercado ${px(market)}). Usa <code>market</code>, ou <code>stop</code> para entrar ${isBuy ? "acima" : "abaixo"} do mercado.`);
    if (spec.type === "stop" && (isBuy ? price <= ask : price >= bid))
      throw new Error(`um ${isBuy ? "buy" : "sell"} stop tem de ficar ${isBuy ? "acima" : "abaixo"} do mercado (${px(market)}). Para ${px(price)} usa <code>limit</code>.`);
  }
  const ref = price ?? market;
  const lvl = v => v ? parseFloat(roundToTick(v, tickSize)) : null;
  const sl = lvl(spec.sl), tp = lvl(spec.tp);
  if (sl && (isBuy ? sl >= ref : sl <= ref)) throw new Error(`o SL ${px(sl)} tem de ficar ${isBuy ? "abaixo" : "acima"} da entrada (${px(ref)})`);
  if (tp && (isBuy ? tp <= ref : tp >= ref)) throw new Error(`o TP ${px(tp)} tem de ficar ${isBuy ? "acima" : "abaixo"} da entrada (${px(ref)})`);

  const tps = (spec.tps || []).map(lvl);
  tps.forEach((t, i) => {
    const prev = i ? tps[i - 1] : ref;
    if (isBuy ? t <= prev : t >= prev) throw new Error(`o TP${i + 1} ${px(t)} tem de ficar ${isBuy ? "acima" : "abaixo"} ${i ? `do TP${i}` : "da entrada"} (${px(prev)})`);
  });

  // Arredonda para BAIXO e recusa abaixo do mínimo: subir para o mínimo do par abria uma
  // posição maior do que a pedida.
  const decimals = Math.max(0, Math.round(-Math.log10(qtyStep)));
  const qty    = Math.floor(spec.usd / ref / qtyStep + 1e-9) * qtyStep;
  const minUsd = Math.max(minQty * ref, minNotional || 0);
  if (qty < minQty * (1 - 1e-9) || qty * ref < (minNotional || 0)) throw new Error(`tamanho abaixo do mínimo da BingX para ${sym} (~$${(minUsd + qtyStep * ref).toFixed(2)})`);

  const tpQty = splitTpQty(qty, tps.length, qtyStep);
  tpQty.forEach((q, i) => {
    if (q < minQty * (1 - 1e-9) || q * ref < (minNotional || 0)) throw new Error(`posição pequena demais para dividir: o TP${i + 1} fecharia só ${q.toFixed(decimals)} (mínimo da BingX ~$${minUsd.toFixed(2)}). Aumenta o tamanho ou usa um só tp.`);
  });

  const levData  = await bxRequest("GET", "/openApi/swap/v2/trade/leverage", { symbol: bx });
  const leverage = parseFloat((isBuy ? levData?.longLeverage : levData?.shortLeverage) || "0");
  if (!(leverage > 0)) throw new Error("não consegui ler a alavancagem definida na BingX");
  let available = null;
  try {
    const b = await bxRequest("GET", "/openApi/swap/v2/user/balance", {});
    const v = parseFloat((b?.balance || b)?.availableMargin);
    if (Number.isFinite(v)) available = v;
  } catch {}

  const open     = await getOpenPositionsFor(sym);
  const same     = open.find(p => p.side === side) || null;
  const opposite = open.find(p => p.side !== side) || null;
  if (opposite && POSITION_MODE !== "hedge")
    throw new Error(`a conta está em modo one-way e há uma posição ${opposite.side === "Buy" ? "LONG" : "SHORT"} aberta: esta ordem reduzia-a em vez de abrir outra. Fecha-a primeiro com /close3.`);
  // Um segundo SL/TP anexado a uma posição que já existe pode entrar em conflito com o dela.
  if (same && (sl || tp || tps.length)) throw new Error(`já tens ${isBuy ? "LONG" : "SHORT"} neste par. Para reforçar, envia sem sl/tp e ajusta a proteção na app.`);
  const pending = (await getPendingOrders()).filter(o => o.symbol === sym && !o.reduceOnly);

  return { sym, bx, isBuy, side, type: spec.type, price, ref, sl, tp, tps, tpQty, qtyStr: qty.toFixed(decimals), qty, decimals,
           minQty, minNotional: minNotional || 0, qtyStep, tickSize, notional: qty * ref, leverage, margin: qty * ref / leverage,
           available, same, opposite, pending };
}

const manualTypeText = p => p.type === "market" ? `mercado (limite maker ${MANUAL_MAKER_MS / 1000}s primeiro)`
  : p.type === "limit" ? `limite a $${formatPrice(p.price, p.sym)}`
  : `${p.isBuy ? "buy" : "sell"} stop a $${formatPrice(p.price, p.sym)}`;

async function manualPreview(p) {
  const px   = v => `$${formatPrice(v, p.sym)}`;
  const fees = await getCommissionRates();
  const val  = lvl => fmtUsd(stopValue({ side: p.side, avgPrice: p.ref }, lvl, p.qty, fees));
  const pos  = x => `${x.side === "Buy" ? "LONG" : "SHORT"} ${x.size} @ ${px(x.avgPrice)} | PnL ${fmtUsd(x.unrealizedPnl)}`;
  const need = p.margin + p.notional * 0.0005;
  const total = p.same ? p.same.size + p.qty : 0;
  const gain  = p.tps.map((t, i) => stopValue({ side: p.side, avgPrice: p.ref }, t, p.tpQty[i], fees));
  const left  = p.qty - p.tpQty.reduce((a, b) => a + b, 0);
  const tpTxt = p.tps.length ? p.tps.map((t, i) => `🎯 TP${i + 1} ${px(t)} → fecha ${Math.round(100 * p.tpQty[i] / p.qty)}% (${p.tpQty[i].toFixed(p.decimals)}): ${fmtUsd(gain[i])}\n`).join("") +
    (p.tps.length > 1 ? `Σ se todos dispararem: <b>${fmtUsd(gain.reduce((a, b) => a + b, 0))}</b>\n` : "") +
    (left > p.qtyStep / 2 ? `⚠️ ${Math.round(100 * left / p.qty)}% (${left.toFixed(p.decimals)}) fica sem TP\n` : "") : "";
  // O auto-commit fecha a posição TODA: se o limiar chega antes de um TP, esse TP nunca dispara.
  const ac    = autoCommitEnabled() && !p.same ? autoCommitThreshold({ size: p.qty, avgPrice: p.ref, leverage: p.leverage }) : null;
  const acPx  = ac ? p.ref + (p.isBuy ? 1 : -1) * ac.threshold / p.qty : null;
  const lost  = acPx === null ? [] : (p.tps.length ? p.tps : p.tp ? [p.tp] : []).filter(t => p.isBuy ? t > acPx : t < acPx);
  const acTxt = lost.length ? `🚨 <b>O auto-commit fecha tudo em ~${px(acPx)}</b> (${ac.label}), antes de ${lost.length} TP${lost.length > 1 ? "s" : ""}\n` : "";
  return `${p.isBuy ? "🟢" : "🔴"} <b>${p.isBuy ? "COMPRAR (LONG)" : "VENDER (SHORT)"} ${prettySymbol(p.sym)}?</b>\n` +
    `Entrada: <b>${manualTypeText(p)}</b>${p.type === "market" ? ` | preço ~${px(p.ref)}` : ""}\n` +
    `Posição: <b>$${p.notional.toFixed(2)}</b> (qty ${p.qtyStr})\n` +
    `Margem: $${p.margin.toFixed(2)} com ${p.leverage}x${p.available !== null ? ` | disponível $${p.available.toFixed(2)}` : ""}\n` +
    (p.available !== null && need > p.available ? `🚨 <b>A margem disponível não chega</b> — a BingX deve recusar a ordem.\n` : "") +
    (p.sl ? `🛡 SL ${px(p.sl)} → ${val(p.sl)}\n` : p.same?.stopLoss > 0 ? `🛡 SL atual da posição: ${px(p.same.stopLoss)}\n` : `⚠️ <b>SEM SL</b>${CONFIG.guardEnabled ? ` — a guarda ${CONFIG.guardAutoStop ? "coloca um" : "avisa"} após ${CONFIG.guardNakedMinutes} min sem SL` : ""}\n`) +
    (p.tp ? `🎯 TP ${px(p.tp)} → ${val(p.tp)}\n` : "") +
    tpTxt + acTxt +
    (p.same ? `\n➕ <b>REFORÇO</b> — já tens ${pos(p.same)}\nFica com ${total.toFixed(p.decimals)} e preço médio ~${px((p.same.size * p.same.avgPrice + p.qty * p.ref) / total)}\n` : "") +
    (p.opposite ? `\n↔️ Já tens ${pos(p.opposite)}. <b>Não é fechada</b>: ficas com as duas (hedge).\n` : "") +
    (p.pending.length ? `\n⏳ Há ${p.pending.length} ordem(ns) de abertura pendente(s) neste par — vê /wait3\n` : "");
}

// A exchange RECUSOU (resposta com código de erro) ou não sabemos o que aconteceu? Com um
// timeout a ordem pode ter entrado: nesse caso não se envia outra por cima.
const bxRejected = e => /^BingX \/|^limite de frequência/.test(e.message || "");

async function sendManualOrder(p, extra, quantity, what) {
  try {
    const d  = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
      symbol: p.bx, side: p.isBuy ? "BUY" : "SELL", positionSide: psideOpen(p.side), quantity, ...extra,
      ...(p.sl ? { stopLoss:   JSON.stringify({ type: "STOP_MARKET",        stopPrice: p.sl, workingType: "CONTRACT_PRICE" }) } : {}),
      ...(p.tp ? { takeProfit: JSON.stringify({ type: "TAKE_PROFIT_MARKET", stopPrice: p.tp, workingType: "CONTRACT_PRICE" }) } : {}),
    });
    const id = d?.order?.orderId ?? d?.orderId;
    if (!id) throw new Error("resposta sem número de ordem");
    return id;
  } catch (e) {
    if (bxRejected(e)) { e.rejected = true; throw e; }
    throw new Error(`não sei se a ${what} entrou (${e.message}). Nada mais foi enviado — verifica em /pos3 e /wait3 antes de repetir.`);
  }
}

// Devolve { orderId, filledAs, executed, note }. Só envia a mercado o que falta, e só depois
// de confirmar que a limite já não está viva.
async function executeManualMarket(p) {
  let limitId = null, limitPx = null, executed = 0;
  let book = null;
  try { book = await fetchBidAsk(p.sym); } catch {}
  if (book) {
    limitPx = roundToTick(p.isBuy ? book.bid : book.ask, p.tickSize);
    try {
      limitId = await sendManualOrder(p, { type: "LIMIT", price: limitPx, timeInForce: "PostOnly" }, p.qtyStr, "ordem limite");
    } catch (e) {
      if (!e.rejected) throw e;
      console.log(`  ⚠️  Entrada manual: limite recusada (${e.message}) — a mercado`);
    }
  }
  if (limitId) {
    await new Promise(r => setTimeout(r, MANUAL_MAKER_MS));
    let info = await getOrderInfo(p.sym, limitId);
    if (info.status !== "Filled") info = await cancelConfirmed(p.sym, limitId);
    if (info.status === "Filled") {
      recordFill("entry", p.sym, "maker", p.qty * parseFloat(limitPx));
      return { orderId: limitId, filledAs: "maker", executed: p.qty, note: "" };
    }
    if (info.status !== "Cancelled" && info.status !== "Deactivated")
      throw new Error(`não consegui confirmar o cancelamento da limite @ $${limitPx} (${info.status ?? "sem resposta"}). Não enviei a mercado para não duplicar — verifica em /pos3 e /wait3.`);
    executed = info.executedQty || 0;
  }

  const rest = Math.floor((p.qty - executed) / p.qtyStep + 1e-9) * p.qtyStep;
  const partial = note => {
    recordFill("entry", p.sym, "maker", executed * parseFloat(limitPx));
    return { orderId: limitId, filledAs: "maker", executed, note };
  };
  if (executed > 0) {
    if (rest < p.minQty * (1 - 1e-9) || rest * p.ref < p.minNotional) return partial("O resto é menor do que o mínimo da BingX.");
    // Dois pedidos com SL/TP anexado na mesma posição podem entrar em conflito.
    if (p.sl || p.tp) return partial("O resto não foi enviado a mercado, para não pôr em conflito o SL/TP já anexado.");
  }
  let id;
  try { id = await sendManualOrder(p, { type: "MARKET" }, rest.toFixed(p.decimals), "ordem a mercado"); }
  catch (e) {
    if (executed > 0) return partial(`O resto a mercado falhou: ${escHtml(e.message)}`);
    throw e;
  }
  recordFill("entry", p.sym, executed > 0 ? "mixed" : "taker", p.notional, executed > 0 ? executed * parseFloat(limitPx) : null);
  return { orderId: id, filledAs: executed > 0 ? "mixed" : "taker", executed: p.qty, note: "" };
}

async function confirmManualOrder(code, action, chatId) {
  const m = manualOrders.get(code);
  if (!m || m.chatId !== chatId || m.spec.action !== action || Date.now() > m.expires) {
    if (m && Date.now() > m.expires) manualOrders.delete(code);
    await sendTelegram(`⌛ Essa confirmação expirou ou já foi usada — <b>nada foi enviado agora</b>. Repete o comando.`, chatId);
    return;
  }
  manualOrders.delete(code);   // antes de qualquer await: um toque duplo não passa daqui

  await withSymbolLock(m.plan.sym, async () => {
    const name = prettySymbol(m.plan.sym), cmd = `/${action}3`;
    try {
      // Tudo relido: o que conta é o mercado e a conta de agora, não os do resumo.
      const p    = await buildManualPlan(m.spec);
      const sig  = x => `${x.same?.size ?? 0}|${x.opposite?.size ?? 0}|${x.leverage}`;
      const move = Math.abs(p.ref - m.plan.ref) / m.plan.ref;
      if (move > MANUAL_MAX_MOVE) throw new Error(`o preço mexeu ${(move * 100).toFixed(2)}% desde o resumo — repete o comando`);
      if (sig(p) !== sig(m.plan)) throw new Error(`a posição ou a alavancagem mudou desde o resumo — repete o comando`);
      const head = `${p.isBuy ? "🟢" : "🔴"} <b>Bot v3 ${name}</b> — ${p.isBuy ? "LONG" : "SHORT"}`;

      if (p.type !== "market") {
        const price = roundToTick(p.price, p.tickSize);
        const id = await sendManualOrder(p, p.type === "limit"
          ? { type: "LIMIT", price, timeInForce: "GTC" }
          : { type: "TRIGGER_MARKET", stopPrice: price, workingType: "CONTRACT_PRICE" }, p.qtyStr, "ordem");
        console.log(`  📌 ${cmd} ${p.sym}: ${p.type} @ $${price} qty=${p.qtyStr} — ${id}`);
        if (p.tps.length) { manualTps.push({ orderId: String(id), sym: p.sym, side: p.side, tps: p.tps, chatId }); saveManualTps(); }
        logTrade(p.sym, action, price, p.notional.toFixed(2), id, "LIVE", `${cmd} ${p.type} pendente`);
        await sendTelegram(`${head} — ordem colocada\n📌 ${manualTypeText(p)} | $${p.notional.toFixed(2)} (qty ${p.qtyStr})\n` +
          `${p.sl ? `🛡 SL $${formatPrice(p.sl, p.sym)}` : "⚠️ Sem SL"}${p.tp ? ` | 🎯 TP $${formatPrice(p.tp, p.sym)}` : ""}${p.tps.length ? `\n🎯 ${p.tps.map((t, i) => `TP${i + 1} $${formatPrice(t, p.sym)}`).join(" | ")} — <i>coloco-os quando a ordem encher</i>` : ""}\nVer: /wait3 | Cancelar: <code>/closewait3 ${p.sym}</code>`, chatId);
        return;
      }

      const r = await executeManualMarket(p);
      console.log(`  ✅ ${cmd} ${p.sym}: qty=${r.executed} (${r.filledAs}) — ${r.orderId}`);
      logTrade(p.sym, action, p.ref, (r.executed * p.ref).toFixed(2), r.orderId, "LIVE", `${cmd} market (${r.filledAs})`);
      const tpTxt = p.tps.length ? await placeManualTps(p.sym, p.side, p.tps, r.executed) : "";
      let now = null;
      try { now = (await getOpenPositionsFor(p.sym)).find(x => x.side === p.side) || null; } catch {}
      await sendTelegram(`${head} ${p.same ? "reforçado" : "aberto"}\n` +
        `Executado: ${+r.executed.toFixed(p.decimals)}${r.executed < p.qty * 0.999999 ? ` de ${p.qtyStr}` : ""} | taxa ${r.filledAs === "maker" ? "maker 💚" : r.filledAs === "mixed" ? "parte maker, parte taker" : "taker"}\n` +
        (r.note ? `⚠️ ${r.note}\n` : "") +
        (now ? `Posição: ${now.size} @ $${formatPrice(now.avgPrice, p.sym)} (${now.leverage || p.leverage}x)\n` +
               `${now.stopLoss > 0 ? `🛡 SL $${formatPrice(now.stopLoss, p.sym)}` : p.sl ? `🚨 Pediste SL $${formatPrice(p.sl, p.sym)} mas ainda não o vejo na BingX — confirma em /pos3` : "⚠️ Sem SL"}`
             : "Vê a posição em /pos3") + (tpTxt ? `\n${tpTxt}` : ""), chatId);
    } catch (e) {
      console.log(`  ❌ ${cmd} ${name}: ${e.message}`);
      await sendTelegram(`❌ <b>Bot v3 ${name}</b> — ${cmd}\n${e.message.includes("<code>") ? e.message : escHtml(e.message)}`, chatId);
    }
  });
}

async function showManualPreview(spec, chatId) {
  const plan = await buildManualPlan(spec);
  const msg  = await manualPreview(plan);
  for (const [k, v] of manualOrders) if (Date.now() > v.expires || v.chatId === chatId) manualOrders.delete(k);   // só o último resumo vale
  const code = crypto.randomBytes(3).toString("hex").toUpperCase();
  manualOrders.set(code, { spec, plan, chatId, expires: Date.now() + MANUAL_CONFIRM_TTL_MS });
  await sendTelegramKeyboard(`${msg}\n<i>Válido 60s. Nada foi enviado ainda.</i>`, [[`/${spec.action}3 confirmar ${code}`], ["❌ Cancelar"]], chatId);
}

// ── /buy3 e /sell3 passo a passo ─────────────────────────────────────────────
// Sem o comando completo, o bot pergunta o que falta, uma coisa de cada vez. Cada resposta
// é validada logo: um valor errado repete a pergunta em vez de deitar fora as anteriores.
// O pedido vive no pendingInput (o mesmo do /target3) e só acaba no resumo de confirmação.
const MANUAL_SKIP = "⏭ Saltar", MANUAL_TP_ALL = "TP1 fecha tudo", MANUAL_CANCEL = "❌ Cancelar";
const MANUAL_TYPE_BTN = { "Mercado": "market", "Limit": "limit", "Stop": "stop" };

function manualNextStep(w) {
  if (!w.symbol) return "symbol";
  if (!w.usd)    return "usd";
  if (!w.type)   return "type";
  if (w.type !== "market" && !w.price) return "price";
  if (w.reinforce) return null;   // a posição já tem as proteções dela
  if (!w.tpsDone) return `tp${w.tps.length + 1}`;
  if (w.sl === undefined) return "sl";
  return null;
}

// O mesmo pedido numa linha, para corrigir ou repetir sem voltar às perguntas.
function manualCommandLine(w) {
  return [`/${w.action}3`, w.symbol, w.usd, w.type, w.type !== "market" ? w.price : null,
    w.tp ? `tp ${w.tp}` : null, ...(w.tps || []).map((t, i) => `tp${i + 1} ${t}`), w.sl ? `sl ${w.sl}` : null].filter(Boolean).join(" ");
}

// Preço a que a entrada se compara: o da ordem, ou o do mercado.
async function manualRef(w) {
  if (w.type !== "market" && w.price) return w.price;
  const { bid, ask } = await fetchBidAsk(w.symbol);
  return w.action === "buy" ? ask : bid;
}

async function askManualStep(w, chatId, error = "") {
  const isBuy = w.action === "buy", step = manualNextStep(w);
  if (!step) {
    const spec = { action: w.action, symbol: w.symbol, usd: w.usd, type: w.type, price: w.price || null, sl: w.sl || null, tp: w.tp || null, tps: w.tps };
    try { await showManualPreview(spec, chatId); }
    catch (e) {
      await sendTelegram(`⚠️ <b>/${w.action}3</b> — ${e.message.includes("<code>") ? e.message : escHtml(e.message)}\n\nNada foi enviado. Corrige e repete numa linha:\n<code>${manualCommandLine(w)}</code>`, chatId);
    }
    return;
  }
  let now = "";
  if (w.symbol && step !== "usd") {
    try { const { bid, ask } = await fetchBidAsk(w.symbol); now = `\n<i>Preço atual: $${formatPrice(isBuy ? ask : bid, w.symbol)}</i>`; } catch {}
  }
  const good = isBuy ? "acima" : "abaixo", bad = isBuy ? "abaixo" : "acima";
  const Q = {
    symbol: ["Que par? <i>(toca ou escreve, ex.: ANKR)</i>", [["BTCUSDT", "ETHUSDT", "SOLUSDT"]]],
    usd:    ["Valor da posição em USDT?", [["500", "1000", "2000"]]],
    type:   [`Como entrar?\n<b>Mercado</b>: já (tenta maker ${MANUAL_MAKER_MS / 1000}s)\n<b>Limit</b>: espera ${bad} do preço atual\n<b>Stop</b>: entra se o preço ${isBuy ? "subir" : "descer"} até lá`, [Object.keys(MANUAL_TYPE_BTN)]],
    price:  [`Preço do ${w.type}? <i>(${w.type === "limit" ? bad : good} do atual)</i>`, []],
    tp1:    [`Preço do <b>TP1</b>? Fecha 30%`, [[MANUAL_SKIP]]],
    tp2:    [`Preço do <b>TP2</b>? Fecha mais 40%`, [[MANUAL_TP_ALL, MANUAL_SKIP]]],
    tp3:    [`Preço do <b>TP3</b>? Fecha os 30% que restam <i>(ou 15%, se definires TP4)</i>`, [[MANUAL_SKIP]]],
    tp4:    [`Preço do <b>TP4</b>? Fecha os últimos 15% <i>(se saltares, o TP3 fecha o resto)</i>`, [[MANUAL_SKIP]]],
    sl:     [`Preço do <b>SL</b>? <i>(${bad} da entrada)</i>`, [[MANUAL_SKIP]]],
  }[step];
  pendingInput.set(chatId, { kind: "manual", w, step, expires: Date.now() + PENDING_INPUT_TTL_MS });
  const head = `${isBuy ? "🟢 LONG" : "🔴 SHORT"}${w.symbol ? ` ${prettySymbol(w.symbol)}` : ""}${w.usd ? ` · $${w.usd}` : ""}`;
  await sendTelegramKeyboard(`${error ? `⚠️ ${escHtml(error)}\n\n` : ""}<b>${head}</b>\n${w.note || ""}${Q[0]}${now}`, [...Q[1], [MANUAL_CANCEL]], chatId);
  w.note = "";
}

// Confirma o par e vê se já há posição desse lado: aí é um reforço, sem TP/SL próprios.
async function setManualSymbol(w, raw) {
  const symbol = String(raw).trim().toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(symbol)) throw new Error(`par inválido: "${raw}"`);
  const sym  = await resolveManualSymbol(symbol);
  const side = w.action === "buy" ? "Buy" : "Sell";
  const same = (await getOpenPositionsFor(sym)).some(p => p.side === side);
  if (same && (w.tps.length || w.tp || w.sl)) throw new Error(`já tens ${side === "Buy" ? "LONG" : "SHORT"} neste par. Para reforçar, envia sem sl/tp.`);
  w.symbol    = sym;
  w.reinforce = same;
  if (same) w.note = "➕ <i>Já tens posição deste lado: é um reforço, por isso não pergunto TP nem SL.</i>\n";
}

async function handleManualInput(pend, text, chatId) {
  const { w, step } = pend;
  let error = "";
  try {
    const t = text.trim();
    const skip = t === MANUAL_SKIP || /^saltar$/i.test(t);
    if (step === "symbol") await setManualSymbol(w, t);
    else if (step === "usd") w.usd = manualNum(t, "valor");
    else if (step === "type") {
      const k = Object.keys(MANUAL_TYPE_BTN).find(x => x.toLowerCase() === t.toLowerCase());
      if (!k) throw new Error("escolhe Mercado, Limit ou Stop");
      w.type = MANUAL_TYPE_BTN[k];
    }
    else if (step === "price") {
      const v = manualNum(t, "preço");
      const { bid, ask } = await fetchBidAsk(w.symbol);
      const below = (w.action === "buy") === (w.type === "limit");   // buy limit e sell stop ficam abaixo
      if (below ? v >= bid : v <= ask) throw new Error(`o preço tem de ficar ${below ? "abaixo" : "acima"} do atual`);
      w.price = v;
    }
    else if (step === "sl" && skip) w.sl = null;
    else if (/^tp/.test(step) && skip) w.tpsDone = true;
    else if (step === "tp2" && t === MANUAL_TP_ALL) { w.tp = w.tps[0]; w.tps = []; w.tpsDone = true; }
    else {
      const v   = manualNum(t, step.toUpperCase());
      const isTp = step !== "sl", up = (w.action === "buy") === isTp;
      const prev = isTp && w.tps.length ? w.tps.at(-1) : await manualRef(w);
      if (up ? v <= prev : v >= prev) throw new Error(`o ${step.toUpperCase()} tem de ficar ${up ? "acima" : "abaixo"} ${isTp && w.tps.length ? `do TP${w.tps.length}` : "da entrada"} ($${formatPrice(prev, w.symbol)})`);
      if (isTp) { w.tps.push(v); w.tpsDone = w.tps.length === MANUAL_TP_MAX; }
      else w.sl = v;
    }
  } catch (e) { error = e.message; }
  await askManualStep(w, chatId, error);
}

async function handleManualOrder(text, chatId) {
  const parts = String(text || "").trim().split(/\s+/);
  const cmd   = /^\/buy3/i.test(parts[0]) ? "/buy3" : "/sell3";
  if (CONFIG.paperTrading) { await sendTelegram(`📋 <b>Bot v3</b> — ${cmd} só funciona em modo LIVE (atual: paper)`, chatId); return; }
  if (parts[1]?.toLowerCase() === "confirmar") { await confirmManualOrder((parts[2] || "").toUpperCase(), cmd.slice(1, -1), chatId); return; }
  try {
    // Por HTTP (/command) não há quem responda às perguntas: só o comando completo.
    if (parts.length <= 2 && chatId) {
      const w = { action: cmd.slice(1, -1), symbol: null, usd: null, type: null, price: null, tp: null, tps: [], tpsDone: false, sl: undefined };
      if (parts[1]) await setManualSymbol(w, parts[1]);
      await askManualStep(w, chatId);
      return;
    }
    const spec = parseManualOrder(text);
    if (!spec.type && !chatId) throw new Error("falta o tipo: market, limit PREÇO ou stop PREÇO");
    if (!spec.type) {
      const w = { ...spec, symbol: null, sl: spec.sl ?? undefined, tpsDone: !!(spec.tps.length || spec.tp) };
      await setManualSymbol(w, spec.symbol);
      await askManualStep(w, chatId);
      return;
    }
    await showManualPreview(spec, chatId);
  } catch (e) {
    await sendTelegram(`⚠️ <b>${cmd}</b> — ${e.message.includes("<code>") ? e.message : escHtml(e.message)}\n\n${manualUsage(cmd)}`, chatId);
  }
}

// ── TPs escalonados (tp1/tp2/tp3/tp4) ────────────────────────────────────────
// TP1 fecha 30% da posição, TP2 mais 40%, TP3 o resto (30%). Havendo TP4, o TP3 fecha 15%
// e o TP4 o resto (15%). O TP1 e o TP2 são iguais nos dois casos: são perguntados antes de
// se saber se há TP4. A BingX só aceita UM TP anexado à
// ordem de entrada, por isso estes são ordens próprias, enviadas depois de a entrada
// encher: logo a seguir no market; pelo checkManualTps quando uma limit/stop encher.
const MANUAL_TP_MAX = 4;
const manualTpSplit = n => n >= 4 ? [0.3, 0.4, 0.15, 0.15] : [0.3, 0.4, 0.3];
// O último de 3 ou de 4 fecha tudo o que sobra; com só TP1/TP2 fica uma parte sem TP.
const isRestTp = (i, n) => i === n - 1 && i === manualTpSplit(n).length - 1;
const MANUAL_TPS_FILE = path.join(DATA_DIR, "manual-tps.json");
let manualTps = [];   // [{ orderId, sym, side, tps, chatId, misses, placing }]

function loadManualTps() {
  try { if (existsSync(MANUAL_TPS_FILE)) manualTps = JSON.parse(readFileSync(MANUAL_TPS_FILE, "utf8")); } catch { manualTps = []; }
  if (!Array.isArray(manualTps)) manualTps = [];
}
function saveManualTps() {
  try { writeFileSync(MANUAL_TPS_FILE, JSON.stringify(manualTps, null, 2)); }
  catch (e) { console.log(`  ⚠️  manual-tps: não gravado (${e.message})`); }
}

// Quantidade de cada TP. Arredonda o ACUMULADO (30%, 70%), para os arredondamentos não se
// somarem; o último (TP3, ou TP4 se houver) leva tudo o que sobra.
function splitTpQty(qty, n, qtyStep) {
  const floor = x => Math.floor(x / qtyStep + 1e-9) * qtyStep;
  const out = [];
  let frac = 0, used = 0;
  for (let i = 0; i < n; i++) {
    frac += manualTpSplit(n)[i];
    const upTo = isRestTp(i, n) ? qty : floor(qty * frac);
    out.push(upTo - used);
    used = upTo;
  }
  return out;
}

// Coloca os TPs da entrada `executed`. Devolve o texto para o Telegram; nunca lança — a
// posição já existe, e um TP recusado não pode impedir os outros.
// single: um só TP que fecha a posição inteira (o tp sem número).
async function placeManualTps(sym, side, tps, executed, { single = false } = {}) {
  let pos = null;
  for (let i = 0; i < 3 && !pos; i++) {   // a posição pode demorar a aparecer depois do fill
    if (i) await new Promise(r => setTimeout(r, 1500));
    try { pos = (await getOpenPositionsFor(sym)).find(x => x.side === side) || null; } catch {}
  }
  if (!pos) return "🚨 <b>TPs NÃO colocados</b>: não encontrei a posição aberta. Verifica em /pos3.";

  const { qtyStep, tickSize } = await getInstrumentInfo(sym);
  const decimals = Math.max(0, Math.round(-Math.log10(qtyStep)));
  const qty   = Math.min(executed, pos.size);
  const parts = single ? [qty] : splitTpQty(qty, tps.length, qtyStep);
  const lines = [];
  let failed = false;
  for (let i = 0; i < tps.length; i++) {
    const price = roundToTick(tps[i], tickSize);
    // O último TP fecha a posição inteira (closePosition) — a não ser que ela já tivesse mais do
    // que esta entrada: aí só fecha a parte desta.
    const whole = (single || isRestTp(i, tps.length)) && pos.size <= qty * 1.0001;
    const q     = (whole ? pos.size : parts[i]).toFixed(decimals);
    const label = `TP${single ? "" : i + 1} $${formatPrice(tps[i], sym)} (${parts[i].toFixed(decimals)})`;
    if (!(parts[i] > 0)) { lines.push(`❌ ${label}: quantidade abaixo do mínimo`); failed = true; continue; }
    try {
      await bxRequest("POST", "/openApi/swap/v2/trade/order", {
        symbol: toBingxSymbol(sym), side: side === "Buy" ? "SELL" : "BUY", positionSide: psideClose(side),
        type: "TAKE_PROFIT_MARKET", stopPrice: price, quantity: q, workingType: "CONTRACT_PRICE",
        ...(whole ? { closePosition: "true" } : reduceOnlyFlag()),
      });
      lines.push(`🎯 ${label}`);
    } catch (e) {
      failed = true;
      lines.push(`${bxRejected(e) ? "❌" : "❓"} ${label}: ${bxRejected(e) ? "recusado" : "não sei se entrou"} — ${escHtml(e.message)}`);
    }
  }
  return lines.join("\n") + (failed ? "\n🚨 <b>Nem todos os TPs ficaram colocados</b> — confirma em /pos3 e na app." : "");
}

// ─── /prot3 — SL e TPs de uma posição que já está aberta ─────────────────────
// Para posições abertas na app (ou por um alerta), que não passaram pelo /buy3. Define ou
// substitui o SL e os TPs (tp1 a tp4, com a divisão do manualTpSplit; ou um tp que fecha tudo).
// O que não for indicado fica como está. Pede confirmação, como o /buy3.
const protOrders = new Map();   // código → { w, chatId, expires, size }
const PROT_KEEP_TP = "Manter TPs", PROT_DEL_TP = "Remover TPs", PROT_KEEP_SL = "Manter SL", PROT_DEL_SL = "Remover SL";

// As ordens de TP de um lado da posição (para mostrar e para cancelar ao substituir).
async function getSideTpOrders(sym, side) {
  const d = await bxRequest("GET", "/openApi/swap/v2/trade/openOrders", { symbol: toBingxSymbol(sym) });
  const want = side === "Sell" ? "SHORT" : "LONG";
  return (d?.orders || []).filter(o => /^TAKE_PROFIT/.test(o.type || "") &&
    (POSITION_MODE !== "hedge" || String(o.positionSide).toUpperCase() === want));
}

async function protPosition(w) {
  const pos = (await getOpenPositionsFor(w.sym)).find(p => p.side === w.side) || null;
  if (!pos) throw new Error(`já não há ${w.side === "Buy" ? "LONG" : "SHORT"} aberto em ${prettySymbol(w.sym)}`);
  return pos;
}

// Valida os níveis contra o preço ATUAL (um TP ou SL já ultrapassado disparava no instante)
// e se a posição dá para dividir. Lança uma mensagem legível.
async function protValidate(w, pos) {
  const isLong = w.side === "Buy", mk = pos.markPrice, px = v => `$${formatPrice(v, w.sym)}`;
  const tps = w.tpMode === "set" ? (w.tp ? [w.tp] : w.tps) : [];
  tps.forEach((t, i) => {
    const prev = i ? tps[i - 1] : mk;
    if (isLong ? t <= prev : t >= prev) throw new Error(`o TP${tps.length > 1 ? i + 1 : ""} ${px(t)} tem de ficar ${isLong ? "acima" : "abaixo"} ${i ? `do TP${i}` : "do preço atual"} (${px(prev)})`);
  });
  if (w.slMode === "set" && (isLong ? w.sl >= mk : w.sl <= mk)) throw new Error(`o SL ${px(w.sl)} tem de ficar ${isLong ? "abaixo" : "acima"} do preço atual (${px(mk)})`);
  if (tps.length > 1) {
    const { minQty, qtyStep, minNotional } = await getInstrumentInfo(w.sym);
    splitTpQty(pos.size, tps.length, qtyStep).forEach((q, i) => {
      if (q < minQty * (1 - 1e-9) || q * mk < (minNotional || 0)) throw new Error(`posição pequena demais para dividir: o TP${i + 1} fecharia só ${q} (mínimo da BingX). Usa um só tp.`);
    });
  }
}

function protCommandLine(w) {
  return [`/prot3 ${w.sym} ${w.side === "Buy" ? "long" : "short"}`,
    w.tpMode === "remove" ? "tp off" : w.tpMode === "set" ? (w.tp ? `tp ${w.tp}` : w.tps.map((t, i) => `tp${i + 1} ${t}`).join(" ")) : "",
    w.slMode === "remove" ? "sl off" : w.slMode === "set" ? `sl ${w.sl}` : ""].filter(Boolean).join(" ");
}

async function protPreview(w, chatId) {
  const pos   = await protPosition(w);
  await protValidate(w, pos);
  const sideT = w.side === "Buy" ? "LONG" : "SHORT", px = v => `$${formatPrice(v, w.sym)}`;
  const fees  = await getCommissionRates();
  const val   = (lvl, q) => fmtUsd(stopValue(pos, lvl, q, fees));
  const cur   = await getSideTpOrders(w.sym, w.side);
  const { all: curTps } = splitTps(cur, pos.size, w.side === "Buy");
  const tpLine = (x, i, a) => {
    const q = x.qty || Math.max(0, +(pos.size - a.slice(0, i).reduce((s, y) => s + y.qty, 0)).toFixed(8));
    return `TP${a.length > 1 ? i + 1 : ""} ${px(x.price)} (${+q.toFixed(8)}) → ${val(x.price, q)}`;
  };
  const { qtyStep } = await getInstrumentInfo(w.sym);
  const newTps = w.tpMode !== "set" ? [] : w.tp ? [{ price: w.tp, qty: 0 }]
    : splitTpQty(pos.size, w.tps.length, qtyStep).map((q, i) => ({ price: w.tps[i], qty: isRestTp(i, w.tps.length) ? 0 : q }));
  const left = w.tpMode === "set" && !w.tp ? pos.size - splitTpQty(pos.size, w.tps.length, qtyStep).reduce((a, b) => a + b, 0) : 0;

  const changes = [];
  if (w.slMode === "set")    changes.push(`🛡 SL → <b>${px(w.sl)}</b> → ${val(w.sl, totalStopQty(pos, w.sl).qty)}${pos.stopLoss > 0 ? ` <i>(era ${px(pos.stopLoss)})</i>` : ""}`);
  if (w.slMode === "remove") changes.push(`🛡 SL → <b>removido</b> ⚠️ a posição fica sem SL${CONFIG.guardEnabled ? ` (a guarda ${CONFIG.guardAutoStop ? "coloca um" : "avisa"} após ${CONFIG.guardNakedMinutes} min)` : ""}`);
  if (w.tpMode === "set")    changes.push(`🎯 TPs${curTps.length ? " (substituem os atuais)" : ""}:\n${newTps.map((x, i, a) => "   " + tpLine(x, i, a)).join("\n")}` +
                                          (newTps.length > 1 ? `\n   Σ se todos dispararem: <b>${fmtUsd(newTps.map((x, i, a) => stopValue(pos, x.price, x.qty || Math.max(0, pos.size - a.slice(0, i).reduce((s, y) => s + y.qty, 0)), fees)).reduce((a, b) => a + b, 0))}</b>` : "") +
                                          (left > qtyStep / 2 ? `\n   ⚠️ ${Math.round(100 * left / pos.size)}% fica sem TP` : ""));
  if (w.tpMode === "remove") changes.push(`🎯 TPs → <b>removidos</b>`);
  if (!changes.length) { await sendTelegram(`ℹ️ <b>${prettySymbol(w.sym)} ${sideT}</b> — nada para mudar.`, chatId); return; }

  const notes = [];
  if (w.slMode === "set") notes.push("O ratchet passa a seguir o melhor preço à distância deste SL (como numa edição na app).");
  if (pos.partialStops?.length && w.slMode !== "keep") notes.push(`Os ${pos.partialStops.length} SL parciais ficam como estão.`);
  if (manualTps.some(x => x.sym === w.sym && x.side === w.side)) notes.push("Há uma entrada /buy3 à espera neste par com TPs próprios: serão colocados quando ela encher.");

  for (const [k, v] of protOrders) if (Date.now() > v.expires || v.chatId === chatId) protOrders.delete(k);
  const code = crypto.randomBytes(3).toString("hex").toUpperCase();
  protOrders.set(code, { w, chatId, expires: Date.now() + MANUAL_CONFIRM_TTL_MS, size: pos.size });
  await sendTelegramKeyboard(
    `🛡 <b>${prettySymbol(w.sym)} ${sideT}</b> — ${pos.size} @ ${px(pos.avgPrice)} | atual ${px(pos.markPrice)} | PnL ${fmtUsd(pos.unrealizedPnl)}\n` +
    `Agora: SL ${pos.stopLoss > 0 ? `${px(pos.stopLoss)}` : "—"} | ${curTps.length ? curTps.map(tpLine).join(" | ") : "TP —"}\n\n` +
    `<b>Muda:</b>\n${changes.join("\n")}\n` + (notes.length ? `\n<i>${notes.join("\n")}</i>\n` : "") +
    `\n<i>Válido 60s. Nada foi alterado ainda.</i>`,
    [[`/prot3 confirmar ${code}`], ["❌ Cancelar"]], chatId);
}

async function protConfirm(code, chatId) {
  const m = protOrders.get(code);
  if (!m || m.chatId !== chatId || Date.now() > m.expires) {
    if (m) protOrders.delete(code);
    await sendTelegram(`⌛ Essa confirmação expirou ou já foi usada — <b>nada foi alterado</b>. Repete o /prot3.`, chatId);
    return;
  }
  protOrders.delete(code);   // antes de qualquer await: um toque duplo não passa daqui
  const { w } = m, head = `🛡 <b>Bot v3 ${prettySymbol(w.sym)} ${w.side === "Buy" ? "LONG" : "SHORT"}</b>`;
  await withSymbolLock(w.sym, async () => {
    const out = [];
    try {
      const pos = await protPosition(w);
      if (Math.abs(pos.size - m.size) > m.size * 1e-6) throw new Error("o tamanho da posição mudou desde o resumo — repete o /prot3");
      await protValidate(w, pos);   // com o preço de agora

      // SL primeiro: é a proteção que mais importa. cancelReplace troca-o sem deixar a
      // posição a descoberto entre o cancelamento e a colocação.
      if (w.slMode === "set") {
        const { tickSize } = await getInstrumentInfo(w.sym);
        const slStr = roundToTick(w.sl, tickSize);
        try { await replaceStopLoss(w.sym, pos, slStr, pos.slOrderId); out.push(`✅ SL em $${formatPrice(slStr, w.sym)}`); }
        catch (e) { out.push(`❌ SL não alterado: ${escHtml(e.message)}`); }
      } else if (w.slMode === "remove" && pos.slOrderId) {
        out.push((await cancelOrder(w.sym, pos.slOrderId)) ? "✅ SL removido" : "❌ SL não removido — vê na app");
      }

      if (w.tpMode === "set" || w.tpMode === "remove") {
        // Os antigos saem antes de os novos entrarem; se algum não sair, os novos não são
        // colocados — ficavam TPs a mais, a fechar mais do que a posição tem.
        const old = await getSideTpOrders(w.sym, w.side);
        const stuck = [];
        for (const o of old) if (!(await cancelOrder(w.sym, o.orderId))) stuck.push(`$${formatPrice(o.stopPrice, w.sym)}`);
        if (stuck.length) out.push(`❌ Não consegui cancelar ${stuck.length} TP antigo(s) (${stuck.join(", ")}) — os novos NÃO foram colocados. Vê na app.`);
        else if (w.tpMode === "remove") out.push(old.length ? `✅ ${old.length} TP(s) removido(s)` : "ℹ️ Não havia TPs");
        else {
          if (old.length) out.push(`🗑 ${old.length} TP(s) antigo(s) cancelado(s): ${old.map(o => `$${formatPrice(o.stopPrice, w.sym)}`).join(", ")}`);
          out.push(await placeManualTps(w.sym, w.side, w.tp ? [w.tp] : w.tps, pos.size, { single: !!w.tp }));
        }
      }
      console.log(`  🛡 /prot3 ${w.sym} ${w.side}: ${out.join(" | ").replace(/<[^>]+>/g, "")}`);
      await sendTelegram(`${head}\n${out.join("\n")}\n\nConfirma em /pos3.`, chatId);
    } catch (e) {
      await sendTelegram(`${head}\n${out.length ? out.join("\n") + "\n" : ""}❌ ${e.message.includes("<code>") ? e.message : escHtml(e.message)}`, chatId);
    }
  });
}

function protNextStep(w) {
  if (!w.tpMode && !w.tpsDone) return `tp${w.tps.length + 1}`;
  if (w.tpMode === "set" && !w.tpsDone) return `tp${w.tps.length + 1}`;
  if (!w.slMode) return "sl";
  return null;
}

async function askProtStep(w, chatId, error = "") {
  const step = protNextStep(w);
  if (!step) {
    try { await protPreview(w, chatId); }
    catch (e) { await sendTelegram(`⚠️ <b>/prot3</b> — ${escHtml(e.message)}\n\nNada foi alterado. Corrige e repete numa linha:\n<code>${protCommandLine(w)}</code>`, chatId); }
    return;
  }
  const pos = await protPosition(w);
  const cur = await getSideTpOrders(w.sym, w.side);
  const isLong = w.side === "Buy", px = v => `$${formatPrice(v, w.sym)}`;
  const Q = {
    tp1: [`Preço do <b>TP1</b>? Fecha 30%`, cur.length ? [[PROT_KEEP_TP, PROT_DEL_TP]] : [[MANUAL_SKIP]]],
    tp2: [`Preço do <b>TP2</b>? Fecha mais 40%`, [[MANUAL_TP_ALL, MANUAL_SKIP]]],
    tp3: [`Preço do <b>TP3</b>? Fecha os 30% que restam <i>(ou 15%, se definires TP4)</i>`, [[MANUAL_SKIP]]],
    tp4: [`Preço do <b>TP4</b>? Fecha os últimos 15% <i>(se saltares, o TP3 fecha o resto)</i>`, [[MANUAL_SKIP]]],
    sl:  [`Preço do <b>SL</b>? <i>(${isLong ? "abaixo" : "acima"} do preço atual)</i>`, pos.stopLoss > 0 ? [[PROT_KEEP_SL, PROT_DEL_SL]] : [[MANUAL_SKIP]]],
  }[step];
  pendingInput.set(chatId, { kind: "prot", w, step, expires: Date.now() + PENDING_INPUT_TTL_MS });
  const now = step === "tp1" || step === "sl"
    ? `\n<i>Agora: SL ${pos.stopLoss > 0 ? px(pos.stopLoss) : "—"} | TP ${cur.length ? splitTps(cur, pos.size, isLong).all.map(x => px(x.price)).join(", ") : "—"}</i>` : "";
  await sendTelegramKeyboard(`${error ? `⚠️ ${escHtml(error)}\n\n` : ""}<b>🛡 ${prettySymbol(w.sym)} ${isLong ? "LONG" : "SHORT"}</b> · preço ${px(pos.markPrice)}${now}\n${Q[0]}`, [...Q[1], [MANUAL_CANCEL]], chatId);
}

async function handleProtInput(pend, text, chatId) {
  const { w, step } = pend;
  let error = "";
  try {
    const t = text.trim(), skip = t === MANUAL_SKIP || /^saltar$/i.test(t);
    if (step === "sl") {
      if (skip || t === PROT_KEEP_SL) w.slMode = "keep";
      else if (t === PROT_DEL_SL) w.slMode = "remove";
      else {
        const v = manualNum(t, "SL"), pos = await protPosition(w), isLong = w.side === "Buy";
        if (isLong ? v >= pos.markPrice : v <= pos.markPrice) throw new Error(`o SL tem de ficar ${isLong ? "abaixo" : "acima"} do preço atual ($${formatPrice(pos.markPrice, w.sym)})`);
        w.sl = v; w.slMode = "set";
      }
    }
    else if (t === PROT_KEEP_TP || (step === "tp1" && skip)) { w.tpMode = "keep"; w.tpsDone = true; }
    else if (t === PROT_DEL_TP) { w.tpMode = "remove"; w.tpsDone = true; }
    else if (step === "tp2" && t === MANUAL_TP_ALL) { w.tp = w.tps[0]; w.tps = []; w.tpsDone = true; }
    else if (skip) w.tpsDone = true;
    else {
      const v = manualNum(t, step.toUpperCase()), isLong = w.side === "Buy";
      const prev = w.tps.length ? w.tps.at(-1) : (await protPosition(w)).markPrice;
      if (isLong ? v <= prev : v >= prev) throw new Error(`o ${step.toUpperCase()} tem de ficar ${isLong ? "acima" : "abaixo"} ${w.tps.length ? `do TP${w.tps.length}` : "do preço atual"} ($${formatPrice(prev, w.sym)})`);
      w.tps.push(v); w.tpMode = "set"; w.tpsDone = w.tps.length === MANUAL_TP_MAX;
    }
  } catch (e) { error = e.message; }
  try { await askProtStep(w, chatId, error); }
  catch (e) { await sendTelegram(`❌ <b>/prot3</b> — ${escHtml(e.message)}`, chatId); }
}

// /prot3                                  → menu com as posições abertas
// /prot3 SYMBOL [long|short]              → pergunta TP1, TP2, TP3, TP4 e SL
// /prot3 SYMBOL [long|short] tp1 P tp2 P tp3 P tp4 P sl P | tp P | tp off | sl off → resumo direto
async function handleProt(text, chatId) {
  const parts = String(text || "").trim().split(/\s+/);
  if (CONFIG.paperTrading) { await sendTelegram(`📋 <b>Bot v3</b> — /prot3 só funciona em modo LIVE (atual: paper)`, chatId); return; }
  if (parts[1]?.toLowerCase() === "confirmar") { await protConfirm((parts[2] || "").toUpperCase(), chatId); return; }
  try {
    if (!parts[1]) {
      const positions = await getAllOpenPositions();
      if (!positions.length) { await sendTelegram(`📭 <b>Bot v3</b> — Sem posições abertas`, chatId); return; }
      await attachProtections(positions);
      const dup = new Set(positions.filter((p, i, a) => a.findIndex(x => x.symbol === p.symbol) !== i).map(p => p.symbol));
      const sideOf = p => p.side === "Buy" ? "long" : "short";
      await sendTelegramKeyboard(`🛡 <b>SL e TPs</b> — que posição?\n` + positions.map(p =>
        `${p.unrealizedPnl >= 0 ? "🟢" : "🔴"} <b>${prettySymbol(p.symbol)}</b> ${sideOf(p).toUpperCase()} | SL ${p.stopLoss > 0 ? `$${formatPrice(p.stopLoss, p.symbol)}` : "—"} | TP ${(p.takeProfits || []).length ? p.takeProfits.map(x => `$${formatPrice(x.price, p.symbol)}`).join(", ") : "—"}`).join("\n"),
        positions.map(p => [`/prot3 ${p.symbol}${dup.has(p.symbol) ? ` ${sideOf(p)}` : ""}`]).concat([[MANUAL_CANCEL]]), chatId);
      return;
    }
    if (!/^[A-Za-z0-9-]+$/.test(parts[1])) throw new Error(`par inválido: "${parts[1]}"`);
    const sym = await resolveManualSymbol(parts[1].toUpperCase());
    const rest = parts.slice(2);
    let sideArg = null;
    if (/^(long|short)$/i.test(rest[0] || "")) sideArg = rest.shift().toLowerCase();
    const pos = await resolvePositionOrAsk(sym, sideArg, chatId, "/prot3", "configurar");
    if (!pos) return;
    const w = { sym, side: pos.side, tps: [], tp: null, tpMode: null, tpsDone: false, slMode: null, sl: null };
    if (!rest.length) {
      if (!chatId) throw new Error("por HTTP só com os valores: /prot3 PAR [long|short] tp1 P tp2 P tp3 P tp4 P sl P");
      await askProtStep(w, chatId);
      return;
    }
    for (let i = 0; i < rest.length; i++) {
      const k = rest[i].toLowerCase(), v = rest[++i];
      if (v === undefined) throw new Error(`falta o valor de ${k}`);
      const off = /^(off|0|remover)$/i.test(v);
      if (k === "sl") { if (w.slMode) throw new Error("sl repetido"); if (off) w.slMode = "remove"; else { w.sl = manualNum(v, "SL"); w.slMode = "set"; } }
      else if (k === "tp") { if (w.tpMode) throw new Error("usa tp (fecha tudo) ou tp1/tp2/tp3/tp4, não os dois"); if (off) w.tpMode = "remove"; else { w.tp = manualNum(v, "TP"); w.tpMode = "set"; } }
      else if (/^tp[1-4]$/.test(k)) {
        if (w.tp || w.tpMode === "remove") throw new Error("usa tp (fecha tudo) ou tp1/tp2/tp3/tp4, não os dois");
        const n = +k[2] - 1;
        if (w.tps[n]) throw new Error(`${k} repetido`);
        w.tps[n] = manualNum(v, k.toUpperCase()); w.tpMode = "set";
      } else throw new Error(`não percebi "${rest[i - 1]}"`);
    }
    for (let n = 0; n < w.tps.length; n++) if (!w.tps[n]) throw new Error(`falta o tp${n + 1}`);
    w.tpMode ||= "keep"; w.slMode ||= "keep"; w.tpsDone = true;
    await protPreview(w, chatId);
  } catch (e) {
    await sendTelegram(`⚠️ <b>/prot3</b> — ${e.message.includes("<code>") ? e.message : escHtml(e.message)}\n\n` +
      `<code>/prot3</code> — escolhe a posição e responde às perguntas\n<code>/prot3 BTCUSDT tp1 P tp2 P tp3 P tp4 P sl P</code>\n<code>/prot3 BTCUSDT tp P</code> (um TP, fecha tudo) · <code>tp off</code> · <code>sl off</code>\n` +
      `<i>O que não indicares fica como está. Com LONG e SHORT no mesmo par, junta long ou short a seguir ao par.</i>`, chatId);
  }
}

// Entradas limit/stop do /buy3 e /sell3 à espera de encher, com TPs para colocar depois.
// O id de uma ordem por gatilho continua válido depois de disparar (devolve a ordem que
// ela gerou), por isso o mesmo getOrderInfo serve para as duas.
async function checkManualTps() {
  for (const w of [...manualTps]) {
    if (symbolBusy(w.sym)) continue;
    const drop = () => { manualTps = manualTps.filter(x => x !== w); saveManualTps(); };
    const head = `<b>Bot v3 ${prettySymbol(w.sym)}</b> ${w.side === "Buy" ? "LONG" : "SHORT"}`;
    if (w.placing) {   // o processo morreu a meio da colocação: repetir podia duplicar TPs
      drop();
      await sendTelegram(`🚨 ${head} — reiniciei a meio da colocação dos TPs. Confirma em /pos3 e na app quais ficaram.`, w.chatId);
      continue;
    }
    const info = await getOrderInfo(w.sym, w.orderId);
    if (!info.status) {
      w.misses = (w.misses || 0) + 1;
      if (w.misses === 40) await sendTelegram(`⚠️ ${head} — há 10 min que não consigo ler a ordem ${w.orderId}. Os TPs dela ainda não foram colocados; continuo a tentar.`, w.chatId);
      continue;
    }
    w.misses = 0;
    const ended = info.status === "Filled" || info.status === "Cancelled" || info.status === "Deactivated";
    if (!ended) continue;   // à espera, ou a encher aos bocados: os TPs vão quando acabar
    if (!(info.executedQty > 0)) {
      // Cheia mas sem quantidade legível não é "não encheu": lê outra vez no próximo tick.
      if (info.status !== "Filled") { console.log(`  ✖ TPs de ${w.sym}: ordem ${w.orderId} cancelada sem encher`); drop(); }
      continue;
    }
    await withSymbolLock(w.sym, async () => {
      w.placing = true; saveManualTps();
      const txt = await placeManualTps(w.sym, w.side, w.tps, info.executedQty);
      drop();
      console.log(`  🎯 ${w.sym}: entrada ${w.orderId} encheu (${info.executedQty}) — TPs processados`);
      await sendTelegram(`✅ ${head} — entrada cheia (${info.executedQty})\n${txt}`, w.chatId);
    });
  }
}

// Segundo passo do /target3 quando o valor não veio no comando: o bot fica à espera da
// próxima mensagem do chat (texto sem "/"), que o poller encaminha para aqui.
const PENDING_INPUT_TTL_MS = 2 * 60 * 1000;
const pendingInput = new Map(); // chatId → { kind, symbol, side, expires }

async function handlePendingInput(text, chatId) {
  const pend = pendingInput.get(chatId);
  if (!pend) return false;
  pendingInput.delete(chatId);
  if (pend.kind === "manual") {
    const cmd = `/${pend.w.action}3`;
    if (Date.now() > pend.expires) { await sendTelegram(`⌛ O pedido expirou, nada foi enviado — repete <code>${cmd}</code>`, chatId); return true; }
    if (/^cancel/i.test(text) || text.startsWith("❌")) { await sendTelegram(`❌ ${cmd} cancelado — nada foi enviado`, chatId); return true; }
    await handleManualInput(pend, text, chatId);
    return true;
  }
  if (pend.kind === "prot") {
    if (Date.now() > pend.expires) { await sendTelegram(`⌛ O pedido expirou, nada foi alterado — repete <code>/prot3</code>`, chatId); return true; }
    if (/^cancel/i.test(text) || text.startsWith("❌")) { await sendTelegram(`❌ /prot3 cancelado — nada foi alterado`, chatId); return true; }
    await handleProtInput(pend, text, chatId);
    return true;
  }
  if (Date.now() > pend.expires) { await sendTelegram(`⌛ Pedido de target expirou — repete <code>/target3 ${pend.symbol}</code>`, chatId); return true; }
  if (/cancel/i.test(text) || text.startsWith("❌")) { await sendTelegram(`❌ Target cancelado`, chatId); return true; }
  const v = parseFloat(text.replace(",", ".").replace(/[€$\s]/g, ""));
  if (!(v > 0)) { await sendTelegram(`⚠️ Valor inválido: <code>${text}</code> — repete <code>/target3 ${pend.symbol} 20</code>`, chatId); return true; }
  try {
    const pos = await getOpenPosition(pend.symbol, pend.side === "Buy" ? "long" : "short");
    if (!pos) { await sendTelegram(`⚠️ <b>${pend.symbol}</b> — a posição já não está aberta`, chatId); return true; }
    await setTarget(pend.symbol, pos, v, chatId);
  } catch (e) {
    await sendTelegram(`❌ <b>Bot v3 ${pend.symbol}</b> — /target3 falhou\n${e.message}`, chatId);
  }
  return true;
}

// Regista o target. Não recusa quando o PnL já está acima do valor — o pedido é para
// ser executado pelo poller, não neste instante; nesse caso dispara na próxima verificação.
// Avisa quando o auto-commit apanharia a posição primeiro (target nunca chegaria a correr).
async function setTarget(symbol, pos, usd, chatId) {
  const key  = targetKey(symbol, pos.side);
  const prev = targets[key];
  targets[key] = { usd, createdAt: Date.now(), chatId };
  saveTargets();
  const ac = autoCommitThreshold(pos);
  const sideTxt = pos.side === "Buy" ? "LONG" : "SHORT";
  const pollS   = Math.round(CONFIG.positionPollMs / 1000);
  console.log(`  🎯 Target ${key} = $${usd} (PnL atual $${pos.unrealizedPnl.toFixed(2)})`);
  await sendTelegram(
    `🎯 <b>Bot v3 ${symbol} ${sideTxt}</b> — target ${prev ? "atualizado" : "definido"}: <b>${fmtUsd(usd)}</b>\n` +
    `PnL atual ${fmtUsd(pos.unrealizedPnl)} | qty=${pos.size} | entrada $${formatPrice(pos.avgPrice, pos.symbol)}\n` +
    `Ao chegar: fecha + arma re-entrada (como /commit3). Verifica a cada ${pollS}s.\n` +
    `🔁 A posição que a re-entrada abrir herda este target (contado de novo a partir de zero).\n` +
    (pos.unrealizedPnl >= usd ? `⚡ O PnL já está acima do target — dispara na próxima verificação (≤${pollS}s).\n` : "") +
    (ac && usd >= ac.threshold ? `⚠️ O auto-commit dispara a $${ac.threshold.toFixed(2)} (${ac.label}) — apanha esta posição ANTES do target.\n` : "") +
    `Remover: <code>/target3 ${symbol}${POSITION_MODE === "hedge" ? ` ${sideTxt.toLowerCase()}` : ""} off</code>`,
    chatId
  );
}

// Close a symbol's position (bank the gain) and arm a pullback re-entry — same direction,
// re-entering once price retraces the pullback distance from the exit.
// Used by /commit3 SYMBOL [long|short] (manual) and checkAutoCommit (which always passes
// a side, since it iterates positions). `side` desambigua em hedge mode.
// `carryTargetUsd` — valor de target a transportar para a posição re-aberta. Quando não
// é passado, é lido (e consumido) do target guardado para esta posição.
function commitSymbol(argSym, ...rest) {
  return withSymbolLock(argSym, () => _commitSymbol(argSym, ...rest));
}
async function _commitSymbol(argSym, chatId, source = "/commit3", side = null, carryTargetUsd = null) {
  try {
    if (nonCryptoBlocked(argSym)) {
      await sendTelegram(`🚫 <b>Bot v3 ${prettySymbol(argSym)}</b> — ${NON_CRYPTO_MSG}`, chatId);
      return;
    }
    const tradable = await checkSymbolTradable(argSym, "close");
    if (!tradable.ok) {
      await sendTelegram(`🚫 <b>Bot v3 ${argSym}</b> — ${tradable.reason}.\nSe tens posição aberta, terás de a gerir na app da BingX.`, chatId);
      return;
    }
    const pos = await resolvePositionOrAsk(argSym, side, chatId, "/commit3", "encaixar");
    if (!pos) return;   // sem posição, lado inválido, ou pergunta enviada
    const sideAction = pos.side === "Buy" ? "buy" : "sell";
    const pnl        = pos.unrealizedPnl;

    // /commit3 encaixa GANHOS. Numa posição em perda, fechar não "encaixa" nada:
    // realiza o prejuízo e ainda arma uma re-entrada. Para sair de uma posição
    // perdedora existe o /close3, que é explícito quanto ao que faz.
    if (!(pnl > 0)) {
      const msg = `PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} — não há ganho para encaixar`;
      console.log(`  ⏸ ${source} ${argSym}: ${msg}`);
      await sendTelegram(
        `⏸ <b>Bot v3 ${argSym}</b> — ${source} ignorado\n` +
        `${msg}. O /commit3 só encaixa posições em lucro.\n` +
        `Para fechar mesmo assim: <code>/close3 ${argSym}</code>`,
        chatId
      );
      return;
    }

    // Target a transportar: o encaixe fecha a posição, mas a intenção ("encaixa sempre
    // que ganhar X") pertence à ideia, não a esta instância dela. A re-entrada volta a
    // armá-lo quando encher, formando uma escada de encaixes.
    const tKey    = targetKey(argSym, pos.side);
    const carried = carryTargetUsd != null ? carryTargetUsd : (targets[tKey]?.usd ?? null);
    const carriedChat = targets[tKey]?.chatId ?? chatId ?? null;
    if (targets[tKey]) { delete targets[tKey]; saveTargets(); }

    const exitPrice  = (await fetchCurrentPrice(argSym)) || pos.avgPrice;
    // Mirror protection presence: if the original position ran without SL / trailing
    // (deliberate user choice), the re-entry must not add them either. A configured TP
    // level (a market target) is inherited as-is.
    const hadSL    = pos.stopLoss > 0;
    const hadTrail = pos.trailingStop > 0;
    const tpPrice  = pos.takeProfit > 0 ? pos.takeProfit : null;

    const result = await closeMakerFirst(argSym, pos, null, source);
    console.log(`  💰 ${source} ${argSym}: ${pos.side} fechado @ $${exitPrice} (PnL ~$${pnl.toFixed(2)}) — ${result.orderId}`);

    // Pullback distance: dynamic ATR × COMMIT_PULLBACK_ATR_MULT, fallback to fixed %.
    // ATR uses the same candle interval as the original entry when known.
    const cInterval = symbolState[argSym]?.lastInterval || CONFIG.candleInterval;
    let pullbackAtr = null;
    try { pullbackAtr = await fetchATR(argSym, cInterval); } catch {}
    const pullbackDist = pullbackAtr
      ? pullbackAtr * CONFIG.commitPullbackAtrMult
      : exitPrice * CONFIG.commitPullbackPct;
    const pullbackSrc  = pullbackAtr
      ? `${CONFIG.commitPullbackAtrMult}×ATR`
      : `${(CONFIG.commitPullbackPct * 100).toFixed(2)}% fixo`;
    const pullbackPctShown = (pullbackDist / exitPrice) * 100;

    const triggerLevel = sideAction === "buy"
      ? exitPrice - pullbackDist
      : exitPrice + pullbackDist;

    // Volatility filter (same MAX_SL_PCT rule as normal entries): if the implied ATR-based
    // SL is too wide, bank the gain but do NOT re-enter — a wide SL at high leverage is
    // decorative (real loss ≈ notional × SL%, which can approach the whole account in Cross).
    // positionOpenTime stays cleared so the breakout auto-detector doesn't arm a watch either.
    // Skipped when the original position had no SL (no SL will be attached — see hadSL).
    if (CONFIG.maxSlPct > 0 && pullbackAtr && hadSL) {
      const impliedSlPct = (pullbackAtr * CONFIG.atrMultiplier) / triggerLevel;
      if (impliedSlPct > CONFIG.maxSlPct) {
        const s0 = _getSymState(argSym);
        s0.positionOpenTime = null;
        delReentry(s0, sideAction);
        saveSymbolState();
        const msg = `SL implícito ${(impliedSlPct * 100).toFixed(2)}% > limite ${(CONFIG.maxSlPct * 100).toFixed(1)}% — volatilidade alta, sem re-entrada`;
        console.log(`  ⏸ ${argSym}: ${msg}`);
        logTrade(argSym, pos.side === "Buy" ? "sell" : "buy", exitPrice, "", result.orderId, "LIVE", `${source} — encaixou PnL ~$${pnl.toFixed(2)}, re-entrada bloqueada (SL ${(impliedSlPct * 100).toFixed(2)}%)`);
        await sendTelegram(
          `${pnl >= 0 ? "🟢" : "🔴"} <b>Bot v3 ${argSym}</b> — Ganho encaixado (${source})\n` +
          `Posição ${pos.side} fechada @ $${formatPrice(exitPrice, argSym)} | PnL ~${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}\n` +
          `⏸ Sem re-entrada: ${msg}` +
          (carried != null ? `\n🚩 Target de ${fmtUsd(carried)} perdido — não há posição nova para o herdar` : ""),
          chatId
        );
        return;
      }
    }

    // Place a real GTC limit order on BingX at the dip/rip level. Unlike an in-memory
    // watch, this survives bot restarts/redeploys (it lives on the exchange).
    // Re-enter with the SAME leverage the closed position used (read from BingX), not the
    // env default / dynamic leverage — otherwise a 100x trade re-opens at a lower leverage.
    const reLev = pos.leverage > 0 ? pos.leverage : CONFIG.leverage;
    await setLeverage(argSym, reLev);
    // Mirror the closed position's contract quantity too — a fresh CONFIG.tradeSize sizing
    // would re-open at full size even when banking a half position left over from a TP.
    const lim = await placeReentryLimit(argSym, sideAction, triggerLevel, reLev, pullbackAtr, pos.size, hadSL, tpPrice);

    // Track the order so it can be cancelled by an opposite signal / expiry, and so the
    // poller can detect the fill. positionOpenTime stays null until the limit fills.
    const s = _getSymState(argSym);
    s.positionOpenTime = null;
    s.lastAction       = sideAction;
    // Breakout fallback level: if price runs this far PAST the exit without dipping,
    // the poller cancels the limit and re-enters at market instead.
    const breakoutDist  = pullbackAtr
      ? pullbackAtr * CONFIG.commitBreakoutAtrMult
      : exitPrice * CONFIG.commitPullbackPct;
    const breakoutLevel = CONFIG.commitBreakoutAtrMult > 0
      ? (sideAction === "buy" ? exitPrice + breakoutDist : exitPrice - breakoutDist)
      : null;

    s.lastLeverage = reLev;
    setReentry(s, sideAction, {
      type:      "limit",
      action:    sideAction,
      orderId:   lim.orderId,
      price:     parseFloat(lim.priceStr),
      qty:       lim.qty,
      breakoutLevel,
      leverage:  reLev,
      hadSL,               // fallback market entry mirrors SL presence
      hadTrail,            // fill handler mirrors trailing presence
      tpPrice,             // inherited TP level (fallback market entry re-attaches it)
      createdAt: Date.now(),
      targetUsd:    carried,       // re-armado quando a re-entrada encher
      targetChatId: carriedChat,
      // Referências do chase (ver chaseReentryLimit): sem elas não há como saber
      // quanto da vantagem já foi cedida, por isso watches antigas não são perseguidas.
      exitPrice,
      pullbackDist,
      origPrice:   parseFloat(lim.priceStr),
      chaseCount:  0,
      lastChaseAt: Date.now(),
    });
    saveSymbolState();

    logTrade(argSym, pos.side === "Buy" ? "sell" : "buy", exitPrice, "", result.orderId, "LIVE", `${source} — encaixou PnL ~$${pnl.toFixed(2)}, ordem limite re-entrada @ $${lim.priceStr}`);
    const emoji = pnl >= 0 ? "🟢" : "🔴";
    await sendTelegram(
      `${emoji} <b>Bot v3 ${argSym}</b> — Ganho encaixado (${source})\n` +
      `Posição ${pos.side} fechada @ $${formatPrice(exitPrice, argSym)} | PnL ~${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}\n` +
      `🔁 Ordem limite ${sideAction.toUpperCase()} ${reLev}x qty=${lim.qty} na BingX @ $${lim.priceStr} (${sideAction === "buy" ? "−" : "+"}${pullbackPctShown.toFixed(2)}% | ${pullbackSrc})\n` +
      (lim.slPrice ? `🛡 SL: $${lim.slPrice}\n` : "") +
      (lim.tpPrice ? `🎯 TP herdado: $${lim.tpPrice}\n` : "") +
      (!hadSL || !hadTrail ? `⚠️ Sem ${!hadSL && !hadTrail ? "SL nem trailing" : !hadSL ? "SL" : "trailing"} (a posição original não tinha)\n` : "") +
      (breakoutLevel ? `🚀 Fallback: entra a mercado se romper $${formatPrice(breakoutLevel, argSym)} sem dar o pullback\n` : "") +
      (carried != null ? `🚩 Target de ${fmtUsd(carried)} herdado — volta a armar quando a re-entrada encher\n` : "") +
      `Cancela com sinal contrário | expira em ${CONFIG.reentryExpiryHours}h`,
      chatId
    );
  } catch (e) {
    await sendTelegram(`❌ <b>Bot v3 ${argSym}</b> — ${source} falhou\n${e.message}`, chatId);
  }
}

// Background auto-commit — runs every 1 min when a threshold is configured.
// Banks any position whose unrealized gain reached the threshold, using the exact same
// flow as the manual /commit3 (close + pullback limit re-entry, volatility-filtered).
// Threshold: % of the position's own margin (AUTO_COMMIT_GAIN_PCT, ROI-based — scales
// with size/leverage) or fixed USD (AUTO_COMMIT_GAIN_USD) when PCT is 0.
// Auto-commit threshold for a position (USD), or null when not configured / not computable.
function autoCommitThreshold(p) {
  if (CONFIG.autoCommitGainPct > 0) {
    const margin = p.leverage > 0 ? (p.size * p.avgPrice) / p.leverage : 0;
    if (!(margin > 0)) return null; // leverage unknown — can't compute ROI
    return { threshold: margin * (CONFIG.autoCommitGainPct / 100),
             label: `${CONFIG.autoCommitGainPct}% da margem $${margin.toFixed(2)} → $${(margin * CONFIG.autoCommitGainPct / 100).toFixed(2)}` };
  }
  if (CONFIG.autoCommitGainUSD > 0) return { threshold: CONFIG.autoCommitGainUSD, label: `$${CONFIG.autoCommitGainUSD}` };
  return null;
}
const autoCommitEnabled = () => CONFIG.autoCommitGainPct > 0 || CONFIG.autoCommitGainUSD > 0;

// Substitui o STOP_MARKET de uma posição por um noutro preço.
//
// `quantity` é OBRIGATÓRIO mesmo com closePosition (está na documentação do endpoint, e
// o motor recusa sem ele: "parameter quantity or stopPrice is must"). O /order/test
// aceita-o sem quantity — um falso positivo que escondeu isto durante cinco semanas.
//
// E uma posição só pode ter UM stop: colocar o novo antes de cancelar o antigo, que era
// o que esta função fazia para nunca ficar a descoberto, é recusado com "Position SL
// order already exists". O cancelReplace resolve as duas pontas — cancela e coloca numa
// operação atómica, sem a janela sem stop que um cancelar-primeiro abriria.
// STOP_ON_FAILURE: se o cancelamento falhar, não entra um segundo stop.
// Um stop que o BOT pôs fora do ratchet (guarda do tecto, break-even do webhook "tp")
// não é uma edição do utilizador: sem esta marca o ratchet lia-o como tal e passava a
// respeitar a distância dele — a do tecto de perda chega a 25% do preço.
function markBotStop(symbol, side, price) {
  const r = ratchets[targetKey(symbol, side)];
  if (r) { r.botSl = parseFloat(price); saveRatchets(); }
}

async function replaceStopLoss(symbol, pos, newSlPrice, oldOrderId) {
  const closeSide = pos.side === "Buy" ? "SELL" : "BUY";
  // Sem reduceOnly: a documentação proíbe combiná-lo com closePosition (e em hedge o
  // positionSide já garante que a ordem só reduz a posição daquele lado).
  const order = {
    symbol: toBingxSymbol(symbol), side: closeSide, positionSide: psideClose(pos.side),
    type: "STOP_MARKET", stopPrice: newSlPrice, quantity: String(pos.size),
    closePosition: "true", workingType: "CONTRACT_PRICE",
  };

  // Sem stop antigo não há nada para substituir — colocação normal.
  if (!oldOrderId) {
    await bxRequest("POST", "/openApi/swap/v2/trade/order", order);
    return;
  }

  const d = await bxRequest("POST", "/openApi/swap/v1/trade/cancelReplace", {
    ...order, cancelOrderId: String(oldOrderId), cancelReplaceMode: "STOP_ON_FAILURE",
  });
  // O bxRequest já rejeitou qualquer code != 0, por isso uma resposta sem os campos de
  // resultado é uma resposta aceite — não se inventa uma falha a partir de um campo que
  // a exchange não mandou (daria um aviso falso e um re-ancorar desnecessário).
  const cancelled = String(d?.cancelResult   ?? "SUCCESS").toUpperCase() === "SUCCESS";
  const placed    = String(d?.newOrderResult ?? "SUCCESS").toUpperCase() === "SUCCESS";
  if (placed) return;

  // Cancelou e não colocou: a posição está SEM stop, que é pior do que qualquer outra
  // falha possível aqui. Repor é mais urgente do que reportar — se a reposição também
  // falhar, o erro dela sobe e o aviso sai no Telegram.
  if (cancelled) {
    console.log(`  ⚠️  ${symbol}: stop antigo cancelado mas o novo falhou — a repor`);
    await bxRequest("POST", "/openApi/swap/v2/trade/order", order);
    return;
  }
  throw new Error(`cancelReplace recusado (cancelamento ${d?.cancelResult}, colocação ${d?.newOrderResult}) — stop mantido em $${pos.stopLoss}`);
}

// ATR para o passo mínimo do ratchet, em cache: o poller corre a cada 30s por posição,
// mas o ATR move-se à velocidade das velas — uma leitura por meia vela basta, e sem
// cache seriam 2 chamadas de klines por minuto por posição aberta.
const _atrCache = new Map();   // symbol → { value, at, interval }
async function ratchetAtr(symbol) {
  const interval = symbolState[symbol]?.lastInterval || CONFIG.candleInterval;
  const ttl = Math.max(60_000, ((parseInt(interval, 10) || 15) * 60_000) / 2);
  const hit = _atrCache.get(symbol);
  if (hit && hit.interval === interval && Date.now() - hit.at < ttl) return hit.value;
  try {
    const value = await fetchATR(symbol, interval);
    _atrCache.set(symbol, { value, at: Date.now(), interval });
    return value;
  } catch (e) {
    // Sem ATR o passo cai na fração da distância: pior, mas nunca bloqueia o ratchet.
    console.log(`  ⚠️  Ratchet ${symbol}: ATR indisponível (${e.message}) — passo pela distância`);
    _atrCache.set(symbol, { value: null, at: Date.now(), interval });
    return null;
  }
}

// Acompanha o lucro movendo o SL da posição, nunca para trás — o que a Bybit fazia
// nativamente e a BingX não faz (lá o trailing é uma ordem à parte que deixa o stop
// visível parado). Corre sobre TODAS as posições abertas, incluindo as abertas à mão
// na app, porque lê o SL da API em vez de depender de estado interno.
async function ratchetStops(positions) {
  if (!CONFIG.trailRatchetEnabled || CONFIG.paperTrading) return;
  const liveKeys = new Set(positions.map(p => targetKey(p.symbol, p.side)));
  for (const k of Object.keys(ratchets)) if (!liveKeys.has(k)) delete ratchets[k];

  for (const p of positions) {
    const key = targetKey(p.symbol, p.side);
    // Ocupado (alerta/comando a meio neste par)? Salta esta volta: a leitura do SL feita
    // no início do tick pode já estar desatualizada. Tenta de novo no tick seguinte.
    if (symbolBusy(p.symbol)) { console.log(`  ⏭ Ratchet ${key}: símbolo ocupado — fica para o próximo tick`); continue; }
    await withSymbolLock(p.symbol, async () => {
    try {
      // Protecções não lidas neste tick (openOrders falhou): não é "sem stop" — apagar a
      // âncora aqui deitava fora a distância e a marca de água por causa de um blip.
      if (!p.protKnown) return;
      // Sem SL não há nada para mover — e o bot não cria stops por iniciativa própria.
      // O registo NÃO se apaga: editar na app é cancelar + recriar, e um tick pelo meio
      // deitava fora o melhor preço da posição.
      if (!(p.markPrice > 0)) return;
      if (!(p.stopLoss > 0)) {
        const r = ratchets[key];
        if (r) {
          const best = p.side === "Buy" ? Math.max(r.extreme ?? p.markPrice, p.markPrice) : Math.min(r.extreme ?? p.markPrice, p.markPrice);
          if (best !== r.extreme) { r.extreme = best; saveRatchets(); }
        }
        return;
      }
      if (nonCryptoBlocked(p.symbol)) return;

      const { tickSize } = await getInstrumentInfo(p.symbol);
      const isLong = p.side === "Buy";
      let rec = ratchets[key];

      // Âncora: primeira vez que vemos este SL, ou o utilizador mexeu nele na app.
      const tol    = Math.max(tickSize || 0, 1e-12) / 2;
      const changed = rec && Math.abs(p.stopLoss - rec.sl) > tol;
      // Mudou porque o bot o pôs (guarda, break-even)? Então não é escolha do utilizador:
      // ancora como um stop novo e segue as regras normais.
      const byBot  = changed && rec.botSl != null && Math.abs(p.stopLoss - rec.botSl) <= tol;
      const edited = changed && !byBot;
      // Entrada diferente = reforço, ou posição fechada e reaberta entre dois ticks: o
      // melhor preço antigo já não é desta entrada.
      const reentered = rec && rec.avg != null && Math.abs(p.avgPrice - rec.avg) > Math.abs(rec.avg) * 1e-5;
      if (!rec || changed || reentered) {
        // A distância a manter é a que o UTILIZADOR escolheu — não o lucro que a posição
        // já tem. Ao ver o stop pela primeira vez (posição aberta à mão, estado perdido
        // num redeploy), o intervalo até ao preço ATUAL inclui todo o ganho acumulado:
        // ancorar nele dava um trailing tão largo quanto o ganho, e o stop ficava parado
        // à espera de um extremo ainda melhor. O intervalo da ENTRADA ao stop é o risco
        // que ele definiu ao abrir, e não depende do instante em que o bot olha.
        // Numa edição na app é o inverso: o intervalo até ao melhor preço é a intenção nova.
        const better  = (x, y) => isLong ? Math.max(x, y) : Math.min(x, y);
        const keep    = edited && !reentered;
        // Numa edição o melhor preço da posição mantém-se: recomeçar no preço do momento
        // fazia de cada ressalto um "avanço novo", e o bot desfazia a edição.
        const extreme = keep ? better(rec.extreme ?? p.markPrice, p.markPrice) : p.markPrice;
        const start   = keep ? extreme : reentered ? better(p.avgPrice, p.markPrice) : p.avgPrice;
        const byMark  = Math.abs((keep ? extreme : p.markPrice) - p.stopLoss);
        const byEntry = Math.abs(p.avgPrice  - p.stopLoss);
        // O mínimo dos dois nunca propõe um stop pior do que o que já lá está.
        const dist    = (edited || !(byEntry > 0)) ? byMark : Math.min(byEntry, byMark);
        // base/ref servem a fase A: o stop de onde parte para o break-even, e o preço a
        // partir do qual se mede o avanço. Ao ver a posição pela primeira vez o avanço
        // conta desde a entrada (o ganho já feito é da posição); numa edição na app conta
        // desde o preço desse instante — senão um stop alargado de propósito saltava logo
        // para o break-even com o avanço que já existia antes da edição.
        // moved: melhor preço já usado para mover (ou à data da edição) — só um melhor
        // do que esse volta a mexer no stop. atr: fixo enquanto a entrada for a mesma.
        const atr0 = ((keep || byBot) && rec.atr > 0) ? rec.atr : await ratchetAtr(p.symbol);
        // userDist: numa edição do utilizador, a distância que ele escolheu entre o stop e o
        // melhor preço. A partir daí o stop só acompanha a essa distância — nunca mais perto.
        rec = { dist, sl: p.stopLoss, extreme, base: p.stopLoss, ref: start, moved: start, avg: p.avgPrice, atr: atr0 > 0 ? atr0 : null,
                userDist: keep ? byMark : null };
        ratchets[key] = rec;
        saveRatchets();
        console.log(`  🪜 ${key}: SL ancorado em $${p.stopLoss} (distância $${dist.toFixed(8).replace(/\.?0+$/, "")}${keep ? ", editado na app — respeita esta distância" : byBot ? ", colocado pelo bot" : ""})`);
        return;   // só ancora neste tick; move a partir do próximo
      }

      // Marca de água: o melhor preço ATINGIDO, não o preço do momento. Guardada, por
      // isso uma retracção a seguir a um redeploy já não reabre a distância ancorada.
      const prevExtreme = rec.extreme ?? p.markPrice;
      rec.extreme = isLong ? Math.max(prevExtreme, p.markPrice) : Math.min(prevExtreme, p.markPrice);
      // Registo gravado por uma versão anterior: parte do melhor preço que ela conhecia.
      const legacy = rec.moved == null;
      if (legacy) { rec.moved = prevExtreme; rec.avg = p.avgPrice; }
      if (legacy || rec.extreme !== prevExtreme) saveRatchets();

      // Portão do lucro. Numa posição A PERDER, apertar o stop não trava ganho nenhum —
      // só aproxima a saída. A marca de água continua a ser registada acima, para o
      // primeiro movimento já partir do melhor preço atingido quando o lucro chegar.
      const act      = Math.abs(p.avgPrice) * CONFIG.trailRatchetActivatePct;
      const inProfit = isLong ? p.markPrice > p.avgPrice + act : p.markPrice < p.avgPrice - act;
      if (!inProfit) {
        // Uma vez por entrada em perda, não a cada 30s.
        if (!rec.waiting) {
          rec.waiting = true;
          saveRatchets();
          console.log(`  ⏸ Ratchet ${key}: a perder (preço ${p.markPrice} vs entrada ${p.avgPrice}) — stop fica em ${p.stopLoss}`);
        }
        return;
      }
      if (rec.waiting) { rec.waiting = false; saveRatchets(); }

      // Registos gravados antes das duas fases não têm base/ref: trata-os como uma
      // primeira âncora (stop atual, avanço desde a entrada).
      if (rec.base == null || rec.ref == null) { rec.base = p.stopLoss; rec.ref = p.avgPrice; saveRatchets(); }

      // Só um melhor preço novo mexe no stop. Fica "por usar" até o stop andar mesmo, por
      // isso uma falha da API ou um passo curto não o perdem.
      if (isLong ? rec.extreme <= rec.moved : rec.extreme >= rec.moved) return;

      // ATR da posição, não o do momento: um ATR a encolher aproximava o stop sem o preço
      // ter avançado.
      if (!(rec.atr > 0)) {
        const a = await ratchetAtr(p.symbol);
        if (a > 0) { rec.atr = a; saveRatchets(); }
      }
      const atr   = rec.atr;
      let   phase = "dist";
      let   desiredNum;
      if (rec.userDist > 0) {
        // O utilizador escolheu a distância: acompanha o melhor preço a essa distância,
        // sem break-even nem ATR. Para apertar, ele edita de novo.
        phase = "user";
        desiredNum = isLong ? rec.extreme - rec.userDist : rec.extreme + rec.userDist;
      } else if (atr > 0) {
        // Break-even a sério: cobre a comissão de entrada e a de saída.
        const fees = await getCommissionRates();
        const rt   = (Number.isFinite(fees.maker) ? fees.maker : 0.0002) + (Number.isFinite(fees.taker) ? fees.taker : 0.0005);
        const be    = isLong ? p.avgPrice * (1 + rt) : p.avgPrice * (1 - rt);
        const trail = isLong ? rec.extreme - CONFIG.trailRatchetAtr * atr : rec.extreme + CONFIG.trailRatchetAtr * atr;
        const atBe  = isLong ? p.stopLoss >= be : p.stopLoss <= be;
        if (atBe) {
          phase = "atr";
          desiredNum = trail;
        } else {
          // Fase A: interpola do stop de partida até ao break-even, proporcional ao avanço.
          // O avanço conta só para lá da entrada. Uma âncora feita com a posição a perder
          // (edição na app, ou o stop total a substituir o parcial que o código antigo
          // seguia) tinha a referência abaixo da entrada: a recuperação até à entrada
          // contava como avanço, e o stop saltava para o break-even no primeiro tick em
          // lucro — colado ao preço, a sair à primeira oscilação.
          const ref = isLong ? Math.max(rec.ref, p.avgPrice) : Math.min(rec.ref, p.avgPrice);
          const run = Math.max(0, isLong ? rec.extreme - ref : ref - rec.extreme);
          const f   = CONFIG.trailBeAtr > 0 ? Math.min(1, run / (CONFIG.trailBeAtr * atr)) : 1;
          phase = f >= 1 ? "be" : "toBe";
          desiredNum = rec.base + (be - rec.base) * f;
          // Folga mínima ao melhor preço enquanto não está no break-even: com o stop inicial
          // longe (BTC 22-11: 11,6 ATR), a interpolação levava-o para junto da entrada com
          // +0,5 ATR de avanço — dentro do ruído, e saía a perder antes de o preço correr.
          if (CONFIG.trailBeGapAtr > 0) {
            const cap = isLong ? rec.extreme - CONFIG.trailBeGapAtr * atr : rec.extreme + CONFIG.trailBeGapAtr * atr;
            if (isLong ? desiredNum > cap : desiredNum < cap) { desiredNum = cap; phase = "toBe"; }
          }
          // Já chegou ao break-even e o trailing de ATR vai à frente: fica o melhor.
          if (f >= 1 && (isLong ? trail > desiredNum : trail < desiredNum)) { desiredNum = trail; phase = "atr"; }
        }
      } else {
        desiredNum = isLong ? rec.extreme - rec.dist : rec.extreme + rec.dist;
      }
      const improves   = isLong ? desiredNum > p.stopLoss : desiredNum < p.stopLoss;
      if (!improves) return;   // sem extremo novo — o stop NÃO recua

      // Passo máximo: no máximo K da distância entre o stop e o preço, por movimento.
      let stepCapped = false;
      const K = CONFIG.trailMaxStepFrac;
      if (K > 0 && K < 1) {
        const lim = p.stopLoss + K * (p.markPrice - p.stopLoss);
        if (isLong ? desiredNum > lim : desiredNum < lim) { desiredNum = lim; stepCapped = true; }
      }

      // Folga mínima em dinheiro: entre fechar agora e sair no SL ficam sempre ≥ X USDT.
      // Por cada unidade de preço, a diferença líquida é qty × (1 − taker) num long e
      // qty × (1 + taker) num short (a saída no SL paga a comissão sobre outro preço).
      let gapCapped = false;
      if (CONFIG.trailMinGapUsd > 0 && p.size > 0) {
        const { taker } = await getCommissionRates();
        const tk  = Number.isFinite(taker) ? taker : 0.0005;
        const per = p.size * (isLong ? 1 - tk : 1 + tk);
        const lim = isLong ? p.markPrice - CONFIG.trailMinGapUsd / per : p.markPrice + CONFIG.trailMinGapUsd / per;
        if (isLong ? desiredNum > lim : desiredNum < lim) {
          desiredNum = lim; gapCapped = true;
          if (isLong ? desiredNum <= p.stopLoss : desiredNum >= p.stopLoss) {
            console.log(`  ⏸ Ratchet ${key}: o SL ficaria a menos de $${CONFIG.trailMinGapUsd} do PnL atual — stop mantido em ${p.stopLoss}`);
            return;
          }
        }
      }

      // O stop tem de ficar do lado protetor do preço atual. Com a marca de água
      // guardada o preço pode estar longe dela (retracção, reinício depois de um
      // extremo), e extremo ± distância cairia do lado errado do mercado — um stop que
      // dispara no instante em que é colocado, fechando a posição a mercado.
      const guard = Math.max(tickSize || 0, 1e-12);
      if (isLong ? desiredNum >= p.markPrice - guard : desiredNum <= p.markPrice + guard) {
        console.log(`  ⏭ Ratchet ${key}: $${formatPrice(desiredNum, p.symbol)} cairia do lado errado de $${formatPrice(p.markPrice, p.symbol)} — stop mantido`);
        return;
      }

      // Só mexe quando a melhoria é significativa, senão seria cancelar+repor a cada tick.
      // O ATR é a medida que conhece o par: uma fração da distância não sabe nada dele, e
      // 10% de uma distância de 115 dão 11 USD — que o BTC faz de máximo novo por acidente
      // num minuto. A fração da distância só vale quando não há ATR.
      const minStep = Math.max(tickSize || 0, atr > 0 ? atr * CONFIG.trailRatchetMinStepAtr : rec.dist * CONFIG.trailRatchetMinStepPct);
      if (Math.abs(desiredNum - p.stopLoss) < minStep) return;

      const newSl = roundToTick(desiredNum, tickSize);
      if (parseFloat(newSl) === p.stopLoss) return;

      await replaceStopLoss(p.symbol, p, newSl, p.slOrderId);
      const from = p.stopLoss;
      rec.sl = parseFloat(newSl);
      rec.moved = rec.extreme;
      _ratchetFail.delete(key);
      saveRatchets();

      // Os parciais ficam onde o utilizador os pôs — o ratchet só move o total. Quando o
      // total passa um parcial, esse parcial já não dispara antes dele: deixa de contar.
      const parts   = p.partialStops || [];
      const passed  = parts.filter(x => isLong ? rec.sl >= x.price : rec.sl <= x.price);
      const partTxt = parts.length
        ? `\n🧩 Parcia${parts.length > 1 ? "is" : "l"} mantido${parts.length > 1 ? "s" : ""}: ${parts.map(x => `$${formatPrice(x.price, p.symbol)} (${x.qty})`).join(", ")}` +
          (passed.length ? ` — o total já passou ${passed.length > 1 ? "estes" : "este"}: não dispara${passed.length > 1 ? "m" : ""} antes dele` : "")
        : "";
      // Travou lucro? (stop já do lado bom da entrada)
      const locked = isLong ? rec.sl > p.avgPrice : rec.sl < p.avgPrice;
      // Quanto vale o stop novo se disparar (e quanto valia o antigo), com as comissões.
      const feesV  = await getCommissionRates();
      const qOld   = totalStopQty(p, from).qty, qNew = totalStopQty(p, rec.sl).qty;
      const vOld   = stopValue(p, from, qOld, feesV), vNew = stopValue(p, rec.sl, qNew, feesV);
      // O stop no break-even arredondado ao tick dá ±cêntimos: isso é "no break-even".
      const atBe   = Math.abs(vNew) < 0.005;
      const valTxt = `\n${atBe ? "🟰" : vNew > 0 ? "💰" : "⚠️"} Se disparar: <b>${atBe ? "≈ $0.00" : fmtUsd(vNew)}</b> ${atBe ? "(no break-even)" : vNew > 0 ? "(já além do break-even)" : "(ainda do lado da perda)"} — antes ${Math.abs(vOld) < 0.005 ? "≈ $0.00" : fmtUsd(vOld)}${qNew < p.size ? ` <i>(${qNew} que sobra depois dos parciais)</i>` : ""}`;
      console.log(`  🪜 ${key}: SL $${from} → $${newSl} (preço $${p.markPrice}${locked ? ", lucro travado" : ""})`);
      await sendTelegram(
        `🪜 <b>Bot v3 ${p.symbol}</b> ${isLong ? "LONG" : "SHORT"} — SL${parts.length ? " total" : ""} acompanhou o lucro\n` +
        `$${formatPrice(from, p.symbol)} → <b>$${newSl}</b> | preço $${formatPrice(p.markPrice, p.symbol)} | entrada $${formatPrice(p.avgPrice, p.symbol)}\n` +
        (phase === "user" ? `📏 A tua distância: $${formatPrice(rec.userDist, p.symbol)} do melhor preço ($${formatPrice(rec.extreme, p.symbol)})`
        : phase === "atr"  ? `🔒 Ganho travado — a seguir o melhor preço a ${CONFIG.trailRatchetAtr} × ATR ($${formatPrice(CONFIG.trailRatchetAtr * atr, p.symbol)})`
        : phase === "be"  ? `🟰 Stop no break-even (cobre as comissões)`
        : phase === "toBe" ? `⏩ A caminho do break-even — chega lá com +${CONFIG.trailBeAtr} × ATR a favor`
        : locked ? `🔒 Stop já em lucro — ganho travado` : `Ainda do lado da perda (falta $${Math.abs(rec.sl - p.avgPrice).toFixed(8).replace(/\.?0+$/, "")} para breakeven)`) +
        (stepCapped ? `\n🐢 Passo limitado a ${Math.round(K * 100)}% da distância ao preço` : "") +
        (gapCapped ? `\n💵 Parou a $${CONFIG.trailMinGapUsd} do PnL atual (folga mínima)` : "") +
        valTxt + partTxt
      );
    } catch (e) {
      console.log(`  ⚠️  Ratchet ${key}: ${e.message}`);
      // Esta falha era SÓ para o console — e assim um stop que nunca se mexeu parece um
      // stop que não precisou de se mexer. Avisa uma vez por motivo, não a cada 30s.
      if (_ratchetFail.get(key) !== e.message) {
        _ratchetFail.set(key, e.message);
        await sendTelegram(
          `⚠️ <b>Bot v3 ${prettySymbol(p.symbol)}</b> ${p.side === "Buy" ? "LONG" : "SHORT"} — o SL NÃO acompanhou o lucro\n` +
          `<code>${e.message}</code>\n` +
          `O stop ficou em $${formatPrice(p.stopLoss, p.symbol)}. Vou continuar a tentar a cada ${CONFIG.positionPollMs / 1000}s.`
        );
      }
    }
    });
  }
}

// Guardas de posição manual — três avisos sobre posições que o resto do bot não vê:
//   1. sem stop há mais de GUARD_NAKED_MINUTES (e, só com GUARD_AUTO_STOP, coloca-o);
//   2. reforço em perda: a posição cresceu e o preço médio piorou;
//   3. a caminho da liquidação: falta ≤50% / ≤25% do caminho entrada→liquidação.
// Por omissão só avisa. O único gesto que pode fazer é COLOCAR um stop (auto-stop);
// nunca fecha uma posição, nem coloca um stop que dispararia no instante.
async function guardPositions(positions) {
  if (!CONFIG.guardEnabled || CONFIG.paperTrading) return;
  const now = Date.now();
  // Tecto por posição: X% do notional à entrada, nunca acima de GUARD_MAX_LOSS_USD.
  const capFor = p => {
    const pct = CONFIG.guardMaxLossPct;
    const byPct = pct > 0 && p.avgPrice > 0 && p.size > 0 ? pct * p.avgPrice * p.size : Infinity;
    return Math.min(CONFIG.guardMaxLossUsd > 0 ? CONFIG.guardMaxLossUsd : Infinity, byPct);
  };
  let dirty = false;
  const live = new Set(positions.map(p => targetKey(p.symbol, p.side)));
  for (const k of Object.keys(guards)) if (!live.has(k)) { delete guards[k]; dirty = true; }

  for (const p of positions) {
    const key    = targetKey(p.symbol, p.side);
    const isLong = p.side === "Buy";
    const head   = `<b>Bot v3 ${prettySymbol(p.symbol)}</b> ${isLong ? "LONG" : "SHORT"}`;
    const px     = v => `$${formatPrice(v, p.symbol)}`;
    const liq    = p.liquidationPrice;
    const liqTxt = liq > 0 && p.markPrice > 0
      ? `liquidação ${px(liq)} (a ${(100 * Math.abs(p.markPrice - liq) / p.markPrice).toFixed(2)}% do preço)`
      : "sem preço de liquidação";
    const cap    = capFor(p);
    let g = guards[key];
    if (!g) { g = guards[key] = { size: p.size, avg: p.avgPrice, losingAdds: 0, liqLevel: 0 }; dirty = true; }
    try {
      // ── 2. Reforço em perda ──────────────────────────────────────────────────────
      // O preço médio só piora quando a entrada nova foi feita a pior preço do que a
      // média — isto é, com a posição em perda nesse ponto.
      const grew  = p.size > g.size * 1.0005;
      const worse = isLong ? p.avgPrice < g.avg : p.avgPrice > g.avg;
      if (grew && worse) {
        g.losingAdds = (g.losingAdds || 0) + 1;
        // Uma limite que enche aos bocados aparece em vários ticks: um aviso por 2 min.
        if (now - (g.addAlertAt || 0) > 120_000) {
          g.addAlertAt = now;
          console.log(`  🛡 Guarda ${key}: reforço em perda #${g.losingAdds} (${g.size} → ${p.size})`);
          await sendTelegram(
            `⚠️ ${head} — reforço em perda (#${g.losingAdds} nesta posição)\n` +
            `Tamanho ${g.size} → <b>${p.size}</b> | notional $${(p.size * p.markPrice).toFixed(0)}\n` +
            `Preço médio ${px(g.avg)} → ${px(p.avgPrice)} | PnL ${fmtUsd(p.unrealizedPnl)}\n` +
            `${p.protKnown ? (p.stopLoss > 0 ? `🛡 Stop em ${px(p.stopLoss)}` : "🚨 SEM STOP") + " | " : ""}${liqTxt}`
          );
        }
      }
      if (p.size !== g.size || p.avgPrice !== g.avg) { g.size = p.size; g.avg = p.avgPrice; dirty = true; }

      // ── 3. A caminho da liquidação ───────────────────────────────────────────────
      if (liq > 0 && p.avgPrice > 0 && p.markPrice > 0) {
        const span  = Math.abs(p.avgPrice - liq);
        const left  = isLong ? p.markPrice - liq : liq - p.markPrice;
        const frac  = span > 0 ? left / span : 1;
        const level = frac <= CONFIG.guardLiqCrit ? 2 : frac <= CONFIG.guardLiqWarn ? 1 : 0;
        const prev  = g.liqLevel || 0;
        if (level > prev) {
          g.liqLevel = level; dirty = true;
          console.log(`  🛡 Guarda ${key}: falta ${(100 * frac).toFixed(0)}% do caminho até à liquidação`);
          await sendTelegram(
            `${level === 2 ? "🚨" : "⚠️"} ${head} — falta ${Math.max(0, 100 * frac).toFixed(0)}% do caminho até à liquidação\n` +
            `Preço ${px(p.markPrice)} | entrada ${px(p.avgPrice)} | ${liqTxt}\n` +
            `PnL ${fmtUsd(p.unrealizedPnl)}${p.protKnown ? ` | ${p.stopLoss > 0 ? `stop em ${px(p.stopLoss)}` : "SEM STOP"}` : ""}\n` +
            `<i>Em margem cruzada, uma liquidação arrasta as outras posições.</i>`
          );
        } else if (level < prev) {
          // Histerese: só desarma com folga, senão um preço a oscilar no limiar repetia o aviso.
          const thr = prev === 2 ? CONFIG.guardLiqCrit : CONFIG.guardLiqWarn;
          if (frac > thr * 1.2) { g.liqLevel = level; dirty = true; }
        }
      }

      // ── 1. Sem stop ──────────────────────────────────────────────────────────────
      if (!p.protKnown) continue;   // protecções não lidas neste tick — não é "sem stop"
      if (p.stopLoss > 0) {
        if (g.nakedSince) { g.nakedSince = null; g.nakedAlertAt = null; dirty = true; }
        // Tem stop, mas vale mais do que o tecto. Avisa uma vez; volta a avisar só se o stop
        // ficar ainda mais longe (o ratchet a apertá-lo passo a passo não repete o aviso),
        // e rearma quando o stop volta para dentro do tecto.
        const slLoss = (isLong ? p.avgPrice - p.stopLoss : p.stopLoss - p.avgPrice) * p.size;
        if (!Number.isFinite(cap)) continue;
        const warnedPx = typeof g.capWarned === "number" ? g.capWarned : null;
        const further  = warnedPx == null || (isLong ? p.stopLoss < warnedPx : p.stopLoss > warnedPx);
        if (slLoss <= cap && warnedPx != null) { g.capWarned = null; dirty = true; }
        if (slLoss > cap * 1.05 && further) {
          g.capWarned = p.stopLoss; dirty = true;
          const pctTxt = p.avgPrice * p.size > 0 ? ` (${(100 * slLoss / (p.avgPrice * p.size)).toFixed(1)}% do notional)` : "";
          await sendTelegram(
            `⚠️ ${head} — o stop em ${px(p.stopLoss)} vale ${fmtUsd(-slLoss)}${pctTxt}, acima do tecto de ${fmtUsd(-cap)}\n` +
            `Para o tecto ficaria em ${px(isLong ? p.avgPrice - cap / p.size : p.avgPrice + cap / p.size)}.`
          );
        }
        continue;
      }
      if (!Number.isFinite(cap)) continue;   // tecto desligado (USD e % a 0)
      if (!g.nakedSince) { g.nakedSince = now; dirty = true; }
      const due = now - g.nakedSince >= CONFIG.guardNakedMinutes * 60_000 &&
                  (!g.nakedAlertAt || now - g.nakedAlertAt >= CONFIG.guardRepeatMinutes * 60_000);
      if (!due) continue;

      // Onde ficaria o stop do tecto — ou, se a liquidação chega antes dele, um stop a
      // 15% do caminho entrada→liquidação antes dela (um stop sai ao preço de mercado;
      // uma liquidação entrega a margem toda).
      const capPx    = isLong ? p.avgPrice - cap / p.size : p.avgPrice + cap / p.size;
      const liqFirst = liq > 0 && (isLong ? capPx <= liq : capPx >= liq);
      // Posição pequena demais para perder o tecto e sem liquidação à vista: nada a guardar.
      if (!liqFirst && capPx <= 0) { g.nakedAlertAt = now; dirty = true; continue; }
      const { tickSize } = await getInstrumentInfo(p.symbol);
      const stopNum  = liqFirst ? (isLong ? liq + 0.15 * Math.abs(p.avgPrice - liq) : liq - 0.15 * Math.abs(p.avgPrice - liq)) : capPx;
      const stopStr  = roundToTick(stopNum, tickSize);
      const stopLoss = Math.abs(p.avgPrice - stopNum) * p.size;
      const tick     = Math.max(tickSize || 0, 1e-12);
      // O preço já passou o nível: um stop aí disparava no instante e fechava a mercado.
      const pastIt   = isLong ? p.markPrice <= stopNum + tick : p.markPrice >= stopNum - tick;
      const mins     = Math.round((now - g.nakedSince) / 60_000);
      const where    = liqFirst
        ? `A liquidação (${px(liq)}) chega ANTES do tecto de ${fmtUsd(-cap)}. Um stop antes dela: ${px(stopNum)} (${fmtUsd(-stopLoss)}).`
        : `Stop no tecto de ${fmtUsd(-cap)}: ${px(stopNum)}.`;

      g.nakedAlertAt = now; dirty = true;
      let placed = null, placeErr = null;
      if (CONFIG.guardAutoStop && !pastIt && !symbolBusy(p.symbol) && !nonCryptoBlocked(p.symbol)) {
        try {
          await withSymbolLock(p.symbol, () => replaceStopLoss(p.symbol, p, stopStr, null));
          markBotStop(p.symbol, p.side, stopStr);
          placed = stopStr;
        } catch (e) { placeErr = e.message; }
      }
      console.log(`  🛡 Guarda ${key}: sem stop há ${mins} min${placed ? ` — stop colocado em $${placed}` : ""}${placeErr ? ` — colocação falhou: ${placeErr}` : ""}`);
      await sendTelegram(
        `🚨 ${head} — SEM STOP${p.partialStops?.length ? " TOTAL" : ""} há ${mins} min\n` +
        (p.partialStops?.length ? `🧩 Só parcial: ${p.partialStops.map(x => `$${formatPrice(x.price, p.symbol)} (${x.qty} de ${p.size})`).join(", ")} — o resto da posição está a descoberto\n` : "") +
        `Tamanho ${p.size} | notional $${(p.size * p.markPrice).toFixed(0)} | entrada ${px(p.avgPrice)} | preço ${px(p.markPrice)}\n` +
        `PnL ${fmtUsd(p.unrealizedPnl)} | ${liqTxt}\n` +
        (placed   ? `🛡 <b>Stop colocado em $${placed}</b> (${fmtUsd(-stopLoss)}).`
        : placeErr ? `${where}\n❌ Não consegui colocá-lo: <code>${placeErr}</code>`
        : pastIt   ? `${where}\n⛔ O preço já passou esse nível — nenhum stop foi colocado; a decisão é tua.`
        :            `${where}${CONFIG.guardAutoStop ? "" : "\n<i>Só aviso: GUARD_AUTO_STOP=true para o bot o colocar.</i>"}`)
      );
    } catch (e) {
      console.log(`  ⚠️  Guarda ${key}: ${e.message}`);
    }
  }
  if (dirty) saveGuards();
}

// One positions fetch per tick serves three things: /target3 triggers, auto-commit
// thresholds and orphaned-target cleanup (a target whose position was closed by any
// other path — SL, opposite signal, /close3 — is dropped and reported, never left to
// fire on a future position that happens to reuse the same symbol/side).
async function checkAutoCommit() {
  const anyTargets = Object.keys(targets).length > 0;
  if ((!autoCommitEnabled() && !anyTargets && !CONFIG.trailRatchetEnabled && !CONFIG.guardEnabled) || CONFIG.paperTrading) return;
  try {
    const positions = await getAllOpenPositions();
    const openKeys  = new Set(positions.map(p => targetKey(p.symbol, p.side)));

    // SL a acompanhar o lucro. Antes dos encaixes: se o stop subiu, é esse o número que
    // protege a posição durante o resto do tick. Uma chamada extra a openOrders por tick.
    if (CONFIG.trailRatchetEnabled || CONFIG.guardEnabled) await attachProtections(positions);
    if (CONFIG.trailRatchetEnabled) await ratchetStops(positions);
    // Depois do ratchet: avisa sobre o que ficou — sem stop, reforçado em perda, perto
    // da liquidação. Usa a mesma leitura; não custa chamadas extra.
    await guardPositions(positions);

    // Órfãos: um target não deve sobreviver à posição. Mas também não deve morrer por
    // uma leitura falhada — uma lista vazia ou incompleta (blip da API, fecho parcial a
    // meio) apagaria targets de posições que estão bem vivas. Exige TARGET_MISSES_TO_DROP
    // leituras seguidas sem a posição antes de apagar.
    for (const [key, t] of Object.entries(targets)) {
      if (openKeys.has(key)) {
        if (t.misses) { t.misses = 0; saveTargets(); }
        continue;
      }
      t.misses = (t.misses || 0) + 1;
      if (t.misses < TARGET_MISSES_TO_DROP) {
        console.log(`  🚩 Target ${key}: posição não vista (${t.misses}/${TARGET_MISSES_TO_DROP}) — mantido. Abertas: ${[...openKeys].join(", ") || "nenhuma"}`);
        saveTargets();
        continue;
      }
      delete targets[key]; saveTargets();
      console.log(`  🚩 Target ${key} removido — posição ausente em ${TARGET_MISSES_TO_DROP} leituras. Abertas: ${[...openKeys].join(", ") || "nenhuma"}`);
      await sendTelegram(`🚩 <b>Bot v3 ${key.replace(":", " ")}</b> — target de ${fmtUsd(t.usd)} removido: a posição já não está aberta (fechou por outra via).`, t.chatId || null);
    }

    for (const p of positions) {
      // Ativos não-cripto não aceitam ordens via API — não vale a pena tentar de
      // minuto a minuto (encheria o Telegram de erros iguais)
      if (nonCryptoBlocked(p.symbol)) continue;
      // PnL lido no início do tick — se o par está ocupado (alerta a reverter, /close3…),
      // a decisão pode já não valer. Fica para o tick seguinte.
      if (symbolBusy(p.symbol)) continue;
      const sideArg = p.side === "Buy" ? "long" : "short";

      // /target3 — apaga ANTES de executar, para nunca disparar duas vezes sobre a mesma
      // posição; o valor segue para o commit, que o transporta para a re-entrada.
      const key = targetKey(p.symbol, p.side);
      const t   = targets[key];
      if (t && p.unrealizedPnl >= t.usd) {
        delete targets[key]; saveTargets();
        console.log(`\n🎯 [Target] ${p.symbol} ${p.side}: PnL $${p.unrealizedPnl.toFixed(2)} ≥ $${t.usd} — a encaixar`);
        // O valor vai explícito: foi apagado acima (para não disparar duas vezes) e o
        // commitSymbol já não o encontraria para o transportar para a re-entrada.
        await commitSymbol(p.symbol, t.chatId || null, "/target3", sideArg, t.usd);
        continue; // posição fechada — o auto-commit já não se aplica
      }

      const ac = autoCommitThreshold(p);
      if (ac && p.unrealizedPnl >= ac.threshold) {
        console.log(`\n💰 [Auto-commit] ${p.symbol} ${p.side}: PnL $${p.unrealizedPnl.toFixed(2)} ≥ ${ac.label} — a encaixar`);
        // passa o lado: em hedge, sem ele o commit podia acabar na posição errada
        await commitSymbol(p.symbol, null, "auto-commit", sideArg);
      }
    }
  } catch (e) {
    console.log(`  ⚠️  Auto-commit/target check: ${e.message}`);
  }
}

async function startTelegramPolling() {
  const token  = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = (process.env.TELEGRAM_CHAT_ID || "").trim();
  if (!token || !chatId) {
    console.log("⚠️  Telegram polling desativado — TELEGRAM_BOT_TOKEN ou TELEGRAM_CHAT_ID em falta");
    return;
  }

  let offset = 0;
  console.log(`📡 Telegram polling ativo — comandos: /pnl3, /pos3 | chat_id=${chatId}`);

  // Long-poll: o Telegram segura a ligação LONGPOLL_S segundos e responde vazio se não
  // houver mensagens — expirar é NORMAL, não é erro. O abort tem de dar folga generosa
  // para a latência de rede (antes: 25s de long-poll vs abort a 30s — 5s de margem,
  // insuficiente no Railway; o abort disparava, o retry abria um getUpdates novo e o
  // Telegram podia responder 409 Conflict, criando instabilidade em cadeia).
  const LONGPOLL_S  = 20;
  const ABORT_MS    = (LONGPOLL_S + 25) * 1000;  // 45s — margem larga
  let polling = false;                            // impede ciclos de poll sobrepostos

  const poll = async () => {
    if (polling) return;                          // já há um poll em curso
    polling = true;
    let nextDelay = 500;
    try {
      // Use POST to avoid URL-encoding issues with array parameters
      const res  = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ timeout: LONGPOLL_S, offset, allowed_updates: ["message"] }),
        signal:  AbortSignal.timeout(ABORT_MS),
      });
      const data = await res.json();

      if (!data.ok) {
        // 409 = outro processo a fazer polling com o mesmo token (deploy duplicado,
        // instância local a correr...). Vale a pena gritar: os comandos ficam a saltar
        // entre instâncias e as respostas parecem perder-se.
        if (/conflict/i.test(data.description || "")) {
          console.log(`[Telegram poll] ⚠️  CONFLITO: outro processo está a fazer polling com este token — verifica se há um deploy/instância duplicada`);
        } else {
          console.log(`[Telegram poll] erro: ${data.description}`);
        }
        nextDelay = 5000;
      } else {
        for (const update of data.result || []) {
          offset = update.update_id + 1;
          const msg    = update.message;
          const text   = (msg?.text || "").trim();
          const fromId = String(msg?.chat?.id || "").trim();

          // Only respond to messages from the configured chat
          if (fromId !== chatId) continue;
          if (!text.startsWith("/")) {
            // Texto livre só interessa quando o bot está à espera de um valor (/target3)
            if (pendingInput.has(fromId)) {
              console.log(`[Telegram input] ${text}`);
              handlePendingInput(text, fromId).catch((e) => console.log(`[Telegram input] erro: ${e.message}`));
            }
            continue;
          }
          // Um comando novo cancela qualquer pedido de valor pendente
          pendingInput.delete(fromId);

          console.log(`[Telegram cmd] ${text}`);
          handleTelegramCommand(text, fromId).catch((e) =>
            console.log(`[Telegram cmd] erro: ${e.message}`)
          );
        }
      }
    } catch (e) {
      // Timeout/abort do long-poll: esperado quando não há mensagens — reconecta já,
      // sem ruído nos logs. Nada se perde: o offset só avança com resposta recebida.
      const benign = e.name === "TimeoutError" || /aborted|timeout/i.test(e.message || "");
      if (!benign) console.log(`[Telegram poll] ${e.message} — a tentar novamente em 5s`);
      nextDelay = benign ? 300 : 5000;
    } finally {
      polling = false;
      setTimeout(poll, nextDelay);
    }
  };

  // Register bot commands so the "/" menu appears in Telegram
  fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ commands: [
      // A ordem desta lista é a ordem que o Telegram mostra no menu "/" — os dois
      // comandos mais usados ficam à cabeça.
      { command: "pos3", description: "📈 Posições abertas" },
      { command: "pnl3", description: "📊 PnL do dia" },
      { command: "stats7", description: "📈 PnL últimos 7 dias (gráfico)" },
      { command: "stats30", description: "📈 PnL últimos 30 dias (gráfico)" },
      { command: "stats365", description: "📈 PnL últimos 365 dias (por mês)" },
      { command: "fees3", description: "🧾 Taxas: maker vs taker e total pago" },
      { command: "commit3", description: "💰 Listar símbolos com ganho p/ encaixar (ou /commit3 SYMBOL)" },
      { command: "buy3", description: "🟢 Abrir LONG, passo a passo (ou /buy3 BTCUSDT 1000 market)" },
      { command: "sell3", description: "🔴 Abrir SHORT, passo a passo (ou /sell3 BTCUSDT 1000 market)" },
      { command: "prot3", description: "🛡 Definir/substituir SL e TPs de uma posição aberta" },
      { command: "close3", description: "✂️ Fechar posição (ou /close3 SYMBOL [qty] p/ parcial)" },
      { command: "target3", description: "🎯 Encaixar quando o PnL chegar a X (ou /target3 SYMBOL 20)" },
      { command: "wait3", description: "⏳ Ordens pendentes (por executar)" },
      { command: "closewait3", description: "✖️ Cancelar ordens pendentes (ou /closewait3 SYMBOL)" },
    ]}),
  }).catch(() => {});

  poll();
}

// ─── BingX helpers ───────────────────────────────────────────────────────────
// BingX Perpetual Futures API v2/v3 (open-api.bingx.com). Auth: HMAC-SHA256 over the
// raw "k=v&k=v&timestamp=..." parameter string, sent as &signature=..., with the API
// key in the X-BX-APIKEY header. Responses: { code: 0, msg, data }.
// Symbols use a dash (BTC-USDT); TradingView/state keep the dashless form (BTCUSDT),
// converted at the API boundary only.

// O MESMO ativo pode ter nomes diferentes nas duas exchanges: o que o TradingView/Bybit
// chama LITUSDT é LIGHTER-USDT na BingX. Sem tradução, o sinal falhava com
// "LIT-USDT is offline currently". SYMBOL_ALIASES mapeia os casos conhecidos:
//   SYMBOL_ALIASES=LITUSDT:LIGHTER-USDT,OUTRO:OUTRO-USDT
// A tradução é feita só na fronteira da API; o estado e as mensagens continuam a usar o
// nome que o TradingView envia, para os dois lados falarem a mesma língua.
const SYMBOL_ALIAS = new Map();   // TradingView → BingX
const SYMBOL_ALIAS_REV = new Map(); // BingX → TradingView
for (const pair of (process.env.SYMBOL_ALIASES || "LITUSDT:LIGHTER-USDT").split(",")) {
  const [tv, bx] = pair.split(":").map(x => (x || "").trim().toUpperCase());
  if (tv && bx) { SYMBOL_ALIAS.set(tv, bx); SYMBOL_ALIAS_REV.set(bx, tv); }
}

// Os ativos não-cripto têm um símbolo de API que ninguém escreve (NCFXGBP2USD-USDT) e um
// nome de exibição (displayName "GBPUSD-USDT") parecido com o ticker do TradingView
// ("GBPUSD"). Sem esta tradução o sinal falhava com "o par não existe na BingX (GBPUSD)".
// O mapa é construído a partir da lista de contratos (getContracts) e só é consultado
// quando o nome direto NÃO é um contrato — os pares cripto nunca passam por aqui.
const DISPLAY_ALIAS   = new Map(); // "GBPUSD" / "GBPUSDUSDT" / "GBPUSD-USDT" → "NCFXGBP2USD-USDT"
const CONTRACT_SYMBOLS = new Set();
function indexContracts(list) {
  CONTRACT_SYMBOLS.clear();
  DISPLAY_ALIAS.clear();
  for (const c of list) {
    const sym = String(c.symbol || "").toUpperCase();
    if (!sym) continue;
    CONTRACT_SYMBOLS.add(sym);
    if (!/^NC(SK|FX|SI|CO)/.test(sym)) continue;
    const disp = String(c.displayName || "").toUpperCase().replace(/\s+/g, "");
    if (!disp) continue;
    const base = disp.replace(/-USD[TC]$/, "");
    for (const k of [disp, disp.replace("-", ""), base]) {
      if (k && !DISPLAY_ALIAS.has(k)) DISPLAY_ALIAS.set(k, sym);
    }
  }
}

function toBingxSymbol(sym) {
  const s = String(sym || "").toUpperCase();
  const alias = SYMBOL_ALIAS.get(s);
  if (alias) return alias;
  let bx = s;
  if (!s.includes("-")) {
    if (s.endsWith("USDT")) bx = s.slice(0, -4) + "-USDT";
    else if (s.endsWith("USDC")) bx = s.slice(0, -4) + "-USDC";
  }
  if (CONTRACT_SYMBOLS.size && !CONTRACT_SYMBOLS.has(bx)) {
    const disp = DISPLAY_ALIAS.get(s) || DISPLAY_ALIAS.get(bx);
    if (disp) return disp;
  }
  return bx;
}
function fromBingxSymbol(sym) {
  const s = String(sym || "").toUpperCase();
  return SYMBOL_ALIAS_REV.get(s) || s.replace("-", "");
}

// BingX lista ativos NÃO-CRIPTO (ações, forex, índices, commodities) com prefixos
// NCSK/NCFX/NCSI/NCCO. A exchange REJEITA ordens nestes símbolos via OpenAPI quando a
// conta está em modo one-way:
//   "non-crypto symbol with one-way mode not support openapi and copy trade"
// O bot assume one-way em todo o lado (positionSide=BOTH, reversões, reduceOnly), por
// isso estes pares são bloqueados à entrada — com explicação — em vez de falharem com
// um erro opaco da API a meio de uma operação.
function isNonCryptoSymbol(symbol) {
  return /^NC(SK|FX|SI|CO)/i.test(toBingxSymbol(symbol));
}

// Nome legível: fromBingxSymbol tira o hífen (NCSKIBMR2USD-USDT → NCSKIBMR2USDUSDT),
// o que é ilegível nestes símbolos longos. Para mensagens, repõe a forma da exchange.
function prettySymbol(symbol) {
  return isNonCryptoSymbol(symbol) ? toBingxSymbol(symbol) : symbol;
}

// A recusa da BingX é específica do modo one-way ("non-crypto symbol with ONE-WAY MODE
// not support openapi"), por isso o bloqueio só se aplica nesse modo. Em hedge, estes
// pares são negociáveis via API e seguem o caminho normal — se a exchange ainda assim
// recusar, o erro dela é reportado como em qualquer outra ordem.
function nonCryptoBlocked(symbol) {
  return isNonCryptoSymbol(symbol) && POSITION_MODE !== "hedge";
}

const NON_CRYPTO_MSG = "a BingX não permite ordens em ativos não-cripto (ações/forex/índices) via API em modo ONE-WAY. Muda a conta para hedge mode na app da BingX, ou opera este par manualmente.";

// Nem todos os pares da Bybit/TradingView existem na BingX (ex.: LITUSDT não existe lá),
// e ~264 dos 1167 contratos estão listados mas FECHADOS à API (apiStateOpen=false).
// Validar contra a lista de contratos (em cache) evita gastar chamadas e devolve uma
// razão legível em vez do erro cru da exchange.
//   action: "open" para entradas, "close" para fechos (a BingX distingue os dois estados)
async function checkSymbolTradable(symbol, action = "open") {
  const bx = toBingxSymbol(symbol);
  let inst;
  try {
    inst = (await getContracts()).find(c => c.symbol === bx);
  } catch {
    return { ok: true }; // lista indisponível → não bloquear; a exchange que decida
  }
  if (!inst) return { ok: false, reason: `o par não existe na BingX (${bx})` };
  const state = action === "close" ? inst.apiStateClose : inst.apiStateOpen;
  if (String(state) !== "true") {
    return { ok: false, reason: `o par está offline para ${action === "close" ? "fechos" : "aberturas"} via API na BingX` };
  }
  return { ok: true };
}

function bxSignature(paramStr) {
  return crypto.createHmac("sha256", CONFIG.bingx.secretKey).update(paramStr).digest("hex");
}

// Signed request. `params` values are signed raw and URL-encoded on the wire.
// Os orderId da BingX têm 19 dígitos e passam de Number.MAX_SAFE_INTEGER (2^53). Com
// JSON.parse normal perdem precisão em silêncio — 2102857792339795968 vira
// ...796000 — e a partir daí TODA a consulta por id devolve "order not exist":
// o estado da ordem nunca é lido (sem deteção de fill, sem chase, sem fallback de
// breakout) e os cancelamentos por id falham. Ficam como STRING antes do parse.
// Só afeta inteiros com 16+ dígitos em posição de valor: timestamps têm 13.
function bxParse(text) {
  return JSON.parse(text.replace(/([:[,]\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
}

async function bxRequest(method, path, params = {}) {
  const p = { ...params, timestamp: Date.now() };
  const rawQs = Object.entries(p).map(([k, v]) => `${k}=${v}`).join("&");
  const encQs = Object.entries(p).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const url = `${CONFIG.bingx.baseUrl}${path}?${encQs}&signature=${bxSignature(rawQs)}`;
  const res  = await fetch(url, { method, headers: { "X-BX-APIKEY": CONFIG.bingx.apiKey } });
  const data = bxParse(await res.text());
  if (data.code !== undefined && data.code !== 0) {
    // 100410 = limite de frequência do endpoint. A mensagem traz o instante de
    // desbloqueio em epoch-ms; traduzi-lo evita a mensagem críptica no Telegram.
    if (data.code === 100410) {
      const m  = /(\d{13})/.exec(data.msg || "");
      const at = m ? parseInt(m[1]) : 0;
      const s  = at ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : null;
      throw new Error(`limite de frequência da BingX atingido${s !== null ? ` — desbloqueia em ~${s}s` : ""}. Aguarda e tenta de novo.`);
    }
    throw new Error(`BingX ${path}: ${data.msg || `code ${data.code}`}`);
  }
  return data.data;
}

// Public (unsigned) request.
async function bxPublic(path, params = {}) {
  const qs  = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const res = await fetch(`${CONFIG.bingx.baseUrl}${path}${qs ? `?${qs}` : ""}`);
  const data = bxParse(await res.text());
  if (data.code !== undefined && data.code !== 0) throw new Error(`BingX ${path}: ${data.msg || `code ${data.code}`}`);
  return data.data;
}

// Modo de posição da conta. O bot NÃO o força: a conta pode precisar de estar em hedge
// (dualSidePosition=true) — é o que a BingX exige para os ativos não-cripto — e forçar
// one-way no arranque revertia essa escolha a cada redeploy. Em vez disso, deteta-se o
// modo e adaptam-se as ordens.
//   one-way → positionSide=BOTH e reduceOnly nos fechos
//   hedge   → positionSide=LONG/SHORT; fecha-se enviando o lado oposto NO MESMO
//             positionSide (reduceOnly não se aplica)
let POSITION_MODE = "oneway"; // "oneway" | "hedge"

async function detectPositionMode() {
  try {
    const d = await bxRequest("GET", "/openApi/swap/v1/positionSide/dual", {});
    POSITION_MODE = String(d?.dualSidePosition) === "true" ? "hedge" : "oneway";
    console.log(`⚖️  Modo de posição BingX: ${POSITION_MODE === "hedge" ? "HEDGE (LONG/SHORT)" : "ONE-WAY (BOTH)"}`);
  } catch (e) {
    console.log(`⚠️  Não foi possível ler o modo de posição (${e.message}) — a assumir ${POSITION_MODE}`);
  }
  return POSITION_MODE;
}

// positionSide correto para uma ordem.
//   abertura: LONG para compras, SHORT para vendas
//   fecho:    o lado da POSIÇÃO a fechar (não o lado da ordem) — fechar um long é
//             SELL sobre positionSide=LONG
function psideOpen(action) {
  if (POSITION_MODE !== "hedge") return "BOTH";
  return /^b/i.test(String(action)) ? "LONG" : "SHORT";  // buy/Buy/BUY → LONG
}
function psideClose(positionSide) {
  if (POSITION_MODE !== "hedge") return "BOTH";
  return positionSide === "Sell" ? "SHORT" : "LONG";
}
// reduceOnly só é aceite em one-way; em hedge o fecho é implícito no positionSide.
function reduceOnlyFlag() {
  return POSITION_MODE === "hedge" ? {} : { reduceOnly: "true" };
}

async function setLeverage(symbol, lev) {
  // Clamp to the instrument maximum first (BingX rejects above-max without a parseable hint)
  try {
    const { maxLeverage } = await getInstrumentInfo(symbol);
    if (maxLeverage > 0 && lev > maxLeverage) {
      console.log(`  ⚠️  Leverage ${lev}x excede máximo ${maxLeverage}x para ${symbol} — a usar ${maxLeverage}x`);
      lev = maxLeverage;
    }
  } catch {}
  // O campo `side` deste endpoint segue o modo da conta: "BOTH" em one-way,
  // e apenas LONG/SHORT/ALL em hedge — "ALL" define os dois lados de uma vez.
  const side = POSITION_MODE === "hedge" ? "ALL" : "BOTH";
  await bxRequest("POST", "/openApi/swap/v2/trade/leverage", { symbol: toBingxSymbol(symbol), side, leverage: lev });
}

// Contract specs. BingX exposes precisions, not tick/step sizes — converted here.
// The contracts endpoint does NOT carry leverage limits (unlike Bybit's instruments-info),
// so maxLeverage comes from the signed leverage endpoint. Both are cached: the contracts
// list is a single large payload and getInstrumentInfo is called on every order path.
const _contractsCache = { list: null, at: 0 };
const _levCache = new Map(); // symbol → { max, at }
const CONTRACTS_TTL = 10 * 60 * 1000;
const LEV_TTL       = 60 * 60 * 1000;

async function getContracts() {
  if (_contractsCache.list && Date.now() - _contractsCache.at < CONTRACTS_TTL) return _contractsCache.list;
  const data = await bxPublic("/openApi/swap/v2/quote/contracts");
  _contractsCache.list = Array.isArray(data) ? data : [];
  _contractsCache.at   = Date.now();
  if (_contractsCache.list.length) indexContracts(_contractsCache.list);
  return _contractsCache.list;
}

// Taxas reais da BingX (o filtro de viabilidade usava 0.055% fixo — a taker da Bybit,
// herdada do v2). Primeiro a taxa da CONTA (getCommissionRates, reflete o nível VIP);
// se falhar, a taxa publicada no contrato; em último caso 0.05%/0.02%, a base da BingX.
async function getFeeRates(symbol) {
  const acct = await getCommissionRates();
  if (acct.taker > 0) return { taker: acct.taker, maker: acct.maker ?? 0.0002, source: "conta" };
  try {
    const inst = (await getContracts()).find(c => c.symbol === toBingxSymbol(symbol));
    const taker = parseFloat(inst?.takerFeeRate);
    const maker = parseFloat(inst?.makerFeeRate);
    if (taker > 0) return { taker, maker: maker >= 0 ? maker : 0.0002, source: "contrato" };
  } catch {}
  return { taker: 0.0005, maker: 0.0002, source: "padrão" };
}
const pct = r => `${+(r * 100).toFixed(4)}%`;

async function getMaxLeverage(symbol) {
  const bx     = toBingxSymbol(symbol);
  const cached = _levCache.get(bx);
  if (cached && Date.now() - cached.at < LEV_TTL) return cached.max;
  try {
    const d   = await bxRequest("GET", "/openApi/swap/v2/trade/leverage", { symbol: bx });
    const max = parseFloat(d?.maxLongLeverage ?? d?.maxLeverage ?? "0") || 0;
    _levCache.set(bx, { max, at: Date.now() });
    return max;
  } catch {
    return 0; // desconhecido → sem clamp (a BingX rejeita se for demais)
  }
}

async function getInstrumentInfo(symbol) {
  const bx   = toBingxSymbol(symbol);
  const inst = (await getContracts()).find(c => c.symbol === bx);
  if (!inst) return { minQty: 0.001, qtyStep: 0.001, maxLeverage: 0, tickSize: 0, minNotional: 0 };
  const qtyPrec   = parseInt(inst.quantityPrecision ?? 3);
  const pricePrec = parseInt(inst.pricePrecision    ?? 2);
  return {
    minQty:      parseFloat(inst.tradeMinQuantity ?? Math.pow(10, -qtyPrec)),
    qtyStep:     Math.pow(10, -qtyPrec),
    maxLeverage: await getMaxLeverage(symbol),   // não vem no contracts — endpoint próprio
    tickSize:    Math.pow(10, -pricePrec),
    minNotional: parseFloat(inst.tradeMinUSDT ?? "0"),  // ordem mínima em USDT
  };
}

// Keep old name as alias so existing callers still work
async function getInstrumentLotSize(symbol) {
  const { minQty, qtyStep } = await getInstrumentInfo(symbol);
  return { minQty, qtyStep };
}

// BingX kline intervals are strings ("1m","1h","4h","1d"...). TradingView sends minutes
// ("60") or D/W/M — map to the nearest supported BingX interval.
const BINGX_INTERVAL_MAP = { 1: "1m", 3: "3m", 5: "5m", 15: "15m", 30: "30m", 60: "1h", 120: "2h", 240: "4h", 360: "6h", 480: "8h", 720: "12h" };
const BINGX_MINUTES      = Object.keys(BINGX_INTERVAL_MAP).map(Number);

// Kept under the historical name — call sites resolve payload interval → exchange interval.
function toBingXInterval(tvInterval) {
  const str = String(tvInterval || "").toUpperCase();
  if (str === "D") return "1d";
  if (str === "W") return "1w";
  if (str === "M") return "1M";
  if (BINGX_INTERVAL_MAP[str] !== undefined) return BINGX_INTERVAL_MAP[str]; // minutos
  if (Object.values(BINGX_INTERVAL_MAP).includes(str.toLowerCase())) return str.toLowerCase(); // já no formato BingX
  const num = parseInt(str);
  if (isNaN(num)) return toBingXInterval(CONFIG.candleInterval); // fallback to config default
  const nearest = BINGX_MINUTES.reduce((a, b) => Math.abs(b - num) < Math.abs(a - num) ? b : a);
  console.log(`  ⚠️  Intervalo ${num}m não suportado pela BingX — a usar ${BINGX_INTERVAL_MAP[nearest]}`);
  return BINGX_INTERVAL_MAP[nearest];
}

// Fetch klines and normalize to the newest-first array-shape the math functions expect:
// [ [startTime, open, high, low, close, volume], ... ]
async function fetchKlinesBX(symbol, interval, limit) {
  const data = await bxPublic("/openApi/swap/v3/quote/klines", {
    symbol: toBingxSymbol(symbol), interval: toBingXInterval(interval), limit,
  });
  const list = (Array.isArray(data) ? data : [])
    .map(c => [parseInt(c.time), c.open, c.high, c.low, c.close, c.volume])
    .sort((a, b) => b[0] - a[0]); // newest first
  return list;
}

// Fetch current best bid and ask prices for a symbol.
async function fetchBidAsk(symbol) {
  const t = await bxPublic("/openApi/swap/v2/quote/bookTicker", { symbol: toBingxSymbol(symbol) });
  const book = t?.book_ticker || t; // some responses nest under book_ticker
  const bid = parseFloat(book?.bidPrice ?? book?.bid_price);
  const ask = parseFloat(book?.askPrice ?? book?.ask_price);
  if (!bid || !ask) throw new Error(`fetchBidAsk: sem dados de ticker para ${symbol}`);
  return { bid, ask };
}

// Query the status of an open/recent order.
// Returns a BingX-style status string ("New", "Filled", "PartiallyFilled", "Cancelled")
// so existing call sites keep working, or null on error.
async function getOrderStatus(symbol, orderId) {
  return (await getOrderInfo(symbol, orderId)).status;
}

// Estado + quantidade executada. { status: null } em caso de erro.
async function getOrderInfo(symbol, orderId) {
  try {
    const data = await bxRequest("GET", "/openApi/swap/v2/trade/order", { symbol: toBingxSymbol(symbol), orderId });
    const o  = data?.order || data || {};
    const st = o.status;
    let status;
    switch (st) {
      case "NEW": case "PENDING": status = "New"; break;
      case "FILLED": status = "Filled"; break;
      case "PARTIALLY_FILLED": status = "PartiallyFilled"; break;
      case "CANCELLED": case "CANCELED": status = "Cancelled"; break;
      case "EXPIRED": status = "Deactivated"; break;
      default: status = st ?? null;
    }
    return { status, executedQty: parseFloat(o.executedQty || "0") || 0 };
  } catch {
    return { status: null, executedQty: 0 };
  }
}

// Cancel an open order by orderId. Never throws: returns the BingX response on success,
// null on failure — callers that act on the outcome must check it (or use cancelConfirmed).
async function cancelOrder(symbol, orderId) {
  try {
    return (await bxRequest("DELETE", "/openApi/swap/v2/trade/order", { symbol: toBingxSymbol(symbol), orderId })) ?? {};
  } catch (e) {
    console.log(`  ⚠️  Cancelamento de ordem falhou: ${e.message}`);
    return null;
  }
}

// Cancela e devolve o estado FINAL real da ordem: { status, executedQty }.
// Um cancelamento falhado quase sempre quer dizer que a ordem ENCHEU entretanto — e
// agir como se tivesse sido cancelada (repor a limite, entrar a mercado) duplicava a
// posição. Por isso o resultado vem sempre da leitura da ordem, não do pedido de cancel.
//   status: "Cancelled" | "Filled" | "PartiallyFilled" | "New" | null (desconhecido)
//   executedQty > 0 com status "Cancelled" = encheu parcialmente antes do cancelamento
async function cancelConfirmed(symbol, orderId) {
  await cancelOrder(symbol, orderId);
  for (let i = 0; i < 2; i++) {
    const info = await getOrderInfo(symbol, orderId);
    if (info.status && info.status !== "New" && info.status !== "PartiallyFilled") return info;
    await new Promise(r => setTimeout(r, 700));   // o cancel pode ainda não ter assentado
  }
  return await getOrderInfo(symbol, orderId);
}

// Só é seguro agir como "não encheu nada" quando a ordem está confirmadamente
// cancelada e sem nenhuma quantidade executada.
function cleanlyCancelled(info) {
  return (info?.status === "Cancelled" || info?.status === "Deactivated") && !(info.executedQty > 0);
}

// Fetch candles from BingX and compute simple ATR(period).
// interval: TV/config interval — converted internally.
// If TradingView already sends "atr" in the payload, this function is skipped entirely.
async function fetchATR(symbol, interval) {
  const limit = CONFIG.atrPeriod + 1; // need one extra candle for the first prev-close
  const candles = await fetchKlinesBX(symbol, interval, limit);
  if (!candles || candles.length < CONFIG.atrPeriod + 1)
    throw new Error(`ATR: só ${candles?.length ?? 0} velas disponíveis (precisa de ${CONFIG.atrPeriod + 1})`);

  let trSum = 0;
  for (let i = 0; i < CONFIG.atrPeriod; i++) {
    const high      = parseFloat(candles[i][2]);
    const low       = parseFloat(candles[i][3]);
    const prevClose = parseFloat(candles[i + 1][4]);  // i+1 = older candle
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trSum += tr;
  }
  return trSum / CONFIG.atrPeriod;
}

// Fetch higher-timeframe candles and compute EMA(period) for trend direction.
// Returns the EMA value; caller compares to current price to determine trend.
async function fetchTrendEMA(symbol, interval, period) {
  const limit = period * 2; // extra candles for EMA warm-up
  const candles = await fetchKlinesBX(symbol, interval, limit);
  if (!candles || candles.length < period)
    throw new Error(`Trend EMA: só ${candles?.length ?? 0} velas (precisa de ${period})`);

  // newest-first — reverse to oldest-first for sequential EMA
  const closes = candles.map(c => parseFloat(c[4])).reverse();
  const k      = 2 / (period + 1);
  let ema      = closes[0]; // seed with oldest close
  for (let i = 1; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

// Returns whether hourUTC falls within [start, end) — handles overnight windows.
function isInTimeWindow(hourUTC, start, end) {
  if (start === null || end === null) return true;
  if (start <= end) return hourUTC >= start && hourUTC < end;
  return hourUTC >= start || hourUTC < end; // overnight: e.g. 22→6
}

// Fetch the 50-bar simple average of True Range (used as baseline for dynamic leverage).
// Requires ATR_PERIOD + 50 + 1 candles.
async function fetchATRAvg50(symbol, interval) {
  const avgPeriod = 50;
  const limit     = CONFIG.atrPeriod + avgPeriod + 1;
  const candles   = await fetchKlinesBX(symbol, interval, limit);
  if (!candles || candles.length < CONFIG.atrPeriod + 2)
    throw new Error(`ATRAvg50: só ${candles?.length ?? 0} velas`);
  // newest-first. Compute TR for each consecutive pair.
  const trs = [];
  for (let i = 0; i < candles.length - 1; i++) {
    const h = parseFloat(candles[i][2]), l = parseFloat(candles[i][3]), pc = parseFloat(candles[i + 1][4]);
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  // Long-term baseline = avg of all available TRs (atrPeriod + avgPeriod bars)
  return trs.reduce((a, b) => a + b, 0) / trs.length;
}

// Reduce leverage when ATR is elevated relative to its 50-bar baseline.
function calcDynamicLeverage(atr, avg50, baseLev) {
  const ratio = atr / avg50;
  if (ratio > 1.5) return Math.floor(baseLev * 0.5);
  if (ratio > 1.0) return Math.floor(baseLev * 0.75);
  return baseLev;
}

// Fetch best bid/ask and return spread as % of mid price.
async function fetchSpreadPct(symbol) {
  const { bid, ask } = await fetchBidAsk(symbol);
  const mid = (bid + ask) / 2;
  return { bid, ask, spreadPct: (ask - bid) / mid };
}

// Returns { currentVol, avgVol, ratio } for volume filter.
// currentVol = volume of the most recent completed bar; avgVol = mean of last `periods` bars.
async function fetchVolumeRatio(symbol, interval, periods) {
  const limit   = periods + 1; // +1 so candles[0] (possibly open bar) is excluded
  const candles = await fetchKlinesBX(symbol, interval, limit);
  if (!candles || candles.length < 2) throw new Error("Volume: candles insuficientes");
  // candles[0] = current (may be incomplete); candles[1..] = completed bars
  const completed  = candles.slice(1);
  const currentVol = parseFloat(completed[0][5]);
  const avgVol     = completed.reduce((s, c) => s + parseFloat(c[5]), 0) / completed.length;
  return { currentVol, avgVol, ratio: currentVol / avgVol };
}

// Background position timeout check — runs every 5 min when POSITION_TIMEOUT_HOURS > 0.
async function checkPositionTimeouts() {
  if (!CONFIG.positionTimeoutHours) return;
  const timeoutMs = CONFIG.positionTimeoutHours * 3_600_000;
  const now       = Date.now();
  for (const [sym, state] of Object.entries(symbolState)) {
    if (!state.positionOpenTime) continue;
    const elapsed = now - state.positionOpenTime;
    if (elapsed < timeoutMs) continue;
    if (symbolBusy(sym)) continue;   // operação em curso neste par — tenta na próxima volta
    try {
      const pos = await getOpenPosition(sym);
      if (!pos) { state.positionOpenTime = null; saveSymbolState(); continue; }
      const pnl = pos.unrealizedPnl;
      if (pnl >= CONFIG.positionTimeoutPnlMin && pnl <= CONFIG.positionTimeoutPnlMax) {
        const elapsedH = (elapsed / 3_600_000).toFixed(1);
        console.log(`\n⏰ Timeout — ${sym} aberto há ${elapsedH}h | PnL: $${pnl.toFixed(2)} — a fechar`);
        const result = await closePosition(sym, pos);
        console.log(`  ✅ Fechado por timeout — ${result.orderId}`);
        state.positionOpenTime = null;
        saveSymbolState();
        await sendTelegram(
          `⏰ <b>Bot v3 ${sym}</b> — Posição fechada por timeout\n` +
          `Aberta há ${elapsedH}h | PnL: $${pnl.toFixed(2)}\n` +
          `(PnL dentro de $${CONFIG.positionTimeoutPnlMin} a $${CONFIG.positionTimeoutPnlMax})`
        );
      }
    } catch (e) {
      console.log(`  ⚠️  Timeout check ${sym}: ${e.message}`);
    }
  }
}

// Volta a armar o target herdado na posição que a re-entrada acabou de abrir, fechando
// o ciclo "encaixa sempre que ganhar X". O valor é o mesmo, mas medido no PnL da posição
// NOVA (que começa em zero) — cada degrau da escada é um ganho fresco de X, não acumulado.
async function rearmCarriedTarget(sym, r, entryPrice) {
  if (!(r?.targetUsd > 0)) return;
  const key = targetKey(sym, r.action === "buy" ? "Buy" : "Sell");
  targets[key] = { usd: r.targetUsd, createdAt: Date.now(), chatId: r.targetChatId || null };
  saveTargets();
  console.log(`  🚩 ${key}: target de $${r.targetUsd} re-armado na posição re-aberta`);
  await sendTelegram(
    `🚩 <b>Bot v3 ${sym}</b> — target de ${fmtUsd(r.targetUsd)} re-armado\n` +
    `Herdado da posição encaixada. Mede o PnL da posição nova (entrada $${formatPrice(entryPrice, sym)}), a partir de zero.`,
    r.targetChatId || null
  );
}

// Procura no livro a ordem limite que corresponde a uma re-entrada cujo id deixou de
// ser reconhecido. Identifica-a pelo que a define: símbolo, lado, tipo LIMIT de abertura
// e preço (com tolerância de um tick). Devolve null se não estiver lá — nesse caso a
// ordem encheu ou foi cancelada, e o fluxo normal trata disso.
async function findRestingLimit(sym, r) {
  try {
    const data   = await bxRequest("GET", "/openApi/swap/v2/trade/openOrders", { symbol: toBingxSymbol(sym) });
    const orders = data?.orders || [];
    const wantSide  = r.action === "buy" ? "BUY" : "SELL";
    const wantPside = POSITION_MODE === "hedge" ? (r.action === "buy" ? "LONG" : "SHORT") : null;
    const { tickSize } = await getInstrumentInfo(sym);
    const tol = Math.max(tickSize || 0, 1e-12) * 1.5;
    return orders.find(o =>
      o.type === "LIMIT" &&
      String(o.side).toUpperCase() === wantSide &&
      (!wantPside || String(o.positionSide).toUpperCase() === wantPside) &&
      Math.abs(parseFloat(o.price || "0") - r.price) <= tol
    ) || null;
  } catch { return null; }
}

// Aproxima do mercado uma ordem limite de re-entrada que não encheu — o equivalente à
// "chase limit order" da BingX, mas com um travão: a ordem nunca cede mais do que
// COMMIT_CHASE_MAX_PCT da distância de pullback original. Perseguir até ao preço de
// saída seria re-entrar exatamente onde se vendeu: encaixava o ganho e pagava duas
// comissões para ficar na mesma posição — o problema que o /commit3 existe para evitar.
//
// Por passo, fecha COMMIT_CHASE_STEP_PCT do que falta até ao preço atual, no máximo
// COMMIT_CHASE_MAX_STEPS vezes, a cada COMMIT_CHASE_INTERVAL_MS.
// Ordem das operações: cancela PRIMEIRO e só coloca a nova se o cancelamento resultar —
// se a antiga encheu entretanto, o cancelamento falha e nada é reposto (o tick seguinte
// deteta o fill). O inverso arriscava duas ordens vivas ao mesmo tempo.
async function chaseReentryLimit(sym, state, slot, r, now) {
  // Watches antigas (sem as referências) não são perseguidas: sem exitPrice/pullbackDist
  // não há como saber quanta vantagem já foi cedida, e o travão deixaria de existir.
  if (!(r.exitPrice > 0) || !(r.pullbackDist > 0) || r.chaseDone) return;
  if ((r.chaseCount || 0) >= CONFIG.commitChaseMaxSteps) return;
  if (now - (r.lastChaseAt || r.createdAt) < CONFIG.commitChaseIntervalMs) return;

  const cur = await fetchCurrentPrice(sym);
  if (!cur) return;
  const isBuy = r.action === "buy";

  // Só faz sentido se o mercado estiver do lado ERRADO da limite (a afastar-se).
  // Se já estiver do lado certo, a ordem está prestes a encher — não lhe tocar.
  if (isBuy ? cur <= r.price : cur >= r.price) return;

  // Travão: o pior preço admissível, mantendo (1 − maxPct) da vantagem original
  const keep  = r.pullbackDist * (1 - CONFIG.commitChaseMaxPct);
  const bound = isBuy ? r.exitPrice - keep : r.exitPrice + keep;

  // O passo aponta ao TRAVÃO, não ao preço atual. Apontar ao preço é assintótico: uma
  // ordem de venda enche quando o preço a alcança, logo a limite tem de descer ABAIXO
  // do preço — e fechar 33% do que falta até ao preço nunca o cruza. Com o mercado
  // colado à ordem os passos ficam menores que um tick e o chase estagna (foi o que
  // aconteceu no BEAT: limite $0.1030, preço $0.1025, passo $0.00017).
  // O travão é a concessão máxima já aceite, por isso é o alvo certo — e continua a ser
  // aproximado por passos, não de uma vez.
  const { tickSize } = await getInstrumentInfo(sym);
  const next = r.price + (bound - r.price) * CONFIG.commitChaseStepPct;
  const nextStr = roundToTick(next, tickSize);

  // Já no travão (ou o passo não chega a mover um tick): pára de perseguir, mas mantém
  // a ordem no livro — ainda pode encher, e o fallback de breakout continua ativo.
  if (parseFloat(nextStr) === r.price || (isBuy ? parseFloat(nextStr) <= r.price : parseFloat(nextStr) >= r.price)) {
    r.chaseDone = true;
    saveSymbolState();
    console.log(`  🎣 ${sym} ${slot}: chase no limite (${(CONFIG.commitChaseMaxPct * 100).toFixed(0)}% do pullback cedido) — ordem mantida @ $${r.price}`);
    return;
  }

  const fin = await cancelConfirmed(sym, r.orderId);
  if (!cleanlyCancelled(fin)) {
    if (fin.status === "Cancelled" && fin.executedQty > 0) {
      // Encheu em parte e o resto foi cancelado: há posição (com o SL anexado à ordem),
      // mas mais pequena. Não se repõe nada — desarma a watch e avisa.
      delete state.reentries[slot];
      saveSymbolState();
      console.log(`  ⚠️  ${sym} ${slot}: chase — a limite encheu ${fin.executedQty} antes do cancelamento; watch removida`);
      await sendTelegram(`⚠️ <b>Bot v3 ${sym}</b> — re-entrada ${r.action.toUpperCase()} encheu parcialmente (${fin.executedQty} de ${r.qty}) @ $${formatPrice(r.price, sym)}\nO resto foi cancelado pelo chase; a posição parcial fica aberta.`);
    } else {
      // Encheu (o tick seguinte trata o fill) ou estado desconhecido — em ambos os casos
      // NÃO repor: uma limite nova por cima de uma que encheu duplicaria a posição.
      console.log(`  ⚠️  ${sym} ${slot}: chase abortado — a ordem está ${fin.status ?? "em estado desconhecido"}, não reposta`);
    }
    return;
  }

  let atr = null;
  try { atr = await fetchATR(sym, state.lastInterval || CONFIG.candleInterval); } catch {}
  try {
    const lim = await placeReentryLimit(sym, r.action, parseFloat(nextStr), r.leverage, atr, r.qty, r.hadSL !== false, r.tpPrice || null);
    const from = r.price;
    r.orderId     = lim.orderId;
    r.price       = parseFloat(lim.priceStr);
    r.qty         = lim.qty;
    r.chaseCount  = (r.chaseCount || 0) + 1;
    r.lastChaseAt = now;
    saveSymbolState();
    const cedido = Math.abs(r.price - r.origPrice) / r.pullbackDist * 100;
    console.log(`  🎣 ${sym} ${slot}: chase ${r.chaseCount}/${CONFIG.commitChaseMaxSteps} — limite $${from} → $${lim.priceStr} (preço $${cur}, ${cedido.toFixed(0)}% do pullback cedido)`);
    await sendTelegram(
      `🎣 <b>Bot v3 ${sym}</b> — re-entrada ${r.action.toUpperCase()} reajustada (${r.chaseCount}/${CONFIG.commitChaseMaxSteps})\n` +
      `Limite $${formatPrice(from, sym)} → <b>$${lim.priceStr}</b> | preço atual $${formatPrice(cur, sym)}\n` +
      `Cedido ${cedido.toFixed(0)}% do pullback (máx ${(CONFIG.commitChaseMaxPct * 100).toFixed(0)}%)` +
      (lim.slPrice ? ` | 🛡 SL $${lim.slPrice}` : "")
    );
  } catch (e) {
    // Cancelou mas não conseguiu repor — não há ordem nenhuma no livro. Desarma a watch
    // e avisa, em vez de deixar o estado a apontar para uma ordem que já não existe.
    delete state.reentries[slot];
    saveSymbolState();
    console.log(`  ❌ ${sym} ${slot}: chase cancelou a ordem mas falhou a repor: ${e.message}`);
    await sendTelegram(`❌ <b>Bot v3 ${sym}</b> — chase da re-entrada falhou\nA ordem antiga foi cancelada e a nova não passou: ${e.message}\n⚠️ Não há re-entrada pendente para este lado.`);
  }
}

// Background re-entry check — runs every 1 min. Handles two kinds of armed watch:
//   • "breakout" (auto, only when TRAILING_REENTRY_ENABLED=true): a position closed at
//     breakeven/profit by the trailing-stop arms a watch; re-enters when price breaks
//     back past the exit level (trend continuation).
//   • "pullback" (from the manual /commit3 command): re-enters when price retraces to a
//     target below/above the exit (buy the dip / sell the rip).
// Both: at most once per REENTRY_COOLDOWN_MS, expire after REENTRY_EXPIRY_HOURS, and are
// cancelled by an opposite-direction signal (see handleWebhook).
async function checkTrailingReentries() {
  const now = Date.now();

  for (const [sym, state] of Object.entries(symbolState)) {
    // Sem nada para vigiar, não vale a pena esperar pelo lock do símbolo
    if (!(CONFIG.trailingReentryEnabled && state.positionOpenTime) && reentryList(state).length === 0) continue;
    await withSymbolLock(sym, () => checkReentriesFor(sym, state, now));
  }
}

async function checkReentriesFor(sym, state, now) {
  {
    try {
      // ── 1) Auto-detect trailing-stop closure → arm breakout watch ─────────
      if (CONFIG.trailingReentryEnabled && state.positionOpenTime) {
        const pos = await getOpenPosition(sym);
        if (!pos) {
          state.positionOpenTime = null;
          const last = await getLastClosedPnl(sym);
          if (last && parseFloat(last.closedPnl) >= 0 && state.lastAction) {
            setReentry(state, state.lastAction, {
              type:            "breakout",
              action:          state.lastAction,
              level:           parseFloat(last.avgExitPrice),
              createdAt:       now,
              lastAttemptTime: 0,
            });
            console.log(`  🔁 ${sym}: posição fechada por trailing-stop @ $${last.avgExitPrice} (PnL $${parseFloat(last.closedPnl).toFixed(2)}) — a vigiar re-entrada ${state.lastAction.toUpperCase()} (breakout)`);
          }
          saveSymbolState();
        }
      }

      // ── 2) Check armed re-entry watches ──────────────────────────────────
      // Em hedge pode haver uma por lado (LONG e SHORT) — são independentes.
      for (const [slot, r] of reentryList(state)) {
        const kind = r.type || "breakout";

        // ── 2a) BingX limit re-entry (/commit3) — poll status ───────────────
        if (kind === "limit") {
          const expiryMs = CONFIG.reentryExpiryHours * 3_600_000;
          let status = null;
          try { status = await getOrderStatus(sym, r.orderId); } catch {}

          // Id não reconhecido pela BingX. Acontecia com todos os ids gravados antes da
          // correção do JSON.parse (perdiam precisão), e deixava a ordem à deriva: sem
          // estado, o chase, o fallback e a deteção de fill nunca corriam. Recupera-se
          // procurando a ordem real no livro pelo símbolo/lado/preço.
          if (status === null) {
            const found = await findRestingLimit(sym, r);
            if (found) {
              console.log(`  🔧 ${sym} ${slot}: orderId corrigido ${r.orderId} → ${found.orderId}`);
              r.orderId = found.orderId;
              saveSymbolState();
              status = "New";
            }
          }

          if (status === "Filled") {
            console.log(`  ✅ ${sym}: ordem limite de re-entrada encheu @ $${r.price}`);
            recordFill("entry", sym, "maker", (parseFloat(r.qty) || 0) * (r.price || 0));
            state.positionOpenTime = now;   // hand the position to timeout/trailing tracking
            state.lastAction       = r.action;
            if (r.leverage > 0) state.lastLeverage = r.leverage; // keep leverage for future re-entries
            delete state.reentries[slot];
            saveSymbolState();
            try {
              // Mirror the original position: no trailing if it didn't have one (r.hadTrail
              // undefined = legacy watch → keep the old always-trailing behaviour).
              if (r.hadTrail !== false && CONFIG.tradeMode === "futures") {
                let atr = null; try { atr = await fetchATR(sym, state.lastInterval || CONFIG.candleInterval); } catch {}
                await setTrailingStop(sym, r.action, r.price, atr);
              } else if (r.hadTrail === false) {
                console.log(`  ℹ️  ${sym}: sem trailing na re-entrada (posição original não tinha)`);
              }
            } catch (e) { console.log(`  ⚠️  Trailing pós-fill ${sym}: ${e.message}`); }
            await sendTelegram(`🔁 <b>Bot v3 ${sym}</b> — Re-entrada ${r.action.toUpperCase()} encheu @ $${formatPrice(r.price, sym)} (ordem limite)`);
            await rearmCarriedTarget(sym, r, r.price);
            continue;
          }
          if (status === "Cancelled" || status === "Rejected" || status === "Deactivated") {
            console.log(`  ✖ ${sym}: ordem limite de re-entrada ${status} — watch removida`);
            delete state.reentries[slot];
            saveSymbolState();
            continue;
          }

          // Um sinal contrário pediu o cancelamento mas ele não foi confirmado — tentar
          // de novo, e não fazer mais nada com esta ordem (nem chase, nem fallback).
          if (r.cancelRequested) {
            const fin = await cancelConfirmed(sym, r.orderId);
            if (cleanlyCancelled(fin)) {
              console.log(`  ✖ ${sym} ${slot}: re-entrada ${r.orderId} cancelada (pedido pendente de sinal contrário)`);
              delete state.reentries[slot];
              saveSymbolState();
              await sendTelegram(`✖️ <b>Bot v3 ${sym}</b> — ordem limite de re-entrada ${r.action.toUpperCase()} cancelada (pedido pendente)`);
            }
            continue;   // Filled é tratado no tick seguinte, pelo ramo acima
          }

          // Uma re-entrada só faz sentido SEM posição aberta. Se entretanto abriu uma
          // posição por outra via (sinal do TradingView, entrada manual), a limite tem
          // de sair do livro: a encher, somaria à posição existente — averaging down,
          // exatamente o que aconteceu no BEATUSDT. Aplica-se enquanto a ordem espera;
          // depois de encher (status Filled, acima) a posição É esta re-entrada.
          // Side-aware: em hedge, uma posição do lado OPOSTO não invalida esta
          // re-entrada — só a do mesmo lado é que somaria à exposição.
          const already = await getOpenPosition(sym, r.action === "buy" ? "long" : "short");
          if (already) {
            console.log(`  ✖ ${sym}: já existe posição ${already.side} (qty=${already.size}) — a cancelar a ordem limite de re-entrada`);
            try { await cancelOrder(sym, r.orderId); } catch {}
            delete state.reentries[slot];
            saveSymbolState();
            await sendTelegram(`✖️ <b>Bot v3 ${sym}</b> — ordem limite de re-entrada cancelada\nJá existe posição ${already.side} aberta (qty=${already.size}) — evitado reforço da posição.`);
            continue;
          }

          // Breakout fallback: price resumed the original direction without ever giving
          // the pullback — cancel the resting limit and enter at market (same qty/leverage)
          // so the continuation isn't lost. Respects the trading-hours window.
          if (status === "New" && r.breakoutLevel && r.qty) {
            const cur = await fetchCurrentPrice(sym);
            const broke = cur > 0 && (r.action === "buy" ? cur >= r.breakoutLevel : cur <= r.breakoutLevel);
            const hoursOk = CONFIG.tradeHoursStart === null || CONFIG.tradeHoursEnd === null ||
              isInTimeWindow(new Date().getUTCHours(), CONFIG.tradeHoursStart, CONFIG.tradeHoursEnd);
            if (broke && hoursOk) {
              console.log(`  🚀 ${sym}: rompeu $${formatPrice(r.breakoutLevel, sym)} sem dar pullback — a cancelar limite e entrar a mercado`);
              // Só entra a mercado se a limite foi MESMO cancelada sem nada executado.
              // Se encheu entretanto, entrar a mercado duplicaria a posição.
              const fin = await cancelConfirmed(sym, r.orderId);
              if (!cleanlyCancelled(fin)) {
                console.log(`  ⚠️  ${sym}: fallback abortado — a limite está ${fin.status ?? "em estado desconhecido"} (executado ${fin.executedQty}); sem entrada a mercado`);
                if (fin.status === "Cancelled" && fin.executedQty > 0) {
                  delete state.reentries[slot];
                  saveSymbolState();
                  await sendTelegram(`⚠️ <b>Bot v3 ${sym}</b> — re-entrada ${r.action.toUpperCase()} encheu parcialmente (${fin.executedQty} de ${r.qty}) antes do fallback\nSem entrada a mercado — a posição parcial fica aberta.`);
                }
                continue;   // Filled → o tick seguinte trata o fill; desconhecido → tenta de novo
              }
              try {
                const side = r.action === "buy" ? "Buy" : "Sell";
                const { tickSize } = await getInstrumentInfo(sym);
                let atr = null;
                try { atr = await fetchATR(sym, state.lastInterval || CONFIG.candleInterval); } catch {}
                // Mirror SL presence of the original position (undefined = legacy → attach)
                let stopLoss = null;
                if (r.hadSL !== false) {
                  const slDist = atr ? atr * CONFIG.atrMultiplier : cur * CONFIG.stopLossPct;
                  stopLoss = roundToTick(r.action === "buy" ? cur - slDist : cur + slDist, tickSize);
                }
                // Inherited TP — only if still on the correct side of the current price
                const tpOk = r.tpPrice > 0 && (r.action === "buy" ? r.tpPrice > cur : r.tpPrice < cur);
                const takeProfit = tpOk ? roundToTick(r.tpPrice, tickSize) : null;
                const mktParams = {
                  symbol: toBingxSymbol(sym), side: side.toUpperCase(), positionSide: psideOpen(r.action),
                  type: "MARKET", quantity: String(r.qty),
                };
                if (stopLoss)   mktParams.stopLoss   = JSON.stringify({ type: "STOP_MARKET", stopPrice: parseFloat(stopLoss), workingType: "CONTRACT_PRICE" });
                if (takeProfit) mktParams.takeProfit = JSON.stringify({ type: "TAKE_PROFIT_MARKET", stopPrice: parseFloat(takeProfit), workingType: "CONTRACT_PRICE" });
                const dM = await bxRequest("POST", "/openApi/swap/v2/trade/order", mktParams);
                recordFill("entry", sym, "taker", (parseFloat(r.qty) || 0) * cur);
                state.positionOpenTime = now;
                state.lastAction       = r.action;
                delete state.reentries[slot];
                saveSymbolState();
                if (r.hadTrail !== false && CONFIG.tradeMode === "futures") await setTrailingStop(sym, r.action, cur, atr);
                logTrade(sym, r.action, cur, "", dM?.order?.orderId ?? dM?.orderId, "LIVE", `Re-entrada fallback breakout @ $${formatPrice(r.breakoutLevel, sym)} (limite não encheu)`);
                await sendTelegram(
                  `🚀 <b>Bot v3 ${sym}</b> — Re-entrada ${r.action.toUpperCase()} a mercado (fallback)\n` +
                  `Preço fugiu sem dar pullback — rompeu $${formatPrice(r.breakoutLevel, sym)}\n` +
                  `Entrada @ ~$${formatPrice(cur, sym)} qty=${r.qty} | SL: ${stopLoss ? `$${stopLoss}` : "— (original não tinha)"}${takeProfit ? ` | TP herdado: $${takeProfit}` : ""}`
                );
                await rearmCarriedTarget(sym, r, cur);
              } catch (e) {
                console.log(`  ❌ Fallback breakout ${sym} falhou: ${e.message}`);
                delete state.reentries[slot];
                saveSymbolState();
                await sendTelegram(`❌ <b>Bot v3 ${sym}</b> — Fallback breakout falhou\n${e.message}`);
              }
              continue;
            }
          }

          // Chase: a limite não encheu e o preço afastou-se — aproxima-a do mercado.
          // Depois do fallback de breakout de propósito: se o preço fugiu de vez, a
          // entrada a mercado é a resposta certa, não perseguir com uma limite.
          if (status === "New" && CONFIG.commitChaseEnabled && now - r.createdAt <= expiryMs) {
            await chaseReentryLimit(sym, state, slot, r, now);
            if (!state.reentries[slot]) continue;   // o chase desarmou a watch
          }

          if (now - r.createdAt > expiryMs) {
            console.log(`  ⌛ ${sym}: re-entrada limite expirou (${CONFIG.reentryExpiryHours}h) — a cancelar ordem`);
            try { await cancelOrder(sym, r.orderId); } catch {}
            delete state.reentries[slot];
            saveSymbolState();
          }
          continue; // limit watches are fully handled here
        }

        // ── 2b) Software watches (breakout / legacy pullback) ───────────────
        const expiryMs = CONFIG.reentryExpiryHours * 3_600_000;
        if (now - r.createdAt > expiryMs) {
          console.log(`  ⌛ ${sym}: watch de re-entrada (${kind}) expirou (${CONFIG.reentryExpiryHours}h sem gatilho)`);
          delete state.reentries[slot];
          saveSymbolState();
          continue;
        }
        if (now - r.lastAttemptTime < CONFIG.reentryCooldownMs) continue;

        const currentPrice = await fetchCurrentPrice(sym);
        if (!currentPrice) continue;

        // Trigger: breakout = price resumes the original direction past the exit level;
        //          pullback = price retraces to the dip/rip target.
        const triggered = kind === "pullback"
          ? (r.action === "buy" ? currentPrice <= r.triggerLevel : currentPrice >= r.triggerLevel)
          : (r.action === "buy" ? currentPrice >  r.level        : currentPrice <  r.level);
        if (!triggered) continue;

        const openPos = await getOpenPosition(sym);
        if (openPos) { delete state.reentries[slot]; saveSymbolState(); continue; } // already has a position — drop watch

        r.lastAttemptTime = now;
        saveSymbolState();
        const refLevel = kind === "pullback" ? r.triggerLevel : r.level;
        await executeReentry(sym, r.action, currentPrice, refLevel, kind);
      }
    } catch (e) {
      console.log(`  ⚠️  Reentry check ${sym}: ${e.message}`);
    }
  }
}

// Executes a re-entry: same direction as the position just closed, now that the trigger
// (breakout past exit, or pullback to the dip/rip) fired. Applies the same
// time/volatility/fee filters as a normal signal, but skips trend/volume/R:R — those
// validate TradingView's own signal quality, not this price-confirmed re-entry.
async function executeReentry(symbol, action, priceNum, refLevel, kind = "breakout") {
  const kindLabel = kind === "pullback" ? "pullback/dip" : "breakout";
  console.log(`\n🔁 [Re-entrada ${kindLabel}] ${symbol} ${action.toUpperCase()} @ $${priceNum} (nível ref $${refLevel})`);

  if (CONFIG.tradeHoursStart !== null && CONFIG.tradeHoursEnd !== null) {
    const hourUTC = new Date().getUTCHours();
    if (!isInTimeWindow(hourUTC, CONFIG.tradeHoursStart, CONFIG.tradeHoursEnd)) {
      console.log(`  ⏰ Fora do horário de trading — re-entrada ignorada`);
      return;
    }
  }

  try {
    // Use the same candle interval as the original entry (payload interval), so the
    // re-entry's ATR-based SL/trailing width matches the strategy's timeframe.
    const st         = _getSymState(symbol);
    const reInterval = st.lastInterval || CONFIG.candleInterval;

    let resolvedAtr = null;
    try { resolvedAtr = await fetchATR(symbol, reInterval); }
    catch (e) { console.log(`  ⚠️  ATR fetch falhou: ${e.message} — SL fixo será usado`); }

    // Mirror the leverage the original (now-closed) position used, stored at its entry.
    // Falls back to the env default if unknown.
    const reLev = st.lastLeverage > 0 ? st.lastLeverage : CONFIG.leverage;

    const effectiveSlPct = resolvedAtr ? (resolvedAtr * CONFIG.atrMultiplier) / priceNum : CONFIG.stopLossPct;

    if (CONFIG.maxSlPct > 0 && effectiveSlPct > CONFIG.maxSlPct) {
      console.log(`  ⏸ Re-entrada ignorada — SL ${(effectiveSlPct * 100).toFixed(2)}% > limite ${(CONFIG.maxSlPct * 100).toFixed(1)}%`);
      return;
    }

    if (CONFIG.feeViabilityThreshold > 0 && resolvedAtr) {
      const { taker }     = await getFeeRates(symbol);
      const notional      = CONFIG.tradeSize * reLev;
      const feesRoundTrip = notional * taker * 2;
      const expectedTp1   = notional * effectiveSlPct * 0.5;
      if (expectedTp1 < feesRoundTrip * CONFIG.feeViabilityThreshold) {
        console.log(`  ⏸ Re-entrada ignorada — TP1 esperado ($${expectedTp1.toFixed(2)}) < taxas × ${CONFIG.feeViabilityThreshold}`);
        return;
      }
    }

    await setLeverage(symbol, reLev);
    const order = await placeOrder(symbol, action, priceNum, reLev, resolvedAtr, null);
    console.log(`  ✅ RE-ENTRADA — ${order.orderId} | ${reLev}x | ${order.filledAs === "maker" ? "maker" : "taker"}`);
    recordSignalPlaced(symbol, action, priceNum, reLev, reInterval);

    if (CONFIG.tradeMode === "futures") {
      await setTrailingStop(symbol, action, priceNum, resolvedAtr);
    }

    logTrade(symbol, action, priceNum, order.tradeSize, order.orderId, "LIVE", `Re-entrada ${kind} @ $${refLevel}`);
    await sendTelegram(
      `🔁 <b>Bot v3 ${symbol}</b> — Re-entrada ${action.toUpperCase()} (${kindLabel})\n` +
      `Preço: $${priceNum} | Nível ref: $${refLevel}\n` +
      `SL: $${order.slPrice} (${(order.slPct * 100).toFixed(2)}%)`
    );
  } catch (e) {
    console.log(`  ❌ Re-entrada falhou: ${e.message}`);
    await sendTelegram(`❌ <b>Bot v3 ${symbol}</b> — Re-entrada falhou\n${e.message}`);
  }
}

// Places a resting GTC limit order at a specific price (the /commit3 dip/rip level),
// with an ATR-based SL attached (activates on fill). Returns { orderId, slPrice, priceStr, qty }.
// Unlike placeOrder's chase-limit→market flow, this never falls back to market — it must
// rest in the book until price reaches the level (or it's cancelled).
// qtyOverride: mirror the closed position's contract quantity (e.g. after a TP half-close)
// instead of sizing a fresh CONFIG.tradeSize × lev position.
// attachSL: false mirrors an original position that had no SL — the re-entry gets none either.
// tpPrice: TP level inherited from the original position (attached only if still valid
// relative to the limit price — e.g. above it for a buy).
async function placeReentryLimit(symbol, action, limitPrice, lev, atr, qtyOverride = null, attachSL = true, tpPrice = null) {
  const side = action === "buy" ? "Buy" : "Sell";
  const { minQty, qtyStep, maxLeverage, tickSize } = await getInstrumentInfo(symbol);
  if (maxLeverage > 0 && lev > maxLeverage) lev = maxLeverage;

  const priceStr = roundToTick(limitPrice, tickSize);
  const priceNum = parseFloat(priceStr);

  // SL: ATR-based, falling back to the fixed STOP_LOSS_PCT — never rest in the book
  // without a stop UNLESS the original position deliberately had none (attachSL=false).
  let slPrice = null;
  if (attachSL) {
    const slDist = atr ? atr * CONFIG.atrMultiplier : priceNum * CONFIG.stopLossPct;
    slPrice = roundToTick(action === "buy" ? priceNum - slDist : priceNum + slDist, tickSize);
  }

  // TP: inherit the original position's target if it's on the correct side of the entry
  const tpValid = tpPrice > 0 && (action === "buy" ? tpPrice > priceNum : tpPrice < priceNum);
  const tpStr   = tpValid ? roundToTick(tpPrice, tickSize) : null;

  let qty;
  if (qtyOverride > 0) {
    const decimals = (qtyStep.toString().split(".")[1] || "").length;
    qty = Math.max(Math.floor(qtyOverride / qtyStep) * qtyStep, minQty).toFixed(decimals);
  } else {
    qty = calcQty(CONFIG.tradeSize, lev, priceNum, minQty, qtyStep);
  }
  // BingX: SL/TP anexados como objetos JSON no próprio pedido de ordem
  const params = {
    symbol: toBingxSymbol(symbol), side: side.toUpperCase(), positionSide: psideOpen(action),
    type: "LIMIT", price: priceStr, quantity: qty, timeInForce: "GTC",
  };
  if (slPrice) params.stopLoss   = JSON.stringify({ type: "STOP_MARKET", stopPrice: parseFloat(slPrice), workingType: "CONTRACT_PRICE" });
  if (tpStr)   params.takeProfit = JSON.stringify({ type: "TAKE_PROFIT_MARKET", stopPrice: parseFloat(tpStr), workingType: "CONTRACT_PRICE" });
  const data = await bxRequest("POST", "/openApi/swap/v2/trade/order", params);
  const orderId = data?.order?.orderId ?? data?.orderId;
  console.log(`  📌 Ordem limite de re-entrada @ $${priceStr} | qty=${qty} | SL=${slPrice ?? "—"} | TP=${tpStr ?? "—"} | ${orderId}`);
  return { orderId, slPrice, tpPrice: tpStr, priceStr, qty };
}

// Risk-based sizing: tradeSize so that SL (stopLossPct) = exactly riskUSD
// Formula: loss = tradeSize × leverage × stopLossPct = riskUSD
//          tradeSize = riskUSD / (leverage × stopLossPct), capped at maxTradeSize
function calcRiskBasedTradeSize(riskUSD, leverage, stopLossPct, maxTradeSize) {
  const sized  = riskUSD / (leverage * stopLossPct);
  return parseFloat(Math.min(sized, maxTradeSize).toFixed(2));
}

function calcQty(sizeUSD, leverage, price, minQty, qtyStep) {
  const raw      = (sizeUSD * leverage) / price;
  const steps    = Math.floor(raw / qtyStep);
  const qty      = Math.max(steps * qtyStep, minQty);
  const decimals = (qtyStep.toString().split(".")[1] || "").length;
  return qty.toFixed(decimals);
}

// atrValue: if provided (from payload or pre-fetched), skips the BingX candle fetch.
// Returns { orderId, slPrice, slPct, slDistance, atrUsed, tradeSize, filledAs }
//   filledAs: "maker" (limit filled) | "taker" (market fallback)
// slOverride: absolute SL price from payload (e.g. TradingView indicator level).
//   When provided, skips ATR calculation and uses this price directly.
// tpOverride: absolute TP price from payload — only passed for sources whitelisted in
//   handleWebhook (ORB930). Attached as a native BingX TP only while still on the profit
//   side of the entry reference; otherwise skipped (the entry itself still goes through).
async function placeOrder(symbol, action, price, lev, atrValue = null, slOverride = null, tpOverride = null) {
  const side = action === "buy" ? "Buy" : "Sell";

  let slPct, slDistance, stopLoss, atr = atrValue;

  if (slOverride) {
    // ── SL from payload (TradingView structural level) ───────────────────
    stopLoss   = parseFloat(slOverride);
    slDistance = Math.abs(price - parseFloat(slOverride));
    slPct      = slDistance / price;
    console.log(`  SL do payload (TradingView): distância $${slDistance.toFixed(4)} (${(slPct * 100).toFixed(3)}%)`);
  } else {
    // ── ATR-based SL (fallback) ───────────────────────────────────────────
    if (!atr) {
      try {
        atr = await fetchATR(symbol, CONFIG.candleInterval);
      } catch (e) {
        console.log(`  ⚠️  ATR fetch falhou (${e.message}) — a usar SL fixo ${CONFIG.stopLossPct * 100}%`);
      }
    }

    if (atr) {
      slDistance = atr * CONFIG.atrMultiplier;
      slPct      = slDistance / price;
      console.log(`  ATR=$${atr.toFixed(4)} | SL=${CONFIG.atrMultiplier}×ATR=$${slDistance.toFixed(4)} (${(slPct * 100).toFixed(3)}%)`);
    } else {
      slPct      = CONFIG.stopLossPct;
      slDistance = price * slPct;
      console.log(`  SL fixo: ${(slPct * 100).toFixed(2)}%`);
    }

    stopLoss = action === "buy"
      ? price - slDistance
      : price + slDistance;
  }
  // stopLoss is rounded to the instrument tick size after getInstrumentInfo below.
  // TP is normally managed by TradingView webhooks (tp/tp2) — no native BingX TP set
  // to avoid conflict with the half-close + break-even logic. Exception: tpOverride
  // (sources that send the TP in the entry payload, e.g. ORB930) → native TP.

  // ── Position sizing ───────────────────────────────────────────────────────
  const tradeSize = CONFIG.riskPerTradeUSD > 0
    ? calcRiskBasedTradeSize(CONFIG.riskPerTradeUSD, lev, slPct, CONFIG.tradeSize)
    : CONFIG.tradeSize;
  const tradeSizeMode = CONFIG.riskPerTradeUSD > 0
    ? `risk-based ($${CONFIG.riskPerTradeUSD} risco → $${tradeSize} margem, perda máx $${(CONFIG.riskPerTradeUSD).toFixed(2)})`
    : `fixo ($${tradeSize})`;

  const { minQty, qtyStep, maxLeverage, tickSize, minNotional } = await getInstrumentInfo(symbol);
  // Round SL to the instrument tick size (was toFixed(2) — wrong for sub-$1 / fine-tick assets)
  stopLoss = roundToTick(stopLoss, tickSize);
  console.log(`  SL: $${stopLoss}${tickSize > 0 ? ` (tick ${tickSize})` : ""}`);
  // Cap leverage to instrument maximum (avoids "gt maxLeverage" error from BingX)
  if (maxLeverage > 0 && lev > maxLeverage) {
    console.log(`  ⚠️  Leverage ${lev}x capado a ${maxLeverage}x (máx para ${symbol})`);
    lev = maxLeverage;
  }
  const quantity = calcQty(tradeSize, lev, price, minQty, qtyStep);
  console.log(`  Size: ${tradeSizeMode} | Qty: ${quantity} (${lev}x ÷ $${price.toFixed(2)}, min=${minQty}, step=${qtyStep})`);

  // BingX rejects orders below the instrument's minimum notional (tradeMinUSDT) — fail
  // with a clear message instead of an opaque exchange error.
  const notional = parseFloat(quantity) * price;
  if (minNotional > 0 && notional < minNotional) {
    throw new Error(`Ordem abaixo do mínimo da BingX: $${notional.toFixed(2)} < $${minNotional} (${symbol}) — aumenta MAX_TRADE_SIZE_USD ou a leverage`);
  }

  // ── Chase Limit → Market fallback ────────────────────────────────────────
  // 1st attempt: Limit order at current bid (buy) or ask (sell) → maker fee 0.02%
  // If not filled within CHASE_LIMIT_TIMEOUT_MS → cancel → Market order → taker fee 0.055%
  let orderId  = null;
  let filledAs = "taker";

  // BingX: SL anexado como objeto JSON no pedido de ordem
  const slParam = JSON.stringify({ type: "STOP_MARKET", stopPrice: parseFloat(stopLoss), workingType: "CONTRACT_PRICE" });

  // TP do payload: só é anexado se ainda estiver do lado do lucro em relação ao preço de
  // entrada (limite ou preço live na market). Um TP já ultrapassado faria a BingX recusar a
  // ordem inteira — nesse caso entra sem TP e a mensagem diz porquê.
  const tpStr   = tpOverride > 0 ? roundToTick(tpOverride, tickSize) : null;
  const tpOk    = ref => tpStr && ref > 0 && (action === "buy" ? parseFloat(tpStr) > ref : parseFloat(tpStr) < ref);
  const tpParam = tpStr ? JSON.stringify({ type: "TAKE_PROFIT_MARKET", stopPrice: parseFloat(tpStr), workingType: "CONTRACT_PRICE" }) : null;
  let tpPlaced = null, tpSkipped = null;

  if (CONFIG.chaseLimitEnabled && CONFIG.tradeMode === "futures") {
    try {
      const { bid, ask } = await fetchBidAsk(symbol);
      const limitPrice   = roundToTick(action === "buy" ? bid : ask, tickSize);
      console.log(`  🎯 Chase Limit @ $${limitPrice} (${action === "buy" ? "bid" : "ask"}) — aguarda ${CONFIG.chaseLimitTimeoutMs}ms`);

      let limitOrderId = null;
      const limTp = tpOk(parseFloat(limitPrice));
      try {
        const d1 = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
          symbol: toBingxSymbol(symbol), side: side.toUpperCase(), positionSide: psideOpen(action),
          type: "LIMIT", price: limitPrice, quantity, timeInForce: "GTC", stopLoss: slParam,
          ...(limTp ? { takeProfit: tpParam } : {}),
        });
        limitOrderId = d1?.order?.orderId ?? d1?.orderId;
        if (limitOrderId) {
          tpPlaced  = limTp ? tpStr : null;
          tpSkipped = tpStr && !limTp ? `TP $${tpStr} já do lado errado da entrada $${limitPrice}` : null;
        }
      } catch (e) {
        console.log(`  ⚠️  Limit rejeitada pela BingX (${e.message}) — a usar Market`);
      }

      if (limitOrderId) {
        // Wait for potential fill
        await new Promise(r => setTimeout(r, CONFIG.chaseLimitTimeoutMs));
        const status = await getOrderStatus(symbol, limitOrderId);
        console.log(`  Status após ${CONFIG.chaseLimitTimeoutMs}ms: ${status ?? "desconhecido"}`);

        if (status === "Filled") {
          orderId  = limitOrderId;
          filledAs = "maker";
          console.log(`  ✅ LIMIT FILLED — taxa maker`);
        } else if (status === "PartiallyFilled") {
          // Accept partial fill, cancel remaining to avoid open limit sitting in book
          await cancelConfirmed(symbol, limitOrderId);
          orderId  = limitOrderId;
          filledAs = "maker";
          console.log(`  ✅ LIMIT PARCIALMENTE FILLED — restante cancelado | taxa maker`);
        } else {
          // Not filled → cancel, and go to market ONLY if the cancel is confirmed with
          // nothing executed. A limit that filled between the status read and the cancel
          // (or whose status couldn't be read) would otherwise be doubled by the market order.
          console.log(`  ⚠️  Limit não encheu (${status ?? "unknown"}) — a cancelar → Market`);
          const fin = await cancelConfirmed(symbol, limitOrderId);
          if (fin.status === "Filled" || fin.executedQty > 0) {
            orderId  = limitOrderId;
            filledAs = "maker";
            console.log(`  ✅ LIMIT encheu durante o cancelamento (${fin.status}, qty ${fin.executedQty}) — sem Market`);
          } else if (!cleanlyCancelled(fin)) {
            const err = new Error(`estado da ordem limite ${limitOrderId} desconhecido após cancelar (${fin.status ?? "sem resposta"}) — Market NÃO enviada para não duplicar. Verifica a posição na BingX.`);
            err.noMarketFallback = true;
            throw err;
          }
        }
      }
    } catch (e) {
      if (e.noMarketFallback) throw e;
      console.log(`  ⚠️  Chase Limit erro (${e.message}) — a usar Market`);
    }
  }

  // ── Market order (fallback ou direto se chase limit desativado) ───────────
  if (!orderId) {
    const live  = tpStr ? (await fetchCurrentPrice(symbol)) || price : price;
    const mktTp = tpOk(live);
    const d2 = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
      symbol: toBingxSymbol(symbol), side: side.toUpperCase(), positionSide: psideOpen(action),
      type: "MARKET", quantity, stopLoss: slParam,
      ...(mktTp ? { takeProfit: tpParam } : {}),
    });
    orderId  = d2?.order?.orderId ?? d2?.orderId;
    tpPlaced  = mktTp ? tpStr : null;
    tpSkipped = tpStr && !mktTp ? `TP $${tpStr} já do lado errado do preço $${live}` : null;
    filledAs = "taker";
    console.log(`  ✅ MARKET ORDER — taxa taker`);
  }

  recordFill("entry", symbol, filledAs, parseFloat(quantity) * price);
  if (tpPlaced)  console.log(`  🎯 TP nativo anexado: $${tpPlaced}`);
  if (tpSkipped) console.log(`  ⚠️  ${tpSkipped} — entrada sem TP`);
  return { orderId, slPrice: stopLoss, slPct, slDistance, atrUsed: atr, tradeSize, filledAs, tpPlaced, tpSkipped };
}

async function fetchCurrentPrice(symbol) {
  try {
    const data = await bxPublic("/openApi/swap/v1/ticker/price", { symbol: toBingxSymbol(symbol) });
    return parseFloat(data?.price || "0") || null;
  } catch (e) {
    console.log(`  ⚠️  fetchCurrentPrice falhou para ${symbol}: ${e.message}`);
    return null;
  }
}

// Open conditional (SL/TP/trailing) orders attached to a symbol's position.
// BingX keeps protections as separate reduce orders, not position attributes — this
// reconstructs the BingX-style view (stopLoss/takeProfit/trailing on the position).
// `side` ("Buy"/"Sell"): em hedge, cada lado tem as SUAS protecções — sem filtrar, o SL
// do LONG apareceria também no SHORT.
async function getProtectionOrders(symbol, side = null, size = 0) {
  try {
    const data = await bxRequest("GET", "/openApi/swap/v2/trade/openOrders", { symbol: toBingxSymbol(symbol) });
    let orders = data?.orders || [];
    if (side && POSITION_MODE === "hedge") {
      const want = side === "Sell" ? "SHORT" : "LONG";
      orders = orders.filter(o => String(o.positionSide).toUpperCase() === want);
    }
    const { total: sl, partials } = splitStops(orders, size);
    const { total: tp } = splitTps(orders, size, side !== "Sell");
    const trail = orders.find(o => o.type === "TRAILING_STOP_MARKET");
    return {
      slPrice:      sl    ? parseFloat(sl.stopPrice || sl.price || "0") : 0,
      slOrderId:    sl?.orderId    ?? null,
      partialStops: partials,
      tpPrice:      tp    ? parseFloat(tp.stopPrice || tp.price || "0") : 0,
      tpOrderId:    tp?.orderId    ?? null,
      trailActive:  trail ? 1 : 0,
      trailOrderId: trail?.orderId ?? null,
    };
  } catch {
    return { slPrice: 0, slOrderId: null, partialStops: [], tpPrice: 0, tpOrderId: null, trailActive: 0, trailOrderId: null };
  }
}

// "long"/"short"/"buy"/"sell" (ou "Buy"/"Sell") → o lado normalizado que o bot usa.
function normalizeSide(s) {
  const v = String(s || "").toLowerCase();
  if (v === "long"  || v === "buy")  return "Buy";
  if (v === "short" || v === "sell") return "Sell";
  return null;
}

// TODAS as posições abertas de um símbolo. Em hedge podem ser duas (LONG e SHORT).
async function getOpenPositionsFor(symbol) {
  const data = await bxRequest("GET", "/openApi/swap/v2/user/positions", { symbol: toBingxSymbol(symbol) });
  const open = (Array.isArray(data) ? data : []).filter(p => Math.abs(parseFloat(p.positionAmt || "0")) > 0);
  const out = [];
  for (const position of open) {
    const side = position.positionSide === "SHORT" || parseFloat(position.positionAmt) < 0 ? "Sell" : "Buy";
    const prot = await getProtectionOrders(symbol, side, Math.abs(parseFloat(position.positionAmt)));
    out.push({
      symbol: canonicalSymbol(symbol),   // para quem recebe a posição poder formatar preços com a precisão do par
      side,
      size:           Math.abs(parseFloat(position.positionAmt)),
      stopLoss:       prot.slPrice,                                     // from the open STOP_MARKET order
      avgPrice:       parseFloat(position.avgPrice        || "0"),
      markPrice:      parseFloat(position.markPrice       || "0"),
      unrealizedPnl:  parseFloat(position.unrealizedProfit || position.unrealisedProfit || "0"),
      leverage:       parseFloat(position.leverage        || "0"),      // so a re-entry can mirror the original leverage
      trailingStop:   prot.trailActive,                                 // so a re-entry can mirror SL/trailing presence
      takeProfit:     prot.tpPrice,                                     // so a re-entry can inherit the TP level
      slOrderId:      prot.slOrderId,
      partialStops:   prot.partialStops,
      tpOrderId:      prot.tpOrderId,
      trailOrderId:   prot.trailOrderId,
    });
  }
  return out;
}

// Uma posição. Com `side` devolve exatamente a desse lado (o que os comandos usam em
// hedge para não haver ambiguidade); sem `side` e havendo duas, devolve a de maior
// valor nocional — os caminhos automáticos precisam de escolher alguma.
async function getOpenPosition(symbol, side = null) {
  const open = await getOpenPositionsFor(symbol);
  if (open.length === 0) return null;
  const want = normalizeSide(side);
  if (want) return open.find(p => p.side === want) || null;
  if (open.length === 1) return open[0];
  const largest = open.reduce((a, b) => (b.size * b.avgPrice > a.size * a.avgPrice ? b : a));
  console.log(`  ⚠️  ${symbol}: ${open.length} posições abertas (hedge) — sem lado indicado, a usar a maior (${largest.side})`);
  return largest;
}

async function closePosition(symbol, position) {
  const closeSide = position.side === "Buy" ? "SELL" : "BUY";
  const data = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
    symbol: toBingxSymbol(symbol), side: closeSide, positionSide: psideClose(position.side),
    type: "MARKET", quantity: String(position.size), ...reduceOnlyFlag(),
  });
  recordFill("exit", symbol, "taker", position.size * (position.markPrice || position.avgPrice || 0));
  return { orderId: data?.order?.orderId ?? data?.orderId };
}

// Reduce-only market close of `qty` contracts. qty is floored to the instrument's
// qtyStep and capped at the position size. Used by closeHalfPosition (TP) and by
// /close3 SYMBOL <qty> (manual partial close).
async function closePartialPosition(symbol, position, qty) {
  const { qtyStep } = await getInstrumentLotSize(symbol);
  const decimals    = (qtyStep.toString().split(".")[1] || "").length;
  // Floor to qtyStep and never exceed the open size
  const wanted   = Math.min(parseFloat(qty), position.size);
  const closeQty = (Math.floor(wanted / qtyStep) * qtyStep).toFixed(decimals);
  if (parseFloat(closeQty) <= 0)
    throw new Error(`Quantidade ${qty} inválida — mínimo ${qtyStep} (posição: ${position.size})`);

  const closeSide = position.side === "Buy" ? "SELL" : "BUY";
  const data = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
    symbol: toBingxSymbol(symbol), side: closeSide, positionSide: psideClose(position.side),
    type: "MARKET", quantity: closeQty, ...reduceOnlyFlag(),
  });
  recordFill("exit", symbol, "taker", parseFloat(closeQty) * (position.markPrice || position.avgPrice || 0));
  return { orderId: data?.order?.orderId ?? data?.orderId, closedQty: closeQty, remainingQty: (position.size - parseFloat(closeQty)).toFixed(decimals) };
}

async function closeHalfPosition(symbol, position) {
  return closeMakerFirst(symbol, position, position.size / 2, "TP");
}

// Fecho maker-first: limite post-only no lado passivo do livro (fechar um long = vender
// no ASK; fechar um short = comprar no BID), que nunca cruza o spread e por isso paga
// maker. Espera EXIT_MAKER_TIMEOUT_MS; o que não encher fecha a mercado.
//   qty = null → posição inteira.
// A quantidade que ainda falta fechar vem da quantidade EXECUTADA da limite (lida
// depois de um cancelamento confirmado) — nunca do pressuposto de que "não encheu":
// num TP parcial, fechar a mercado a metade que a limite já tinha fechado fecharia a
// posição inteira. Se o estado da limite não for legível, usa o tamanho da posição.
// Devolve { orderId, closedQty, remainingQty, filledAs: "maker"|"mixed"|"taker" }.
async function closeMakerFirst(symbol, position, qty = null, label = "fecho") {
  const { qtyStep, tickSize } = await getInstrumentInfo(symbol);
  const decimals = (qtyStep.toString().split(".")[1] || "").length;
  const full     = !(qty > 0) || qty >= position.size;
  const wanted   = full ? position.size : Math.floor(qty / qtyStep + 1e-9) * qtyStep;
  if (!(wanted > 0)) throw new Error(`Quantidade ${qty} inválida — mínimo ${qtyStep} (posição: ${position.size})`);
  const qtyStr          = wanted.toFixed(decimals);
  const targetRemaining = full ? 0 : position.size - wanted;
  const isLong    = position.side === "Buy";
  const closeSide = isLong ? "SELL" : "BUY";
  const refPrice  = position.markPrice || position.avgPrice || 0;
  const result    = (orderId, filledAs) =>
    ({ orderId, closedQty: qtyStr, remainingQty: targetRemaining.toFixed(decimals), filledAs });
  const market = async (q) => {
    const d = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
      symbol: toBingxSymbol(symbol), side: closeSide, positionSide: psideClose(position.side),
      type: "MARKET", quantity: q, ...reduceOnlyFlag(),
    });
    return d?.order?.orderId ?? d?.orderId;
  };

  if (!CONFIG.exitMakerEnabled) {
    const id = await market(qtyStr);
    recordFill("exit", symbol, "taker", wanted * refPrice);
    return result(id, "taker");
  }

  // 1) Limite post-only no lado passivo
  let limitId = null, limitPx = null;
  try {
    const { bid, ask } = await fetchBidAsk(symbol);
    limitPx = roundToTick(isLong ? ask : bid, tickSize);
    const d = await bxRequest("POST", "/openApi/swap/v2/trade/order", {
      symbol: toBingxSymbol(symbol), side: closeSide, positionSide: psideClose(position.side),
      type: "LIMIT", price: limitPx, quantity: qtyStr, timeInForce: "PostOnly", ...reduceOnlyFlag(),
    });
    limitId = d?.order?.orderId ?? d?.orderId ?? null;
    console.log(`  🎯 ${label} maker: limite post-only ${closeSide} ${qtyStr} @ $${limitPx} — aguarda ${CONFIG.exitMakerTimeoutMs}ms`);
  } catch (e) {
    console.log(`  ⚠️  ${label} maker: limite recusada (${e.message}) — a mercado`);
  }

  // 2) Esperar, ver quanto encheu
  let executed = 0;
  if (limitId) {
    await new Promise(r => setTimeout(r, CONFIG.exitMakerTimeoutMs));
    let info = await getOrderInfo(symbol, limitId);
    if (info.status !== "Filled") info = await cancelConfirmed(symbol, limitId);
    if (info.status === "Filled") {
      console.log(`  ✅ ${label} maker: limite encheu — taxa maker`);
      recordFill("exit", symbol, "maker", wanted * parseFloat(limitPx));
      return result(limitId, "maker");
    }
    if (cleanlyCancelled(info) || info.status === "Cancelled" || info.status === "Deactivated") {
      executed = info.executedQty || 0;
    } else if (info.status === "New" || info.status === "PartiallyFilled") {
      // O cancelamento não pegou e a limite continua viva: fechar o resto a mercado
      // fecharia de mais quando ela enchesse. Parar e deixar a limite trabalhar.
      throw new Error(`${label}: não consegui cancelar a limite de fecho ${limitId} (${info.status}) — continua no livro @ $${limitPx}; nada enviado a mercado. Verifica em /wait3.`);
    } else {
      // Estado ilegível: o que falta lê-se da posição
      const now     = await getOpenPosition(symbol, isLong ? "long" : "short");
      const nowSize = now ? now.size : 0;
      executed = Math.max(0, position.size - nowSize);
      console.log(`  ⚠️  ${label} maker: estado da limite desconhecido (${info.status ?? "sem resposta"}) — executado inferido da posição: ${executed}`);
    }
  }

  // 3) O resto a mercado
  const rest = Math.floor((wanted - executed) / qtyStep + 1e-9) * qtyStep;
  let mktId = null;
  if (rest > 0) {
    mktId = await market(rest.toFixed(decimals));
    console.log(`  ✅ ${label}: ${rest.toFixed(decimals)} fechado a mercado${executed > 0 ? ` (${executed} já como maker)` : ""}`);
  }
  const makerNotional = executed * (limitPx ? parseFloat(limitPx) : refPrice);
  const how = rest <= 0 ? "maker" : executed > 0 ? "mixed" : "taker";
  recordFill("exit", symbol, how, wanted * refPrice, makerNotional);
  return result(mktId ?? limitId, how);
}

// Move the position SL to a new price. On BingX the SL is a separate STOP_MARKET order.
// `side` ("Buy"/"Sell") picks the position in hedge mode — without it the largest one
// was used, which could move the stop of the OTHER side. The new stop is placed BEFORE
// the old one is cancelled (replaceStopLoss), so a failed placement never leaves the
// position without a stop.
async function setBreakEvenStop(symbol, entryPrice, side = null) {
  const { tickSize } = await getInstrumentInfo(symbol);
  const slPrice = roundToTick(parseFloat(entryPrice), tickSize);
  const pos = await getOpenPosition(symbol, side);
  if (!pos) throw new Error("Sem posição aberta para mover o SL");
  await replaceStopLoss(symbol, pos, slPrice, pos.slOrderId);
  markBotStop(symbol, pos.side, slPrice);
}

// Income records in [startTime, endTime] — the building block for the daily/period PnL
// views. Fetched WITHOUT an incomeType filter on purpose: on BingX a liquidation is
// recorded as INSURANCE_CLEAR, not REALIZED_PNL, so filtering by REALIZED_PNL alone
// reported a profit on a day that was actually a loss. Fees and funding are separate
// records too, and Bybit's closedPnl (what v2 reports) is net of fees — so summing all
// trading-related types is also what keeps the two bots comparable.
// Only account movements (deposits/withdrawals/transfers) are excluded.
const NON_PNL_INCOME = ["TRANSFER", "DEPOSIT", "WITHDRAW"];

// Cache curto: os comandos de PnL são normalmente usados em sequência (/pnl3, /stats7,
// /stats30) e pediriam períodos sobrepostos ao mesmo endpoint em segundos — foi assim
// que se atingiu o limite de frequência da BingX. A chave arredonda o fim do intervalo
// ao minuto, para pedidos "até agora" feitos de seguida partilharem a mesma entrada.
const _incomeCache = new Map();
const INCOME_CACHE_TTL = 60_000;
// Uma janela que já terminou não volta a mudar — vale a pena guardá-la bem mais tempo.
// É isto que torna o /stats365 (13 janelas) barato à segunda vez e evita voltar a
// bater no limite de frequência do endpoint.
const INCOME_CACHE_TTL_PAST = 6 * 3_600_000;
const _incomeKey = (s, e) => `${s}-${Math.floor(e / 60_000)}`;
// Devolve os dados em cache (ou null). Partilhado com o fetchClosedPnlRange, que o usa
// para não esperar o intervalo anti-rate-limit entre janelas que nem vai pedir.
function _incomeCached(startTime, endTime) {
  const hit = _incomeCache.get(_incomeKey(startTime, endTime));
  if (!hit) return null;
  const ttl = endTime < Date.now() - 60_000 ? INCOME_CACHE_TTL_PAST : INCOME_CACHE_TTL;
  return Date.now() - hit.at < ttl ? hit.data : null;
}

// fresh=true salta a leitura da cache (o /pnl3 quer sempre o valor atual) mas continua a
// gravá-la, para os /stats feitos logo a seguir aproveitarem o pedido.
async function fetchIncomeRange(startTime, endTime, { fresh = false } = {}) {
  const key = _incomeKey(startTime, endTime);
  if (!fresh) { const c = _incomeCached(startTime, endTime); if (c) return c; }

  // Um período sem movimento devolve [] (confirmado contra a conta). Portanto uma
  // resposta que NÃO seja array é anomalia transitória, não ausência de dados —
  // tratá-la como vazia somaria $0 em silêncio e falsearia o total. Tenta de novo e,
  // se persistir, deixa rebentar: um erro é melhor do que um número errado.
  let data = await bxRequest("GET", "/openApi/swap/v2/user/income", {
    startTime, endTime, limit: INCOME_PAGE_LIMIT,
  });
  if (!Array.isArray(data)) {
    console.log(`  ⚠️  income ${new Date(startTime).toISOString().slice(0, 10)}→${new Date(endTime).toISOString().slice(0, 10)}: resposta inválida — a repetir`);
    await new Promise(r => setTimeout(r, 1000));
    data = await bxRequest("GET", "/openApi/swap/v2/user/income", {
      startTime, endTime, limit: INCOME_PAGE_LIMIT,
    });
    if (!Array.isArray(data))
      throw new Error(`BingX devolveu resposta inválida para ${new Date(startTime).toISOString().slice(0, 10)}→${new Date(endTime).toISOString().slice(0, 10)}`);
  }
  const out = data
    .filter(r => !NON_PNL_INCOME.some(t => String(r.incomeType || "").toUpperCase().includes(t)))
    .map(r => ({
      symbol:      fromBingxSymbol(r.symbol),
      closedPnl:   r.income,
      incomeType:  r.incomeType,
      updatedTime: String(r.time),
    }));

  _incomeCache.set(key, { data: out, at: Date.now() });
  if (_incomeCache.size > 50) _incomeCache.delete(_incomeCache.keys().next().value);
  return out;
}

// Returns today's total realised PnL (negative = loss).
// Pass symbol to get per-pair PnL; omit for all symbols combined.
async function getDailyClosedPnl(symbol = null) {
  const todayMidnight = new Date();
  todayMidnight.setHours(0, 0, 0, 0);
  const list = await fetchIncomeRange(todayMidnight.getTime(), Date.now());
  return list
    .filter(r => !symbol || r.symbol === symbol.toUpperCase())
    .reduce((sum, item) => sum + parseFloat(item.closedPnl || 0), 0);
}

// Returns the most recently closed position record for a symbol (or null), shaped like
// BingX's closed-pnl entry ({ closedPnl, avgExitPrice, updatedTime }) so the re-entry
// and cooldown logic stay unchanged. Uses BingX position history.
// (positionHistory returns an empty list on this account type, so the closing order
// itself is the source: a filled order carrying a non-zero `profit` is a close, and it
// gives both the realized PnL and the exit price the re-entry logic needs.)
async function getLastClosedPnl(symbol) {
  try {
    const now  = Date.now();
    const data = await bxRequest("GET", "/openApi/swap/v2/trade/allOrders", {
      symbol: toBingxSymbol(symbol), startTime: now - 7 * 86_400_000, endTime: now, limit: 100,
    });
    const orders = data?.orders || (Array.isArray(data) ? data : []);
    const closes = orders.filter(o =>
      String(o.status).toUpperCase() === "FILLED" &&
      parseFloat(o.executedQty || "0") > 0 &&
      parseFloat(o.profit || "0") !== 0
    );
    if (!closes.length) return null;
    const last = closes.sort((a, b) => parseInt(b.updateTime || b.time || 0) - parseInt(a.updateTime || a.time || 0))[0];
    // profit is gross; subtract the closing commission so the sign matches Bybit's closedPnl
    const net = parseFloat(last.profit || "0") - Math.abs(parseFloat(last.commission || "0"));
    return {
      closedPnl:    String(net),
      avgExitPrice: last.avgPrice ?? "0",
      updatedTime:  String(last.updateTime ?? last.time ?? now),
    };
  } catch (e) {
    console.log(`  ⚠️  getLastClosedPnl ${symbol}: ${e.message}`);
    return null;
  }
}

// BingX API keys don't auto-expire on a fixed 3-month schedule like BingX's — this
// check is a no-op kept for config compatibility.
async function checkApiKeyExpiry() {
  console.log("🔑 Verificação de expiração da API key: n/a na BingX");
}

// Format a price/distance value with enough decimal places to avoid rounding to zero.
// For low-price assets (e.g. HANAUSDT @ $0.0335), toFixed(2) would produce "0.00".
// Precisão declarada pelo contrato, lida da cache já existente (síncrona de propósito:
// o formatPrice é usado em dezenas de sítios e não compensa torná-los todos async).
// Devolve null enquanto a lista de contratos não estiver carregada.
function _pricePrecision(symbol) {
  if (!symbol || !_contractsCache.list) return null;
  const bx = toBingxSymbol(symbol);
  const c  = _contractsCache.list.find(x => x.symbol === bx);
  const p  = c ? parseInt(c.pricePrecision) : NaN;
  return Number.isFinite(p) ? p : null;
}

// A BingX devolve o preço exato como string, com a precisão do instrumento ("0.06828").
// A heurística antiga descartava dígitos reais — 0.06828 virava $0.0683, 1.9532 virava
// $1.95 — e inventava zeros nos pares grandes (80690.5 → $80690.50). Passa a usar a
// precisão do contrato quando a conhece, e um fallback que nunca perde informação:
// o menor número de casas que ainda representa o valor exatamente.
function formatPrice(value, symbol = null) {
  const v = typeof value === "number" ? value : parseFloat(value);
  if (!v || !(v > 0)) return "0";

  const prec = _pricePrecision(symbol);
  if (prec !== null) return v.toFixed(Math.max(2, prec));

  for (let d = 2; d <= 8; d++) {
    const s = v.toFixed(d);
    if (Math.abs(parseFloat(s) - v) < Number.EPSILON * Math.max(1, Math.abs(v))) return s;
  }
  return v.toFixed(8);
}

// Round a price (or price-distance) to the instrument's tick size and format with
// matching decimals. BingX rejects SL / activePrice values that aren't exact multiples
// of tickSize — toFixed(2) silently corrupts them for sub-$1 or fine-tick assets.
// Falls back to formatPrice (decimal-count heuristic) when tickSize is unknown.
function roundToTick(price, tickSize) {
  if (!price || price <= 0) return "0";
  if (!tickSize || tickSize <= 0) return formatPrice(price);
  // 1e-7 escreve-se "1e-7", sem ponto: contar casas na string dava 0 e o preço virava "0".
  const decimals = tickSize < 1e-6 ? Math.round(-Math.log10(tickSize)) : (tickSize.toString().split(".")[1] || "").length;
  const rounded  = Math.round(price / tickSize) * tickSize;
  return rounded.toFixed(decimals);
}

// atr: if provided, trailing distance = atr × ATR_MULTIPLIER (same buffer as the SL).
// Fallback: entryPrice × TRAILING_STOP_PCT (legacy fixed %).
// Stable coins (STABLE_SYMBOLS) use wider STABLE_TRAILING_STOP_PCT.
// Activation price = entry ± trailingDistance, so that when BingX activates the
// trail (stop = activePrice − distance), the initial stop lands at breakeven —
// the trailing stop can never close the position at a loss, only at breakeven or profit.
async function setTrailingStop(symbol, action, entryPrice, atr = null) {
  const isStable = CONFIG.stableSymbols.includes(symbol.toUpperCase());
  const trailingStopPct      = isStable ? CONFIG.stableTrailingStopPct      : CONFIG.trailingStopPct;

  // Trailing distance uses TRAILING_ATR_MULT if set, else falls back to ATR_MULTIPLIER (= SL distance)
  const trailMult = CONFIG.trailingAtrMult > 0 ? CONFIG.trailingAtrMult : CONFIG.atrMultiplier;
  const rawDistance  = atr
    ? atr * trailMult
    : entryPrice * trailingStopPct;
  const { tickSize } = await getInstrumentInfo(symbol);
  const trailingDistance = roundToTick(rawDistance, tickSize);
  const distanceNum = parseFloat(trailingDistance);

  // Guard: if distance rounds to zero BingX will reject the request
  if (distanceNum === 0) {
    console.log(`  ⚠️  Trailing stop ignorado — distância calculada é zero (ATR demasiado pequeno)`);
    return;
  }

  // Activation price = entry ± trailingDistance (breakeven once trailing activates)
  const activePriceNum = action === "buy"
    ? entryPrice + distanceNum
    : entryPrice - distanceNum;

  // Check current price — if it already passed activePriceNum, BingX rejects activePrice.
  // In that case omit it: trailing activates immediately (stop = currentPrice − distance ≥ entry).
  const currentPrice = await fetchCurrentPrice(symbol);
  const alreadyActivated = currentPrice > 0 && (
    action === "buy"  ? currentPrice >= activePriceNum :
                        currentPrice <= activePriceNum
  );

  const src = atr ? `${trailMult}×ATR($${parseFloat(atr).toFixed(4)})` : `${(trailingStopPct * 100).toFixed(1)}% fixo${isStable ? " (stable)" : ""}`;
  if (alreadyActivated) {
    console.log(`  Trailing stop: distance=$${trailingDistance} (${src}) | activa imediatamente (preço já passou $${formatPrice(activePriceNum)})`);
  } else {
    console.log(`  Trailing stop: distance=$${trailingDistance} (${src}) | activa @ $${formatPrice(activePriceNum)} (breakeven garantido)`);
  }

  // BingX: o trailing é uma ordem TRAILING_STOP_MARKET reduce-only com callback em
  // RÁCIO (priceRate = distância/entrada) e activationPrice opcional. Com a ativação
  // em entrada ± distância, o stop inicial ao ativar ≈ breakeven — mesma garantia.
  try {
    // O lado da posição é o da ação — em hedge, sem isto podia ir para a posição oposta
    const pos = await getOpenPosition(symbol, action === "buy" ? "long" : "short");
    if (!pos) { console.log("  ⚠️  Trailing ignorado — posição não encontrada"); return; }
    // Cancel a previous trailing order, if any (replace semantics like BingX's)
    if (pos.trailOrderId) await cancelOrder(symbol, pos.trailOrderId);
    const priceRate = Math.min(0.99, Math.max(0.001, distanceNum / entryPrice));
    const params = {
      symbol: toBingxSymbol(symbol),
      side: action === "buy" ? "SELL" : "BUY",
      positionSide: psideClose(pos.side),
      type: "TRAILING_STOP_MARKET",
      quantity: String(pos.size),
      priceRate: priceRate.toFixed(4),
      ...reduceOnlyFlag(),
    };
    if (!alreadyActivated) params.activationPrice = roundToTick(activePriceNum, tickSize);
    await bxRequest("POST", "/openApi/swap/v2/trade/order", params);
  } catch (e) {
    console.log(`  ⚠️  Trailing stop falhou: ${e.message}`);
  }
}

// ─── Webhook endpoint ─────────────────────────────────────────────────────────

// Read raw body stream directly — works regardless of Content-Type.
// TradingView strategy alerts sometimes send no Content-Type header,
// which causes express.json() to silently skip parsing.
app.use((req, _res, next) => {
  let raw = "";
  req.on("data", chunk => { raw += chunk.toString("utf8"); });
  req.on("end", () => {
    if (raw) {
      try { req.body = JSON.parse(raw); }
      catch {
        console.log(`  ⚠️  JSON parse falhou — raw body: ${raw.substring(0, 300)}`);
        req.body = undefined;
      }
    }
    next();
  });
});

// Health check
app.get("/", (req, res) => {
  res.json({ status: "ok", mode: CONFIG.paperTrading ? "paper" : "live", leverage: CONFIG.leverage });
});
app.get("/api/status", (req, res) => {
  res.json({ status: "ok", mode: CONFIG.paperTrading ? "paper" : "live", leverage: CONFIG.leverage });
});

// Download the trade log CSV. Protected by the webhook secret (same as /webhook):
//   GET /trades?secret=YOUR_WEBHOOK_SECRET
app.get("/trades", (req, res) => {
  if (CONFIG.webhookSecret && req.query.secret !== CONFIG.webhookSecret) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!existsSync(LOG_FILE)) {
    return res.status(404).json({ error: "Nenhum trade registado ainda (CSV não existe)" });
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="webhook-trades.csv"');
  res.send(readFileSync(LOG_FILE, "utf8"));
});

// Executa um comando do Telegram a partir de outro processo (um scheduler, um script)
// e devolve a MESMA resposta que o Telegram receberia:
//   POST /command?secret=SEGREDO   { "command": "/pnl3" }
//   GET  /command?secret=SEGREDO&command=/pnl3
// Não dá para fazer isto pelo Telegram: um bot não recebe as mensagens que ele próprio
// envia, por isso mandar "/pnl3" com o token do bot não dispara nada.
//
// Por defeito só aceita comandos de LEITURA. O segredo é o mesmo do /webhook, e quem o
// tiver podia senão abrir (/buy3, /sell3) e fechar posições (/close3) ou encaixar lucros (/commit3) com um
// pedido HTTP. COMMAND_ENDPOINT_ALLOW_ALL=true abre os restantes, se for isso que queres.
const COMMAND_READONLY = new Set(["/pnl3", "/pos3", "/wait3", "/stats7", "/stats30", "/stats365", "/fees3"]);

async function runCommandEndpoint(req, res) {
  if (CONFIG.webhookSecret && (req.query.secret ?? req.body?.secret) !== CONFIG.webhookSecret) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  const text = String(req.body?.command ?? req.query.command ?? "").trim();
  const cmd  = text.split(/\s+/)[0].toLowerCase();
  if (!cmd.startsWith("/")) {
    return res.status(400).json({ ok: false, error: 'Falta "command" (ex.: "/pnl3")' });
  }
  if (!COMMAND_READONLY.has(cmd) && process.env.COMMAND_ENDPOINT_ALLOW_ALL !== "true") {
    return res.status(403).json({
      ok: false, error: `${cmd} altera posições — bloqueado neste endpoint`,
      allowed: [...COMMAND_READONLY], hint: "COMMAND_ENDPOINT_ALLOW_ALL=true para permitir todos",
    });
  }

  // silent=true (o default): a resposta vai só no HTTP, sem duplicar no Telegram.
  const silent = String(req.body?.silent ?? req.query.silent ?? "true") === "true";
  const store  = { messages: [], silent };
  console.log(`\n[/command] ${text}${silent ? "" : " (com eco no Telegram)"}`);
  try {
    await _reply.run(store, () => handleTelegramCommand(text, null));
    const html = store.messages.join("\n\n");
    res.json({
      ok: true, command: text,
      text: html.replace(/<[^>]+>/g, ""),   // sem as tags HTML do Telegram
      html, messages: store.messages,
    });
  } catch (e) {
    console.log(`[/command] ⚠️  ${e.message}`);
    res.status(500).json({ ok: false, command: text, error: e.message, messages: store.messages });
  }
}
app.post("/command", runCommandEndpoint);
app.get("/command",  runCommandEndpoint);

// TradingView alert endpoint
// Expected payload: { "secret": "...", "action": "buy"|"sell", "symbol": "BTCUSDT", "price": 75000 }
app.post("/webhook", (req, res) => {
  const ts = new Date().toISOString();
  console.log(`\n[${ts}] Webhook received:`, JSON.stringify({ ...req.body, ...(req.body?.secret ? { secret: "***" } : {}) }));

  if (!req.body || typeof req.body !== "object") {
    console.log("  ❌ Empty or non-JSON body — set Content-Type: application/json in TradingView alert");
    return res.status(400).json({ error: "Invalid body — must be JSON with Content-Type: application/json" });
  }

  // Validate secret before responding to avoid leaking info on invalid requests
  const secret = req.body?.secret;
  if (CONFIG.webhookSecret && secret !== CONFIG.webhookSecret) {
    console.log("  ❌ Invalid secret — rejected");
    return res.status(401).json({ error: "Unauthorized" });
  }

  // Respond immediately so TradingView doesn't time out (it has a ~3s limit).
  // Trade processing continues asynchronously in the background.
  res.json({ status: "received" });

  // Contratos carregados antes de calcular a chave do lock: GBPUSD só resolve para o
  // mesmo nome canónico que as posições usam com a lista em cache.
  const lockSym = req.body.symbol || process.env.SYMBOL || "BTCUSDT";
  getContracts().catch(() => {})
    .then(() => withSymbolLock(lockSym, () => handleWebhook(req.body)))
    .catch(err => {
      console.log("  ❌ Unhandled error:", err.message);
    });
});

// Estratégias que enviam o TP no próprio payload de entrada ({"tp": preço}). Só para estas
// o bot coloca um TP nativo na BingX; as outras usam o webhook "tp" à parte.
const PAYLOAD_TP_SOURCES = new Set(["ORB930"]);

async function handleWebhook(body) {

  const { secret, action, symbol, price, leverage, entry_price, atr: payloadAtr, interval: payloadInterval, sl: payloadSl, tp: payloadTp, source: payloadSource } = body;

  // Validate required fields
  if (!action) {
    console.log("  ❌ Missing field: action");
    return;
  }

  if (!["buy", "sell", "tp"].includes(action.toLowerCase())) {
    console.log("  ❌ Invalid action:", action);
    return;
  }

  const actionLower   = action.toLowerCase();
  // Contratos carregados ANTES de traduzir: o nome de exibição (GBPUSD) só resolve para o
  // símbolo da API (NCFXGBP2USD-USDT) com a lista em cache. A forma canónica é a mesma que
  // as posições lidas da API usam, para estado/targets/ratchets baterem certo.
  try { await getContracts(); } catch {}
  const sym           = canonicalSymbol(symbol || process.env.SYMBOL || "BTCUSDT");
  if (sym !== String(symbol || "").toUpperCase() && isNonCryptoSymbol(sym)) {
    console.log(`  🔁 ${symbol} → ${prettySymbol(sym)} (nome de exibição BingX)`);
  }
  const effectiveLev  = leverage ? parseInt(leverage) : CONFIG.leverage;

  // Ativos não-cripto (ações/forex/índices) não aceitam ordens via API em modo one-way —
  // rejeitar já, em vez de falhar a meio com um erro opaco da exchange.
  if (nonCryptoBlocked(sym)) {
    console.log(`  🚫 ${prettySymbol(sym)}: símbolo não-cripto — ordens via API bloqueadas pela BingX`);
    await sendTelegram(`🚫 <b>Bot v3 ${prettySymbol(sym)}</b> — sinal ignorado\n${NON_CRYPTO_MSG}`);
    return;
  }

  // O par existe e está aberto à API? (um TP fecha, os restantes abrem posição)
  const tradable = await checkSymbolTradable(sym, actionLower === "tp" ? "close" : "open");
  if (!tradable.ok) {
    console.log(`  🚫 ${sym}: ${tradable.reason} — sinal ignorado`);
    await sendTelegram(`🚫 <b>Bot v3 ${sym}</b> — sinal ignorado\n${tradable.reason}.\nVerifica o par no TradingView: a BingX não lista todos os pares da Bybit.`);
    return;
  }

  // ── Time filter (buy/sell only — TP always passes through) ────────────────
  if (actionLower !== "tp" && CONFIG.tradeHoursStart !== null && CONFIG.tradeHoursEnd !== null) {
    const hourUTC = new Date().getUTCHours();
    if (!isInTimeWindow(hourUTC, CONFIG.tradeHoursStart, CONFIG.tradeHoursEnd)) {
      const window = `${String(CONFIG.tradeHoursStart).padStart(2,"0")}:00–${String(CONFIG.tradeHoursEnd).padStart(2,"0")}:00 UTC`;
      console.log(`  ⏰ Fora do horário de trading (${String(hourUTC).padStart(2,"0")}:xx UTC | janela: ${window}) — sinal ignorado`);
      return;
    }
  }

  // Use price from payload — but validate against live price.
  // If payload price differs by >10% from market, it's stale/wrong → use live price.
  let priceNum = parseFloat(price);
  if (!priceNum || isNaN(priceNum)) {
    console.log("  ℹ️  No price in payload — fetching live price from BingX...");
    priceNum = await fetchCurrentPrice(sym);
    if (!priceNum) {
      console.log("  ❌ Não foi possível obter preço live — sinal ignorado");
      return;
    }
  } else {
    const livePrice = await fetchCurrentPrice(sym);
    if (livePrice) {
      const diff = Math.abs(priceNum - livePrice) / livePrice;
      if (diff > 0.10) {
        console.log(`  ⚠️  Payload price $${priceNum} difere ${(diff*100).toFixed(1)}% do preço live $${livePrice} — a usar preço live`);
        priceNum = livePrice;
      }
    }
  }

  console.log(`  Signal: ${actionLower.toUpperCase()} ${sym} @ $${priceNum}`);
  console.log(`  Mode: ${CONFIG.paperTrading ? "📋 PAPER" : "🔴 LIVE"} | Size: $${CONFIG.tradeSize} | Leverage: ${effectiveLev}x${leverage ? " (payload)" : " (default)"} | SL: ${CONFIG.stopLossPct*100}% | TP: ${CONFIG.takeProfitPct*100}%`);

  // Cancel a pending re-entry on a new signal. Opposite signals cancel any watch; a resting
  // BingX limit re-entry (from /commit3) is cancelled by ANY new signal (same or opposite)
  // so a fresh entry can't leave an orphan limit order behind. Done here (not only via
  // recordSignalPlaced) so it happens even if the new order is later blocked by a filter.
  if (actionLower !== "tp") {
    const stCancel = symbolState[sym];
    // Em hedge há uma re-entrada por lado — percorre as duas. A regra mantém-se por
    // watch: contrária cancela sempre; uma limite cancela mesmo com sinal do mesmo lado,
    // para o novo pedido não deixar uma ordem órfã no livro.
    for (const [slot, rc] of (stCancel ? reentryList(stCancel) : [])) {
      if (!(rc.action !== actionLower || rc.type === "limit")) continue;
      if (rc.type === "limit" && rc.orderId) {
        // Confirmado, não presumido: se o cancelamento falhar e o estado for apagado, a
        // limite fica no livro sem ninguém a vigiar e pode abrir uma posição contra o
        // sinal novo mais tarde. Se encheu, passou a ser a posição — a lógica de
        // reversão abaixo lê-a da API e trata-a como qualquer posição aberta.
        const fin = await cancelConfirmed(sym, rc.orderId);
        if (cleanlyCancelled(fin)) {
          console.log(`  ✖ ${sym} ${slot}: ordem limite de re-entrada ${rc.orderId} cancelada na BingX`);
        } else if (fin.status === "Filled" || fin.executedQty > 0) {
          console.log(`  ℹ️  ${sym} ${slot}: a re-entrada ${rc.orderId} já tinha enchido (${fin.executedQty}) — é agora a posição aberta`);
        } else {
          console.log(`  ⚠️  ${sym} ${slot}: não foi possível confirmar o cancelamento da re-entrada ${rc.orderId} (${fin.status ?? "sem resposta"}) — watch mantida`);
          await sendTelegram(`⚠️ <b>Bot v3 ${sym}</b> — não consegui cancelar a ordem limite de re-entrada ${rc.action.toUpperCase()} (${rc.orderId}) ao receber sinal ${actionLower.toUpperCase()}.\nVerifica em /wait3 — o bot volta a tentar no próximo tick.`);
          rc.cancelRequested = true;   // o checker de re-entradas volta a tentar a cada minuto
          saveSymbolState();
          continue;
        }
      } else {
        console.log(`  ✖ ${sym} ${slot}: watch de re-entrada (${rc.type || "breakout"}) cancelada — sinal ${actionLower.toUpperCase()}`);
      }
      delete stCancel.reentries[slot];
      saveSymbolState();
    }
  }

  // ── Take-profit: close half the active position ───────────────────────────
  if (actionLower === "tp") {
    console.log(`  🎯 TP signal — a fechar metade da posição em ${sym}...`);
    if (CONFIG.paperTrading) {
      console.log(`  📋 PAPER TP — nenhuma ordem enviada`);
      await sendTelegram(`📋 <b>Bot v3 ${sym}</b> — PAPER TP\nFecharia metade da posição`);
      return;
    }
    try {
      // Em hedge pode haver LONG e SHORT no mesmo par. O TP do TradingView pertence à
      // posição que o último sinal abriu (lastAction) — não à maior, que podia ser a
      // outra (aberta à mão). Sem lastAction, ou sem posição desse lado, usa a única/maior.
      const tpAll   = await getOpenPositionsFor(sym);
      const tpWant  = normalizeSide(symbolState[sym]?.lastAction);
      const openPos = (tpWant && tpAll.find(p => p.side === tpWant))
        || (tpAll.length ? tpAll.reduce((a, b) => (b.size * b.avgPrice > a.size * a.avgPrice ? b : a)) : null);
      if (!openPos) {
        console.log(`  ⚠️  Nenhuma posição aberta em ${sym} — TP ignorado`);
        await sendTelegram(`⚠️ <b>Bot v3 ${sym}</b> — TP ignorado\nNenhuma posição aberta`);
        return;
      }
      console.log(`  Posição: ${openPos.side} qty=${openPos.size} | PnL não realizado: ${openPos.unrealizedPnl >= 0 ? "+" : ""}$${openPos.unrealizedPnl.toFixed(2)}`);

      // TP loss guard: skip if unrealized PnL is below the configured minimum
      if (CONFIG.minTpPnlUSD !== 0 && openPos.unrealizedPnl < CONFIG.minTpPnlUSD) {
        const msg = `⏸ TP ignorado — PnL não realizado $${openPos.unrealizedPnl.toFixed(2)} < mínimo $${CONFIG.minTpPnlUSD} (posição em perda)`;
        console.log(`  ${msg}`);
        await sendTelegram(
          `⏸ <b>Bot v3 ${sym}</b> — TP ignorado\n` +
          `Posição ${openPos.side} ainda em perda\n` +
          `PnL atual: $${openPos.unrealizedPnl.toFixed(2)} | Mínimo para fechar: $${CONFIG.minTpPnlUSD}\n` +
          `A aguardar recuperação antes de executar TP`
        );
        return;
      }

      console.log(`  A fechar metade...`);
      const result = await closeHalfPosition(sym, openPos);
      console.log(`  ✅ METADE FECHADA — orderId=${result.orderId} | fechado=${result.closedQty} | resta=${result.remainingQty}`);
      logTrade(sym, openPos.side === "Buy" ? "sell" : "buy", priceNum, "", result.orderId, "LIVE", `TP: closed half (${result.closedQty}), remaining ${result.remainingQty}`);
      recordTpReceived(sym);

      // Entry price — use BingX's avgPrice (always reliable) with payload entry_price as fallback
      const entryNum = (openPos.avgPrice > 0 ? openPos.avgPrice : null)
                    ?? (parseFloat(entry_price) > 0 ? parseFloat(entry_price) : null);
      if (entryNum) console.log(`  Entry price: $${entryNum} (${openPos.avgPrice > 0 ? "BingX avgPrice" : "payload entry_price"})`);

      // PnL da operação: (exit - entry) × qty fechada
      const closedQtyNum = parseFloat(result.closedQty);
      let opPnl = null;
      if (entryNum && closedQtyNum > 0) {
        opPnl = openPos.side === "Buy"
          ? (priceNum - entryNum) * closedQtyNum
          : (entryNum - priceNum) * closedQtyNum;
        console.log(`  💰 PnL operação: ${opPnl >= 0 ? "+" : ""}$${opPnl.toFixed(2)} (entrada $${entryNum} → saída $${priceNum} × ${closedQtyNum})`);
      }

      // PnL do dia via BingX closed-pnl
      let dailyPnl = null;
      try { dailyPnl = await getDailyClosedPnl(sym); } catch (_) {}

      // Progressive SL tightening — works for both long and short:
      //   TP1:  SL ainda pior que o break-even (entrada ∓ buffer) → move para o break-even
      //   TP2+: SL já no break-even ou melhor → move para o meio entre o SL e o preço do TP
      // O SL NUNCA recua: o ratchet pode já o ter levado para lucro antes do TP chegar, e
      // "pôr no break-even" seria devolver esse ganho travado. Antes o TP2 era detetado
      // por "SL a 0.1% da entrada", o que falhava com o buffer de 0.3×ATR (nos cripto
      // passa de 0.1%) — o TP2 era tratado como TP1 e o stop podia recuar.
      let newSl = null;
      if (entryNum) {
        try {
          // Re-fetch position to get current SL after the half-close settled
          const isLong   = openPos.side === "Buy";
          const posAfter = await getOpenPosition(sym, isLong ? "long" : "short");
          if (!posAfter) throw new Error("posição já não está aberta após o fecho parcial");
          const currentSl = posAfter.stopLoss ?? 0;
          // a ≥ b no sentido "mais protetor": acima para longs, abaixo para shorts
          const tighter = (a, b) => isLong ? a > b : a < b;

          let beBuffer = 0;
          if (CONFIG.breakEvenBufferAtr > 0) {
            try {
              const beAtr = await fetchATR(sym, symbolState[sym]?.lastInterval || CONFIG.candleInterval);
              beBuffer    = beAtr * CONFIG.breakEvenBufferAtr;
            } catch {}
          }
          const beSl = isLong ? entryNum - beBuffer : entryNum + beBuffer;
          const tol  = entryNum * 1e-6;
          const atOrPastBe = currentSl > 0 && !tighter(beSl, currentSl + (isLong ? tol : -tol));

          if (atOrPastBe) {
            // TP2+ — move SL halfway between current SL and this TP price
            newSl = (currentSl + priceNum) / 2;
            console.log(`  ✅ SL progressivo (TP2+): $${currentSl} → $${formatPrice(newSl)} (meio entre $${currentSl} e $${priceNum})`);
          } else {
            // TP1 — move SL to entry ± ATR buffer (avoids micro-retracções a bater no SL)
            newSl = beSl;
            const bufLabel = beBuffer > 0
              ? ` (entry $${entryNum} ${isLong ? "-" : "+"} ${CONFIG.breakEvenBufferAtr}×ATR=$${formatPrice(beBuffer)})`
              : "";
            console.log(`  ✅ SL break-even (TP1): → $${formatPrice(newSl)}${bufLabel}`);
          }

          // Validate SL is on the correct side of current price before submitting.
          // If the position is in loss at TP time the computed break-even can end up
          // on the wrong side, causing BingX to reject the order.
          const slInvalid = isLong ? newSl >= priceNum : newSl <= priceNum;
          if (slInvalid) {
            console.log(`  ⚠️  SL break-even $${formatPrice(newSl)} inválido para ${openPos.side} @ $${priceNum} — ajuste ignorado`);
            newSl = null;
          } else if (currentSl > 0 && !tighter(newSl, currentSl)) {
            console.log(`  ℹ️  SL atual $${currentSl} já é mais protetor que $${formatPrice(newSl)} — mantido (o SL nunca recua)`);
            newSl = null;
          } else {
            // Se a colocação falhar, o SL NÃO mudou — anunciá-lo no Telegram dava uma
            // protecção que não existe (era o que acontecia com o quantity em falta).
            try { await setBreakEvenStop(sym, newSl, openPos.side); }
            catch (e) { newSl = null; throw e; }
          }
        } catch (e) {
          console.log(`  ⚠️  Ajuste de SL falhou: ${e.message}`);
        }
      } else {
        console.log(`  ℹ️  entry_price não fornecido — SL não alterado`);
      }

      await sendTelegram(
        `🎯 <b>Take-Profit Bot v3</b> — ${sym}\n` +
        `Posição ${openPos.side} | Fechado: ${result.closedQty} | Resta: ${result.remainingQty}\n` +
        `Taxa: ${result.filledAs === "maker" ? "maker 💚" : result.filledAs === "mixed" ? "parte maker, parte taker" : "taker"}\n` +
        (newSl !== null ? `🛡 Novo SL: $${formatPrice(newSl)}\n` : "") +
        (opPnl !== null ? `💰 PnL operação: ${opPnl >= 0 ? "+" : ""}$${opPnl.toFixed(2)}\n` : "") +
        (dailyPnl !== null ? `📊 PnL hoje (${sym}): $${dailyPnl.toFixed(2)}\n` : "")
      );
      return;
    } catch (err) {
      console.log(`  ❌ TP ERROR — ${err.message}`);
      await sendTelegram(`❌ <b>Bot v3 ${sym}</b> — Erro no TP\n${err.message}`);
      return;
    }
  }

  if (CONFIG.paperTrading) {
    const paperId = `PAPER-${Date.now()}`;
    console.log(`  📋 PAPER TRADE — ${actionLower.toUpperCase()} $${CONFIG.tradeSize} ${sym}`);
    logTrade(sym, actionLower, priceNum, CONFIG.tradeSize, paperId, "PAPER", "Signal received");
    await sendTelegram(`📋 <b>Bot v3 ${sym}</b> — PAPER ${actionLower.toUpperCase()}\nPreço: $${priceNum} | Size: $${CONFIG.tradeSize}\nSL: ${CONFIG.stopLossPct*100}%`);
    return;
  }

  // ── Daily loss limit check ────────────────────────────────────────────────
  let dailyPnlLine = "";  // included in trade Telegram message if limits are configured
  if (CONFIG.maxDailyLossPerSymbol > 0 || CONFIG.maxDailyLossTotal > 0) {
    try {
      const [symbolPnl, totalPnl] = await Promise.all([
        CONFIG.maxDailyLossPerSymbol > 0 ? getDailyClosedPnl(sym) : Promise.resolve(0),
        CONFIG.maxDailyLossTotal      > 0 ? getDailyClosedPnl()   : Promise.resolve(0),
      ]);

      if (CONFIG.maxDailyLossPerSymbol > 0 && symbolPnl < -CONFIG.maxDailyLossPerSymbol) {
        const msg = `🛑 Limite de perda diária por par atingido em ${sym}: $${symbolPnl.toFixed(2)} (limite: -$${CONFIG.maxDailyLossPerSymbol})`;
        console.log(`  ${msg}`);
        await sendTelegram(`🛑 <b>Bot v3 ${sym}</b> — Bloqueado\n${msg}`);
        return;
      }

      if (CONFIG.maxDailyLossTotal > 0 && totalPnl < -CONFIG.maxDailyLossTotal) {
        const msg = `🛑 Limite de perda diária global atingido: $${totalPnl.toFixed(2)} (limite: -$${CONFIG.maxDailyLossTotal})`;
        console.log(`  ${msg}`);
        await sendTelegram(`🛑 <b>Bot v3</b> — Bloqueado (todos os pares)\n${msg}`);
        return;
      }

      dailyPnlLine = `📊 PnL hoje — ${sym}: $${symbolPnl.toFixed(2)} | Total: $${totalPnl.toFixed(2)}`;
      console.log(`  ${dailyPnlLine}`);
    } catch (e) {
      console.log(`  ⚠️  Não foi possível verificar PnL diário: ${e.message} — a continuar`);
    }
  }

  // Live execution
  let reversalPos = null; // posição contrária a fechar — só depois de os filtros aprovarem a entrada
  try {
    if (CONFIG.tradeMode === "futures") {
      await setLeverage(sym, effectiveLev);
      console.log(`  Leverage set to ${effectiveLev}x`);

      // Em hedge pode haver LONG e SHORT: a do MESMO lado é um duplicado (guarda abaixo),
      // a do lado OPOSTO é a que se reverte. Antes usava-se a maior, que podia ser a errada.
      // Em one-way há no máximo uma, e o comportamento é o mesmo de sempre.
      const sigSide = actionLower === "buy" ? "Buy" : "Sell";
      const symPos  = await getOpenPositionsFor(sym);
      const openPos = symPos.find(p => p.side === sigSide) || symPos.find(p => p.side !== sigSide) || null;

      // ── Cooldown + daily SL limit ───────────────────────────────────────────
      const cooldownCheck = await checkCooldownAndSlLimit(sym, actionLower, !!openPos);
      if (cooldownCheck.blocked) {
        console.log(`  ${cooldownCheck.reason}`);
        logTrade(sym, actionLower, priceNum, CONFIG.tradeSize, "", "BLOCKED", cooldownCheck.reason);
        await sendTelegram(`${cooldownCheck.reason}\n<b>Bot v3 ${sym}</b> — sinal ${actionLower.toUpperCase()} ignorado`);
        return;
      }

      // ── Duplicate signal guard ──────────────────────────────────────────────
      if (openPos && openPos.side.toLowerCase() === actionLower) {
        console.log(`  ⚠️  Already ${openPos.side} (qty=${openPos.size}) — skipping duplicate signal`);
        logTrade(sym, actionLower, priceNum, CONFIG.tradeSize, "", "SKIPPED", `Already ${openPos.side}`);
        await sendTelegram(`⏭ <b>Bot v3 ${sym}</b> — Sinal ignorado\nJá tem posição ${openPos.side} aberta (qty=${openPos.size})`);
        return;
      }

      // ── Trend filter ────────────────────────────────────────────────────────
      if (CONFIG.trendMarginPct > 0) {
        try {
          const trendInt = toBingXInterval(CONFIG.trendInterval);
          const ema      = await fetchTrendEMA(sym, trendInt, CONFIG.trendEmaPeriod);
          const diff     = (priceNum - ema) / ema; // >0 = price above EMA (bullish)
          const trendDir = diff >= 0 ? "BULLISH" : "BEARISH";
          console.log(`  Tendência EMA${CONFIG.trendEmaPeriod}(${trendInt}m): $${ema.toFixed(4)} | ${trendDir} | diff=${(diff * 100).toFixed(2)}%`);

          const againstTrend =
            (actionLower === "buy"  && diff < -CONFIG.trendMarginPct) ||
            (actionLower === "sell" && diff >  CONFIG.trendMarginPct);

          if (againstTrend) {
            const diffPct = (Math.abs(diff) * 100).toFixed(2);
            console.log(`  🚫 ${actionLower.toUpperCase()} bloqueado — ${diffPct}% contra tendência ${trendDir} (margem ${(CONFIG.trendMarginPct * 100).toFixed(1)}%)`);

            // Close existing opposite position before blocking the new order
            if (openPos) {
              console.log(`  🔄 A fechar ${openPos.side} (qty=${openPos.size}) — sinal contra tendência...`);
              const closeResult = await closePosition(sym, openPos);
              console.log(`  ✅ Posição fechada — ${closeResult.orderId}`);
              logTrade(sym, openPos.side === "Buy" ? "sell" : "buy", priceNum, CONFIG.tradeSize, closeResult.orderId, "LIVE", `Fechado — sinal ${actionLower} contra tendência ${trendDir}`);
            }

            await sendTelegram(
              `🚫 <b>Bot v3 ${sym}</b> — ${actionLower.toUpperCase()} bloqueado\n` +
              `Sinal ${diffPct}% contra tendência ${trendDir}\n` +
              `EMA${CONFIG.trendEmaPeriod}(${trendInt}m): $${ema.toFixed(4)} | Preço: $${priceNum}\n` +
              (openPos ? `📤 Posição ${openPos.side} fechada` : "Sem posição aberta")
            );
            return;
          }
          const isAligned = (actionLower === "buy" && diff >= 0) || (actionLower === "sell" && diff < 0);
          if (isAligned) {
            console.log(`  ✅ Filtro tendência OK: alinhado com ${trendDir} (diff=${(diff * 100).toFixed(2)}%)`);
          } else {
            console.log(`  ✅ Filtro tendência OK: ${(Math.abs(diff) * 100).toFixed(2)}% contra tendência — dentro da margem ${(CONFIG.trendMarginPct * 100).toFixed(1)}%`);
          }
        } catch (e) {
          console.log(`  ⚠️  Trend filter falhou: ${e.message} — a continuar`);
        }
      }

      // ── Close opposite position (normal reversal) ───────────────────────────
      if (openPos) {
        // Reversal loss guard — two tiers:
        //   loss > MAX_REVERSAL_HARD_CAP_USD → force-close the loser (cut the loss),
        //     skip the new entry. Caps tail risk under Cross margin.
        //   MAX_REVERSAL_LOSS_USD < loss ≤ hard cap → hold for recovery (no reversal).
        //   loss ≤ MAX_REVERSAL_LOSS_USD → reverse normally (falls through below).
        const loss = -openPos.unrealizedPnl; // positive = magnitude of the unrealized loss

        if (CONFIG.maxReversalHardCapUSD > 0 && loss > CONFIG.maxReversalHardCapUSD) {
          console.log(`  🛑 ${sym}: ${openPos.side} com perda $${openPos.unrealizedPnl.toFixed(2)} > teto $${CONFIG.maxReversalHardCapUSD} — a fechar (cortar perda), sem nova entrada`);
          const closeResult = await closePosition(sym, openPos);
          console.log(`  ✅ POSITION CLOSED (hard cap) — ${closeResult.orderId}`);
          logTrade(sym, openPos.side.toLowerCase() === "buy" ? "sell" : "buy", priceNum, CONFIG.tradeSize, closeResult.orderId, "LIVE", `Hard-cap close: perda $${openPos.unrealizedPnl.toFixed(2)} > teto $${CONFIG.maxReversalHardCapUSD}`);
          await sendTelegram(
            `🛑 <b>Bot v3 ${sym}</b> — Perdedor fechado (teto de perda)\n` +
            `${openPos.side} PnL $${openPos.unrealizedPnl.toFixed(2)} > teto -$${CONFIG.maxReversalHardCapUSD}\n` +
            `Perda cortada — nova entrada ${actionLower.toUpperCase()} ignorada`
          );
          return;
        }

        if (CONFIG.maxReversalLossUSD > 0 && loss > CONFIG.maxReversalLossUSD) {
          const pnlDisplay = `$${openPos.unrealizedPnl.toFixed(2)}`;
          const msg = `⏸ Reversão bloqueada — ${openPos.side} tem PnL não realizado ${pnlDisplay} (limite: -$${CONFIG.maxReversalLossUSD})\nA aguardar recuperação antes de reverter para ${actionLower.toUpperCase()}`;
          console.log(`  ${msg}`);
          await sendTelegram(`⏸ <b>Bot v3 ${sym}</b> — Reversão bloqueada\n${msg}`);
          return;
        }
        // O fecho fica para DEPOIS dos filtros de entrada (volume, taxas, volatilidade,
        // R:R, spread). Antes fechava-se aqui e um filtro a seguir recusava a nova
        // entrada — a posição ficava fechada sem a reversão. Se um filtro recusar, a
        // posição existente mantém-se como estava.
        reversalPos = openPos;
      }
    }

    // Resolve interval — payload {{interval}} takes priority over CANDLE_INTERVAL env var
    const candleInterval = toBingXInterval(payloadInterval || CONFIG.candleInterval);
    if (payloadInterval) console.log(`  Intervalo do payload: ${payloadInterval} → BingX: ${candleInterval}m`);

    // Resolve ATR — payload first, then fetch from BingX candles using signal's own interval
    const atrNum = payloadAtr ? parseFloat(payloadAtr) : null;
    let resolvedAtr = atrNum;
    if (resolvedAtr) {
      console.log(`  ATR recebido do payload: $${resolvedAtr.toFixed(4)}`);
    } else {
      try {
        resolvedAtr = await fetchATR(sym, candleInterval);
        console.log(`  ATR(${CONFIG.atrPeriod},${candleInterval}m) calculado: $${resolvedAtr.toFixed(4)}`);
      } catch (e) {
        console.log(`  ⚠️  ATR fetch falhou: ${e.message} — SL fixo será usado`);
      }
    }

    // ── Dynamic leverage ──────────────────────────────────────────────────────
    let dynLev = effectiveLev;
    if (CONFIG.dynamicLeverage && resolvedAtr) {
      try {
        const avg50 = await fetchATRAvg50(sym, candleInterval);
        dynLev      = calcDynamicLeverage(resolvedAtr, avg50, effectiveLev);
        const ratio = (resolvedAtr / avg50).toFixed(2);
        if (dynLev !== effectiveLev) {
          console.log(`  📊 Alavancagem dinâmica: ${effectiveLev}x → ${dynLev}x (ATR ${ratio}× acima da média)`);
        } else {
          console.log(`  ✅ Alavancagem dinâmica: ${dynLev}x (ATR ${ratio}× da média — sem redução)`);
        }
      } catch (e) {
        console.log(`  ⚠️  Alavancagem dinâmica falhou: ${e.message} — a usar ${effectiveLev}x`);
      }
    }

    // ── Volume filter ─────────────────────────────────────────────────────────
    if (CONFIG.volumeFilterMult > 0) {
      try {
        const { currentVol, avgVol, ratio } = await fetchVolumeRatio(sym, candleInterval, CONFIG.volumeFilterPeriods);
        if (ratio < CONFIG.volumeFilterMult) {
          const msg = `⏸ Volume baixo: ${ratio.toFixed(2)}× média — mínimo ${CONFIG.volumeFilterMult}× — sinal ignorado`;
          console.log(`  ${msg}`);
          await sendTelegram(`⏸ <b>Bot v3 ${sym}</b> — Sinal ignorado\n${msg}\nVol atual: ${currentVol.toFixed(0)} | Média(${CONFIG.volumeFilterPeriods}): ${avgVol.toFixed(0)}`);
          return;
        }
        console.log(`  ✅ Filtro volume OK: ${ratio.toFixed(2)}× média (mínimo ${CONFIG.volumeFilterMult}×)`);
      } catch (e) {
        console.log(`  ⚠️  Filtro volume falhou: ${e.message} — a continuar`);
      }
    }

    // Effective SL % — use payload SL price if provided, otherwise ATR-derived.
    // All pre-entry filters (fee viability, volatility, R:R) use this same value
    // so they stay consistent with the SL that will actually be placed.
    const slNum = parseFloat(payloadSl) > 0 ? parseFloat(payloadSl) : null;
    const effectiveSlPct = slNum
      ? Math.abs(priceNum - slNum) / priceNum
      : resolvedAtr
        ? (resolvedAtr * CONFIG.atrMultiplier) / priceNum
        : CONFIG.stopLossPct;
    const slSource = slNum ? `payload ($${slNum})` : resolvedAtr ? `ATR×${CONFIG.atrMultiplier}` : "fixo";
    if (slNum) console.log(`  SL do payload: $${slNum} | distância ${(effectiveSlPct * 100).toFixed(3)}%`);

    // ── Fee viability filter ──────────────────────────────────────────────────
    // Skip trade if expected TP1 profit (1:1 RR, half position) < round-trip fees × threshold.
    // Uses the real BingX taker fee for both sides (worst case) — if chase limit fires, we're even better off.
    const fees = await getFeeRates(sym);
    if (CONFIG.feeViabilityThreshold > 0 && (slNum || resolvedAtr)) {
      const notional        = CONFIG.tradeSize * effectiveLev;
      const feesRoundTrip   = notional * fees.taker * 2;
      const expectedTp1     = notional * effectiveSlPct * 0.5;
      const minRequired     = feesRoundTrip * CONFIG.feeViabilityThreshold;
      if (expectedTp1 < minRequired) {
        const msg = `⏸ Trade ignorado — TP1 esperado ($${expectedTp1.toFixed(2)}) < taxas ($${feesRoundTrip.toFixed(2)} @ taker ${pct(fees.taker)} ${fees.source}) × ${CONFIG.feeViabilityThreshold}`;
        console.log(`  ${msg}`);
        await sendTelegram(`⏸ <b>Bot v3 ${sym}</b> — Sinal ignorado\n${msg}\nSL (${slSource}): ${(effectiveSlPct*100).toFixed(3)}% demasiado pequeno para cobrir taxas`);
        return;
      }
      console.log(`  ✅ Viabilidade taxas OK: TP1 $${expectedTp1.toFixed(2)} ≥ taxas $${feesRoundTrip.toFixed(2)} (taker ${pct(fees.taker)} ${fees.source}) × ${CONFIG.feeViabilityThreshold}`);
    }

    // ── Volatility filter ─────────────────────────────────────────────────────
    if (CONFIG.maxSlPct > 0 && (slNum || resolvedAtr)) {
      if (effectiveSlPct > CONFIG.maxSlPct) {
        const slPctStr    = (effectiveSlPct * 100).toFixed(2);
        const limitPctStr = (CONFIG.maxSlPct * 100).toFixed(1);
        const msg = `⏸ Sinal ignorado — SL demasiado largo: ${slPctStr}% > limite ${limitPctStr}%`;
        console.log(`  ${msg}`);
        await sendTelegram(
          `⏸ <b>Bot v3 ${sym}</b> — Sinal ignorado\n` +
          `SL (${slSource}) demasiado largo\n` +
          `SL: ${slPctStr}% | Limite: ${limitPctStr}%`
        );
        return;
      }
      console.log(`  ✅ Filtro volatilidade OK: SL ${(effectiveSlPct * 100).toFixed(2)}% ≤ ${(CONFIG.maxSlPct * 100).toFixed(1)}%`);
    }

    // ── Minimum R:R filter ────────────────────────────────────────────────────
    if (CONFIG.minRR > 0 && (slNum || resolvedAtr)) {
      const impliedTpPct = effectiveSlPct * CONFIG.minRR;
      if (CONFIG.maxTpPct > 0 && impliedTpPct > CONFIG.maxTpPct) {
        const msg = `⏸ TP implícito ${(impliedTpPct * 100).toFixed(2)}% (SL ${(effectiveSlPct * 100).toFixed(2)}% × ${CONFIG.minRR}) > máx ${(CONFIG.maxTpPct * 100).toFixed(2)}% — sinal ignorado`;
        console.log(`  ${msg}`);
        await sendTelegram(
          `⏸ <b>Bot v3 ${sym}</b> — Sinal ignorado\n` +
          `${msg}\n` +
          `SL (${slSource}): ${(effectiveSlPct * 100).toFixed(2)}%\n` +
          `Para R:R≥${CONFIG.minRR} o TradingView teria de alvo ≥${(impliedTpPct * 100).toFixed(2)}% — demasiado`
        );
        return;
      }
      console.log(`  ✅ R:R OK: SL ${(effectiveSlPct * 100).toFixed(2)}% → TP implícito ${(impliedTpPct * 100).toFixed(2)}% (×${CONFIG.minRR})${CONFIG.maxTpPct > 0 ? ` ≤ máx ${(CONFIG.maxTpPct * 100).toFixed(2)}%` : ""}`);
    }

    // ── Spread check ─────────────────────────────────────────────────────────
    if (CONFIG.maxSpreadPct > 0) {
      try {
        const { bid, ask, spreadPct } = await fetchSpreadPct(sym);
        if (spreadPct > CONFIG.maxSpreadPct) {
          const msg = `⏸ Spread demasiado largo: ${(spreadPct * 100).toFixed(4)}% (máx ${(CONFIG.maxSpreadPct * 100).toFixed(4)}%) — sinal ignorado`;
          console.log(`  ${msg}`);
          await sendTelegram(`⏸ <b>Bot v3 ${sym}</b> — Sinal ignorado\n${msg}\nBid: $${bid} | Ask: $${ask}`);
          return;
        }
        console.log(`  ✅ Spread OK: ${(spreadPct * 100).toFixed(4)}% ≤ ${(CONFIG.maxSpreadPct * 100).toFixed(4)}% (bid $${bid} / ask $${ask})`);
      } catch (e) {
        console.log(`  ⚠️  Spread check falhou: ${e.message} — a continuar`);
      }
    }

    // ── Close opposite position (normal reversal) — filtros todos aprovados ────
    if (reversalPos) {
      const pnlInfo = CONFIG.maxReversalLossUSD > 0 ? ` | PnL: $${reversalPos.unrealizedPnl.toFixed(2)}` : "";
      console.log(`  🔄 Closing existing ${reversalPos.side} (qty=${reversalPos.size})${pnlInfo} before opening ${actionLower.toUpperCase()}...`);
      const closeResult = await closeMakerFirst(sym, reversalPos, null, "Reversão");
      console.log(`  ✅ POSITION CLOSED — ${closeResult.orderId}`);
      logTrade(sym, reversalPos.side.toLowerCase() === "buy" ? "sell" : "buy", priceNum, CONFIG.tradeSize, closeResult.orderId, "LIVE", `Closed ${reversalPos.side} — reversing to ${actionLower}`);
    }

    // TP do payload só para as fontes que o enviam na própria entrada (ORB930). As restantes
    // estratégias fecham por webhook "tp" (meia posição + break-even) — um TP nativo
    // fecharia a posição inteira antes disso.
    const tpFromSource = PAYLOAD_TP_SOURCES.has(String(payloadSource || "").trim().toUpperCase());
    const tpNum = tpFromSource && parseFloat(payloadTp) > 0 ? parseFloat(payloadTp) : null;
    if (tpNum) console.log(`  TP do payload (${payloadSource}): $${tpNum}`);
    const order = await placeOrder(sym, actionLower, priceNum, dynLev, resolvedAtr, slNum, tpNum);
    const feeType = order.filledAs === "maker" ? `maker ${pct(fees.maker)} 💚` : `taker ${pct(fees.taker)}`;
    console.log(`  ✅ ORDER PLACED — ${order.orderId} | ${feeType}`);
    recordSignalPlaced(sym, actionLower, priceNum, effectiveLev, candleInterval); // store leverage+interval for re-entries

    if (CONFIG.tradeMode === "futures") {
      await setTrailingStop(sym, actionLower, priceNum, resolvedAtr);
    }

    const slLabel  = order.atrUsed
      ? `$${order.slPrice} (${(order.slPct * 100).toFixed(2)}% = ${CONFIG.atrMultiplier}×ATR)`
      : `$${order.slPrice} (${(order.slPct * 100).toFixed(2)}% fixo)`;
    const feeLabel = feeType;

    logTrade(sym, actionLower, priceNum, CONFIG.tradeSize, order.orderId, "LIVE", `SL=$${order.slPrice} | fee=${order.filledAs}`);
    await sendTelegram(
      `✅ <b>Bot v3 ${sym}</b> — LIVE ${actionLower.toUpperCase()}\n` +
      `Preço: $${priceNum} | Size: $${order.tradeSize ?? CONFIG.tradeSize}\n` +
      `SL: ${slLabel} | TP: ${order.tpPlaced ? `$${order.tpPlaced} (${payloadSource}, na BingX)` : "via TradingView"}\n` +
      (order.tpSkipped ? `⚠️ ${order.tpSkipped} — entrou sem TP, coloca-o na app\n` : "") +
      `Taxa: ${feeLabel}\n` +
      (dailyPnlLine ? `${dailyPnlLine}\n` : "")
    );

  } catch (err) {
    console.log(`  ❌ ERROR — ${err.message}`);
    logTrade(sym, actionLower, priceNum, CONFIG.tradeSize, "", "ERROR", err.message);
    await sendTelegram(`❌ <b>Bot v3 ${sym}</b> — Erro na ordem\n${err.message}`);
  }
}

// ─── Start ────────────────────────────────────────────────────────────────────

initCsv();
loadSymbolState();
loadTargets();
loadRatchets();
loadGuards();
loadManualTps();
loadFills();

// ─── Prova de persistência ───────────────────────────────────────────────────
// Saber se DATA_DIR sobrevive a um redeploy não se adivinha pelo caminho: /data sem
// Volume montado é um diretório normal do contentor e desaparece com ele — e o estado
// (targets, re-entradas, ratchets) some sem um único erro. Este marcador é escrito a
// cada arranque; se no arranque seguinte não estiver lá, o disco é efémero.
const PERSIST_FILE = path.join(DATA_DIR, "persist-check.json");
let persistReport = "";
function checkPersistence() {
  let prev = null;
  try { if (existsSync(PERSIST_FILE)) prev = JSON.parse(readFileSync(PERSIST_FILE, "utf8")); } catch {}
  const counts = {
    targets:   Object.keys(targets).length,
    reentries: Object.values(symbolState).reduce((n, s) => n + Object.keys(getReentries(s)).length, 0),
    ratchets:  Object.keys(ratchets).length,
  };
  // O caminho REAL onde está a escrever é metade do diagnóstico: um Volume montado em
  // /data não serve de nada se a variável DATA_DIR não estiver definida no serviço —
  // o default é "." e o estado vai parar ao contentor, ao lado do volume.
  const where = `📁 DATA_DIR=<code>${DATA_DIR}</code>` +
    (DATA_DIR === "." ? " ⚠️ (default — sem DATA_DIR e sem Volume ligado a este serviço)" : "") +
    (VOLUME_PATH ? `\n💾 Volume Railway montado em <code>${VOLUME_PATH}</code>` : `\n💾 ⚠️ Sem Volume ligado a ESTE serviço (RAILWAY_VOLUME_MOUNT_PATH ausente) — verifica se está no serviço errado.`) +
    (DATA_DIR_MISMATCH ? `\n❌ <b>${DATA_DIR_MISMATCH}</b>` : "");
  if (prev?.bootAt) {
    persistReport = `✅ Estado PERSISTE (arranque anterior: ${new Date(prev.bootAt).toISOString().slice(0, 19).replace("T", " ")}). ` +
      `Restaurado: ${counts.targets} target(s), ${counts.reentries} re-entrada(s), ${counts.ratchets} ratchet(s).\n${where}`;
  } else {
    persistReport = `⚠️ Marcador de persistência AUSENTE — ou é o primeiro arranque de sempre, ou o disco é EFÉMERO ` +
      `e o estado é apagado a cada redeploy (targets e re-entradas perdidos).\n${where}\n` +
      `Verifica no Railway: o Volume tem de estar ligado a ESTE serviço e montado no caminho acima.`;
  }
  try { writeFileSync(PERSIST_FILE, JSON.stringify({ bootAt: Date.now(), counts }, null, 2)); }
  catch (e) { persistReport += ` | ❌ Não consigo sequer ESCREVER em ${DATA_DIR}: ${e.message}`; }
  console.log(`  ${persistReport}`);
}
app.listen(PORT, () => {
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  TradingView Webhook Bot v3 — BingX");
  console.log(`  Port     : ${PORT}`);
  // Nota: um DATA_DIR definido NÃO garante persistência — só um Volume montado garante.
  // checkPersistence() abaixo é que responde a isso, comparando com o arranque anterior.
  console.log(`  Data dir : ${DATA_DIR}${DATA_DIR === "." ? " (efémero — define DATA_DIR p/ Volume Railway)" : ""} | estado: ${SYMBOL_STATE_FILE}`);
  checkPersistence();
  console.log(`  Mode     : ${CONFIG.paperTrading ? "📋 PAPER TRADING" : "🔴 LIVE TRADING"}`);
  console.log(`  Leverage : ${CONFIG.leverage}x`);
  console.log(`  Trade    : $${CONFIG.tradeSize} per signal${CONFIG.riskPerTradeUSD > 0 ? ` (risk-based $${CONFIG.riskPerTradeUSD})` : ""}`);
  console.log(`  SL       : ATR(${CONFIG.atrPeriod}, ${CONFIG.candleInterval}m) × ${CONFIG.atrMultiplier} | fallback ${CONFIG.stopLossPct * 100}%`);
  console.log(`  Trailing : ${CONFIG.trailingAtrMult > 0 ? `${CONFIG.trailingAtrMult}×ATR (distinto do SL)` : `${CONFIG.atrMultiplier}×ATR (= SL, TRAILING_ATR_MULT para separar)`} | breakeven garantido`);
  console.log(`  Vol.filter: ${CONFIG.maxSlPct > 0 ? `skip se SL > ${(CONFIG.maxSlPct * 100).toFixed(1)}%` : "desativado (MAX_SL_PCT=0)"}`);
  console.log(`  Tendência : ${CONFIG.trendMarginPct > 0 ? `EMA${CONFIG.trendEmaPeriod}(${CONFIG.trendInterval}m) | margem ${(CONFIG.trendMarginPct * 100).toFixed(1)}%` : "desativado (TREND_MARGIN_PCT=0)"}`);
  console.log(`  Chase Limit: ${CONFIG.chaseLimitEnabled ? `ativo — timeout ${CONFIG.chaseLimitTimeoutMs}ms → fallback Market` : "desativado (sempre Market)"}`);
  console.log(`  Saída maker: ${CONFIG.exitMakerEnabled ? `TP/commit/reversão tentam limite post-only ${CONFIG.exitMakerTimeoutMs}ms → resto a Market` : "desativado (EXIT_MAKER_ENABLED=false)"}`);
  console.log(`  BE buffer : ${CONFIG.breakEvenBufferAtr > 0 ? `${CONFIG.breakEvenBufferAtr}×ATR abaixo/acima da entrada` : "desativado (SL exato na entrada)"}`);
  console.log(`  Fee filter: ${CONFIG.feeViabilityThreshold > 0 ? `skip se TP1 < taxas × ${CONFIG.feeViabilityThreshold}` : "desativado"}`);
  console.log(`  R:R mín   : ${CONFIG.minRR > 0 ? `${CONFIG.minRR} — TP implícito=SL×${CONFIG.minRR}${CONFIG.maxTpPct > 0 ? ` | bloq. se TP implícito > ${(CONFIG.maxTpPct*100).toFixed(2)}%` : " | sem cap (MAX_TP_PCT=0)"}` : "desativado (MIN_RR=0)"}`);
  console.log(`  TP guard  : ${CONFIG.minTpPnlUSD !== 0 ? `skip TP se PnL < $${CONFIG.minTpPnlUSD}` : "desativado — TP sempre executa (MIN_TP_PNL_USD para ativar)"}`);
  console.log(`  Reversão  : ${CONFIG.maxReversalLossUSD > 0 ? `segura se perda > $${CONFIG.maxReversalLossUSD}` : "sempre permitida (MAX_REVERSAL_LOSS_USD=0)"}${CONFIG.maxReversalHardCapUSD > 0 ? ` | fecha sempre se perda > $${CONFIG.maxReversalHardCapUSD} (teto)` : " | sem teto (MAX_REVERSAL_HARD_CAP_USD=0)"}`);
  console.log(`  Lev.dinâm : ${CONFIG.dynamicLeverage ? "ativo (ATR>avg→75% | ATR>1.5×avg→50%)" : "desativado (DYNAMIC_LEVERAGE=true para ativar)"}`);
  console.log(`  Horário   : ${CONFIG.tradeHoursStart !== null ? `${String(CONFIG.tradeHoursStart).padStart(2,"0")}:00–${String(CONFIG.tradeHoursEnd).padStart(2,"0")}:00 UTC` : "24/7 (TRADE_HOURS_START/END para limitar)"}`);
  console.log(`  Volume    : ${CONFIG.volumeFilterMult > 0 ? `skip se vol < ${CONFIG.volumeFilterMult}× média(${CONFIG.volumeFilterPeriods})` : "desativado (VOLUME_FILTER_MULT para ativar)"}`);
  console.log(`  Timeout   : ${CONFIG.positionTimeoutHours > 0 ? `fecha após ${CONFIG.positionTimeoutHours}h se PnL entre $${CONFIG.positionTimeoutPnlMin} e $${CONFIG.positionTimeoutPnlMax}` : "desativado (POSITION_TIMEOUT_HOURS para ativar)"}`);
  console.log(`  Spread    : ${CONFIG.maxSpreadPct > 0 ? `skip se spread > ${(CONFIG.maxSpreadPct * 100).toFixed(4)}%` : "desativado (MAX_SPREAD_PCT para ativar)"}`);
  console.log(`  Cooldown  : ${CONFIG.cooldownAfterSlMs > 0 ? `${CONFIG.cooldownAfterSlMs / 60000}min após SL inferido` : "desativado"}${CONFIG.maxSlPerSymbol > 0 ? ` | bloqueia após ${CONFIG.maxSlPerSymbol} SL/dia` : ""}`);
  console.log(`  Stable    : ${CONFIG.stableSymbols.length > 0 ? `${CONFIG.stableSymbols.join(", ")} | trailing ${CONFIG.stableTrailingStopPct * 100}%` : "desativado (STABLE_SYMBOLS vazio)"}`);
  console.log(`  Re-entrada: ${CONFIG.trailingReentryEnabled ? `breakout 1×/${CONFIG.reentryCooldownMs / 3600000}h após trailing-stop, expira em ${CONFIG.reentryExpiryHours}h` : "breakout desativado (TRAILING_REENTRY_ENABLED=true)"}`);
  console.log(`  /commit3  : menu lista ganhos > $${CONFIG.commitMinGainUSD} | ordem LIMITE na BingX @ pullback ${CONFIG.commitPullbackAtrMult}×ATR (fallback ${(CONFIG.commitPullbackPct * 100).toFixed(2)}%) | expira em ${CONFIG.reentryExpiryHours}h${CONFIG.commitBreakoutAtrMult > 0 ? ` | fallback mercado se romper ${CONFIG.commitBreakoutAtrMult}×ATR` : ""}`);
  console.log(`  Auto-commit: ${CONFIG.autoCommitGainPct > 0 ? `encaixa quando PnL ≥ ${CONFIG.autoCommitGainPct}% da margem` : CONFIG.autoCommitGainUSD > 0 ? `encaixa quando PnL ≥ $${CONFIG.autoCommitGainUSD}` : "desativado (AUTO_COMMIT_GAIN_PCT ou _USD para ativar)"} | verifica a cada ${CONFIG.positionPollMs / 1000}s (POSITION_POLL_MS)`);
  console.log(`  /target3  : encaixe condicional por posição (fecha + re-entrada quando PnL ≥ X) | mesmo poller`);
  console.log(`  Guardas   : ${CONFIG.guardEnabled ? `posição sem stop há ${CONFIG.guardNakedMinutes} min (repete a cada ${CONFIG.guardRepeatMinutes} min) | tecto de perda ${CONFIG.guardMaxLossPct > 0 ? `${+(CONFIG.guardMaxLossPct * 100).toFixed(2)}% do notional, máx ` : ""}$${CONFIG.guardMaxLossUsd} | reforço em perda | liquidação a ${CONFIG.guardLiqWarn * 100}%/${CONFIG.guardLiqCrit * 100}% | ${CONFIG.guardAutoStop ? "COLOCA o stop do tecto" : "só avisa"}` : "desativadas (GUARD_ENABLED=false)"}`);
  console.log(`  Ratchet SL: ${CONFIG.trailRatchetEnabled ? `acompanha o lucro movendo o SL (nunca recua) a cada ${CONFIG.positionPollMs / 1000}s | só com a posição em lucro${CONFIG.trailRatchetActivatePct > 0 ? ` (+${(CONFIG.trailRatchetActivatePct * 100).toFixed(2)}% além da entrada)` : ""} | até ao break-even com +${CONFIG.trailBeAtr} ATR a favor${CONFIG.trailBeGapAtr > 0 ? ` (folga mín ${CONFIG.trailBeGapAtr} ATR ao melhor preço)` : ""}, depois a ${CONFIG.trailRatchetAtr} ATR do melhor preço | só com novo melhor preço, ATR fixo por entrada | SL editado na app: mantém a distância escolhida | passo máx ${CONFIG.trailMaxStepFrac > 0 && CONFIG.trailMaxStepFrac < 1 ? `${Math.round(CONFIG.trailMaxStepFrac * 100)}% da distância ao preço` : "sem limite"} | folga mín ${CONFIG.trailMinGapUsd > 0 ? `${CONFIG.trailMinGapUsd} ao PnL atual` : "sem"} | passo mín ${CONFIG.trailRatchetMinStepAtr} × ATR(${CONFIG.atrPeriod}, ${CONFIG.candleInterval}m), sem ATR ${(CONFIG.trailRatchetMinStepPct * 100).toFixed(0)}% da distância | não cria SL onde não existe` : "desativado (TRAIL_RATCHET_ENABLED=true para ativar)"}`);
  console.log(`  Chase     : ${CONFIG.commitChaseEnabled ? `reajusta a limite de re-entrada a cada ${CONFIG.commitChaseIntervalMs / 1000}s (${(CONFIG.commitChaseStepPct * 100).toFixed(0)}% do que falta, máx ${CONFIG.commitChaseMaxSteps} passos, cede no máx ${(CONFIG.commitChaseMaxPct * 100).toFixed(0)}% do pullback)` : "desativado (COMMIT_CHASE_ENABLED=true para ativar)"}`);
  console.log(`  Endpoint : POST /webhook`);
  console.log(`  Payload  : { "secret":"...", "action":"buy|sell", "symbol":"BTCUSDT", "price":75000, "sl":74000 (opcional), "atr":0.5 (opcional) }`);
  console.log("═══════════════════════════════════════════════════════════");

  // Start background position timeout checker (every 5 min)
  if (CONFIG.positionTimeoutHours > 0) {
    setInterval(nonOverlapping("Timeout checker", checkPositionTimeouts), 5 * 60 * 1000);
    console.log(`⏱  Position timeout checker ativo — verifica a cada 5min`);
  }

  // Start background re-entry checker (every 1 min). Always on so manual /commit3 pullback
  // watches are serviced; breakout auto-detection is still gated by TRAILING_REENTRY_ENABLED.
  setInterval(nonOverlapping("Re-entry checker", checkTrailingReentries), 60 * 1000);
  console.log(`🔁 Re-entry checker ativo (1min) — breakout: ${CONFIG.trailingReentryEnabled ? "on" : "off"} | pullback /commit3: on`);

  // TPs escalonados das entradas limit/stop do /buy3 e /sell3 (sem entradas à espera não faz nada)
  setInterval(nonOverlapping("TPs manuais", checkManualTps), 15 * 1000);
  if (manualTps.length) console.log(`🎯 TPs à espera da entrada: ${manualTps.map(w => w.sym).join(", ")}`);

  // Position poller: auto-commit + /target3. Always on (targets can be set at any time;
  // the tick is a no-op when neither applies).
  setInterval(nonOverlapping("Position poller", checkAutoCommit), CONFIG.positionPollMs);
  console.log(`🎯 Position poller ativo (${CONFIG.positionPollMs / 1000}s) — /target3: on | auto-commit: ${autoCommitEnabled() ? `PnL ≥ ${CONFIG.autoCommitGainPct > 0 ? `${CONFIG.autoCommitGainPct}% da margem da posição` : `$${CONFIG.autoCommitGainUSD}`}` : "off"}${Object.keys(targets).length ? ` | targets carregados: ${Object.keys(targets).join(", ")}` : ""}`);

  // BingX: DETETAR o modo de posição (não o forçar). A conta pode estar em hedge —
  // é o que a BingX exige para ativos não-cripto — e forçar one-way revertia essa
  // escolha a cada redeploy. As ordens adaptam-se ao modo detetado.
  detectPositionMode();

  // Pré-carrega os contratos: toBingxSymbol é síncrono e só traduz nomes de exibição
  // (GBPUSD → NCFXGBP2USD-USDT) depois de a lista estar em cache.
  getContracts().catch(err => console.log(`  ⚠️ Contratos BingX não carregados: ${err.message}`));

  // Start Telegram command polling
  startTelegramPolling();

  // Diz no canal o que sobreviveu ao redeploy. Sem isto, perder targets num deploy é
  // invisível: o bot arranca "bem" e só se dá pela falta quando o encaixe não acontece.
  sendTelegram(
    `🔄 <b>Bot v3</b> — arranque\n${persistReport}` +
    (Object.keys(targets).length
      ? `\n🚩 Targets ativos: ${Object.entries(targets).map(([k, t]) => `${k.replace(":", " ")} → ${fmtUsd(t.usd)}`).join(" | ")}`
      : `\n🚩 Sem targets ativos.`)
  ).catch(() => {});
});
