// BunTrade — front-end controller for the "Website Redesign" dashboard: app
// bar, account summary, a markets · chart · ticket row, then open positions
// and order history tables. Polls the simulated market every couple of
// seconds and re-renders.
//
// Color convention (Modernist design system, modernist.css): black on white,
// and blue only for action and orientation — the place-order button, the
// selected market row, the current tab and nav item, and the chart's latest
// price (--mn-data-highlight). Chart lines and sparklines are ink
// (--mn-data-line). Gains and losses are told apart by their +/− sign, never
// by hue. Red is for errors only (e.g. a negative "cash after"), always with
// words.
//
// The ticket is rendered once per symbol/side and then updated in place, so
// typing a quantity never loses focus to the 2-second refresh.
//
// All copy goes through t() and all numbers through fmt (see i18n.js), so the
// language and display currency can change at any time: rerenderAll() then
// rebuilds every section in the new locale.

const POLL_MS = 2000;

const ASSET_TABS = ["fav", "all", "equity", "crypto", "perp", "forex", "commodity", "future"];
const LEVERAGES = [1, 2, 3, 5, 10, 20, 25, 30, 50];
const INTERVALS = ["1m", "5m", "15m", "1h", "4h"];
const CANDLE_COUNT = 90;
const PREF_INTERVAL = "bt.interval";

let stocks = {};          // symbol -> quote (spot and futures combined)
let portfolio = null;
let orders = [];
let selected = null;
let side = "buy";          // buy/sell for spot, long/short for futures
let qty = 1;
let searchTerm = "";
let assetFilter = "all";

// Watchlist and price alerts are per-viewer preferences, kept in this
// browser like the language and interval (the trading account is shared).
// readPref/writePref already guard against unavailable storage; a corrupt
// or hand-edited value is filtered back to something valid.
const PREF_FAVS = "bt.favorites";
const PREF_ALERTS = "bt.alerts";
function readJSONPref(key, fallback) {
  try { return JSON.parse(readPref(key)) ?? fallback; } catch { return fallback; }
}
// Storage is shared with anything else served from this origin (another dev
// app on localhost:3000, say), so stored values are untrusted input: each
// alert is rebuilt from validated fields rather than passed through, since
// its id ends up in markup.
const SYMBOL_RE = /^[A-Z0-9-]{1,16}$/;
let favorites = new Set([].concat(readJSONPref(PREF_FAVS, [])).filter((x) => typeof x === "string" && SYMBOL_RE.test(x)));
// { id, symbol, price (USD), dir: "above" | "below" }
let alerts = [].concat(readJSONPref(PREF_ALERTS, []))
  .filter((a) => a && Number.isSafeInteger(a.id) && typeof a.symbol === "string" && SYMBOL_RE.test(a.symbol) &&
    Number(a.price) > 0 && Number.isFinite(Number(a.price)) && (a.dir === "above" || a.dir === "below"))
  .map((a) => ({ id: a.id, symbol: a.symbol, price: Number(a.price), dir: a.dir }));
let alertPx = "";
const saveFavorites = () => writePref(PREF_FAVS, JSON.stringify([...favorites]));
const saveAlerts = () => writePref(PREF_ALERTS, JSON.stringify(alerts));
let ticketKey = "";        // symbol|side|locale|currency the ticket markup was built for
let interval = INTERVALS.includes(readPref(PREF_INTERVAL)) ? readPref(PREF_INTERVAL) : "1m";
let candles = { key: "", list: [] }; // candles for `${symbol}|${interval}`
let depth = { key: "", book: null, trades: [] }; // order book + tape for `symbol`
// Spot order type and its trigger price (limit or stop, in USD). The price is
// re-defaulted from the touch whenever the market, side or type changes.
const ORDER_TYPES = ["market", "limit", "stop"];
const TYPE_LABEL = { market: "ticket.typeMarket", limit: "ticket.typeLimit", stop: "ticket.typeStop" };
let orderType = "market";
let triggerPx = 0;
let triggerFor = "";
let openOrders = [];
let prevOpenIds = null;    // ids open at the previous poll, to notice fills
// Fee schedule from /api/fees (fractions of notional); the fallback only
// covers a failed fetch, the server stays the source of truth.
// Leverage picked for a new position, per kind; unset means the
// instrument's default (10× perps, 30× forex).
const levPick = {};
let lastOrderId = null;    // newest history id seen, to notice liquidations

