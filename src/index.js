import { serve } from "bun";
import path from "node:path";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

// ---------------------------------------------------------------------------
// Response compression
//
// The dashboard polls ~10 JSON endpoints every two seconds, and that JSON
// (repeated keys, sparkline numbers) gzips 5–8×, so compressible responses of
// a useful size are gzipped when the client accepts it. Static files are
// compressed once per version (keyed by their ETag) rather than per request.
// ---------------------------------------------------------------------------
const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg\+xml)/;
const MIN_COMPRESS_BYTES = 1024;
const gzipCache = new Map();  // "path ETag" -> gzipped static file

// True when Accept-Encoding allows gzip (explicitly, or via *), honouring q=0.
function acceptsGzip(req) {
  const header = req.headers.get("accept-encoding");
  if (!header) return false;
  let gzip = null, star = null;
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const ok = qParam === undefined || Number(qParam.slice(2)) > 0;
    if (name === "gzip" || name === "x-gzip") gzip = ok;
    else if (name === "*") star = ok;
  }
  return gzip ?? star ?? false;
}

async function maybeCompress(req, res) {
  const type = res.headers.get("content-type") || "";
  if (!COMPRESSIBLE.test(type) || res.status === 204 || res.status === 304 || res.headers.has("content-encoding")) return res;
  res.headers.append("Vary", "Accept-Encoding");
  if (!acceptsGzip(req) || req.method === "HEAD") return res;
  const etag = res.headers.get("etag");
  // Size+mtime ETags can coincide across files, so the path is part of the key.
  const cacheKey = etag && new URL(req.url).pathname + " " + etag;
  let gz = cacheKey && gzipCache.get(cacheKey);
  if (!gz) {
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.byteLength < MIN_COMPRESS_BYTES) {
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    gz = Bun.gzipSync(body);
    if (cacheKey) {
      // A handful of files; the cap only matters when edits pile up versions
      // in a long-running dev server.
      if (gzipCache.size >= 256) gzipCache.clear();
      gzipCache.set(cacheKey, gz);
    }
  }
  const headers = new Headers(res.headers);
  headers.set("Content-Encoding", "gzip");
  headers.delete("Content-Length");
  return new Response(gz, { status: res.status, statusText: res.statusText, headers });
}

// Resolved once so static serving doesn't depend on the process's cwd, and so
// the containment check below compares absolute paths.
const PUBLIC_DIR = path.resolve(import.meta.dir, "..", "public");

const MAX_BODY_BYTES = 64 * 1024;

// Applied to every response. The UI sets inline style attributes from JS and
// pulls Noto faces from Google for writing systems the bundled fonts don't
// cover, hence 'unsafe-inline' for styles and the two font origins; scripts are
// restricted to same-origin files.
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  // Other sites can't embed or no-cors fetch anything served here.
  "Cross-Origin-Resource-Policy": "same-origin",
  // Features the dashboard never uses.
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
};

function withSecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

// ---------------------------------------------------------------------------
// Market definition
//
// This is a simulated market: prices random-walk on a fixed interval so the
// platform feels live without any external data feed. Each instrument's
// `volatility` is its daily volatility (BTC 3.5%, AAPL 1.2%); every 2-second
// tick moves the price by a slice of it sized so a day of ticks adds up to
// that figure.
//
// Two families of instrument trade here:
//   • spot     — equities, crypto and commodities. Bought/sold outright and
//                held long-only; the order debits or credits cash 1:1.
//   • future   — cash-settled derivatives. They trade on margin (leverage =
//                1 / marginRate), can be held long OR short, and are marked to
//                market continuously. One contract controls `multiplier` units
//                of the underlying, so its notional value is price × multiplier.
// ---------------------------------------------------------------------------
const SPOT = {
  // ----- Equities -----
  AAPL:  { name: "Apple Inc.",        sector: "Technology",    assetClass: "equity", basePrice: 195.20, volatility: 0.012 },
  MSFT:  { name: "Microsoft Corp.",   sector: "Technology",    assetClass: "equity", basePrice: 418.30, volatility: 0.010 },
  GOOGL: { name: "Alphabet Inc.",     sector: "Communication", assetClass: "equity", basePrice: 176.40, volatility: 0.013 },
  AMZN:  { name: "Amazon.com Inc.",   sector: "Consumer",      assetClass: "equity", basePrice: 184.70, volatility: 0.015 },
  NVDA:  { name: "NVIDIA Corp.",      sector: "Technology",    assetClass: "equity", basePrice: 124.90, volatility: 0.025 },
  TSLA:  { name: "Tesla Inc.",        sector: "Consumer",      assetClass: "equity", basePrice: 251.10, volatility: 0.030 },
  META:  { name: "Meta Platforms",    sector: "Communication", assetClass: "equity", basePrice: 502.30, volatility: 0.018 },
  JPM:   { name: "JPMorgan Chase",    sector: "Financials",    assetClass: "equity", basePrice: 198.60, volatility: 0.011 },
  V:     { name: "Visa Inc.",         sector: "Financials",    assetClass: "equity", basePrice: 275.40, volatility: 0.009 },
  WMT:   { name: "Walmart Inc.",      sector: "Consumer",      assetClass: "equity", basePrice: 67.80,  volatility: 0.008 },
  XOM:   { name: "Exxon Mobil",       sector: "Energy",        assetClass: "equity", basePrice: 113.20, volatility: 0.014 },
  DIS:   { name: "Walt Disney Co.",   sector: "Communication", assetClass: "equity", basePrice: 101.50, volatility: 0.016 },
  // ----- Crypto -----
  // Crypto trades in fractions of a coin: `step` is the lot size (the smallest
  // tradable increment) and `priceDecimals` the quote precision, so a $0.16
  // coin still moves visibly tick to tick.
  BTC:   { name: "Bitcoin",           sector: "Crypto",        assetClass: "crypto", basePrice: 67500,  volatility: 0.035, step: 0.00001 },
  ETH:   { name: "Ethereum",          sector: "Crypto",        assetClass: "crypto", basePrice: 3520,   volatility: 0.040, step: 0.0001 },
  SOL:   { name: "Solana",            sector: "Crypto",        assetClass: "crypto", basePrice: 165,    volatility: 0.050, step: 0.001 },
  BNB:   { name: "BNB",               sector: "Crypto",        assetClass: "crypto", basePrice: 590,    volatility: 0.035, step: 0.001 },
  XRP:   { name: "XRP",               sector: "Crypto",        assetClass: "crypto", basePrice: 0.55,   volatility: 0.045, step: 0.1,  priceDecimals: 4 },
  DOGE:  { name: "Dogecoin",          sector: "Crypto",        assetClass: "crypto", basePrice: 0.16,   volatility: 0.060, step: 1,    priceDecimals: 5 },
  ADA:   { name: "Cardano",           sector: "Crypto",        assetClass: "crypto", basePrice: 0.45,   volatility: 0.050, step: 0.1,  priceDecimals: 4 },
  AVAX:  { name: "Avalanche",         sector: "Crypto",        assetClass: "crypto", basePrice: 35,     volatility: 0.055, step: 0.01, priceDecimals: 3 },
  LINK:  { name: "Chainlink",         sector: "Crypto",        assetClass: "crypto", basePrice: 15,     volatility: 0.050, step: 0.01, priceDecimals: 3 },
  DOT:   { name: "Polkadot",          sector: "Crypto",        assetClass: "crypto", basePrice: 7,      volatility: 0.050, step: 0.01, priceDecimals: 3 },
  LTC:   { name: "Litecoin",          sector: "Crypto",        assetClass: "crypto", basePrice: 82,     volatility: 0.040, step: 0.001 },
  // ----- Commodities (spot) -----
  XAU:    { name: "Gold (Spot)",      sector: "Metals",        assetClass: "commodity", basePrice: 2350.00, volatility: 0.010, unit: "oz" },
  XAG:    { name: "Silver (Spot)",    sector: "Metals",        assetClass: "commodity", basePrice: 30.50,   volatility: 0.018, unit: "oz" },
  WTI:    { name: "WTI Crude Oil",    sector: "Energy",        assetClass: "commodity", basePrice: 78.40,   volatility: 0.020, unit: "bbl" },
  BRENT:  { name: "Brent Crude Oil",  sector: "Energy",        assetClass: "commodity", basePrice: 82.10,   volatility: 0.019, unit: "bbl" },
  NATGAS: { name: "Natural Gas",      sector: "Energy",        assetClass: "commodity", basePrice: 2.85,    volatility: 0.030, unit: "MMBtu" },
  COPPER: { name: "Copper",           sector: "Metals",        assetClass: "commodity", basePrice: 4.25,    volatility: 0.016, unit: "lb" },
  WHEAT:  { name: "Wheat",            sector: "Agriculture",   assetClass: "commodity", basePrice: 5.90,    volatility: 0.018, unit: "bu" },
  CORN:   { name: "Corn",             sector: "Agriculture",   assetClass: "commodity", basePrice: 4.40,    volatility: 0.017, unit: "bu" },
  COFFEE: { name: "Coffee",           sector: "Agriculture",   assetClass: "commodity", basePrice: 2.30,    volatility: 0.025, unit: "lb" },
  SUGAR:  { name: "Sugar",            sector: "Agriculture",   assetClass: "commodity", basePrice: 0.21,    volatility: 0.022, unit: "lb" },
};