// mm:ss until a timestamp (funding countdown).
function countdown(ts) {
  const secs = Math.max(0, Math.round((ts - Date.now()) / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}
let FEES = { spot: { maker: 0.0008, taker: 0.001 }, futures: { maker: 0.0002, taker: 0.0005 } };
const LIQ_LABEL = { maker: "fee.maker", taker: "fee.taker" };
const feeRateText = (r) => fmt.pct(r * 100, { digits: 2, signed: false });
const BOOK_LEVELS = 8;     // levels shown per side

// --- formatting helpers ---------------------------------------------------
const plClass = (n) => (n < 0 ? " down" : n > 0 ? " up" : "");
const isFuture = (s) => s && s.kind === "future";
const isPerp = (s) => s && s.kind === "perp";
const isFx = (s) => s && s.kind === "fx";
const isLevered = (s) => isPerp(s) || isFx(s);
const isSpot = (s) => s && s.kind === "spot";
const isPoints = (s) => isFuture(s) && s.unit === "index";
// Coins trade in fractions: `step` is the lot size (0.00001 BTC). Shares,
// commodities and futures have step 1.
const isFractional = (s) => !!s && s.step < 1;
function stepDecimals(s) {
  const st = String((s && s.step) || 1);
  return st.includes("e-") ? Number(st.split("e-")[1]) : (st.split(".")[1] || "").length;
}
const floorToStep = (s, n) => {
  const f = 10 ** stepDecimals(s);
  return Math.floor(n * f + 1e-9) / f;
};
const qtyText = (s, n) => fmt.qty(n, stepDecimals(s));
// Fixed decimals so a column of sizes lines up (book, tape).
const qtyCol = (s, n) => fmt.qty(n, stepDecimals(s), { fixed: true });
// Everything interpolated into innerHTML is escaped, server data included:
// symbols and currency codes come from fixed tables today, but the templates
// shouldn't depend on that staying true.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (id) => document.getElementById(id);

// Renders markup into an element by changing only what differs from the nodes
// already there. The live sections re-render on every poll; replacing their
// nodes each time would drop keyboard focus, lose a click whose press and
// release straddle a poll, and redo layout for rows that didn't change.
// Nodes outlive a render, so listeners go on the container (see onClick), and
// an element rendered this way must not have its innerHTML set elsewhere.
const lastHTML = new WeakMap();
function setHTML(el, html) {
  if (lastHTML.get(el) === html) return;
  lastHTML.set(el, html);
  const next = document.createElement("template");
  next.innerHTML = html;
  syncChildren(el, next.content);
}

// Children are matched by position, except those with a data-key (table rows),
// which are matched by it: a row's node, and the focused or half-clicked
// button in it, must never turn into another instrument's when the order
// changes.
const keyOf = (node) => node?.dataset?.key;

function syncChildren(el, next) {
  const wanted = new Map([...next.children].filter(keyOf).map((n) => [keyOf(n), n]));
  const existing = new Map();
  for (const node of [...el.children]) {
    const key = keyOf(node);
    if (key && !wanted.has(key)) node.remove();
    else if (key) existing.set(key, node);
  }
  let cur = el.firstChild;
  for (const want of [...next.childNodes]) {
    const key = keyOf(want);
    if (key !== keyOf(cur)) {
      const match = existing.get(key);
      if (!match) { el.insertBefore(want, cur); continue; }
      el.insertBefore(match, cur);
      cur = match;
    }
    if (!cur) { el.appendChild(want); continue; }
    const after = cur.nextSibling;
    if (cur.nodeName !== want.nodeName) el.replaceChild(want, cur);
    else if (cur.nodeType === Node.ELEMENT_NODE) { syncAttributes(cur, want); syncChildren(cur, want); }
    else if (cur.data !== want.data) cur.data = want.data;
    cur = after;
  }
  while (cur) {
    const after = cur.nextSibling;
    cur.remove();
    cur = after;
  }
}

function syncAttributes(cur, want) {
  for (const { name, value } of want.attributes) {
    if (cur.getAttribute(name) !== value) cur.setAttribute(name, value);
  }
  for (const { name } of [...cur.attributes]) {
    if (!want.hasAttribute(name)) cur.removeAttribute(name);
  }
}

// One click listener on a container for every element in it matching
// `selector`, present or future.
function onClick(id, selector, handle) {
  $(id).addEventListener("click", (e) => {
    const target = e.target.closest(selector);
    if (target && !target.disabled) handle(target);
  });
}

// Unit quotes: index futures in points, everything else converted to the
// display currency. `withSymbol` adds the currency symbol (headers, toasts).
function quote(s, v, { signed = false, withSymbol = false } = {}) {
  if (isPoints(s)) return fmt.points(v, { signed });
  if (isFx(s)) return fmt.rate(v, { decimals: s.priceDecimals, signed });
  const decimals = (s && s.priceDecimals) || 2;
  if (withSymbol) return fmt.price(v, { decimals });
  return fmt.amount(v, { signed, decimals });
}

function sectorLabel(s) {
  const base = s.sector.replace(/ Future$/, "");
  const key = "sector." + base;
  const label = t(key);
  return label === key ? base : label;
}

function unitLabel(unit) {
  const key = "unit." + unit;
  const label = t(key);
  return label === key ? unit : label;
}

const sideLabel = (s) => t("side." + s);
const lev = (n) => fmt.int(n) + "×";

// Server errors carry a stable `code`; show its translation when there is one.
function errorText(data, fallbackKey) {
  if (data && data.code) {
    const key = "error." + data.code;
    const msg = t(key, {
      ...(typeof data.step === "number" && { step: fmt.qty(data.step, 8) }),
      ...(typeof data.leverage === "number" && { leverage: lev(data.leverage) }),
    });
    if (msg !== key) return msg;
  }
  return (data && data.error) || t(fallbackKey);
}

// --- icons (inline, 24px grid, 2px round stroke, currentColor) -------------
const ICON_INFO = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`;
const ICON_BELL = `<svg class="bt-bell" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>`;
const ICON_CHECK = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;

// --- charts (dependency-free SVG polylines, no fill) -----------------------
function scale(values, w, h, padY) {
  const min = Math.min(...values), max = Math.max(...values);
  const range = max - min || 1;
  return (v) => h - padY - ((v - min) / range) * (h - padY * 2);
}

function points(values, w, h, padY) {
  if (!values || values.length < 2) return "";
  const y = scale(values, w, h, padY);
  return values.map((v, i) => ((i / (values.length - 1)) * w).toFixed(1) + "," + y(v).toFixed(1)).join(" ");
}

const sparkSVG = (values) =>
  `<svg class="bt-spark" width="64" height="24" viewBox="0 0 64 24" aria-hidden="true">
    <polyline points="${points(values, 64, 24, 3)}" fill="none" stroke="var(--mn-data-line)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`;

// Candlesticks in the Modernist palette: direction is told by fill, not hue —
// a rising candle is hollow (paper body, ink outline), a falling one solid
// ink, the long-standing monochrome convention. Volume sits underneath in
// rule grey; the latest close is the chart's one blue mark.
//
// The drawing is as wide as its card up to 690 units, and only scales up from
// there. Drawing 690 units on a phone would shrink the 11px axis labels to 5px.
const CHART_MAX_W = 690;
let chartW = CHART_MAX_W;   // kept current by watchChartWidth()

function watchChartWidth() {
  new ResizeObserver(([entry]) => {
    const w = Math.min(CHART_MAX_W, Math.round(entry.contentRect.width));
    if (w <= 0 || w === chartW) return;
    chartW = w;
    if (stocks[selected]) renderChart();   // else the first quotes will draw it
  }).observe($("chart-card"));
}

function candleSVG(s, list) {
  if (list.length < 2) return "";
  const TOP = 10, PRICE_H = 180, VOL_TOP = 205, VOL_H = 45;
  const hi = Math.max(...list.map((c) => c.h)), lo = Math.min(...list.map((c) => c.l));
  const range = hi - lo || 1;
  const y = (v) => TOP + ((hi - v) / range) * PRICE_H;
  const maxV = Math.max(...list.map((c) => c.v)) || 1;
  // Room for the longest price label: about 7 units a character at 12px.
  const labelLen = Math.max(...[hi, lo, list[list.length - 1].c].map((v) => quote(s, v).length));
  const axis = Math.max(chartW < CHART_MAX_W ? 48 : 90, labelLen * 7 + 12);
  const W = chartW - axis;
  const slot = W / list.length, body = Math.max(1, slot * 0.62);
  const f = (n) => n.toFixed(1);
  const last = list[list.length - 1];
  const lastY = y(last.c);

  const sticks = list.map((c, i) => {
    const x = i * slot + slot / 2;
    const up = c.c >= c.o;
    const top = y(Math.max(c.o, c.c)), h = Math.max(1, Math.abs(y(c.o) - y(c.c)));
    const vh = Math.max(1, (c.v / maxV) * VOL_H);
    return `<line x1="${f(x)}" y1="${f(y(c.h))}" x2="${f(x)}" y2="${f(y(c.l))}" stroke="var(--mn-data-line)"/>` +
      `<rect x="${f(x - body / 2)}" y="${f(top)}" width="${f(body)}" height="${f(h)}" fill="${up ? "var(--mn-paper)" : "var(--mn-data-line)"}" stroke="var(--mn-data-line)"/>` +
      `<rect x="${f(x - body / 2)}" y="${f(VOL_TOP + VOL_H - vh)}" width="${f(body)}" height="${f(vh)}" fill="var(--mn-rule)"/>`;
  }).join("");

  // Price axis: high, middle and low, skipping any that would collide with
  // the latest-price label.
  const grid = [hi, (hi + lo) / 2, lo].map((v) => {
    const gy = y(v);
    const label = Math.abs(gy - lastY) < 14 ? "" :
      `<text x="${W + 8}" y="${f(gy + 4)}" font-size="11" fill="var(--mn-ink-3)" font-family="var(--mn-font-sans)">${esc(quote(s, v))}</text>`;
    return `<line x1="0" y1="${f(gy)}" x2="${W}" y2="${f(gy)}" stroke="var(--mn-rule)"/>${label}`;
  }).join("");

  const label = t("chart.candleAria", {
    symbol: s.symbol, interval: t("chart.tf." + interval),
    open: quote(s, last.o), high: quote(s, last.h), low: quote(s, last.l), close: quote(s, last.c),
  });
  return `<svg viewBox="0 0 ${chartW} 260" role="img" aria-label="${esc(label)}">
    ${grid}
    <line x1="0" y1="${VOL_TOP + VOL_H}" x2="${chartW}" y2="${VOL_TOP + VOL_H}" stroke="var(--mn-rule-strong)"/>
    ${sticks}
    <line x1="0" y1="${f(lastY)}" x2="${W}" y2="${f(lastY)}" stroke="var(--mn-data-highlight)" stroke-dasharray="3 3"/>
    <text x="${W + 8}" y="${f(lastY + 4)}" font-size="12" font-weight="600" fill="var(--mn-data-highlight)" font-family="var(--mn-font-sans)">${esc(quote(s, last.c))}</text>
  </svg>`;
}

const candleKey = (symbol) => `${symbol}|${interval}`;
const candlesURL = (symbol, limit = CANDLE_COUNT) =>
  `/api/candles/${encodeURIComponent(symbol)}?interval=${interval}&limit=${limit}`;

// Between full loads only the newest candle changes, so each poll fetches
// the last two and patches them in. Returns null when the poll shows a new
// bucket has opened (or anything else it can't patch), so the caller does a
// full reload instead and the series stays exactly the server's.
function patchCandles(list, fresh) {
  const last = list[list.length - 1];
  if (!last || !fresh.length || fresh[fresh.length - 1].t !== last.t) return null;
  const next = list.slice();
  for (const c of fresh) {
    const i = next.findLastIndex((x) => x.t === c.t);
    if (i !== -1) next[i] = c;
  }
  return next;
}

async function loadCandles() {
  const symbol = selected;
  if (!symbol) return;
  try {
    const data = await fetch(candlesURL(symbol)).then((r) => r.json());
    // Ignore a response that arrives after the user picked another market or interval.
    if (candleKey(symbol) === candleKey(selected) && data.interval === interval) {
      candles = { key: candleKey(symbol), list: data.candles };
      renderChart();
    }
  } catch (err) {
    console.error("candles failed:", err);
  }
}

// --- toast ------------------------------------------------------------
let toastTimer;
function toast(msg, isError = false) {
  const el = $("toast");
  el.textContent = msg;
  el.className = "bt-toast show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = "bt-toast"), 2800);
}

// --- language + currency pickers -------------------------------------------
function renderPrefs() {
  const lang = $("lang-select");
  lang.innerHTML = LOCALES.map((l) =>
    `<option value="${l.code}" lang="${l.code}"${l.code === i18n.locale ? " selected" : ""}>${esc(l.name)}</option>`
  ).join("");
  const cur = $("currency-select");
  cur.innerHTML = Object.keys(i18n.rates).map((code) =>
    `<option value="${esc(code)}"${code === i18n.currency ? " selected" : ""}>${esc(code)} · ${esc(fmt.currencyName(code))}</option>`
  ).join("");
}

function renderFooter() {
  const start = portfolio ? portfolio.startingCash : 100_000;
  $("footer-start").textContent = t("footer.start", { amount: fmt.money(start) });
  const fx = $("footer-fx");
  fx.hidden = i18n.currency === BASE_CURRENCY;
  fx.textContent = fx.hidden ? "" : t("footer.fx");
}

function rerenderAll() {
  applyStaticText();
  renderPrefs();
  renderTabs();
  renderFooter();
  ticketKey = "";
  renderHeader();
  renderPortfolio();
  renderOpenOrders();
  renderOrders();
  renderMarketList();
  renderChart();
  renderDepth();
  renderTicket();
  renderAlerts();
}

// --- app bar + account summary ------------------------------------------
function renderHeader() {
  $("updated-label").textContent = t("header.updated", { time: fmt.time(Date.now()) });
  if (!portfolio) return;

  const openPL = portfolio.unrealizedPL + portfolio.derivativesPL;
  const stat = (key, value, cls = "") =>
    `<div class="bt-stat"><div class="bt-stat__label">${th(key)}</div><div class="bt-stat__value num${cls}">${value}</div></div>`;

  $("trade").innerHTML = `
    <div class="bt-stat">
      <div class="bt-stat__label">${th("summary.equity")}</div>
      <div class="bt-stat__value num">${fmt.money(portfolio.equity)}</div>
      <div class="bt-stat__sub num${plClass(portfolio.totalPL)}">${th("summary.sinceStart", {
        amount: fmt.money(portfolio.totalPL, { signed: true }), pct: fmt.pct(portfolio.totalPLPct) })}</div>
    </div>
    ${stat("summary.cash", fmt.money(portfolio.cash))}
    ${portfolio.reserved > 0 ? stat("summary.reserved", fmt.money(portfolio.reserved)) : ""}
    ${stat("summary.spot", fmt.money(portfolio.marketValue))}
    ${stat("summary.margin", fmt.money(portfolio.marginUsed))}
    ${stat("summary.openPL", fmt.money(openPL, { signed: true }), plClass(openPL))}
    ${stat("summary.realizedPL", fmt.money(portfolio.realizedPL, { signed: true }), plClass(portfolio.realizedPL))}
    ${portfolio.feesPaid > 0 ? stat("summary.fees", fmt.money(portfolio.feesPaid)) : ""}
    ${portfolio.swapPL ? stat("summary.swap", fmt.money(portfolio.swapPL, { signed: true }), plClass(portfolio.swapPL)) : ""}
    ${portfolio.fundingPL ? stat("summary.funding", fmt.money(portfolio.fundingPL, { signed: true }), plClass(portfolio.fundingPL)) : ""}`;
  fitStatValues($("trade"));
  renderFooter();
}

// Summary amounts don't wrap (a break between "+" and "₹2,38,235.76" reads
// as two values). Most fit at the design size; the occasional long one —
// IDR or KRW balances, a peso amount shown with its ISO code — steps down
// until it fits its tile.
function fitStatValues(root) {
  root.querySelectorAll(".bt-stat__value").forEach((el) => {
    el.style.fontSize = "";
    let size = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 1 && size > 12) {
      size -= 1;
      el.style.fontSize = size + "px";
    }
  });
}

// --- asset tabs + market list -------------------------------------------
function renderTabs() {
  setHTML($("asset-tabs"), ASSET_TABS.map((id) =>
    `<button class="mn-tab" role="tab" data-filter="${id}" aria-selected="${id === assetFilter}">${th("tabs." + id)}</button>`
  ).join(""));
}

function visibleStocks() {
  const term = searchTerm.trim().toUpperCase();
  return Object.values(stocks)
    .filter((s) => assetFilter === "all" || (assetFilter === "fav" ? favorites.has(s.symbol) : s.assetClass === assetFilter))
    .filter((s) => !term || s.symbol.includes(term) || s.name.toUpperCase().includes(term))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

function rowHTML(s) {
  const tag = isFuture(s) ? `<span class="mn-badge bt-tag">${lev(s.leverage)}</span>`
    : isPerp(s) ? `<span class="mn-badge bt-tag">${th("perp.tag")}</span>` : "";
  const sel = s.symbol === selected;
  const fav = favorites.has(s.symbol);
  const bell = alerts.some((a) => a.symbol === s.symbol)
    ? `${ICON_BELL}<span class="sr-only">${th("alerts.set")}</span>` : "";
  return `<tr data-key="${esc(s.symbol)}" data-symbol="${esc(s.symbol)}" aria-selected="${sel}">
    <td class="bt-col-star"><button type="button" class="bt-star" data-star="${esc(s.symbol)}" aria-pressed="${fav}"
      aria-label="${th(fav ? "markets.unstar" : "markets.star", { symbol: s.symbol })}">${fav ? "★" : "☆"}</button></td>
    <td>
      <button class="bt-row-btn" data-symbol="${esc(s.symbol)}"${sel ? ' aria-current="true"' : ""}>
        <span class="bt-sym-line"><span class="mono">${esc(s.symbol)}</span>${tag}${bell}</span>
        <span class="bt-row-name">${esc(s.name)}</span>
      </button>
    </td>
    <td class="bt-col-spark">${sparkSVG(s.spark)}</td>
    <td class="mn-table__num">
      <div class="bt-price">${quote(s, s.price)}</div>
      <div class="bt-chg${plClass(s.changePct)}">${fmt.pct(s.changePct)}</div>
    </td>
  </tr>`;
}

function renderMarketList() {
  const items = visibleStocks();
  const total = Object.keys(stocks).length;
  $("market-count").textContent = items.length === total
    ? t("markets.count", { count: total })
    : t("markets.countFiltered", { shown: items.length, total });
  $("col-price").textContent = assetFilter === "forex" ? t("fx.colRate") : t("markets.colPrice", { currency: i18n.currency });
  const empty = assetFilter === "fav" && !favorites.size && !searchTerm.trim()
    ? th("markets.noFavorites") : th("markets.noMatch", { term: searchTerm.trim() });
  setHTML($("market-list"), items.map(rowHTML).join("") || `<tr><td colspan="4" class="bt-empty">${empty}</td></tr>`);
}

// --- price alerts ------------------------------------------------------
// One-shot alerts on the selected market. The direction is set by where the
// target sits against the current price; each poll checks every alert and
// fires (toast, plus a browser notification if allowed and the tab is in the
// background) when the price reaches it.
const alertText = (a) => {
  const inst = stocks[a.symbol] || {};
  return t(a.dir === "above" ? "alerts.above" : "alerts.below", { symbol: a.symbol, price: usdPrice(inst, a.price) });
};

function renderAlerts() {
  const s = stocks[selected];
  const card = $("alerts-card");
  if (!s) { card.hidden = true; return; }
  card.hidden = false;
  const tick = 10 ** -(s.priceDecimals || 2);
  card.innerHTML = `
    <h2 id="alerts-h" class="bt-card-title">${th("alerts.title")}</h2>
    <form class="bt-alerts__form" novalidate>
      <div class="mn-field">
        <label class="mn-label" for="alert-px">${th("alerts.price", { symbol: s.symbol, currency: BASE_CURRENCY })}</label>
        <input id="alert-px" class="mn-input" type="number" min="${tick}" step="${tick}" inputmode="decimal" value="${esc(alertPx)}" />
      </div>
      <button type="submit" class="mn-btn mn-btn--secondary">${th("alerts.add")}</button>
    </form>
    ${alerts.length ? `<ul class="bt-alerts__list">${alerts.map((a) => `<li>
        <span>${esc(alertText(a))}</span>
        <button type="button" class="mn-btn mn-btn--ghost mn-btn--sm" data-remove-alert="${esc(a.id)}"
          aria-label="${th("alerts.remove", { condition: alertText(a) })}">${th("open.cancel")}</button>
      </li>`).join("")}</ul>` : `<p class="bt-empty-card">${th("alerts.empty")}</p>`}
    <p class="bt-card-note">${th("alerts.note")}</p>`;

  $("alert-px").addEventListener("input", (e) => (alertPx = e.target.value));
  card.querySelector("form").addEventListener("submit", (e) => {
    e.preventDefault();
    addAlert(s, Number(alertPx));
  });
  card.querySelectorAll("[data-remove-alert]").forEach((b) =>
    b.addEventListener("click", () => {
      alerts = alerts.filter((a) => String(a.id) !== b.dataset.removeAlert);
      saveAlerts();
      renderAlerts();
      renderMarketList();
    }));
}

function addAlert(s, price) {
  if (!(price > 0)) { toast(t("error.invalid_price"), true); return; }
  const a = { id: Date.now(), symbol: s.symbol, price, dir: price >= s.price ? "above" : "below" };
  alerts.push(a);
  saveAlerts();
  alertPx = "";
  toast(t("toast.alertAdded", { condition: alertText(a) }));
  // Notifications need a user gesture to ask; adding an alert is one.
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
  renderAlerts();
  renderMarketList();
}

function checkAlerts() {
  const hit = alerts.filter((a) => {
    const s = stocks[a.symbol];
    return s && (a.dir === "above" ? s.price >= a.price : s.price <= a.price);
  });
  if (!hit.length) return;
  alerts = alerts.filter((a) => !hit.includes(a));
  saveAlerts();
  for (const a of hit) {
    const msg = t("toast.alertHit", { symbol: a.symbol, price: quote(stocks[a.symbol], stocks[a.symbol].price, { withSymbol: true }) });
    toast(msg);
    if ("Notification" in window && Notification.permission === "granted" && document.hidden) {
      try { new Notification("BunTrade", { body: msg }); } catch { /* not supported here */ }
    }
  }
  renderAlerts();
}

// --- chart card ------------------------------------------------------
function renderChart() {
  const s = stocks[selected];
  const card = $("chart-card");
  if (!s) { setHTML(card, `<h2 id="chart-h" class="bt-card-title">${th("chart.loading")}</h2>`); return; }

  const pips = (v) => t("fx.pips", { count: Math.round((v / s.pipSize) * 10) / 10 });
  const stats = isFx(s)
    ? [["ticket.bestBid", quote(s, s.bid)], ["ticket.bestAsk", quote(s, s.ask)], ["fx.spread", esc(pips(s.ask - s.bid))],
       ["fx.swapLS", esc(`${fmt.pct(s.swapLong * 100)} / ${fmt.pct(s.swapShort * 100)}`)], ["perp.maxLev", lev(s.maxLeverage)]]
    : isPerp(s)
    ? [["perp.mark", quote(s, s.markPrice)], ["perp.index", quote(s, s.indexPrice)],
       ["perp.funding", esc(`${fmt.pct(s.fundingRate * 100, { digits: 4 })} · ${t("perp.nextIn", { time: countdown(s.nextFundingTime) })}`)],
       ["perp.maxLev", lev(s.maxLeverage)]]
    : isFuture(s)
    ? [["stat.notional", fmt.money(s.notional)], ["stat.marginPerContract", fmt.money(s.marginPerContract)],
       ["stat.leverage", lev(s.leverage)], ["stat.expiresIn", esc(t("stat.days", { count: s.daysToExpiry }))]]
    : [["stat.open", quote(s, s.open)], ["stat.dayHigh", quote(s, s.dayHigh)], ["stat.dayLow", quote(s, s.dayLow)],
       ["stat.volume", fmt.compact(s.volume)]];

  const list = candles.key === candleKey(s.symbol) ? candles.list : [];
  const span = list.length > 1 ? list[list.length - 1].t - list[0].t : 0;
  const withDate = span >= 20 * 60 * 60 * 1000;
  setHTML(card, `
    <div class="bt-chart__head">
      <div class="bt-chart__sym">
        <h2 id="chart-h" class="bt-chart__title"><span class="mono">${esc(s.symbol)}</span> <span class="bt-chart__name">${esc(s.name)}</span></h2>
        <span class="mn-badge">${th("class." + s.assetClass)} · ${esc(sectorLabel(s))}</span>
      </div>
      <div class="bt-chart__quote">
        <div class="bt-chart__price num">${quote(s, s.price, { withSymbol: true })}</div>
        <div class="bt-chart__chg num${plClass(s.change)}">${th("chart.today", {
          change: quote(s, s.change, { signed: true }), pct: fmt.pct(s.changePct) })}</div>
      </div>
    </div>
    <div class="mn-tabs bt-intervals" role="group" aria-label="${th("chart.interval")}">
      ${INTERVALS.map((iv) => `<button type="button" class="mn-tab" data-interval="${iv}" aria-pressed="${iv === interval}">${th("chart.tf." + iv)}</button>`).join("")}
    </div>
    <figure class="bt-figure" dir="ltr">
      ${list.length > 1 ? candleSVG(s, list) : `<div class="bt-chart__empty">${th("chart.loading")}</div>`}
      ${list.length > 1 ? `<figcaption><span>${esc(fmt.dateTime(list[0].t, withDate))}</span><span>${th("chart.candlesCaption", {
        count: list.length, interval: t("chart.tf." + interval) })}</span><span>${esc(fmt.dateTime(list[list.length - 1].t, withDate))}</span></figcaption>` : ""}
    </figure>
    <dl class="bt-stats">
      ${stats.map(([k, v]) => `<div><dt>${th(k)}</dt><dd>${v}</dd></div>`).join("")}
    </dl>`);
}

// --- order book + recent trades ---------------------------------------
// Asks above the spread, best ask nearest it; bids below, best bid nearest.
// Sides are named in words, not colour (Modernist: hue never carries
// meaning). Each row's grey bar is its cumulative size against the deepest
// level shown.
// What a price column is in: index points, the pair's quote currency, or
// the display currency.
const pxUnit = (s) => (isPoints(s) ? t("depth.points") : isFx(s) ? s.quote : i18n.currency);

const depthURLs = (symbol) => [
  `/api/orderbook/${encodeURIComponent(symbol)}?depth=${BOOK_LEVELS}`,
  `/api/trades/${encodeURIComponent(symbol)}?limit=20`,
];

async function loadDepth() {
  const symbol = selected;
  if (!symbol) return;
  try {
    const [book, tape] = await Promise.all(depthURLs(symbol).map((u) => fetch(u).then((r) => r.json())));
    if (symbol === selected) { depth = { key: symbol, book, trades: tape.trades }; renderDepth(); }
  } catch (err) {
    console.error("depth failed:", err);
  }
}

function renderDepth() {
  const s = stocks[selected];
  const bookEl = $("book-body"), tapeEl = $("tape-body");
  if (!s || depth.key !== s.symbol || !depth.book) {
    const loading = `<p class="bt-empty-card">${th("chart.loading")}</p>`;
    setHTML(bookEl, loading);
    setHTML(tapeEl, loading);
    return;
  }
  const { book, trades } = depth;
  const maxTotal = Math.max(book.asks.at(-1).total, book.bids.at(-1).total) || 1;
  // On spot books a price is a button: it pre-fills a limit order there.
  const px = (l) => !isSpot(s) ? quote(s, l.price)
    : `<button type="button" class="bt-book__px" data-price="${l.price}">${quote(s, l.price)}</button>`;
  const level = (l, kind) => `<tr class="bt-book__${kind}" style="--depth:${((l.total / maxTotal) * 100).toFixed(1)}%">
      <td class="mn-table__num">${px(l)}</td>
      <td class="mn-table__num">${qtyCol(s, l.size)}</td>
      <td class="mn-table__num">${qtyCol(s, l.total)}</td>
    </tr>`;
  const label = (key) => `<tr class="bt-book__label"><th scope="rowgroup" colspan="3">${th(key)}</th></tr>`;
  const spreadPct = fmt.pct((book.spread / s.price) * 100, { digits: 3, signed: false });
  setHTML(bookEl, `<table class="mn-table bt-book">
    <thead><tr>
      <th scope="col" class="mn-table__num">${th("markets.colPrice", { currency: pxUnit(s) })}</th>
      <th scope="col" class="mn-table__num">${th("depth.colSize", { symbol: isFx(s) ? s.base : s.symbol })}</th>
      <th scope="col" class="mn-table__num">${th("depth.colTotal", { symbol: isFx(s) ? s.base : s.symbol })}</th>
    </tr></thead>
    <tbody>${label("depth.asks")}${book.asks.slice().reverse().map((l) => level(l, "ask")).join("")}</tbody>
    <tbody><tr class="bt-book__spread"><td colspan="3">
      <span class="bt-book__last num">${quote(s, s.price, { withSymbol: true })}</span>
      <span class="bt-book__gap">${th("depth.spread", { amount: quote(s, book.spread), pct: spreadPct })}</span>
    </td></tr></tbody>
    <tbody>${label("depth.bids")}${book.bids.map((l) => level(l, "bid")).join("")}</tbody>
  </table>
  <p class="bt-card-note">${th("depth.note")}</p>`);

  setHTML(tapeEl, !trades.length ? `<p class="bt-empty-card">${th("depth.noTrades")}</p>` : `<table class="mn-table bt-tape">
    <thead><tr>
      <th scope="col">${th("orders.colTime")}</th>
      <th scope="col">${th("positions.colSide")}</th>
      <th scope="col" class="mn-table__num">${th("markets.colPrice", { currency: pxUnit(s) })}</th>
      <th scope="col" class="mn-table__num">${th("depth.colSize", { symbol: isFx(s) ? s.base : s.symbol })}</th>
    </tr></thead>
    <tbody>${trades.map((tr) => `<tr${tr.own ? ' class="bt-tape__own"' : ""}>
      <td class="bt-time">${fmt.time(tr.time)}</td>
      <td>${esc(sideLabel(tr.side))}${tr.own ? ` <span class="mn-badge bt-tag">${th("depth.you")}</span>` : ""}</td>
      <td class="mn-table__num">${quote(s, tr.price)}</td>
      <td class="mn-table__num">${qtyCol(s, tr.size)}</td>
    </tr>`).join("")}</tbody>
  </table>`);
}

// --- ticket ----------------------------------------------------------
function ticketSides(s) {
  return isSpot(s) ? ["buy", "sell"] : ["long", "short"];
}

// The open perp/forex position in `s`, if any.
const positionOf = (s) =>
  (isPerp(s) ? portfolio?.perpPositions : isFx(s) ? portfolio?.fxPositions : null)?.find((p) => p.symbol === s.symbol);
// An open position's leverage, else the one picked, else the default.
const chosenLev = (s) => positionOf(s)?.leverage || levPick[s.kind] || s.defaultLeverage;

function maxQty(s) {
  if (!portfolio) return 0;
  // Perp margin per coin is price ÷ leverage, plus the taker fee on the
  // notional; forex margin per unit is its USD value ÷ leverage, no fee.
  if (isPerp(s)) return floorToStep(s, portfolio.cash / (s.price * (1 / chosenLev(s) + FEES.futures.taker)));
  if (isFx(s)) return Math.floor(portfolio.cash / (s.baseUSD / chosenLev(s)) / s.step) * s.step;
  if (isFuture(s)) return Math.floor(portfolio.cash / s.marginPerContract);
  // Units already promised to resting sell orders aren't sellable again.
  if (side === "sell") return portfolio.holdings?.find((h) => h.symbol === s.symbol)?.available || 0;
  return floorToStep(s, portfolio.cash / ((s.ask || s.price) * (1 + FEES.spot.taker)));
}

// Includes the open perp position's leverage: opening or closing a position
// locks or unlocks the leverage picker, so the ticket must be rebuilt.
const ticketId = () => {
  const s = stocks[selected];
  return [selected, side, orderType, s ? levPick[s.kind] : "", (s && positionOf(s)?.leverage) ?? "", i18n.locale, i18n.currency].join("|");
};
const effType = (s) => (isSpot(s) ? orderType : "market");
const usdPrice = (s, v) => fmt.usd(v, { decimals: s.priceDecimals || 2 });

// A sensible starting price: limits rest at the near side of the book
// (buy at the bid, sell at the ask); stops sit 2% away from the market.
function defaultTrigger(s) {
  const f = 10 ** (s.priceDecimals || 2);
  const round = (v) => Math.round(v * f) / f;
  if (orderType === "limit") return side === "buy" ? s.bid : s.ask;
  return round(side === "buy" ? s.ask * 1.02 : s.bid * 0.98);
}

function buildTicket() {
  const s = stocks[selected];
  const card = $("trade-card");
  if (!s) { card.innerHTML = `<h2 id="ticket-h" class="bt-card-title">${th("ticket.title")}</h2>`; ticketKey = ""; return; }

  const [a, b] = ticketSides(s);
  const fut = isFuture(s);
  const perp = isPerp(s);
  const fx = isFx(s);
  const deriv = fut || perp || fx;
  const frac = isFractional(s);
  const pctSizing = frac || perp;
  // Forex presets are the micro, mini and standard lot.
  const quick = fx ? [1000, 10000, 100000] : fut ? [1, 2, 5] : [1, 10, 50];
  const posLev = isLevered(s) ? positionOf(s)?.leverage : null;
  const sizeHelp = fx ? t("fx.unitsHelp", { base: s.base })
    : perp ? t("ticket.lotSize", { step: qtyText(s, s.step), symbol: s.underlying })
    : frac ? t("ticket.lotSize", { step: qtyText(s, s.step), symbol: s.symbol })
    : !fut ? t("ticket.wholeUnits")
    : isPoints(s) ? t("ticket.contractSizeIndex", { size: s.multiplier })
    : t("ticket.contractSize", { size: s.multiplier, unit: unitLabel(s.unit) });
  const settles = i18n.currency === BASE_CURRENCY ? "" :
    ` ${th("ticket.settlesUsd", { currency: i18n.currency })}`;
  const type = effType(s);
  const key = [s.symbol, side, type].join("|");
  if (type !== "market" && triggerFor !== key) { triggerPx = defaultTrigger(s); triggerFor = key; }
  const tick = 10 ** -(s.priceDecimals || 2);

  card.innerHTML = `
    <div class="bt-ticket__body">
    <div>
      <h2 id="ticket-h" class="bt-card-title">${th(deriv ? "ticket.titleFuture" : "ticket.title")}</h2>
      <p class="bt-ticket__sub">${fx ? th("fx.sub", { max: lev(s.maxLeverage), level: fmt.pct(s.stopOutLevel * 100, { digits: 0, signed: false }) })
        : perp ? th("perp.sub", { max: lev(s.maxLeverage) })
        : fut ? th("ticket.subFuture", { rate: fmt.pct(s.marginRate * 100, { digits: 0, signed: false }) })
        : th("ticket.subSpot")}</p>
    </div>
    <div class="mn-tabs bt-side" role="group" aria-label="${th(deriv ? "ticket.direction" : "ticket.side")}">
      <button type="button" class="mn-tab" data-side="${a}" aria-pressed="${side === a}">${esc(sideLabel(a))}</button>
      <button type="button" class="mn-tab" data-side="${b}" aria-pressed="${side === b}">${esc(sideLabel(b))}</button>
    </div>
    ${!isLevered(s) ? "" : `<div class="mn-field">
      <label class="mn-label" for="lev">${th("perp.leverage")}</label>
      <select id="lev" class="mn-input"${posLev ? " disabled" : ""}>
        ${LEVERAGES.filter((n) => n <= s.maxLeverage).map((n) => `<option value="${n}"${n === chosenLev(s) ? " selected" : ""}>${lev(n)}</option>`).join("")}
      </select>
      ${posLev ? `<span class="mn-help">${th("perp.levLocked", { lev: lev(posLev) })}</span>` : ""}
    </div>`}
    ${deriv ? "" : `<div class="mn-tabs bt-intervals bt-otype" role="group" aria-label="${th("ticket.orderType")}">
      ${ORDER_TYPES.map((ty) => `<button type="button" class="mn-tab" data-otype="${ty}" aria-pressed="${ty === type}">${th(TYPE_LABEL[ty])}</button>`).join("")}
    </div>`}
    ${type === "market" ? "" : `<div class="mn-field">
      <label class="mn-label" for="trigger">${th(type === "limit" ? "ticket.limitPrice" : "ticket.stopPrice", { currency: BASE_CURRENCY })}</label>
      <input id="trigger" class="mn-input" type="number" min="${tick}" step="${tick}" value="${triggerPx}" inputmode="decimal" />
      <span class="mn-help">${th(type === "limit" ? "ticket.limitHelp" : side === "buy" ? "ticket.stopHelpBuy" : "ticket.stopHelpSell")}</span>
    </div>`}
    <div class="mn-field">
      <label class="mn-label" for="qty">${th(fx ? "fx.units" : fut ? "ticket.contracts" : "ticket.quantity", { base: s.base })}</label>
      <input id="qty" class="mn-input" type="number" min="${s.step}" step="${s.step}" value="${qty}" inputmode="${frac ? "decimal" : "numeric"}" />
      <span class="mn-help">${esc(sizeHelp)}</span>
    </div>
    <div class="bt-quick">
      ${pctSizing
        // Coins: size the order as a share of buying power (or of the holding
        // when selling), like the 25/50/75/Max row on crypto exchanges.
        ? [25, 50, 75].map((p) => `<button type="button" class="mn-btn mn-btn--secondary mn-btn--sm" data-pct="${p}" aria-label="${
            th(side === "sell" ? "ticket.pctSell" : "ticket.pctBuy", { pct: fmt.pct(p, { digits: 0, signed: false }), symbol: s.symbol })
          }">${fmt.pct(p, { digits: 0, signed: false })}</button>`).join("")
        : quick.map((n) => `<button type="button" class="mn-btn mn-btn--secondary mn-btn--sm" data-qty="${n}">${
            fx ? th("fx.lot", { count: n / s.lotSize }) : fmt.int(n)}</button>`).join("")}
      <button type="button" class="mn-btn mn-btn--secondary mn-btn--sm" data-qty="max">${th("ticket.max")}</button>
    </div>
    <dl class="bt-estimate" id="ticket-est"></dl>
    <div class="bt-held" id="ticket-held" hidden></div>
    </div>
    <div class="bt-ticket__foot">
      <button type="button" id="place-order" class="mn-btn mn-btn--primary mn-btn--lg bt-place"></button>
      <p class="bt-fineprint">${th("ticket.fineprint")}${settles}</p>
    </div>`;

  card.querySelectorAll("[data-side]").forEach((btn) =>
    btn.addEventListener("click", () => { side = btn.dataset.side; renderTicket(); }));
  $("lev")?.addEventListener("change", (e) => { levPick[s.kind] = Number(e.target.value); renderTicket(); });
  card.querySelectorAll("[data-otype]").forEach((btn) =>
    btn.addEventListener("click", () => { orderType = btn.dataset.otype; renderTicket(); }));
  $("trigger")?.addEventListener("input", (e) => {
    triggerPx = Math.max(0, parseFloat(e.target.value) || 0);
    updateTicket();
  });
  card.querySelectorAll("[data-qty], [data-pct]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const cur = stocks[selected];
      qty = btn.dataset.pct ? floorToStep(cur, (maxQty(cur) * Number(btn.dataset.pct)) / 100)
        : btn.dataset.qty === "max" ? maxQty(cur) : Number(btn.dataset.qty);
      $("qty").value = qty;
      updateTicket();
    }));
  $("qty").addEventListener("input", (e) => {
    const n = frac ? parseFloat(e.target.value) : parseInt(e.target.value, 10);
    qty = Math.max(0, n || 0);
    updateTicket();
  });
  $("place-order").addEventListener("click", submitOrder);
  ticketKey = ticketId();
}

function updateTicket() {
  const s = stocks[selected];
  if (!s) return;
  const row = (key, v, cls = "", params) => `<div class="${cls}"><dt>${th(key, params)}</dt><dd>${v}</dd></div>`;
  const est = $("ticket-est");
  const heldEl = $("ticket-held");
  const btn = $("place-order");
  const cash = portfolio ? portfolio.cash : 0;

  if (isFx(s)) {
    const levN = chosenLev(s);
    const px = side === "long" ? s.ask : s.bid;
    const notional = qty * s.baseUSD;
    const margin = notional / levN;
    // Stop-out where half the margin is gone, holding the quote→USD rate at
    // today's value (exact when the quote currency is USD).
    const dir = side === "long" ? 1 : -1;
    const stop = qty > 0 ? px - (dir * margin * (1 - s.stopOutLevel)) / (qty * s.quoteUSD) : px;
    const swapNight = (notional * (side === "long" ? s.swapLong : s.swapShort)) / 365;
    est.innerHTML =
      row(side === "long" ? "ticket.bestAsk" : "ticket.bestBid", quote(s, px)) +
      row("fx.lots", fmt.qty(qty / s.lotSize, 5)) +
      row("ticket.notional", fmt.money(notional)) +
      `<div><dt>${th("holding.margin")}</dt><dd class="bt-strong">${fmt.money(margin)}</dd></div>` +
      row("fx.pipValue", fmt.money(qty * s.pipSize * s.quoteUSD)) +
      row("fx.stopOut", quote(s, stop)) +
      row("fx.swapNight", fmt.money(swapNight, { signed: true })) +
      row("fx.commission", th("fx.noCommission"), "bt-rule");

    const pos = positionOf(s);
    if (pos) {
      heldEl.innerHTML = `${ICON_INFO}<span>${th("ticket.heldFuture", {
        direction: sideLabel(pos.direction), count: fmt.int(pos.quantity), symbol: s.symbol })} ${th(pos.direction === side ? "ticket.heldAdds" : "ticket.heldReduces")}</span>`;
      heldEl.hidden = false;
    } else heldEl.hidden = true;
    btn.textContent = t(side === "long" ? "perp.btnLong" : "perp.btnShort", { count: fmt.int(qty), symbol: s.symbol, lev: lev(levN) });
  } else if (isPerp(s)) {
    const levN = chosenLev(s);
    const notional = qty * s.price;
    const margin = notional / levN;
    const mmr = s.maintenanceMarginRate;
    // Isolated margin: liquidated when margin + P&L falls to maintenance.
    const liq = side === "long" ? (s.price * (1 - 1 / levN)) / (1 - mmr) : (s.price * (1 + 1 / levN)) / (1 + mmr);
    est.innerHTML =
      row("perp.mark", quote(s, s.price, { withSymbol: true })) +
      row("ticket.notional", fmt.money(notional)) +
      `<div><dt>${th("perp.initialMargin")}</dt><dd class="bt-strong">${fmt.money(margin)}</dd></div>` +
      row("ticket.fee", fmt.money(notional * FEES.futures.taker), "", {
        liquidity: t("fee.taker"), rate: feeRateText(FEES.futures.taker) }) +
      row("perp.liqPrice", quote(s, liq, { withSymbol: true })) +
      row("perp.fundingRate", fmt.pct(s.fundingRate * 100, { digits: 4 }), "bt-rule");

    const pos = portfolio?.perpPositions?.find((p) => p.symbol === s.symbol);
    if (pos) {
      const same = pos.direction === side;
      heldEl.innerHTML = `${ICON_INFO}<span>${th("ticket.heldFuture", {
        direction: sideLabel(pos.direction), count: qtyText(s, pos.quantity), symbol: s.symbol })} ${th(same ? "ticket.heldAdds" : "ticket.heldReduces")}</span>`;
      heldEl.hidden = false;
    } else heldEl.hidden = true;
    btn.textContent = t(side === "long" ? "perp.btnLong" : "perp.btnShort", { count: qty, symbol: s.symbol, lev: lev(levN) });
  } else if (isFuture(s)) {
    const notional = qty * s.notional;
    const margin = qty * s.marginPerContract;
    // Isolated margin: liquidated when margin + P&L falls to maintenance.
    const mmr = s.maintenanceMarginRate;
    const liq = side === "long" ? (s.price * (1 - s.marginRate)) / (1 - mmr) : (s.price * (1 + s.marginRate)) / (1 + mmr);
    const perMove = isPoints(s)
      ? row("ticket.perPoint", fmt.money(qty * s.multiplier), "bt-rule")
      : row("ticket.perMove", fmt.money(qty * s.multiplier), "bt-rule", { move: fmt.usd(1) });
    est.innerHTML =
      row("ticket.notional", fmt.money(notional)) +
      `<div><dt>${th("ticket.marginLocked")}</dt><dd class="bt-strong">${fmt.money(margin)}</dd></div>` +
      row("ticket.fee", fmt.money(notional * FEES.futures.taker), "", {
        liquidity: t("fee.taker"), rate: feeRateText(FEES.futures.taker) }) +
      row("ticket.leverage", lev(s.leverage)) +
      row("perp.liqPrice", quote(s, liq, { withSymbol: true })) +
      perMove;

    const pos = portfolio?.positions?.find((p) => p.symbol === s.symbol);
    if (pos) {
      const same = pos.direction === side;
      heldEl.innerHTML = `${ICON_INFO}<span>${th("ticket.heldFuture", {
        direction: sideLabel(pos.direction), count: pos.contracts, symbol: s.symbol })} ${th(same ? "ticket.heldAdds" : "ticket.heldReduces")}</span>`;
      heldEl.hidden = false;
    } else heldEl.hidden = true;

    btn.textContent = t(side === "long" ? "ticket.btnLong" : "ticket.btnShort", { count: qty, symbol: s.symbol });
  } else {
    const type = effType(s);
    // Market orders cross the spread: a buy pays the ask, a sell gets the bid.
    // Limit and stop orders are estimated at their own price.
    const fill = type === "market" ? (side === "buy" ? s.ask : s.bid) : triggerPx;
    // A limit that would rest fills as maker; anything crossing the book
    // (market, marketable limit, triggered stop) pays the taker rate.
    const rests = type === "limit" && (side === "buy" ? fill < s.ask : fill > s.bid);
    const liquidity = rests ? "maker" : "taker";
    const notional = qty * fill;
    const feeAmt = notional * FEES.spot[liquidity];
    const total = side === "buy" ? notional + feeAmt : notional - feeAmt;
    const holding = portfolio?.holdings?.find((h) => h.symbol === s.symbol);
    const after = cash - total;
    const feeRow = row("ticket.fee", fmt.money(feeAmt), "", { liquidity: t(LIQ_LABEL[liquidity]), rate: feeRateText(FEES.spot[liquidity]) });
    const priceRow = type === "market"
      ? row(side === "buy" ? "ticket.bestAsk" : "ticket.bestBid", quote(s, fill, { withSymbol: true }))
      : row(type === "limit" ? "ticket.limitPrice" : "ticket.stopPrice", usdPrice(s, fill), "", { currency: BASE_CURRENCY });
    const holdRow = type === "market" ? "" : row("ticket.onHold",
      side === "buy" ? fmt.money(total) : th("ticket.holdQty", { count: qtyText(s, qty), symbol: s.symbol }));
    est.innerHTML = priceRow + holdRow + feeRow + (side === "buy"
      ? `<div><dt>${th("ticket.estCost")}</dt><dd class="bt-strong">${fmt.money(total)}</dd></div>` +
        row("ticket.cashAfter", `<span class="${after < 0 ? "down" : ""}">${fmt.money(after)}</span>`, "bt-rule")
      : `<div><dt>${th("ticket.estProceeds")}</dt><dd class="bt-strong">${fmt.money(total)}</dd></div>` +
        row("ticket.youHold", th("ticket.holdQty", { count: holding ? holding.shares : 0, symbol: s.symbol }), "bt-rule"));

    if (holding && side === "buy") {
      heldEl.innerHTML = `${ICON_INFO}<span>${th("ticket.heldSpot", {
        count: holding.shares, symbol: s.symbol, price: quote(s, holding.avgCost, { withSymbol: true }) })}</span>`;
      heldEl.hidden = false;
    } else heldEl.hidden = true;

    const btnKey = type === "market" ? (side === "buy" ? "ticket.btnBuy" : "ticket.btnSell")
      : type === "limit" ? (side === "buy" ? "ticket.btnLimitBuy" : "ticket.btnLimitSell")
      : (side === "buy" ? "ticket.btnStopBuy" : "ticket.btnStopSell");
    btn.textContent = t(btnKey, { count: qty, symbol: s.symbol, price: usdPrice(s, fill) });
  }
  btn.disabled = qty <= 0 || (effType(s) !== "market" && !(triggerPx > 0));
}

// --- your position in the selected instrument ------------------------------
function renderHolding() {
  const s = stocks[selected];
  const card = $("holding-card");
  if (!s) { setHTML(card, ""); card.hidden = true; return; }
  card.hidden = false;
  const fut = isFuture(s);
  const perp = isPerp(s);
  const held = isLevered(s) ? positionOf(s)
    : fut ? portfolio?.positions?.find((p) => p.symbol === s.symbol)
    : portfolio?.holdings?.find((h) => h.symbol === s.symbol);
  const item = (key, v, cls = "") => `<div><dt>${th(key)}</dt><dd class="num${cls}">${v}</dd></div>`;
  const pl = (n, pct) => `${fmt.money(n, { signed: true })} (${fmt.pct(pct)})`;

  let body;
  if (held && isFx(s)) {
    body = `<dl class="bt-holding__grid">
      ${item("positions.colSide", esc(`${sideLabel(held.direction)} ${fmt.int(held.quantity)} · ${lev(held.leverage)}`), " bt-holding__big")}
      ${item("holding.margin", fmt.money(held.margin), " bt-holding__big")}
      ${item("positions.colEntry", quote(s, held.entry))}
      ${item("fx.colStopOut", quote(s, held.liquidationPrice))}
      ${item("perp.colPL", `${fmt.money(held.unrealizedPL, { signed: true })} (${esc(t("fx.pips", { count: held.pips }))})`, plClass(held.unrealizedPL))}
      ${item("fx.colSwap", fmt.money(held.swap, { signed: true }))}
    </dl>`;
  } else if (held && perp) {
    body = `<dl class="bt-holding__grid">
      ${item("positions.colSide", esc(`${sideLabel(held.direction)} ${qtyText(s, held.quantity)} · ${lev(held.leverage)}`), " bt-holding__big")}
      ${item("holding.margin", fmt.money(held.margin), " bt-holding__big")}
      ${item("positions.colEntry", quote(s, held.entry))}
      ${item("perp.colLiq", quote(s, held.liquidationPrice))}
      ${item("perp.colPL", pl(held.unrealizedPL, held.roePct), plClass(held.unrealizedPL))}
      ${item("perp.colFunding", fmt.money(held.funding, { signed: true }))}
    </dl>`;
  } else if (!held) {
    body = `<p class="bt-holding__none">${th("holding.none", { symbol: s.symbol })}</p>`;
  } else if (fut) {
    body = `<dl class="bt-holding__grid">
      ${item("positions.colSide", esc(t("stat.holdFuture", { direction: sideLabel(held.direction), count: held.contracts })), " bt-holding__big")}
      ${item("holding.margin", fmt.money(held.margin), " bt-holding__big")}
      ${item("positions.colEntry", quote(s, held.entry))}
      ${item("perp.colLiq", quote(s, held.liquidationPrice))}
      ${item("positions.colOpenPL", pl(held.unrealizedPL, held.unrealizedPLPct), plClass(held.unrealizedPL))}
    </dl>`;
  } else {
    body = `<dl class="bt-holding__grid">
      ${item("ticket.quantity", qtyText(s, held.shares), " bt-holding__big")}
      ${item("holding.value", fmt.money(held.marketValue), " bt-holding__big")}
      ${item("holding.avgCost", quote(s, held.avgCost, { withSymbol: true }))}
      ${item("holding.unrealized", pl(held.unrealizedPL, held.unrealizedPLPct), plClass(held.unrealizedPL))}
    </dl>`;
  }
  setHTML(card, `
    <h2 id="holding-h" class="bt-card-title">${th("holding.title", { symbol: s.symbol })}</h2>
    ${body}
    <a class="bt-holding__link" href="${isFx(s) ? "#forex" : perp ? "#perps" : fut ? "#futures" : "#portfolio"}">${th("holding.seeAll")}</a>`);
}

function renderTicket() {
  const s = stocks[selected];
  if (s && !ticketSides(s).includes(side)) side = ticketSides(s)[0];
  if (!s || ticketKey !== ticketId()) buildTicket();
  updateTicket();
  renderHolding();
}

function selectStock(symbol) {
  if (!stocks[symbol]) return;
  const changed = selected !== symbol;
  // A fresh ticket starts at one unit, or one lot where the lot is bigger
  // (forex trades in 1,000-unit micro lots).
  if (changed) { side = ticketSides(stocks[symbol])[0]; qty = Math.max(1, stocks[symbol].step); }
  selected = symbol;
  renderMarketList();
  renderChart();
  renderTicket();
  if (changed) { alertPx = ""; renderAlerts(); renderDepth(); loadCandles(); loadDepth(); }
}

// --- trading ---------------------------------------------------------
async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, data: await res.json() };
}

async function submitOrder() {
  const s = stocks[selected];
  if (!s || qty <= 0) { toast(t("toast.enterQty"), true); return; }
  const btn = $("place-order");
  if (btn) btn.disabled = true;

  const type = effType(s);
  try {
    const { res, data } = isFx(s)
      ? await postJSON("/api/forex/orders", { symbol: selected, direction: side, quantity: qty, leverage: chosenLev(s) })
      : isPerp(s)
      ? await postJSON("/api/perps/orders", { symbol: selected, direction: side, quantity: qty, leverage: chosenLev(s) })
      : isFuture(s)
      ? await postJSON("/api/futures/orders", { symbol: selected, direction: side, contracts: qty })
      : await postJSON("/api/orders", {
          symbol: selected, side, quantity: qty, type,
          ...(type === "limit" && { price: triggerPx }),
          ...(type === "stop" && { stopPrice: triggerPx }),
        });
    if (!res.ok) { toast(errorText(data, "toast.rejected"), true); return; }
    portfolio = data.portfolio;
    const o = data.order;
    if (o.status === "open") {
      toast(t(o.type === "limit" ? "toast.placedLimit" : "toast.placedStop", {
        side: sideLabel(o.side), count: o.quantity, symbol: o.symbol, price: usdPrice(s, o.limitPrice ?? o.stopPrice) }));
    } else {
      const price = quote(s, o.price, { withSymbol: true });
      toast(!isSpot(s)
        ? t(side === "long" ? "toast.filledLong" : "toast.filledShort", { count: o.contracts ?? o.quantity, symbol: o.symbol, price })
        : t(o.side === "buy" ? "toast.filledBuy" : "toast.filledSell", { count: o.quantity, symbol: o.symbol, price }));
    }
    await refresh();
  } catch {
    toast(t("toast.network"), true);
  } finally {
    if (btn) btn.disabled = qty <= 0;
  }
}