const FUTURES = {
  GC: { name: "Gold Futures",       sector: "Metals",      underlying: "XAU",    multiplier: 100,   marginRate: 0.05, unit: "oz",    basePrice: 2352.00, volatility: 0.011 },
  SI: { name: "Silver Futures",     sector: "Metals",      underlying: "XAG",    multiplier: 5000,  marginRate: 0.08, unit: "oz",    basePrice: 30.60,   volatility: 0.020 },
  HG: { name: "Copper Futures",     sector: "Metals",      underlying: "COPPER", multiplier: 25000, marginRate: 0.08, unit: "lb",    basePrice: 4.27,    volatility: 0.017 },
  CL: { name: "Crude Oil Futures",  sector: "Energy",      underlying: "WTI",    multiplier: 1000,  marginRate: 0.07, unit: "bbl",   basePrice: 78.60,   volatility: 0.022 },
  NG: { name: "Nat Gas Futures",    sector: "Energy",      underlying: "NATGAS", multiplier: 10000, marginRate: 0.10, unit: "MMBtu", basePrice: 2.87,    volatility: 0.032 },
  ZC: { name: "Corn Futures",       sector: "Agriculture", underlying: "CORN",   multiplier: 5000,  marginRate: 0.08, unit: "bu",    basePrice: 4.42,    volatility: 0.018 },
  ZW: { name: "Wheat Futures",      sector: "Agriculture", underlying: "WHEAT",  multiplier: 5000,  marginRate: 0.08, unit: "bu",    basePrice: 5.92,    volatility: 0.019 },
  ES: { name: "E-mini S&P 500",     sector: "Index",       underlying: null,     multiplier: 50,    marginRate: 0.06, unit: "index", basePrice: 5300.00, volatility: 0.012 },
  NQ: { name: "E-mini Nasdaq 100",  sector: "Index",       underlying: null,     multiplier: 20,    marginRate: 0.06, unit: "index", basePrice: 18500.0, volatility: 0.015 },
};

// Perpetual futures: crypto's main derivative. No expiry; each tracks its
// coin's spot price (the index) plus a small premium, and is held to it by
// hourly funding between longs and shorts. Sized in coins (the coin's lot
// size), leverage chosen per position, isolated margin.
const PERPS = {
  "BTC-PERP":  { name: "Bitcoin Perpetual",  underlying: "BTC" },
  "ETH-PERP":  { name: "Ethereum Perpetual", underlying: "ETH" },
  "SOL-PERP":  { name: "Solana Perpetual",   underlying: "SOL" },
  "DOGE-PERP": { name: "Dogecoin Perpetual", underlying: "DOGE" },
};
const PERP_MAX_LEVERAGE = 50;
const PERP_DEFAULT_LEVERAGE = 10;
const MAINT_RATE = 0.005;           // maintenance margin of perps and dated futures, fraction of notional
const FUNDING_MS = 60 * 60 * 1000;  // hourly, as on Hyperliquid and dYdX
const FUNDING_CAP = 0.0005;         // ±0.05% per interval
const MAX_PREMIUM = 0.002;          // perp trades within ±0.2% of its index

// Spot forex, traded the way retail FX brokers offer it: on margin, long or
// short, in units of the base currency (1,000 = a micro lot, 100,000 = a
// standard lot), with no commission — the spread is the cost. P&L accrues in
// the quote currency and is converted to USD. Majors random-walk; crosses are
// derived from their two USD legs so EURGBP is always EURUSD ÷ GBPUSD.
const FOREX = {
  EURUSD: { name: "Euro / US Dollar",              base: "EUR", quote: "USD", basePrice: 1.0870, volatility: 0.005 },
  GBPUSD: { name: "British Pound / US Dollar",     base: "GBP", quote: "USD", basePrice: 1.2820, volatility: 0.006 },
  USDJPY: { name: "US Dollar / Japanese Yen",      base: "USD", quote: "JPY", basePrice: 150.00, volatility: 0.006 },
  USDCHF: { name: "US Dollar / Swiss Franc",       base: "USD", quote: "CHF", basePrice: 0.8800, volatility: 0.005 },
  AUDUSD: { name: "Australian Dollar / US Dollar", base: "AUD", quote: "USD", basePrice: 0.6580, volatility: 0.007 },
  USDCAD: { name: "US Dollar / Canadian Dollar",   base: "USD", quote: "CAD", basePrice: 1.3700, volatility: 0.004 },
  NZDUSD: { name: "New Zealand Dollar / US Dollar", base: "NZD", quote: "USD", basePrice: 0.5950, volatility: 0.007 },
  EURGBP: { name: "Euro / British Pound",          base: "EUR", quote: "GBP", cross: ["EURUSD", "/", "GBPUSD"], volatility: 0.004 },
  EURJPY: { name: "Euro / Japanese Yen",           base: "EUR", quote: "JPY", cross: ["EURUSD", "*", "USDJPY"], volatility: 0.006 },
  GBPJPY: { name: "British Pound / Japanese Yen",  base: "GBP", quote: "JPY", cross: ["GBPUSD", "*", "USDJPY"], volatility: 0.007 },
};
const FX_LOT = 100_000;             // a standard lot, in base units
const FX_MAX_LEVERAGE = 50;
const FX_DEFAULT_LEVERAGE = 30;
const FX_STOP_OUT = 0.5;            // close out at a 50% margin level
const FX_ROLLOVER_HOUR = 21;        // 21:00 UTC ≈ 5pm New York
const FX_SWAP_MARKUP = 0.0025;      // broker's annual markup on each side
// Simulated annual policy rates the daily swap is built from.
const INTEREST_RATES = { USD: 0.045, EUR: 0.0275, GBP: 0.0425, JPY: 0.005, CHF: 0.0075, AUD: 0.041, CAD: 0.0325, NZD: 0.04 };

const crossPrice = ([a, op, b], get) => (op === "/" ? get(a) / get(b) : get(a) * get(b));

// All contracts share one expiry a quarter out — far enough that the MVP never
// has to auto-settle a position (deliberately out of scope for this milestone).
const FUTURES_EXPIRY = Date.now() + 90 * 24 * 60 * 60 * 1000;

// Number of decimals in a lot size such as 0.00001 (→ 5) or 1 (→ 0).
function decimalsOf(step) {
  const s = String(step);
  return s.includes("e-") ? Number(s.split("e-")[1]) : (s.split(".")[1] || "").length;
}

function buildInstruments() {
  const defs = {};
  for (const [symbol, d] of Object.entries(SPOT)) {
    const step = d.step || 1;
    if (Math.log10(step) % 1 !== 0) throw new Error(`${symbol}: lot size must be a power of ten`);
    defs[symbol] = {
      ...d,
      kind: "spot",
      unit: d.unit || (d.assetClass === "crypto" ? "coin" : "share"),
      step,
      stepDecimals: decimalsOf(step),
      priceDecimals: d.priceDecimals ?? (d.basePrice < 1 ? 4 : 2),
    };
  }
  for (const [symbol, d] of Object.entries(FUTURES)) {
    defs[symbol] = {
      ...d,
      kind: "future",
      assetClass: "future",
      sector: `${d.sector} Future`,
      leverage: Math.round(1 / d.marginRate),
      expiry: FUTURES_EXPIRY,
      step: 1,
      stepDecimals: 0,
      priceDecimals: 2,
    };
  }
  for (const [symbol, d] of Object.entries(PERPS)) {
    const base = defs[d.underlying];
    defs[symbol] = {
      name: d.name,
      sector: "Crypto",
      assetClass: "perp",
      kind: "perp",
      unit: "coin",
      underlying: d.underlying,
      basePrice: base.basePrice,
      volatility: base.volatility,
      step: base.step,
      stepDecimals: base.stepDecimals,
      priceDecimals: base.priceDecimals,
    };
  }
  for (const [symbol, d] of Object.entries(FOREX)) {
    const jpy = d.quote === "JPY";
    defs[symbol] = {
      ...d,
      // Crosses start where their legs put them.
      basePrice: d.basePrice ?? crossPrice(d.cross, (s) => FOREX[s].basePrice),
      sector: "Forex",
      assetClass: "forex",
      kind: "fx",
      unit: d.base,
      step: 1000,                    // micro lot
      stepDecimals: 0,
      priceDecimals: jpy ? 3 : 5,    // fractional pips
      pipSize: jpy ? 0.01 : 0.0001,
    };
  }
  return defs;
}

const INSTRUMENTS = buildInstruments();

const HISTORY_LEN = 60;       // price points retained per instrument
const TICK_MS = 2000;         // how often prices move
const TICKS_PER_DAY = (24 * 60 * 60 * 1000) / TICK_MS;

// Half-width of the uniform move for a period that is `fraction` of a day.
// Uniform(-w, w) has standard deviation w/√3, and variance adds up over
// independent steps, so w = vol · √(3 · fraction).
const moveWidth = (dailyVol, fraction) => dailyVol * Math.sqrt(3 * fraction);
const STARTING_CASH = 100_000;

// ---------------------------------------------------------------------------
// Display currencies
//
// The account is denominated and settled in USD; these rates only convert
// figures for display. Like the market itself they are simulated — fixed
// indicative rates (units of currency per 1 USD), not a live FX feed.
// ---------------------------------------------------------------------------
const BASE_CURRENCY = "USD";
const FX_RATES = {
  USD: 1,
  EUR: 0.92,
  JPY: 150,
  GBP: 0.78,
  CNY: 7.2,
  INR: 84,
  CAD: 1.37,
  AUD: 1.52,
  CHF: 0.88,
  HKD: 7.8,
  SGD: 1.34,
  KRW: 1380,
  BRL: 5.6,
  MXN: 18.5,
  RUB: 92,
  IDR: 15800,
  SAR: 3.75,
  AED: 3.6725,
  BDT: 120,
  PKR: 280,
};