async function cancelOrder(id) {
  try {
    const { res, data } = await postJSON("/api/orders/cancel", { id });
    if (!res.ok) { toast(errorText(data, "toast.cancelFailed"), true); return; }
    portfolio = data.portfolio;
    toast(t("toast.cancelled"));
    await refresh();
  } catch {
    toast(t("toast.cancelFailed"), true);
  }
}

// --- open orders ------------------------------------------------------
function renderOpenOrders() {
  const body = $("open-body");
  $("open-meta").textContent = openOrders.length ? t("open.meta", { count: openOrders.length }) : "";
  if (!openOrders.length) { setHTML(body, `<p class="bt-empty-card">${th("open.empty")}</p>`); return; }
  setHTML(body, tableHTML(
    [["open.colPlaced"], ["orders.colOrder"], ["open.colType"], ["orders.colQty", 1], ["open.colPrice", 1], ["open.colHeld", 1], [null]],
    openOrders.map((o) => {
      const inst = stocks[o.symbol] || { kind: "spot" };
      const held = o.side === "buy" ? fmt.money(o.reserved) : `${qtyText(inst, o.reserved)} ${esc(o.symbol)}`;
      return `<tr data-key="${o.id}">
        <td class="bt-time">${fmt.time(o.createdAt)}</td>
        <td><strong>${esc(sideLabel(o.side))}</strong> <span class="mono">${esc(o.symbol)}</span></td>
        <td>${th(TYPE_LABEL[o.type])}</td>
        <td class="mn-table__num">${qtyText(inst, o.quantity)}</td>
        <td class="mn-table__num">${quote(inst, o.limitPrice ?? o.stopPrice)}</td>
        <td class="mn-table__num">${held}</td>
        <td class="bt-actions"><button type="button" class="mn-btn mn-btn--secondary mn-btn--sm" data-cancel="${o.id}">${th("open.cancel")}</button></td>
      </tr>`;
    })));
}

// Toast resting orders that filled (or were rejected) since the last poll,
// and any position the engine liquidated.
function noticeFills(open, history) {
  if (lastOrderId !== null) {
    for (const o of history) {
      if (o.id <= lastOrderId) continue;
      if (o.action === "liquidation") {
        toast(t("toast.liquidated", { symbol: o.symbol, count: o.contracts ?? o.quantity, amount: fmt.money(-o.realizedPL) }), true);
      } else if (o.action === "stopout") {
        toast(t("toast.stoppedOut", { symbol: o.symbol, count: fmt.int(o.quantity), amount: fmt.money(o.realizedPL, { signed: true }) }), true);
      }
    }
  }
  lastOrderId = history.length ? Math.max(lastOrderId ?? 0, history[0].id) : lastOrderId ?? 0;
  const openIds = new Set(open.map((o) => o.id));
  if (prevOpenIds) {
    for (const o of history) {
      if (!prevOpenIds.has(o.id) || openIds.has(o.id)) continue;
      const inst = stocks[o.symbol] || { kind: "spot" };
      if (o.status === "filled") {
        toast(t("toast.orderFilled", { side: sideLabel(o.side), count: o.quantity, symbol: o.symbol, price: quote(inst, o.price, { withSymbol: true }) }));
      } else if (o.status === "rejected") {
        toast(t("toast.orderRejected", { count: o.quantity, symbol: o.symbol }), true);
      }
    }
  }
  prevOpenIds = openIds;
}