// ---------------------------------------------------------------------------
// In-memory state
//
// MVP scope: a single shared paper-trading account. State lives in memory and
// resets when the process restarts. There is no persistence or multi-user
// auth — those are deliberate non-goals for this milestone.
// ---------------------------------------------------------------------------
const market = {};            // symbol -> live quote
const portfolio = {
  cash: STARTING_CASH,        // free cash; opening a future locks part of it as margin
  startingCash: STARTING_CASH,
  holdings: {},               // symbol -> { shares, avgCost }            (spot, long-only)
  positions: {},              // symbol -> { net, entry, margin }         (futures; net<0 = short)
  realizedPL: 0,              // combined spot + futures realized P&L (gross of fees)
  feesPaid: 0,                // trading fees charged, in USD
  // Leveraged positions on isolated margin (perps and forex):
  // symbol -> { net, entry, margin, leverage, funding } (net<0 = short;
  // `funding` is perp funding or forex swap received (+) / paid (−), USD).
  margin: {},
  fundingPL: 0,               // perp funding received (+) / paid (−), in USD
  swapPL: 0,                  // forex swap (rollover) received (+) / paid (−), in USD
};
const orders = [];            // executed orders, newest first
let orderSeq = 1;

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function roundTo(n, decimals) {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

const roundPrice = (q, n) => roundTo(n, q.priceDecimals);
const roundQty = (q, n) => roundTo(n, q.stepDecimals);

function daysUntil(ts) {
  return Math.max(0, Math.ceil((ts - Date.now()) / (24 * 60 * 60 * 1000)));
}

function refreshChange(q) {
  q.change = roundPrice(q, q.price - q.prevClose);
  q.changePct = q.prevClose ? round2((q.change / q.prevClose) * 100) : 0;
}

// Volume is counted in the instrument's own units. Share-like instruments
// trade millions of units a day; a coin's daily volume is sized in dollars
// ($50M–$500M) and converted to coins, so BTC doesn't print millions of coins.
function seedVolume(def) {
  if (def.assetClass === "crypto") return roundTo(rand(5e7, 5e8) / def.basePrice, def.stepDecimals);
  if (def.assetClass === "forex") return Math.round(rand(1e9, 1e10));    // base units a day
  return Math.round(rand(1_000_000, 20_000_000));
}

// A day is 43,200 two-second ticks; ~$1k–$12k a tick keeps a coin's daily
// turnover in the same $50M–$500M band it was seeded with.
function tickVolume(q) {
  if (q.assetClass === "crypto") return roundQty(q, rand(1e3, 1.2e4) / q.price);
  if (q.assetClass === "forex") return Math.round(rand(1e4, 4.6e5));
  return Math.round(rand(1_000, 200_000));
}

function initMarket() {
  for (const [symbol, def] of Object.entries(INSTRUMENTS)) {
    const prevClose = def.basePrice;
    // Seed the last HISTORY_LEN ticks as the same walk the live ticker runs,
    // so the sparkline doesn't jump when live ticks take over.
    const w = moveWidth(def.volatility, 1 / TICKS_PER_DAY);
    const history = [];
    let raw = prevClose;
    for (let i = 0; i < HISTORY_LEN; i++) {
      raw *= 1 + rand(-w, w);
      history.push(roundTo(raw, def.priceDecimals));
    }
    const price = history[history.length - 1];
    const q = {
      symbol,
      name: def.name,
      sector: def.sector,
      assetClass: def.assetClass,
      kind: def.kind,
      unit: def.unit,
      volatility: def.volatility,
      step: def.step,
      stepDecimals: def.stepDecimals,
      priceDecimals: def.priceDecimals,
      price,
      raw,                    // unrounded price; small moves accumulate here
      open: history[0],
      prevClose,
      dayHigh: Math.max(price, prevClose),
      dayLow: Math.min(price, prevClose),
      volume: seedVolume(def),
      history,
      updatedAt: Date.now(),
    };
    if (def.kind === "future") {
      q.multiplier = def.multiplier;
      q.marginRate = def.marginRate;
      q.leverage = def.leverage;
      q.underlying = def.underlying;
      q.expiry = def.expiry;
    }
    if (def.kind === "fx") Object.assign(q, { base: def.base, quote: def.quote, pipSize: def.pipSize });
    if (def.kind === "perp") {
      // A perp starts on its index (the spot coin, initialised earlier) and
      // shares its history.
      const idx = market[def.underlying];
      Object.assign(q, { underlying: def.underlying, premium: 0, raw: idx.raw, price: idx.price,
        history: idx.history.slice(), open: idx.open, prevClose: idx.prevClose, dayHigh: idx.dayHigh, dayLow: idx.dayLow });
      q.candles = idx.candles.map((c) => ({ ...c }));
      q.trades = seedTrades(q);
      market[symbol] = q;
      refreshChange(q);
      continue;
    }
    if (def.cross) {
      // A cross is computed from its legs (initialised earlier): history,
      // candles and live price alike.
      const [a, , b] = def.cross;
      const f = (x, y) => crossPrice(def.cross, (s) => (s === a ? x : y));
      const la = market[a], lb = market[b];
      const hist = la.history.map((v, i) => roundPrice(q, f(v, lb.history[i])));
      Object.assign(q, { cross: def.cross, raw: f(la.raw, lb.raw), history: hist, open: hist[0], prevClose: hist[0] });
      q.price = roundPrice(q, q.raw);
      q.dayHigh = Math.max(...hist); q.dayLow = Math.min(...hist);
      q.candles = la.candles.map((ca, i) => {
        const cb = lb.candles[i];
        const corners = [f(ca.h, cb.h), f(ca.h, cb.l), f(ca.l, cb.h), f(ca.l, cb.l)];
        const o = f(ca.o, cb.o), c = f(ca.c, cb.c);
        return { t: ca.t, o: roundPrice(q, o), c: roundPrice(q, c), v: ca.v,
          h: roundPrice(q, Math.max(o, c, ...corners)), l: roundPrice(q, Math.min(o, c, ...corners)) };
      });
      q.trades = seedTrades(q);
      market[symbol] = q;
      refreshChange(q);
      continue;
    }
    q.candles = seedCandles(q);
    q.trades = seedTrades(q);
    market[symbol] = q;
    refreshChange(q);
  }
}

// ---------------------------------------------------------------------------
// Candles
//
// Every instrument keeps CANDLE_KEEP one-minute OHLCV candles; coarser
// intervals are aggregated from them on request. History before boot is
// synthetic: a walk *backwards* from the opening price that mean-reverts to
// it, so three days of history stays in a plausible band (the live 2-second
// random walk compounded over three days would not). Live ticks then extend
// the current minute.
// ---------------------------------------------------------------------------
const MINUTE = 60_000;
const CANDLE_KEEP = 3 * 24 * 60;
const INTERVALS = { "1m": MINUTE, "5m": 5 * MINUTE, "15m": 15 * MINUTE, "1h": 60 * MINUTE, "4h": 240 * MINUTE };
const MAX_CANDLES = 300;

function seedCandles(q) {
  const now = Math.floor(Date.now() / MINUTE) * MINUTE;
  // Same per-minute size as a minute of live ticks, so seeded and live
  // candles look alike.
  const sigma = moveWidth(q.volatility, 1 / (24 * 60));
  const minuteVol = () => tickVolume(q) * 30; // 30 ticks a minute
  const candles = new Array(CANDLE_KEEP);
  let close = q.raw;
  for (let i = CANDLE_KEEP - 1; i >= 0; i--) {
    // Step back one minute: this candle's open is the previous candle's close.
    const open = Math.max(10 ** -q.priceDecimals, close * (1 + rand(-sigma, sigma)));
    const hi = Math.max(open, close) * (1 + rand(0, sigma / 2));
    const lo = Math.min(open, close) * (1 - rand(0, sigma / 2));
    candles[i] = {
      t: now - (CANDLE_KEEP - 1 - i) * MINUTE,
      o: roundPrice(q, open), h: roundPrice(q, hi), l: roundPrice(q, lo), c: roundPrice(q, close),
      v: roundQty(q, minuteVol()),
    };
    close = open;
  }
  return candles;
}

function updateCandle(q, vol) {
  const t = Math.floor(Date.now() / MINUTE) * MINUTE;
  let last = q.candles[q.candles.length - 1];
  if (last.t < t) {
    last = { t, o: last.c, h: Math.max(last.c, q.price), l: Math.min(last.c, q.price), c: q.price, v: 0 };
    q.candles.push(last);
    if (q.candles.length > CANDLE_KEEP) q.candles.shift();
  }
  last.h = Math.max(last.h, q.price);
  last.l = Math.min(last.l, q.price);
  last.c = q.price;
  last.v = roundQty(q, last.v + vol);
}

// The newest `limit` candles of `interval`, built from the 1-minute series by
// bucketing on the interval boundary (so 1h candles start on the hour).
function aggregateCandles(q, intervalMs, limit) {
  const out = [];
  for (let i = q.candles.length - 1; i >= 0; i--) {
    const c = q.candles[i];
    const t = Math.floor(c.t / intervalMs) * intervalMs;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      // Walking backwards: this candle is earlier, so it sets the open.
      cur.o = c.o;
      cur.h = Math.max(cur.h, c.h);
      cur.l = Math.min(cur.l, c.l);
      cur.v += c.v;
    } else {
      if (out.length === limit) break;
      out.push({ t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    }
  }
  for (const c of out) c.v = roundQty(q, c.v);
  return out.reverse();
}

function tickMarket() {
  for (const q of Object.values(market)) {
    if (q.kind === "perp") {
      // Index (already ticked: spot instruments come first) times a
      // mean-reverting premium.
      q.premium = Math.max(-MAX_PREMIUM, Math.min(MAX_PREMIUM, q.premium * 0.95 + rand(-0.0002, 0.0002)));
      q.raw = market[q.underlying].raw * (1 + q.premium);
    } else if (q.cross) {
      q.raw = crossPrice(q.cross, (s) => market[s].raw);   // legs ticked first
    } else {
      const w = moveWidth(q.volatility, 1 / TICKS_PER_DAY);
      q.raw = Math.max(10 ** -q.priceDecimals, q.raw * (1 + rand(-w, w)));
    }
    const vol = tickVolume(q);
    q.price = roundPrice(q, q.raw);
    q.dayHigh = Math.max(q.dayHigh, q.price);
    q.dayLow = Math.min(q.dayLow, q.price);
    q.volume = roundQty(q, q.volume + vol);
    q.history.push(q.price);
    if (q.history.length > HISTORY_LEN) q.history.shift();
    q.updatedAt = Date.now();
    updateCandle(q, vol);
    refreshChange(q);
    printTrades(q, Math.floor(rand(1, 4)));
    matchOrders(q);
    if (q.kind !== "spot") checkCloseout(q);
  }
  if (Date.now() >= nextFunding) settleFunding();
  if (Date.now() >= nextRollover) settleRollover();
  marketVersion++;
}

// ---------------------------------------------------------------------------
// Market depth: spread, order book, trade tape
//
// The quote's last price sits inside a bid/ask spread scaled to the
// instrument's volatility (BTC ≈ 1.75 bp), never narrower than one price tick.
// Spot market orders cross it — buys fill at the ask, sells at the bid — so
// the book shown to the user is the book they trade against.
//
// Depth below the touch is synthetic. It is drawn from a PRNG seeded with the
// symbol and tick time, so every poll within one tick sees the same book
// instead of a flickering one.
// ---------------------------------------------------------------------------
const MAX_DEPTH = 50;
const MAX_TRADES = 50;

function priceTick(q) {
  return 10 ** -q.priceDecimals;
}

function touch(q) {
  const tick = priceTick(q);
  const half = Math.max(tick, q.price * q.volatility * 0.0025);
  const bid = roundPrice(q, Math.floor((q.price - half) / tick) * tick);
  const ask = roundPrice(q, Math.ceil((q.price + half) / tick) * tick);
  return { bid: Math.max(tick, bid), ask: Math.max(ask, bid + tick) };
}

// mulberry32: tiny deterministic PRNG.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

// A random lot count worth roughly $lo–$hi at the current price, at least
// one lot.
function randomSize(q, r, lo, hi) {
  // FX tickets run 100× larger than the coin/equity defaults, in lots.
  if (q.kind === "fx") return Math.max(q.step, Math.round(((lo + r() * (hi - lo)) * 100) / usdPerUnit(q.base) / q.step) * q.step);
  return roundQty(q, Math.max(q.step, (lo + r() * (hi - lo)) / q.price));
}

function orderBook(q, depth) {
  const { bid, ask } = touch(q);
  const r = prng(hashString(q.symbol) ^ Math.floor(q.updatedAt / TICK_MS));
  // Levels are spaced ~1 bp apart (at least one tick), like a book grouped
  // to a sensible price step.
  const gap = Math.max(priceTick(q), roundPrice(q, q.price * 0.0001));
  const side = (start, dir) => {
    let cum = 0;
    return Array.from({ length: depth }, (_, i) => {
      // Size grows gently with distance from the touch.
      const size = randomSize(q, r, 2_000 * (1 + i / 4), 60_000 * (1 + i / 4));
      cum = roundQty(q, cum + size);
      return { price: roundPrice(q, start + dir * i * gap), size, total: cum };
    });
  };
  return { symbol: q.symbol, bid, ask, spread: roundPrice(q, ask - bid), asks: side(ask, 1), bids: side(bid, -1), updatedAt: q.updatedAt };
}

function recordTrade(q, trade) {
  q.trades.unshift(trade);
  if (q.trades.length > MAX_TRADES) q.trades.pop();
}

// Prints from other (simulated) market participants for the tape.
function printTrades(q, n) {
  const { bid, ask } = touch(q);
  for (let i = 0; i < n; i++) {
    const side = Math.random() < 0.5 ? "buy" : "sell";
    recordTrade(q, { price: side === "buy" ? ask : bid, size: randomSize(q, Math.random, 200, 40_000), side, time: Date.now() });
  }
}

// Boot-time tape: one print per seeded tick, newest first, each at that
// tick's bid or ask, so the tape matches the sparkline from the start.
function seedTrades(q) {
  const now = Date.now();
  const half = (touch(q).ask - touch(q).bid) / 2;
  return q.history.slice(-20).reverse().map((p, i) => {
    const side = Math.random() < 0.5 ? "buy" : "sell";
    const price = roundPrice(q, side === "buy" ? p + half : p - half);
    return { price, size: randomSize(q, Math.random, 200, 40_000), side, time: now - i * TICK_MS };
  });
}

initMarket();
const ticker = setInterval(tickMarket, TICK_MS);
// Don't let the price ticker keep the process alive on its own (e.g. in tests).
if (typeof ticker.unref === "function") ticker.unref();

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------
function publicQuote(q, includeHistory = false) {
  const out = {
    symbol: q.symbol,
    name: q.name,
    sector: q.sector,
    assetClass: q.assetClass,
    kind: q.kind,
    unit: q.unit,
    price: q.price,
    open: q.open,
    prevClose: q.prevClose,
    change: q.change,
    changePct: q.changePct,
    dayHigh: q.dayHigh,
    dayLow: q.dayLow,
    volume: q.volume,
    step: q.step,
    priceDecimals: q.priceDecimals,
    ...touch(q),
    spark: q.history.slice(-30),
    updatedAt: q.updatedAt,
  };
  if (q.kind === "future") {
    out.multiplier = q.multiplier;
    out.marginRate = q.marginRate;
    out.leverage = q.leverage;
    out.maintenanceMarginRate = MAINT_RATE;
    out.underlying = q.underlying;
    out.notional = round2(q.price * q.multiplier);
    out.marginPerContract = round2(q.price * q.multiplier * q.marginRate);
    out.expiry = q.expiry;
    out.daysToExpiry = daysUntil(q.expiry);
  }
  if (q.kind === "fx") {
    out.base = q.base;
    out.quote = q.quote;
    out.pipSize = q.pipSize;
    out.lotSize = FX_LOT;
    out.baseUSD = roundTo(usdPerUnit(q.base), 8);   // USD per unit of base
    out.quoteUSD = roundTo(usdPerUnit(q.quote), 8); // USD per unit of quote
    out.maxLeverage = FX_MAX_LEVERAGE;
    out.defaultLeverage = FX_DEFAULT_LEVERAGE;
    out.stopOutLevel = FX_STOP_OUT;
    out.swapLong = swapRate(q, 1);                  // annual, fraction of notional
    out.swapShort = swapRate(q, -1);
    out.nextRollover = nextRollover;
  }
  if (q.kind === "perp") {
    out.defaultLeverage = PERP_DEFAULT_LEVERAGE;
    out.underlying = q.underlying;
    out.markPrice = q.price;
    out.indexPrice = market[q.underlying].price;
    out.fundingRate = fundingRate(q);
    out.nextFundingTime = nextFunding;
    out.maxLeverage = PERP_MAX_LEVERAGE;
    out.maintenanceMarginRate = MAINT_RATE;
  }
  if (includeHistory) out.history = q.history.slice();
  return out;
}

// Quote feeds only change when the market ticks, but every open dashboard asks
// for all four on every poll. Each feed is therefore serialized (and gzipped,
// if anyone accepts it) at most once per market version. Anything that changes
// a field publicQuote() reads must bump the version.
let marketVersion = 0;
const feedCache = new Map();  // kind -> { version, body, gz }

function quoteFeed(req, kind) {
  let feed = feedCache.get(kind);
  if (!feed || feed.version !== marketVersion) {
    const quotes = Object.values(market).filter((q) => q.kind === kind).map((q) => publicQuote(q));
    feed = { version: marketVersion, body: JSON.stringify(quotes), gz: null };
    feedCache.set(kind, feed);
  }
  const headers = { "Content-Type": MIME_TYPES[".json"] };
  // maybeCompress() adds Vary to the identity response and leaves an already
  // encoded one alone.
  if (!acceptsGzip(req)) return new Response(feed.body, { headers });
  feed.gz ??= Bun.gzipSync(feed.body);
  return new Response(feed.gz, { headers: { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" } });
}

function portfolioView() {
  const holdings = [];
  let marketValue = 0;
  let costBasis = 0;

  for (const [symbol, h] of Object.entries(portfolio.holdings)) {
    const q = market[symbol];
    const price = q ? q.price : 0;
    const value = round2(price * h.shares);
    const cost = round2(h.avgCost * h.shares);
    const pl = round2(value - cost);
    marketValue += value;
    costBasis += cost;
    holdings.push({
      symbol,
      name: q ? q.name : symbol,
      shares: h.shares,
      reserved: h.reserved || 0,       // promised to resting sell orders
      available: available(q, h),
      avgCost: round2(h.avgCost),
      price,
      changePct: q ? q.changePct : 0,
      marketValue: value,
      costBasis: cost,
      unrealizedPL: pl,
      unrealizedPLPct: cost > 0 ? round2((pl / cost) * 100) : 0,
    });
  }

  holdings.sort((a, b) => b.marketValue - a.marketValue);

  // Futures positions, marked to market. Each position has locked `margin`
  // (cash already moved out of the free balance) plus a floating P&L; both
  // belong to the account, so equity = cash + spot value + margin + open P&L.
  const positions = [];
  let marginUsed = 0;
  let openPL = 0;

  for (const [symbol, p] of Object.entries(portfolio.positions)) {
    const q = market[symbol];
    const mark = q ? q.price : 0;
    const mult = q ? q.multiplier : 0;
    const contracts = Math.abs(p.net);
    const uPL = round2((mark - p.entry) * mult * p.net);
    marginUsed += p.margin;
    openPL += uPL;
    positions.push({
      symbol,
      name: q ? q.name : symbol,
      direction: p.net >= 0 ? "long" : "short",
      contracts,
      entry: round2(p.entry),
      mark,
      multiplier: mult,
      leverage: q ? q.leverage : null,
      margin: round2(p.margin),
      liquidationPrice: q ? roundPrice(q, liquidationPrice(p, contracts * mult)) : null,
      notional: round2(mark * mult * contracts),
      unrealizedPL: uPL,
      unrealizedPLPct: p.margin > 0 ? round2((uPL / p.margin) * 100) : 0,
      daysToExpiry: q ? daysUntil(q.expiry) : 0,
    });
  }
  positions.sort((a, b) => b.notional - a.notional);

  // Leveraged positions (perps, forex): isolated margin plus floating P&L in
  // USD, like futures.
  const perpPositions = [];
  const fxPositions = [];
  for (const [symbol, p] of Object.entries(portfolio.margin)) {
    const q = market[symbol];
    const size = Math.abs(p.net);
    const uPL = round2(pnlUSD(q, p.net, p.entry));
    marginUsed += p.margin;
    openPL += uPL;
    const view = {
      symbol,
      name: q.name,
      direction: p.net > 0 ? "long" : "short",
      quantity: size,
      entry: roundPrice(q, p.entry),
      mark: q.price,
      leverage: p.leverage,
      margin: round2(p.margin),
      notional: round2(notionalUSD(q, size)),
      unrealizedPL: uPL,
      roePct: p.margin > 0 ? round2((uPL / p.margin) * 100) : 0,
      liquidationPrice: roundPrice(q, closeoutPrice(q, p)),
    };
    if (q.kind === "fx") {
      fxPositions.push({ ...view, lots: size / FX_LOT, pips: round2(((q.price - p.entry) * Math.sign(p.net)) / q.pipSize), swap: round2(p.funding) });
    } else {
      perpPositions.push({ ...view, funding: round2(p.funding) });
    }
  }
  perpPositions.sort((a, b) => b.notional - a.notional);
  fxPositions.sort((a, b) => b.notional - a.notional);

  // Cash set aside for resting buy orders is still the account's money.
  const reserved = round2(openOrders.reduce((sum, o) => sum + (o.side === "buy" ? o.reserved : 0), 0));
  const equity = round2(portfolio.cash + reserved + marketValue + marginUsed + openPL);
  return {
    cash: round2(portfolio.cash),   // free cash; excludes `reserved`
    reserved,
    startingCash: portfolio.startingCash,
    marketValue: round2(marketValue),
    costBasis: round2(costBasis),
    marginUsed: round2(marginUsed),
    derivativesPL: round2(openPL),
    equity,
    unrealizedPL: round2(marketValue - costBasis),
    unrealizedPLPct: costBasis > 0 ? round2(((marketValue - costBasis) / costBasis) * 100) : 0,
    realizedPL: round2(portfolio.realizedPL),
    feesPaid: round2(portfolio.feesPaid),
    fundingPL: round2(portfolio.fundingPL),
    swapPL: round2(portfolio.swapPL),
    totalPL: round2(equity - portfolio.startingCash),
    totalPLPct: round2(((equity - portfolio.startingCash) / portfolio.startingCash) * 100),
    holdings,
    positions,
    perpPositions,
    fxPositions,
  };
}

// ---------------------------------------------------------------------------
// Order execution (market orders, filled instantly at the current price)
// ---------------------------------------------------------------------------

// Numeric fields from a request body: a JSON number, or a numeric string.
// Everything else is NaN, which the checks below reject. A bare Number() would
// accept `true` and `[5]`, and throws (a 500) on an object whose toString
// isn't callable.
const toNumber = (v) =>
  typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;

// A quantity must be positive and a whole number of lots. Whole-unit
// instruments (shares, commodities, futures) keep the original message;
// fractional ones (crypto) report their lot size so the UI can show it.
// Lot sizes are powers of ten, so "a whole number of lots" means "no digits
// beyond the step's decimal places". Dividing by the step instead would drift:
// 1,000,000 / 0.00001 isn't exactly an integer in floating point.
function checkQuantity(q, quantity) {
  // Steps above 1 (forex's 1,000-unit micro lot) are whole multiples.
  const onStep = q.step > 1
    ? Number.isInteger(quantity / q.step)
    : Math.abs(roundQty(q, quantity) - quantity) <= Number.EPSILON * Math.max(1, quantity) * 4;
  // The tolerance above is absolute for small values, so a dust quantity such
  // as 1e-20 counts as "on step" and rounds to zero lots. A zero-lot fill
  // divides by zero in the average cost and leaves NaN in the shared account
  // until restart, so at least one whole lot is required.
  if (Number.isFinite(quantity) && quantity > 0 && onStep && roundQty(q, quantity) > 0) return null;
  return q.step === 1
    ? { error: "Quantity must be a positive whole number", code: "invalid_quantity", status: 400 }
    : { error: `Quantity must be a positive multiple of ${q.step}`, code: "invalid_step", step: q.step, status: 400 };
}
// ---------------------------------------------------------------------------
// Spot order engine: market, limit and stop orders
//
// Market orders fill at the touch. A limit order that crosses the book is
// marketable and fills at the touch straight away; otherwise it rests, and
// the cash (buys) or coins (sells) it needs are reserved so the account can't
// spend them twice. A stop is a stop-market order: it rests until the touch
// reaches the stop price, then fills at market. Resting orders are matched on
// every tick by matchOrders(): a limit fills at its own price, a triggered
// stop at the touch.
// ---------------------------------------------------------------------------
// Trading fees, as a fraction of notional and charged in USD on every fill.
// A taker removes liquidity (market orders, marketable limits, triggered
// stops); a maker's resting limit order was waiting in the book when it
// filled. The rates mirror a typical crypto exchange's entry tier.
const FEES = {
  spot: { maker: 0.0008, taker: 0.001 },
  futures: { maker: 0.0002, taker: 0.0005 },
  forex: { maker: 0, taker: 0 },   // commission-free: the spread is the cost
};
const fee = (notional, rate) => round2(notional * rate);

const ORDER_TYPES = ["market", "limit", "stop"];
const MAX_OPEN_ORDERS = 50;
const openOrders = [];        // resting limit/stop orders, oldest first

function logOrder(order) {
  orders.unshift(order);
  if (orders.length > 100) orders.pop();
}

// Units of a holding not already promised to a resting sell order.
const available = (q, h) => (h ? roundQty(q, h.shares - (h.reserved || 0)) : 0);

// Applies a fill to cash and holdings and logs it. Callers have already
// checked funds/units and released any reservation the order held.
function fillSpot(q, side, qty, price, meta = {}) {
  const total = round2(price * qty);
  const liquidity = meta.liquidity || "taker";
  const feeRate = FEES.spot[liquidity];
  const paid = fee(total, feeRate);
  portfolio.cash = round2(portfolio.cash - paid);
  portfolio.feesPaid = round2(portfolio.feesPaid + paid);
  if (side === "buy") {
    portfolio.cash = round2(portfolio.cash - total);
    const h = portfolio.holdings[q.symbol] || { shares: 0, avgCost: 0, reserved: 0 };
    const shares = roundQty(q, h.shares + qty);
    h.avgCost = (h.avgCost * h.shares + price * qty) / shares;
    h.shares = shares;
    portfolio.holdings[q.symbol] = h;
  } else {
    const h = portfolio.holdings[q.symbol];
    portfolio.cash = round2(portfolio.cash + total);
    portfolio.realizedPL = round2(portfolio.realizedPL + (price - h.avgCost) * qty);
    h.shares = roundQty(q, h.shares - qty);
    if (h.shares <= 0) delete portfolio.holdings[q.symbol];
  }
  const order = {
    id: meta.id ?? orderSeq++,
    kind: "spot",
    symbol: q.symbol,
    name: q.name,
    side,
    type: meta.type || "market",
    quantity: qty,
    price,
    total,
    fee: paid,
    feeRate,
    liquidity,
    status: "filled",
    ...(meta.limitPrice !== undefined && { limitPrice: meta.limitPrice }),
    ...(meta.stopPrice !== undefined && { stopPrice: meta.stopPrice }),
    timestamp: Date.now(),
  };
  logOrder(order);
  recordTrade(q, { price, size: qty, side, time: order.timestamp, own: true });
  return order;
}

function placeOrder(req) {
  const symbol = typeof req.symbol === "string" ? req.symbol.toUpperCase() : "";
  const side = typeof req.side === "string" ? req.side.toLowerCase() : "";
  const quantity = toNumber(req.quantity);
  const type = req.type === undefined ? "market" : typeof req.type === "string" ? req.type.toLowerCase() : "";

  if (!market[symbol]) {
    return { error: "Unknown symbol", code: "unknown_symbol", status: 400 };
  }
  if (market[symbol].kind !== "spot") {
    return { error: "Futures trade on the derivatives desk", code: "futures_desk", status: 400 };
  }
  if (side !== "buy" && side !== "sell") {
    return { error: "Side must be 'buy' or 'sell'", code: "invalid_side", status: 400 };
  }
  if (!ORDER_TYPES.includes(type)) {
    return { error: "Order type must be 'market', 'limit' or 'stop'", code: "invalid_order_type", status: 400 };
  }

  const q = market[symbol];
  const qtyError = checkQuantity(q, quantity);
  if (qtyError) return qtyError;
  const qty = roundQty(q, quantity);
  const h = portfolio.holdings[symbol];
  const { bid, ask } = touch(q);
  const touchPx = side === "buy" ? ask : bid;

  // Funds/units check for an order filling now at `px`.
  const takerCost = (px) => round2(px * qty) + fee(round2(px * qty), FEES.spot.taker);
  const canFill = (px) =>
    side === "buy"
      ? takerCost(px) <= portfolio.cash ||
        { error: "Insufficient funds", code: "insufficient_funds", status: 400 }
      : available(q, h) >= qty ||
        { error: "Insufficient shares", code: "insufficient_shares", status: 400 };

  if (type === "market") {
    const ok = canFill(touchPx);
    if (ok !== true) return ok;
    return { order: fillSpot(q, side, qty, touchPx), status: 200 };
  }

  const px = roundPrice(q, toNumber(type === "limit" ? req.price : req.stopPrice));
  // Checked after rounding, which overflows to Infinity for prices near 1e308.
  if (!Number.isFinite(px) || px <= 0) {
    return { error: `${type === "limit" ? "Limit" : "Stop"} price must be a positive number`, code: "invalid_price", status: 400 };
  }
  const priceKey = type === "limit" ? "limitPrice" : "stopPrice";

  if (type === "limit" && (side === "buy" ? px >= ask : px <= bid)) {
    // Marketable limit: fills now at the touch, which is at least as good as
    // the limit.
    const ok = canFill(touchPx);
    if (ok !== true) return ok;
    return { order: fillSpot(q, side, qty, touchPx, { type, limitPrice: px }), status: 200 };
  }
  if (type === "stop" && (side === "buy" ? ask >= px : bid <= px)) {
    return { error: "The stop price has already been reached", code: "stop_would_trigger", status: 400 };
  }
  if (openOrders.length >= MAX_OPEN_ORDERS) {
    return { error: `At most ${MAX_OPEN_ORDERS} open orders`, code: "too_many_orders", status: 400 };
  }

  // Rest the order, reserving what it will need — including the fee: a
  // limit fills as maker, a stop triggers as taker.
  let reserved;
  if (side === "buy") {
    const notional = round2(px * qty);
    reserved = round2(notional + fee(notional, FEES.spot[type === "limit" ? "maker" : "taker"]));
    if (reserved > portfolio.cash) return { error: "Insufficient funds", code: "insufficient_funds", status: 400 };
    portfolio.cash = round2(portfolio.cash - reserved);
  } else {
    if (available(q, h) < qty) return { error: "Insufficient shares", code: "insufficient_shares", status: 400 };
    h.reserved = roundQty(q, (h.reserved || 0) + qty);
    reserved = qty;
  }
  const order = {
    id: orderSeq++,
    kind: "spot",
    symbol,
    name: q.name,
    side,
    type,
    quantity: qty,
    [priceKey]: px,
    reserved,
    status: "open",
    createdAt: Date.now(),
  };
  openOrders.push(order);
  return { order, status: 200 };
}

function releaseReservation(o) {
  if (o.side === "buy") {
    portfolio.cash = round2(portfolio.cash + o.reserved);
  } else {
    const h = portfolio.holdings[o.symbol];
    h.reserved = roundQty(market[o.symbol], h.reserved - o.reserved);
  }
}

// Fills or triggers resting orders for one instrument at its current touch.
function matchOrders(q) {
  const { bid, ask } = touch(q);
  for (const o of openOrders.filter((x) => x.symbol === q.symbol)) {
    const buy = o.side === "buy";
    const hit = o.type === "limit"
      ? (buy ? ask <= o.limitPrice : bid >= o.limitPrice)
      : (buy ? ask >= o.stopPrice : bid <= o.stopPrice);
    if (!hit) continue;
    openOrders.splice(openOrders.indexOf(o), 1);
    releaseReservation(o);
    const meta = { id: o.id, type: o.type, limitPrice: o.limitPrice, stopPrice: o.stopPrice };
    if (o.type === "limit") {
      fillSpot(q, o.side, o.quantity, o.limitPrice, { ...meta, liquidity: "maker" });
      continue;
    }
    // Triggered stop: a market order now. A buy stop's fill can exceed what
    // it reserved at the stop price; if the account can't cover it, reject.
    const px = buy ? ask : bid;
    const notional = round2(px * o.quantity);
    if (buy && notional + fee(notional, FEES.spot.taker) > portfolio.cash) {
      logOrder({ ...o, status: "rejected", reason: "insufficient_funds", reserved: undefined, timestamp: Date.now() });
      continue;
    }
    fillSpot(q, o.side, o.quantity, px, meta);
  }
}

function cancelOrder(req) {
  const id = toNumber(req.id);
  const o = openOrders.find((x) => x.id === id);
  if (!o) return { error: "No open order with that id", code: "order_not_found", status: 404 };
  openOrders.splice(openOrders.indexOf(o), 1);
  releaseReservation(o);
  const order = { ...o, status: "cancelled", reserved: undefined, timestamp: Date.now() };
  logOrder(order);
  return { order, status: 200 };
}

// Test hook: lets the suite move a price across a resting order and run the
// matcher deterministically instead of waiting on random ticks.
export const testing = {
  setPrice(symbol, price) {
    const q = market[symbol];
    q.raw = q.price = roundPrice(q, price);
    q.updatedAt = Date.now();
    marketVersion++;
  },
  matchOrders: (symbol) => matchOrders(market[symbol]),
  touch: (symbol) => touch(market[symbol]),
  checkLiquidation: (symbol) => checkCloseout(market[symbol]),
  settleFunding() { settleFunding(); marketVersion++; },
  settleRollover(at) { settleRollover(at); marketVersion++; },
  setPremium(symbol, premium) { market[symbol].premium = premium; marketVersion++; },
};

// ---------------------------------------------------------------------------
// Derivatives execution (cash-settled futures)
//
// A futures order is expressed as a signed contract count: +N goes long, −N
// short. `planFuturesOrder` computes the resulting position, cash movement and
// realized P&L without mutating state, so the caller can validate margin and
// apply the change atomically. One function handles every case — open, add,
// partial close, full close, and flipping from one side to the other.
//
// Margin is isolated: checkCloseout() liquidates a position on the tick that
// takes its equity to the maintenance margin, like a perpetual. Without that
// a loss could outgrow margin plus cash, and closing would then be refused
// for insufficient margin, leaving the position stuck and the loss unbounded.
// ---------------------------------------------------------------------------
function planFuturesOrder(q, sign, contracts) {
  const { price: mark, multiplier: mult, marginRate: rate } = q;
  const pos = portfolio.positions[q.symbol];
  const net0 = pos ? pos.net : 0;

  let realized = 0;
  let cashDelta = 0;
  let openedMargin = 0;
  let final = null; // { net, entry, margin }; null means the position is closed

  if (net0 !== 0 && Math.sign(net0) !== sign) {
    // Order is opposite the open position: close some/all of it, maybe flip.
    const dirSign = Math.sign(net0);
    const closeQty = Math.min(contracts, Math.abs(net0));
    const pnl = round2((mark - pos.entry) * mult * closeQty * dirSign);
    const releasedMargin = round2(pos.margin * (closeQty / Math.abs(net0)));
    realized += pnl;
    cashDelta += releasedMargin + pnl;

    const remainder = contracts - closeQty;   // contracts that flip to `sign`
    const leftAbs = Math.abs(net0) - closeQty; // contracts still open as before
    if (remainder > 0) {
      openedMargin = round2(remainder * mark * mult * rate);
      cashDelta -= openedMargin;
      final = { net: sign * remainder, entry: mark, margin: openedMargin };
    } else if (leftAbs > 0) {
      final = { net: dirSign * leftAbs, entry: pos.entry, margin: round2(pos.margin - releasedMargin) };
    }
  } else {
    // Open a fresh position or add contracts on the same side.
    openedMargin = round2(contracts * mark * mult * rate);
    cashDelta -= openedMargin;
    const newAbs = Math.abs(net0) + contracts;
    const entry = net0 !== 0 ? (pos.entry * Math.abs(net0) + mark * contracts) / newAbs : mark;
    final = { net: sign * newAbs, entry, margin: round2((pos ? pos.margin : 0) + openedMargin) };
  }

  return { realized, cashDelta, openedMargin, final, mark };
}

function tradeFuture(q, sign, contracts, intent, dirLabel) {
  const plan = planFuturesOrder(q, sign, contracts);
  // Futures orders are market orders: taker fee on the traded notional.
  const paid = fee(plan.mark * q.multiplier * contracts, FEES.futures.taker);
  const cashDelta = plan.cashDelta - paid;
  if (cashDelta < 0 && -cashDelta > portfolio.cash + 1e-6) {
    return { error: "Insufficient margin", code: "insufficient_margin", status: 400 };
  }

  portfolio.cash = round2(portfolio.cash + cashDelta);
  portfolio.feesPaid = round2(portfolio.feesPaid + paid);
  portfolio.realizedPL = round2(portfolio.realizedPL + plan.realized);
  if (plan.final) {
    plan.final.entry = round2(plan.final.entry);
    portfolio.positions[q.symbol] = plan.final;
  } else {
    delete portfolio.positions[q.symbol];
  }

  const order = {
    id: orderSeq++,
    kind: "future",
    symbol: q.symbol,
    name: q.name,
    action: intent,                              // "open" | "close"
    direction: dirLabel || (sign > 0 ? "long" : "short"),
    contracts,
    price: round2(plan.mark),
    margin: round2(plan.openedMargin),
    realizedPL: round2(plan.realized),
    fee: paid,
    feeRate: FEES.futures.taker,
    liquidity: "taker",
    multiplier: q.multiplier,
    timestamp: Date.now(),
  };
  orders.unshift(order);
  if (orders.length > 100) orders.pop();

  return { order, status: 200 };
}

function openFuture(req) {
  const symbol = typeof req.symbol === "string" ? req.symbol.toUpperCase() : "";
  const direction = typeof req.direction === "string" ? req.direction.toLowerCase() : "";
  const contracts = toNumber(req.contracts);
  const q = market[symbol];

  if (!q || q.kind !== "future") {
    return { error: "Unknown futures contract", code: "unknown_contract", status: 400 };
  }
  if (direction !== "long" && direction !== "short") {
    return { error: "Direction must be 'long' or 'short'", code: "invalid_direction", status: 400 };
  }
  if (!Number.isInteger(contracts) || contracts <= 0) {
    return { error: "Contracts must be a positive whole number", code: "invalid_contracts", status: 400 };
  }

  return tradeFuture(q, direction === "long" ? 1 : -1, contracts, "open", direction);
}

function closeFuture(req) {
  const symbol = typeof req.symbol === "string" ? req.symbol.toUpperCase() : "";
  const q = market[symbol];
  if (!q || q.kind !== "future") {
    return { error: "Unknown futures contract", code: "unknown_contract", status: 400 };
  }

  const pos = portfolio.positions[symbol];
  if (!pos) {
    return { error: "No open position to close", code: "no_position", status: 400 };
  }

  const held = Math.abs(pos.net);
  let contracts = req.contracts === undefined ? held : toNumber(req.contracts);
  if (!Number.isInteger(contracts) || contracts <= 0) {
    return { error: "Contracts must be a positive whole number", code: "invalid_contracts", status: 400 };
  }
  contracts = Math.min(contracts, held); // a close never flips the position

  const originalDir = pos.net > 0 ? "long" : "short";
  return tradeFuture(q, pos.net > 0 ? -1 : 1, contracts, "close", originalDir);
}

// ---------------------------------------------------------------------------
// Margin engine: perpetuals and forex
//
// One order type (market) on isolated margin. Opening locks notional ÷
// leverage (in USD) out of free cash; an opposite order reduces, closes or
// flips the position, like the dated futures above. Each kind has its own
// rules:
//   • perp — sized in coins, 0.05% taker fee. Liquidated when margin plus
//     floating P&L falls to the maintenance margin (0.5% of notional); the
//     margin is lost. Funding settles hourly: when the perp trades above its
//     index, longs pay shorts.
//   • fx   — sized in base-currency units, P&L in the quote currency
//     converted to USD, no commission. Stopped out at a 50% margin level:
//     closed at market, the remaining equity returned. A daily swap at the
//     21:00 UTC rollover pays or charges the interest-rate difference.
// ---------------------------------------------------------------------------
const MARGIN_RULES = {
  perp: { label: "perpetual contract", maxLeverage: PERP_MAX_LEVERAGE, defaultLeverage: PERP_DEFAULT_LEVERAGE, feeRate: () => FEES.futures.taker },
  fx: { label: "currency pair", maxLeverage: FX_MAX_LEVERAGE, defaultLeverage: FX_DEFAULT_LEVERAGE, feeRate: () => FEES.forex.taker },
};

let nextFunding = Math.ceil(Date.now() / FUNDING_MS) * FUNDING_MS;

function nextRolloverAfter(ts) {
  const d = new Date(ts);
  d.setUTCHours(FX_ROLLOVER_HOUR, 0, 0, 0);
  if (d.getTime() <= ts) d.setUTCDate(d.getUTCDate() + 1);
  return d.getTime();
}
let nextRollover = nextRolloverAfter(Date.now());

// USD value of one unit of a currency: from its live USD pair when the
// platform trades one, else the static indicative rate.
function usdPerUnit(ccy) {
  if (ccy === "USD") return 1;
  if (market[ccy + "USD"]) return market[ccy + "USD"].price;
  if (market["USD" + ccy]) return 1 / market["USD" + ccy].price;
  return 1 / FX_RATES[ccy];
}

// Display-currency rates (units per USD), live where a pair exists.
function displayRates() {
  return Object.fromEntries(Object.keys(FX_RATES).map((c) => [c, c === "USD" ? 1 : roundTo(1 / usdPerUnit(c), 6)]));
}

// Notional in USD: coins × price for perps, base units × base→USD for FX.
const notionalUSD = (q, qty) => (q.kind === "fx" ? qty * usdPerUnit(q.base) : qty * q.price);
// P&L in USD of `net` units from `entry` to the current price.
const pnlUSD = (q, net, entry) => (q.price - entry) * net * (q.kind === "fx" ? usdPerUnit(q.quote) : 1);

// Equity a position must keep before it's closed out.
const maintenance = (q, p) =>
  q.kind === "fx" ? FX_STOP_OUT * p.margin : MAINT_RATE * notionalUSD(q, Math.abs(p.net));

// The price at which margin plus floating P&L is down to the maintenance
// margin, for a position of `units` priced in USD (perps, dated futures).
const liquidationPrice = (p, units) =>
  p.net > 0
    ? (p.entry * units - p.margin) / (units * (1 - MAINT_RATE))
    : (p.entry * units + p.margin) / (units * (1 + MAINT_RATE));

// The price at which a position is closed out. Exact for perps; for FX it
// holds the quote→USD rate at today's value, so it's an estimate for pairs
// whose quote currency isn't USD.
function closeoutPrice(q, p) {
  if (q.kind === "perp") return liquidationPrice(p, Math.abs(p.net));
  return p.entry - (p.margin - maintenance(q, p)) / (p.net * usdPerUnit(q.quote));
}

function fundingRate(q) {
  // Premium spread over the 8 one-hour intervals of a classic 8h rate, plus
  // the usual 0.01%-per-8h interest component, capped per interval.
  const r = q.premium / 8 + 0.0001 / 8;
  return roundTo(Math.max(-FUNDING_CAP, Math.min(FUNDING_CAP, r)), 6);
}

// Annual swap rate for holding `sign` (+1 long, −1 short): you earn the
// rate of the currency you hold and pay the one you borrowed, less the
// broker's markup either way.
function swapRate(q, sign) {
  const diff = INTEREST_RATES[q.base] - INTEREST_RATES[q.quote];
  return roundTo(sign * diff - FX_SWAP_MARKUP, 6);
}

function logMargin(q, fields) {
  const order = { id: orderSeq++, kind: q.kind, symbol: q.symbol, name: q.name, timestamp: Date.now(), ...fields };
  logOrder(order);
  return order;
}

function tradeMargin(q, sign, qty, leverage, intent) {
  const pos = portfolio.margin[q.symbol];
  const net0 = pos ? pos.net : 0;
  const mark = q.price;
  let realized = 0, cashDelta = 0, openedMargin = 0, final = null;

  if (net0 !== 0 && Math.sign(net0) !== sign) {
    // Opposite the open position: close some/all of it, maybe flip.
    const dir = Math.sign(net0), held = Math.abs(net0);
    const closeQty = Math.min(qty, held);
    const pnl = round2(pnlUSD(q, closeQty * dir, pos.entry));
    const released = round2(pos.margin * (closeQty / held));
    realized = pnl;
    cashDelta += released + pnl;
    const flip = roundQty(q, qty - closeQty), left = roundQty(q, held - closeQty);
    if (flip > 0) {
      openedMargin = round2(notionalUSD(q, flip) / leverage);
      cashDelta -= openedMargin;
      final = { net: sign * flip, entry: mark, margin: openedMargin, leverage, funding: 0 };
    } else if (left > 0) {
      final = { ...pos, net: dir * left, margin: round2(pos.margin - released) };
    }
  } else {
    // Open, or add on the same side at the position's leverage.
    const lev = pos ? pos.leverage : leverage;
    openedMargin = round2(notionalUSD(q, qty) / lev);
    cashDelta -= openedMargin;
    const size = roundQty(q, Math.abs(net0) + qty);
    const entry = net0 ? (pos.entry * Math.abs(net0) + mark * qty) / size : mark;
    final = { net: sign * size, entry, margin: round2((pos ? pos.margin : 0) + openedMargin), leverage: lev, funding: pos ? pos.funding : 0 };
  }

  const feeRate = MARGIN_RULES[q.kind].feeRate();
  const paid = fee(notionalUSD(q, qty), feeRate);
  cashDelta -= paid;
  if (cashDelta < 0 && -cashDelta > portfolio.cash + 1e-6) {
    return { error: "Insufficient margin", code: "insufficient_margin", status: 400 };
  }
  portfolio.cash = round2(portfolio.cash + cashDelta);
  portfolio.feesPaid = round2(portfolio.feesPaid + paid);
  portfolio.realizedPL = round2(portfolio.realizedPL + realized);
  if (final) portfolio.margin[q.symbol] = final;
  else delete portfolio.margin[q.symbol];

  const order = logMargin(q, {
    action: intent,
    direction: intent === "close" ? (net0 > 0 ? "long" : "short") : sign > 0 ? "long" : "short",
    quantity: qty,
    price: mark,
    leverage: final ? final.leverage : leverage,
    margin: openedMargin,
    realizedPL: realized,
    fee: paid,
    feeRate,
    liquidity: "taker",
  });
  recordTrade(q, { price: mark, size: qty, side: sign > 0 ? "buy" : "sell", time: order.timestamp, own: true });
  return { order, status: 200 };
}

function openMargin(kind, req) {
  const rules = MARGIN_RULES[kind];
  const symbol = typeof req.symbol === "string" ? req.symbol.toUpperCase() : "";
  const direction = typeof req.direction === "string" ? req.direction.toLowerCase() : "";
  const q = market[symbol];
  if (!q || q.kind !== kind) return { error: `Unknown ${rules.label}`, code: "unknown_contract", status: 400 };
  if (direction !== "long" && direction !== "short") {
    return { error: "Direction must be 'long' or 'short'", code: "invalid_direction", status: 400 };
  }
  const quantity = toNumber(req.quantity);
  const qtyError = checkQuantity(q, quantity);
  if (qtyError) return qtyError;
  const leverage = req.leverage === undefined ? rules.defaultLeverage : toNumber(req.leverage);
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > rules.maxLeverage) {
    return { error: `Leverage must be a whole number from 1 to ${rules.maxLeverage}`, code: "invalid_leverage", max: rules.maxLeverage, status: 400 };
  }
  const sign = direction === "long" ? 1 : -1;
  const pos = portfolio.margin[symbol];
  // Adding to a position keeps its leverage; asking for another is an error
  // rather than a silent change.
  if (pos && Math.sign(pos.net) === sign && req.leverage !== undefined && leverage !== pos.leverage) {
    return { error: `This position uses ${pos.leverage}× leverage`, code: "leverage_mismatch", leverage: pos.leverage, status: 400 };
  }
  return tradeMargin(q, sign, roundQty(q, quantity), leverage, "open");
}

function closeMargin(kind, req) {
  const symbol = typeof req.symbol === "string" ? req.symbol.toUpperCase() : "";
  const q = market[symbol];
  if (!q || q.kind !== kind) return { error: `Unknown ${MARGIN_RULES[kind].label}`, code: "unknown_contract", status: 400 };
  const pos = portfolio.margin[symbol];
  if (!pos) return { error: "No open position to close", code: "no_position", status: 400 };
  const held = Math.abs(pos.net);
  const quantity = req.quantity === undefined ? held : toNumber(req.quantity);
  const qtyError = checkQuantity(q, quantity);
  if (qtyError) return qtyError;
  // A close never flips the position.
  return tradeMargin(q, pos.net > 0 ? -1 : 1, Math.min(roundQty(q, quantity), held), pos.leverage, "close");
}

const openPerp = (req) => openMargin("perp", req);
const closePerp = (req) => closeMargin("perp", req);
const openForex = (req) => openMargin("fx", req);
const closeForex = (req) => closeMargin("fx", req);

function checkCloseout(q) {
  if (q.kind === "future") { checkFutureLiquidation(q); return; }
  const p = portfolio.margin[q.symbol];
  if (!p) return;
  const pnl = pnlUSD(q, p.net, p.entry);
  if (p.margin + pnl > maintenance(q, p)) return;
  delete portfolio.margin[q.symbol];
  const base = { direction: p.net > 0 ? "long" : "short", quantity: Math.abs(p.net), price: q.price, leverage: p.leverage, margin: 0, fee: 0 };
  if (q.kind === "fx") {
    // Stop-out: closed at market; whatever equity is left comes back.
    const realized = round2(pnl);
    portfolio.cash = round2(portfolio.cash + p.margin + realized);
    portfolio.realizedPL = round2(portfolio.realizedPL + realized);
    logMargin(q, { ...base, action: "stopout", realizedPL: realized });
    return;
  }
  // Perp liquidation: the position closes at the mark and its margin is lost.
  portfolio.realizedPL = round2(portfolio.realizedPL - p.margin);
  logMargin(q, { ...base, action: "liquidation", realizedPL: -round2(p.margin) });
}

// Dated futures: closed at the mark, and the position's margin is lost.
function checkFutureLiquidation(q) {
  const p = portfolio.positions[q.symbol];
  if (!p) return;
  const contracts = Math.abs(p.net);
  const pnl = (q.price - p.entry) * q.multiplier * p.net;
  if (p.margin + pnl > MAINT_RATE * q.price * q.multiplier * contracts) return;
  delete portfolio.positions[q.symbol];
  portfolio.realizedPL = round2(portfolio.realizedPL - p.margin);
  logMargin(q, {
    action: "liquidation",
    direction: p.net > 0 ? "long" : "short",
    contracts,
    price: q.price,
    margin: 0,
    realizedPL: -p.margin,
    fee: 0,
    multiplier: q.multiplier,
  });
}

// Moves a periodic payment (funding or swap) between free cash and a
// position; a charge free cash can't cover comes out of the margin.
function settlePayment(p, amount) {
  if (portfolio.cash + amount < 0) {
    p.margin = round2(p.margin + portfolio.cash + amount);
    portfolio.cash = 0;
  } else {
    portfolio.cash = round2(portfolio.cash + amount);
  }
  p.funding = round2(p.funding + amount);
}

function settleFunding() {
  for (const [symbol, p] of Object.entries(portfolio.margin)) {
    const q = market[symbol];
    if (q.kind !== "perp") continue;
    // Positive rate: longs pay, shorts receive.
    const amount = round2(-Math.sign(p.net) * Math.abs(p.net) * q.price * fundingRate(q));
    settlePayment(p, amount);
    portfolio.fundingPL = round2(portfolio.fundingPL + amount);
  }
  nextFunding += FUNDING_MS;
}

// Daily forex rollover. Wednesday's rollover carries three days, covering
// the weekend (spot settles two business days out), as at real brokers.
function settleRollover(at = nextRollover) {
  const days = new Date(at).getUTCDay() === 3 ? 3 : 1;
  for (const [symbol, p] of Object.entries(portfolio.margin)) {
    const q = market[symbol];
    if (q.kind !== "fx") continue;
    const amount = round2((notionalUSD(q, Math.abs(p.net)) * swapRate(q, Math.sign(p.net)) * days) / 365);
    settlePayment(p, amount);
    portfolio.swapPL = round2(portfolio.swapPL + amount);
  }
  nextRollover = nextRolloverAfter(at);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

// Parses a state-changing request's JSON body, refusing cross-site writes.
// Browsers let any page POST a text/plain body cross-origin without a CORS
// preflight, and req.json() would happily parse it, so requiring
// application/json (which forces a preflight this server never answers) is
// what stops CSRF. Sec-Fetch-Site is a second check for browsers that send it.
async function readJsonBody(req) {
  const type = (req.headers.get("content-type") || "").toLowerCase();
  if (!type.startsWith("application/json")) {
    return { error: "Content-Type must be application/json", code: "unsupported_media_type", status: 415 };
  }
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return { error: "Cross-site requests are not allowed", code: "cross_site", status: 403 };
  }
  try {
    return { body: (await req.json()) || {} };
  } catch {
    return { error: "Invalid JSON body", code: "invalid_json", status: 400 };
  }
}

// DNS rebinding: a page on evil.example can re-point its own name at
// 127.0.0.1 (or a LAN address) and then call this API as "same-origin", which
// passes both checks in readJsonBody and lets it read responses too. Its
// requests still carry the attacker's name in Host, so the API only answers to
// names that can't be rebound: localhost and IP literals, plus any listed in
// ALLOWED_HOSTS (comma-separated; "*" accepts every name).
const ALLOWED_HOSTS = new Set(
  (process.env.ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
);

// `hostname` comes from a parsed URL: lowercased, port removed, IPv4 in
// canonical dotted form and IPv6 in brackets.
export function isAllowedHost(hostname, allowed = ALLOWED_HOSTS) {
  return hostname === "localhost" || hostname.endsWith(".localhost") ||
    hostname.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ||
    allowed.has("*") || allowed.has(hostname);
}

// There is no login, so whoever can reach the port can trade on the account:
// listen on this machine only unless BIND_ADDRESS says otherwise (0.0.0.0 for
// every interface, as the Docker image sets).
export function startServer(port = 3000, hostname = process.env.BIND_ADDRESS || "127.0.0.1") {
  return serve({
    port,
    hostname,
    maxRequestBodySize: MAX_BODY_BYTES,
    // Without this, an uncaught exception renders Bun's development error
    // page, which embeds server source and stack traces.
    error(err) {
      console.error(err);
      return withSecurityHeaders(
        Response.json({ error: "Internal Server Error" }, { status: 500 }),
      );
    },
    async fetch(req) {
      const res = await handleRequest(req);
      // Account data and live quotes: never kept in a browser or proxy cache.
      if (new URL(req.url).pathname.startsWith("/api")) res.headers.set("Cache-Control", "no-store");
      return withSecurityHeaders(await maybeCompress(req, res));
    },
  });
}

async function handleRequest(req) {
  const url = new URL(req.url);
  const { pathname } = url;

  if (pathname.startsWith("/api")) {
    const json = (body, status = 200) => Response.json(body, { status });

    // Health is exempt so probes that use a service name keep working.
    if (pathname !== "/api/health" && !isAllowedHost(url.hostname)) {
      return json({ error: "Host not allowed. To serve the API under this name, add it to ALLOWED_HOSTS." }, 403);
    }

    if (pathname === "/api/health") {
      return json({ status: "ok", time: Date.now() });
    }

    if (pathname === "/api/stocks" && req.method === "GET") return quoteFeed(req, "spot");

    if (pathname === "/api/perps" && req.method === "GET") return quoteFeed(req, "perp");

    if (pathname === "/api/futures" && req.method === "GET") return quoteFeed(req, "future");

    if (pathname.startsWith("/api/stocks/") && req.method === "GET") {
      let symbol;
      try {
        symbol = decodeURIComponent(pathname.split("/").pop() || "").toUpperCase();
      } catch {
        return json({ error: "Malformed symbol" }, 400);
      }
      if (Object.hasOwn(market, symbol)) return json(publicQuote(market[symbol], true));
      return json({ error: "Symbol not found" }, 404);
    }

    if ((pathname.startsWith("/api/orderbook/") || pathname.startsWith("/api/trades/")) && req.method === "GET") {
      const isBook = pathname.startsWith("/api/orderbook/");
      let symbol;
      try {
        symbol = decodeURIComponent(pathname.slice(pathname.indexOf("/", 5) + 1)).toUpperCase();
      } catch {
        return json({ error: "Malformed symbol" }, 400);
      }
      if (!Object.hasOwn(market, symbol)) return json({ error: "Symbol not found" }, 404);
      const max = isBook ? MAX_DEPTH : MAX_TRADES;
      const param = url.searchParams.get(isBook ? "depth" : "limit");
      const n = param === null ? (isBook ? 15 : 30) : Number(param);
      if (!Number.isInteger(n) || n < 1 || n > max) {
        return json({ error: `${isBook ? "Depth" : "Limit"} must be a whole number from 1 to ${max}`, code: "invalid_limit" }, 400);
      }
      const q = market[symbol];
      return json(isBook ? orderBook(q, n) : { symbol, trades: q.trades.slice(0, n) });
    }

    if (pathname.startsWith("/api/candles/") && req.method === "GET") {
      let symbol;
      try {
        symbol = decodeURIComponent(pathname.slice("/api/candles/".length)).toUpperCase();
      } catch {
        return json({ error: "Malformed symbol" }, 400);
      }
      if (!Object.hasOwn(market, symbol)) return json({ error: "Symbol not found" }, 404);
      const interval = url.searchParams.get("interval") || "1m";
      if (!Object.hasOwn(INTERVALS, interval)) {
        return json({ error: "Interval must be one of " + Object.keys(INTERVALS).join(", "), code: "invalid_interval" }, 400);
      }
      const limitParam = url.searchParams.get("limit");
      const limit = limitParam === null ? 100 : Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CANDLES) {
        return json({ error: `Limit must be a whole number from 1 to ${MAX_CANDLES}`, code: "invalid_limit" }, 400);
      }
      return json({ symbol, interval, candles: aggregateCandles(market[symbol], INTERVALS[interval], limit) });
    }

    if (pathname === "/api/portfolio" && req.method === "GET") {
      return json(portfolioView());
    }

    if (pathname === "/api/orders" && req.method === "GET") {
      return json(orders);
    }

    if (pathname === "/api/orders/open" && req.method === "GET") {
      return json(openOrders.slice().reverse());
    }

    if (pathname === "/api/fees" && req.method === "GET") {
      return json(FEES);
    }

    if (pathname === "/api/fx" && req.method === "GET") {
      return json({ base: BASE_CURRENCY, indicative: true, rates: displayRates() });
    }

    if (pathname === "/api/forex" && req.method === "GET") return quoteFeed(req, "fx");

    const writeHandlers = {
      "/api/orders": placeOrder,
      "/api/orders/cancel": cancelOrder,
      "/api/futures/orders": openFuture,
      "/api/futures/close": closeFuture,
      "/api/perps/orders": openPerp,
      "/api/perps/close": closePerp,
      "/api/forex/orders": openForex,
      "/api/forex/close": closeForex,
    };
    if (req.method === "POST" && Object.hasOwn(writeHandlers, pathname)) {
      const parsed = await readJsonBody(req);
      if (parsed.error) return json({ error: parsed.error, code: parsed.code }, parsed.status);
      const result = writeHandlers[pathname](parsed.body);
      if (result.error) {
        // Forward the error with any detail it carries (e.g. `step`, `leverage`).
        const { status, ...err } = result;
        return json(err, status);
      }
      return json({ order: result.order, portfolio: portfolioView() });
    }

    return json({ error: "Not Found" }, 404);
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  // Static files from ./public. Resolve to an absolute path and require it to
  // stay inside PUBLIC_DIR (a bare startsWith("public") would also admit a
  // sibling such as "public-private/").
  const filePath = path.resolve(PUBLIC_DIR, "." + (pathname === "/" ? "/index.html" : pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return new Response("Forbidden", { status: 403 });
  }

  const file = Bun.file(filePath);
  if (await file.exists()) {
    const ext = path.extname(filePath);
    // File names aren't content-hashed, so browsers may keep a copy but must
    // revalidate it (no-cache); the ETag turns that into a bodiless 304 until
    // the file changes.
    const etag = `W/"${file.size.toString(16)}-${Math.floor(file.lastModified).toString(16)}"`;
    const headers = {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag,
    };
    const inm = req.headers.get("if-none-match");
    if (inm && inm.split(",").some((t) => t.trim() === etag || t.trim() === "*")) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(file, { headers });
  }

  return new Response("Not Found", { status: 404 });
}

if (import.meta.main) {
  const server = startServer(3000);
  console.log(`📈 BunTrade running at http://localhost:${server.port}`);
}