async function closePosition(symbol, kind) {
  try {
    if (kind === "future" || kind === "perp" || kind === "fx") {
      const url = { future: "/api/futures/close", perp: "/api/perps/close", fx: "/api/forex/close" }[kind];
      const { res, data } = await postJSON(url, { symbol });
      if (!res.ok) { toast(errorText(data, "toast.closeFailed"), true); return; }
      portfolio = data.portfolio;
      toast(t("toast.closed", { count: data.order.contracts ?? data.order.quantity, symbol, pl: fmt.money(data.order.realizedPL, { signed: true }) }));
    } else {
      const h = portfolio?.holdings?.find((x) => x.symbol === symbol);
      if (!h || !(h.available > 0)) return;
      // Units promised to resting sell orders stay put; close the rest.
      const { res, data } = await postJSON("/api/orders", { symbol, side: "sell", quantity: h.available });
      if (!res.ok) { toast(errorText(data, "toast.sellFailed"), true); return; }
      portfolio = data.portfolio;
      toast(t("toast.filledSell", { count: h.available, symbol, price: quote(stocks[symbol], data.order.price, { withSymbol: true }) }));
    }
    await refresh();
  } catch {
    toast(t("toast.networkClose"), true);
  }
}

// --- spot holdings + futures positions tables ------------------------------
function tableHTML(head, rows) {
  return `<div class="bt-table-scroll"><table class="mn-table">
    <thead><tr>${head.map(([key, num]) => key
      ? `<th scope="col"${num ? ' class="mn-table__num"' : ""}>${th(key)}</th>`
      : `<th scope="col"><span class="sr-only">${th("positions.colActions")}</span></th>`).join("")}</tr></thead>
    <tbody>${rows.join("")}</tbody>
  </table></div>`;
}

const instrumentCell = (symbol, name) =>
  `<td><button class="bt-row-btn" data-symbol="${esc(symbol)}"><span class="mono">${esc(symbol)}</span><span class="bt-row-name">${esc(name)}</span></button></td>`;
const closeCell = (symbol, kind, disabled = false) =>
  `<td class="bt-actions"><button type="button" class="mn-btn mn-btn--${kind === "future" ? "secondary" : "ghost"} mn-btn--sm" data-close="${esc(symbol)}" data-kind="${kind}"${disabled ? " disabled" : ""}>${th("side.close")}</button></td>`;

function renderPortfolio() {
  if (!portfolio) return;
  const holdings = portfolio.holdings || [];
  const positions = portfolio.positions || [];

  const spot = $("spot-body");
  $("spot-meta").textContent = holdings.length ? t("positions.meta", { count: holdings.length }) : "";
  setHTML(spot, !holdings.length ? `<p class="bt-empty-card">${th("positions.spotEmpty")}</p>`
    : tableHTML(
      [["positions.colInstrument"], ["positions.colQty", 1], ["holding.avgCost", 1], ["ticket.price", 1],
       ["holding.value", 1], ["holding.unrealized", 1], [null]],
      holdings.map((h) => {
        const inst = stocks[h.symbol] || { kind: "spot" };
        const onHold = h.reserved > 0
          ? `<span class="bt-row-name">${th("holding.inOrders", { count: qtyText(inst, h.reserved) })}</span>` : "";
        return `<tr data-key="${esc(h.symbol)}">${instrumentCell(h.symbol, h.name)}
          <td class="mn-table__num">${qtyText(inst, h.shares)}${onHold}</td>
          <td class="mn-table__num">${quote(inst, h.avgCost)}</td>
          <td class="mn-table__num">${quote(inst, h.price)}</td>
          <td class="mn-table__num bt-pl">${fmt.money(h.marketValue)}</td>
          <td class="mn-table__num bt-pl${plClass(h.unrealizedPL)}">${fmt.money(h.unrealizedPL, { signed: true })}</td>
          ${closeCell(h.symbol, "spot", !(h.available > 0))}</tr>`;
      })));

  const fut = $("futures-body");
  $("fut-meta").textContent = positions.length ? t("positions.meta", { count: positions.length }) : "";
  setHTML(fut, !positions.length ? `<p class="bt-empty-card">${th("positions.futuresEmpty")}</p>`
    : tableHTML(
      [["positions.colContract"], ["positions.colSide"], ["ticket.contracts", 1], ["positions.colEntry", 1],
       ["positions.colMark", 1], ["perp.colLiq", 1], ["stat.notional", 1], ["holding.margin", 1], ["positions.colOpenPL", 1], [null]],
      positions.map((p) => {
        const inst = stocks[p.symbol] || { kind: "future" };
        return `<tr data-key="${esc(p.symbol)}">${instrumentCell(p.symbol, p.leverage ? `${p.name} · ${lev(p.leverage)}` : p.name)}
          <td><span class="mn-badge">${esc(sideLabel(p.direction))}</span></td>
          <td class="mn-table__num">${fmt.int(p.contracts)}</td>
          <td class="mn-table__num">${quote(inst, p.entry)}</td>
          <td class="mn-table__num">${quote(inst, p.mark)}</td>
          <td class="mn-table__num">${quote(inst, p.liquidationPrice)}</td>
          <td class="mn-table__num">${fmt.money(p.notional)}</td>
          <td class="mn-table__num">${fmt.money(p.margin)}</td>
          <td class="mn-table__num bt-pl${plClass(p.unrealizedPL)}">${fmt.money(p.unrealizedPL, { signed: true })}</td>
          ${closeCell(p.symbol, "future")}</tr>`;
      })));

  const perpsEl = $("perps-body");
  const perps = portfolio.perpPositions || [];
  $("perps-meta").textContent = perps.length ? t("positions.meta", { count: perps.length }) : "";
  setHTML(perpsEl, !perps.length ? `<p class="bt-empty-card">${th("perp.empty")}</p>`
    : tableHTML(
      [["positions.colContract"], ["positions.colSide"], ["perp.colSize", 1], ["positions.colEntry", 1], ["positions.colMark", 1],
       ["perp.colLiq", 1], ["holding.margin", 1], ["perp.colFunding", 1], ["perp.colPL", 1], [null]],
      perps.map((p) => {
        const inst = stocks[p.symbol] || { kind: "perp" };
        return `<tr data-key="${esc(p.symbol)}">${instrumentCell(p.symbol, `${p.name} · ${lev(p.leverage)}`)}
          <td><span class="mn-badge">${esc(sideLabel(p.direction))}</span></td>
          <td class="mn-table__num">${qtyText(inst, p.quantity)}</td>
          <td class="mn-table__num">${quote(inst, p.entry)}</td>
          <td class="mn-table__num">${quote(inst, p.mark)}</td>
          <td class="mn-table__num">${quote(inst, p.liquidationPrice)}</td>
          <td class="mn-table__num">${fmt.money(p.margin)}</td>
          <td class="mn-table__num">${fmt.money(p.funding, { signed: true })}</td>
          <td class="mn-table__num bt-pl${plClass(p.unrealizedPL)}">${fmt.money(p.unrealizedPL, { signed: true })}<span class="bt-row-name">${fmt.pct(p.roePct)}</span></td>
          ${closeCell(p.symbol, "perp")}</tr>`;
      })));

  const fxEl = $("fx-body");
  const fxPos = portfolio.fxPositions || [];
  $("fx-meta").textContent = fxPos.length ? t("positions.meta", { count: fxPos.length }) : "";
  setHTML(fxEl, !fxPos.length ? `<p class="bt-empty-card">${th("fx.empty")}</p>`
    : tableHTML(
      [["fx.colPair"], ["positions.colSide"], ["fx.colUnits", 1], ["positions.colEntry", 1], ["positions.colMark", 1],
       ["fx.colPips", 1], ["fx.colStopOut", 1], ["holding.margin", 1], ["fx.colSwap", 1], ["perp.colPL", 1], [null]],
      fxPos.map((p) => {
        const inst = stocks[p.symbol] || { kind: "fx", priceDecimals: 5 };
        return `<tr data-key="${esc(p.symbol)}">${instrumentCell(p.symbol, `${p.name} · ${lev(p.leverage)}`)}
          <td><span class="mn-badge">${esc(sideLabel(p.direction))}</span></td>
          <td class="mn-table__num">${fmt.int(p.quantity)}<span class="bt-row-name">${th("fx.lot", { count: p.lots })}</span></td>
          <td class="mn-table__num">${quote(inst, p.entry)}</td>
          <td class="mn-table__num">${quote(inst, p.mark)}</td>
          <td class="mn-table__num">${fmt.qty(p.pips, 1)}</td>
          <td class="mn-table__num">${quote(inst, p.liquidationPrice)}</td>
          <td class="mn-table__num">${fmt.money(p.margin)}</td>
          <td class="mn-table__num">${fmt.money(p.swap, { signed: true })}</td>
          <td class="mn-table__num bt-pl${plClass(p.unrealizedPL)}">${fmt.money(p.unrealizedPL, { signed: true })}<span class="bt-row-name">${fmt.pct(p.roePct)}</span></td>
          ${closeCell(p.symbol, "fx")}</tr>`;
      })));
}

// --- order history ------------------------------------------------------
function orderRow(o) {
  let label, total;
  if (o.kind === "perp" || o.kind === "fx") {
    label = (o.action === "liquidation" ? t("perp.liquidated") : o.action === "stopout" ? t("fx.stoppedOut")
      : sideLabel(o.action === "close" ? "close" : o.direction))
      + " · " + lev(o.leverage);
    total = o.action === "open"
      ? th("positions.margin", { amount: fmt.money(o.margin) })
      : `<span class="${plClass(o.realizedPL).trim()}">${th("orders.realized", { amount: fmt.money(o.realizedPL, { signed: true }) })}</span>`;
  } else if (o.kind === "future") {
    label = o.action === "liquidation" ? t("perp.liquidated") : sideLabel(o.action === "close" ? "close" : o.direction);
    total = o.action !== "open"
      ? `<span class="${plClass(o.realizedPL).trim()}">${th("orders.realized", { amount: fmt.money(o.realizedPL, { signed: true }) })}</span>`
      : th("positions.margin", { amount: fmt.money(o.margin) });
  } else {
    label = sideLabel(o.side) + (o.type && o.type !== "market" ? " · " + t(TYPE_LABEL[o.type]) : "");
    total = o.status === "filled" ? fmt.money(o.total) : "—";
  }
  const q = o.kind === "future" ? o.contracts : o.quantity;
  // Liquidations and stop-outs get a plain badge, not "Filled".
  const status = o.action === "liquidation" ? `<span class="mn-badge">${th("perp.liquidated")}</span>`
    : o.action === "stopout" ? `<span class="mn-badge">${th("fx.stoppedOut")}</span>`
    : o.status === "cancelled" ? `<span class="mn-badge">${th("orders.cancelled")}</span>`
    : o.status === "rejected" ? `<span class="mn-badge">${th("orders.rejected")}</span>`
    : `<span class="mn-badge mn-badge--success">${ICON_CHECK}${th("orders.filled")}</span>`;
  return `<tr>
    <td class="bt-time">${fmt.time(o.timestamp)}</td>
    <td><strong>${esc(label)}</strong> <span class="mono">${esc(o.symbol)}</span></td>
    <td class="mn-table__num">${qtyText(stocks[o.symbol], q)}</td>
    <td class="mn-table__num">${o.price === undefined ? "—" : quote(stocks[o.symbol] || { kind: o.kind }, o.price)}</td>
    <td class="mn-table__num">${total}</td>
    <td class="mn-table__num">${o.fee === undefined ? "—" : fmt.money(o.fee)}${
      o.liquidity ? `<span class="bt-row-name">${th(LIQ_LABEL[o.liquidity])}</span>` : ""}</td>
    <td>${status}</td>
  </tr>`;
}

function renderOrders() {
  const body = $("orders-body");
  $("orders-meta").textContent = orders.length
    ? (orders.length > 25 ? t("orders.metaLatest", { shown: 25, count: orders.length }) : t("orders.meta", { count: orders.length }))
    : "";
  if (!orders.length) { setHTML(body, `<p class="bt-empty-card">${th("orders.empty")}</p>`); return; }
  setHTML(body, `<div class="bt-table-scroll"><table class="mn-table">
    <thead><tr>
      <th scope="col">${th("orders.colTime")}</th><th scope="col">${th("orders.colOrder")}</th>
      <th scope="col" class="mn-table__num">${th("orders.colQty")}</th><th scope="col" class="mn-table__num">${th("orders.colFill")}</th>
      <th scope="col" class="mn-table__num">${th("orders.colTotal")}</th>
      <th scope="col" class="mn-table__num">${th("orders.colFee")}</th><th scope="col">${th("orders.colStatus")}</th>
    </tr></thead>
    <tbody>${orders.slice(0, 25).map(orderRow).join("")}</tbody>
  </table></div>`);
}

// --- nav: mark the section in view as current -----------------------------
function syncNav() {
  const links = [...document.querySelectorAll(".bt-nav a")];
  let current = links[0];
  for (const a of links) {
    const target = document.querySelector(a.getAttribute("href"));
    if (target && target.getBoundingClientRect().top <= 120) current = a;
  }
  if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 2) current = links[links.length - 1];
  links.forEach((a) => (a === current ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
}

// --- data loop ------------------------------------------------------
// One poll at a time: the next is scheduled when the previous settles, so a
// slow server isn't stacked with requests. refresh() is also called straight
// after an order, so each run is numbered and a response that lands after a
// newer one has been applied is dropped rather than rolling the UI back.
let refreshSeq = 0;
let appliedSeq = 0;

async function refresh() {
  const seq = ++refreshSeq;
  try {
    const sym = selected;
    const want = sym ? candleKey(sym) : "";
    const haveCandles = candles.key === want && candles.list.length > 1;
    const get = (u) => fetch(u).then((r) => r.json());
    const [bookURL, tapeURL] = sym ? depthURLs(sym) : [];
    const [s, f, pp, fxq, p, o, open, c, book, tape] = await Promise.all([
      get("/api/stocks"),
      get("/api/futures"),
      get("/api/perps"),
      get("/api/forex"),
      get("/api/portfolio"),
      get("/api/orders"),
      get("/api/orders/open"),
      sym ? get(candlesURL(sym, haveCandles ? 2 : CANDLE_COUNT)) : null,
      sym ? get(bookURL) : null,
      sym ? get(tapeURL) : null,
    ]);
    if (seq < appliedSeq) return;
    appliedSeq = seq;
    // Drop market-specific data if the user switched markets mid-flight.
    if (c && want === candleKey(selected)) {
      if (!haveCandles) candles = { key: want, list: c.candles };
      else if (candles.key === want) {
        const next = patchCandles(candles.list, c.candles);
        if (next) candles = { key: want, list: next };
        else loadCandles();   // a new bucket opened: reload the series
      }
    }
    if (book && tape && sym === selected) depth = { key: sym, book, trades: tape.trades };

    stocks = {};
    s.forEach((q) => (stocks[q.symbol] = q));
    f.forEach((q) => (stocks[q.symbol] = q));
    pp.forEach((q) => (stocks[q.symbol] = q));
    fxq.forEach((q) => (stocks[q.symbol] = q));
    portfolio = p;
    orders = o;
    openOrders = open;
    noticeFills(open, o);
    checkAlerts();

    renderHeader();
    renderPortfolio();
    renderOpenOrders();
    renderOrders();

    if (!selected) selectStock(s[0]?.symbol);
    else { renderMarketList(); renderChart(); renderDepth(); renderTicket(); }
  } catch (err) {
    console.error("refresh failed:", err);
    $("updated-label").textContent = t("header.offline");
  }
}

async function loadFees() {
  try {
    FEES = await fetch("/api/fees").then((r) => r.json());
  } catch (err) {
    console.error("fee schedule unavailable, using defaults:", err);
  }
}

// Clicks inside the sections setHTML() renders.
function wireClicks() {
  onClick("asset-tabs", "[data-filter]", (b) => {
    assetFilter = b.dataset.filter;
    renderTabs();
    renderMarketList();
  });
  // The star sits inside the row; starring isn't selecting.
  onClick("market-list", "[data-star], tr[data-symbol]", (el) => {
    const sym = el.dataset.star;
    if (!sym) { selectStock(el.dataset.symbol); return; }
    favorites.has(sym) ? favorites.delete(sym) : favorites.add(sym);
    saveFavorites();
    renderMarketList();
  });
  onClick("chart-card", "[data-interval]", (b) => {
    if (b.dataset.interval === interval) return;
    interval = b.dataset.interval;
    writePref(PREF_INTERVAL, interval);
    renderChart();
    loadCandles();
  });
  // A price in a spot book pre-fills a limit order there.
  onClick("book-body", "[data-price]", (b) => {
    orderType = "limit";
    triggerPx = Number(b.dataset.price);
    triggerFor = [selected, side, "limit"].join("|");
    renderTicket();
    // The ticket is rebuilt only if its shape changed, so set the field too.
    $("trigger").value = triggerPx;
    $("trigger").focus();
  });
  for (const id of ["spot-body", "futures-body", "perps-body", "fx-body"]) {
    onClick(id, ".bt-row-btn", (b) => selectStock(b.dataset.symbol));
    onClick(id, "[data-close]", (b) => closePosition(b.dataset.close, b.dataset.kind));
  }
  onClick("open-body", "[data-cancel]", (b) => cancelOrder(Number(b.dataset.cancel)));
}

async function init() {
  // Independent of each other, so one round trip rather than a chain of them.
  await Promise.all([initI18n(), loadFees()]);
  applyStaticText();
  renderPrefs();
  renderTabs();
  renderFooter();
  wireClicks();
  $("search").addEventListener("input", (e) => {
    searchTerm = e.target.value;
    renderMarketList();
  });
  $("lang-select").addEventListener("change", async (e) => {
    await setLocale(e.target.value);
    rerenderAll();
  });
  $("currency-select").addEventListener("change", (e) => {
    setCurrency(e.target.value);
    rerenderAll();
  });
  window.addEventListener("scroll", syncNav, { passive: true });
  watchChartWidth();
  window.addEventListener("resize", () => fitStatValues($("trade")), { passive: true });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
  poll();
}

// A hidden tab can't show the dashboard, so it skips the full refresh and
// re-render; it only keeps the quotes that price alerts watch fresh, so an
// alert can still raise a notification in the background. With no alerts
// set, a hidden tab makes no requests at all. Fills and liquidations that
// happen meanwhile are toasted by the first full refresh after it's shown.
const QUOTE_FEEDS = { spot: "/api/stocks", future: "/api/futures", perp: "/api/perps", fx: "/api/forex" };

async function refreshAlertQuotes() {
  const feeds = new Set(alerts.map((a) => QUOTE_FEEDS[stocks[a.symbol]?.kind]).filter(Boolean));
  if (!feeds.size) return;
  const seq = ++refreshSeq;
  try {
    const lists = await Promise.all([...feeds].map((u) => fetch(u).then((r) => r.json())));
    if (seq < appliedSeq) return;
    appliedSeq = seq;
    for (const list of lists) for (const q of list) stocks[q.symbol] = q;
    checkAlerts();
  } catch (err) {
    console.error("alert quotes failed:", err);
  }
}

let pollTimer = null;
let polling = false;
let pollAgain = false;

async function poll() {
  // Becoming visible mid-poll asks for a full refresh as soon as this one ends.
  if (polling) { pollAgain = true; return; }
  polling = true;
  clearTimeout(pollTimer);
  try {
    await (document.hidden ? refreshAlertQuotes() : refresh());
  } finally {
    polling = false;
    pollTimer = setTimeout(poll, pollAgain ? 0 : POLL_MS);
    pollAgain = false;
  }
}

document.addEventListener("DOMContentLoaded", init);
