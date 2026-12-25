// BunTrade — front-end controller. Three views switched by the URL hash:
// trade (markets · chart · ticket), portfolio and orders. Polls the simulated
// market every couple of seconds and re-renders.
//
// Styling is the ACME design system (public/acme/) plus style.css. Two of its
// rules shape the markup here: gains and losses always carry a + or − sign and
// colour only repeats it, and each view has one primary button.
//
// Below 640px (`compact`) Trade is a markets list plus a screen per market
// (#trade/AAPL), the ticket card moves into a bottom sheet, and the portfolio
// and order tables show as lists. Both forms are rendered; CSS picks one.
//
// The ticket is rendered once per symbol/side and then updated in place, so
// typing a quantity never loses focus to the 2-second refresh. Everything else
// goes through setHTML(), and clicks are delegated (see ACTIONS), so
// re-rendering needs no listeners re-attached.
//
// All copy goes through t() and all numbers through fmt (see i18n.js), so the
// language and display currency can change at any time: rerenderAll() then
// rebuilds every section in the new locale.

const POLL_MS = 2000;

const ASSET_CLASSES = ["all", "fav", "equity", "crypto", "perp", "forex", "commodity", "future"];
const LEVERAGES = [1, 2, 3, 5, 10, 20, 25, 30, 50];
const INTERVALS = ["1m", "5m", "15m", "1h", "4h"];
const CANDLE_COUNT = 60;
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
const TAPE_ROWS = 16;      // about as tall as the book beside it
const HISTORY_ROWS = 25;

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
// Nodes outlive a render, so clicks are delegated (see ACTIONS), and
// an element rendered this way must not have its innerHTML set elsewhere.
// Says whether anything changed.
const lastHTML = new WeakMap();
function setHTML(el, html) {
  if (lastHTML.get(el) === html) return false;
  lastHTML.set(el, html);
  const next = document.createElement("template");
  next.innerHTML = html;
  syncChildren(el, next.content);
  return true;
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

// Attributes for a control handled by ACTIONS.
const act = (name, arg) => `data-act="${name}" data-arg="${esc(arg)}"`;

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
const icon = (size, body, cls = "") => `<svg${cls && ` class="${cls}"`} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON_BELL = icon(12, `<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>`, "bt-bell");
const ICON_CHECK = icon(12, `<polyline points="20 6 9 17 4 12"/>`, "acme-status-icon");
const ICON_STAR = icon(16, `<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3z"/>`);

// --- chart (dependency-free SVG) -------------------------------------------
// Candle direction is told by fill, not hue: a rising candle is hollow, a
// falling one solid. Volume sits underneath in the border colour, and the
// latest price is the chart's one highlighted mark. The SVG stretches to the
// column, so axis labels are HTML placed over it by percentage.
function candleChart(s, list) {
  const W = 600, H = 300, TOP = 10, PRICE_H = 210, VOL_H = 60;
  const hi = Math.max(...list.map((c) => c.h)), lo = Math.min(...list.map((c) => c.l));
  const range = hi - lo || 1;
  const y = (v) => TOP + ((hi - v) / range) * PRICE_H;
  const maxV = Math.max(...list.map((c) => c.v)) || 1;
  const slot = W / list.length, body = slot * 0.62;
  const f = (n) => n.toFixed(1);
  const last = list[list.length - 1];
  const lastY = y(last.c);

  let wicks = "", up = "", down = "", vol = "";
  list.forEach((c, i) => {
    const mid = i * slot + slot / 2, x = f(mid - body / 2), w = f(body);
    const top = y(Math.max(c.o, c.c)), h = Math.max(1, y(Math.min(c.o, c.c)) - top);
    const box = `M${x} ${f(top)}h${w}v${f(h)}h-${w}z`;
    wicks += `M${f(mid)} ${f(y(c.h))}V${f(y(c.l))}`;
    if (c.c >= c.o) up += box; else down += box;
    vol += `M${x} ${H}v${f(-Math.max(1, (c.v / maxV) * VOL_H))}h${w}V${H}z`;
  });

  // Price axis: high, middle and low, skipping any that would collide with
  // the latest-price label.
  const pct = (gy) => ((gy / H) * 100).toFixed(2) + "%";
  const ticks = [hi, (hi + lo) / 2, lo].filter((v) => Math.abs(y(v) - lastY) >= 24).map((v) => [quote(s, v), y(v)]);
  const lastText = quote(s, last.c);
  // Room for the longest label: rupiah prices run to 16 characters.
  const chars = Math.max(...[lastText, ...ticks.map(([v]) => v)].map((v) => v.replace(/[\u2066-\u2069\u200e\u200f\u061c]/g, "").length));
  const label = t("chart.candleAria", {
    symbol: s.symbol, interval: t("chart.tf." + interval),
    open: quote(s, last.o), high: quote(s, last.h), low: quote(s, last.l), close: lastText,
  });
  return {
    axis: `${Math.max(4, chars * 0.45 + 0.75).toFixed(2)}rem`,
    html: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">
      <path d="${[hi, (hi + lo) / 2, lo].map((v) => `M0 ${f(y(v))}H${W}`).join("")}" fill="none" stroke="var(--acme-color-border)"/>
      <path d="${vol}" fill="var(--acme-color-border)"/>
      <path d="${wicks}" fill="none" stroke="var(--acme-color-data)"/>
      <path d="${up}" fill="var(--acme-color-canvas)" stroke="var(--acme-color-data)"/>
      <path d="${down}" fill="var(--acme-color-data)" stroke="var(--acme-color-data)"/>
      <path d="M0 ${f(lastY)}H${W}" fill="none" stroke="var(--acme-color-data-highlight)" stroke-width="1.5" stroke-dasharray="4 4"/>
    </svg>
    ${ticks.map(([v, gy]) => `<span class="bt-plot__label num" style="top:${pct(gy)}">${esc(v)}</span>`).join("")}
    <span class="bt-plot__label bt-plot__label--last num" style="top:${pct(lastY)}">${esc(lastText)}</span>`,
  };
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
  // An open dialog covers the page and makes it inert, so the toast has to be
  // inside it to be seen or announced.
  const host = document.querySelector("dialog[open]") || document.body;
  if (el.parentNode !== host) host.append(el);
  el.textContent = msg;
  el.className = "bt-toast show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = "bt-toast"), isError ? 5000 : 2800);
}

// --- confirm dialog -------------------------------------------------------
// Resolves true only when the action's own button was pressed; Esc, the back
// gesture and "Keep …" all mean no.
function confirmAction({ title, body, yes, no }) {
  const d = $("confirm");
  if (d.open) return Promise.resolve(false);
  $("confirm-h").textContent = title;
  $("confirm-p").textContent = body;
  $("confirm-yes").textContent = yes;
  $("confirm-no").textContent = no;
  d.returnValue = "";
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "yes"), { once: true }));
}

// --- views ------------------------------------------------------------
const VIEWS = ["trade", "portfolio", "orders"];
const compact = window.matchMedia("(max-width: 639.98px)");
let route = { view: "trade", symbol: null };
let listScroll = 0;        // where the compact markets list was left

function parseRoute() {
  const [view, sym] = location.hash.slice(1).split("/");
  const symbol = view === "trade" && SYMBOL_RE.test(sym || "") ? sym : null;
  return { view: VIEWS.includes(view) ? view : "trade", symbol };
}

const marketHref = (symbol) => "#trade/" + encodeURIComponent(symbol);

// Picking a market is a step the back button should undo when it changes the
// screen: always on compact, and from another view. Beside the chart it only
// swaps the selection, so it replaces the entry instead.
function openMarket(symbol) {
  if (compact.matches || route.view !== "trade") { location.hash = marketHref(symbol); return; }
  history.replaceState(null, "", marketHref(symbol));
  applyRoute();
  // Medium windows stack the list under the chart, which may be out of view.
  if ($("chart-card").getBoundingClientRect().bottom < 0) $("chart-card").scrollIntoView();
}

function setTitle() {
  document.title = route.view === "trade" ? t("meta.title") : `${t("nav." + route.view)} · BunTrade`;
}

// Shows the view the address names. Needs neither data nor messages, so it
// also runs before either arrives, sparing a deep link a flash of Trade.
function showView() {
  route = parseRoute();
  document.body.dataset.view = route.view;
  document.body.toggleAttribute("data-detail", !!route.symbol);
  for (const v of VIEWS) $("view-" + v).hidden = v !== route.view;
  document.querySelectorAll("[data-nav]").forEach((a) =>
    a.dataset.nav === route.view ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
}

function applyRoute() {
  const screen = (r) => r.view + (compact.matches && r.symbol ? "/" + r.symbol : "");
  const from = screen(route);
  const fromScroll = window.scrollY;
  closeTicket();
  showView();
  const to = screen(route);
  setTitle();
  if (route.symbol && stocks[route.symbol]) selectStock(route.symbol);
  if (from === to) return;
  if (from === "trade") listScroll = fromScroll;
  window.scrollTo(0, to === "trade" ? listScroll : 0);
  fitSummaries();
  // If what had focus is gone with the old screen, start from the new heading.
  const a = document.activeElement;
  if (!a || a === document.body || !a.getClientRects().length) {
    const h = compact.matches && route.symbol ? $("chart-h") : document.querySelector(`#view-${route.view} h1`);
    if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
  }
}

// --- ticket sheet (compact) -------------------------------------------------
// The one ticket card moves into the sheet and back, so there's a single set
// of inputs and handlers whatever the window size.
function openTicket() {
  if (!compact.matches || $("ticket-sheet").open) return;
  $("ticket-slot").append($("trade-card"));
  $("ticket-sheet").showModal();
}
function closeTicket() {
  if ($("ticket-sheet").open) $("ticket-sheet").close();
  // Here as well as on "close", which only fires a task later.
  if ($("trade-card").parentNode !== $("side-col")) $("side-col").prepend($("trade-card"));
}

// --- language + currency pickers -------------------------------------------
function renderPrefs() {
  const lang = $("lang-select");
  lang.innerHTML = LOCALES.map((l) =>
    `<option value="${l.code}" lang="${l.code}"${l.code === i18n.locale ? " selected" : ""}>${esc(l.name)}</option>`
  ).join("");
  const cur = $("currency-select");
  // The compact app bar only has room for the code, so the closed picker (which
  // shows the selected option) drops the name there.
  cur.innerHTML = Object.keys(i18n.rates).map((code) => {
    const on = code === i18n.currency;
    return `<option value="${esc(code)}"${on ? " selected" : ""}>${esc(code)}${on && compact.matches ? "" : ` · ${esc(fmt.currencyName(code))}`}</option>`;
  }).join("");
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
  setTitle();
  renderPrefs();
  renderAssetClasses();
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

// --- account summary ----------------------------------------------------
let offline = false;
function setUpdated(text) {
  document.querySelectorAll(".bt-updated").forEach((el) => (el.textContent = text));
}

function renderHeader() {
  if (!offline) setUpdated(t("header.updated", { time: fmt.time(Date.now()) }));
  if (!portfolio) return;

  const p = portfolio;
  const openPL = p.unrealizedPL + p.derivativesPL;
  const stat = (key, value, cls = "") =>
    `<div class="bt-stat"><dt>${th(key)}</dt><dd><span class="bt-stat__value num${cls}">${value}</span></dd></div>`;
  const pl = (key, n) => stat(key, fmt.money(n, { signed: true }), plClass(n));
  const equity = `<div class="bt-stat bt-stat--equity"><dt>${th("summary.equity")}</dt><dd>
      <span class="bt-stat__value num">${fmt.money(p.equity)}</span>
      <span class="bt-stat__sub num${plClass(p.totalPL)}">${th("summary.sinceStart", {
        amount: fmt.money(p.totalPL, { signed: true }), pct: fmt.pct(p.totalPLPct) })}</span></dd></div>`;
  const cash = stat("summary.cash", fmt.money(p.cash)) +
    (p.reserved > 0 ? stat("summary.reserved", fmt.money(p.reserved)) : "");
  const margin = stat("summary.margin", fmt.money(p.marginUsed)) + pl("summary.openPL", openPL);

  const a = setHTML($("summary-trade"), equity + cash + margin);
  const b = setHTML($("summary-portfolio"), equity + cash + stat("summary.spot", fmt.money(p.marketValue)) + margin +
    pl("summary.realizedPL", p.realizedPL) +
    (p.feesPaid > 0 ? stat("summary.fees", fmt.money(p.feesPaid)) : "") +
    (p.swapPL ? pl("summary.swap", p.swapPL) : "") +
    (p.fundingPL ? pl("summary.funding", p.fundingPL) : ""));
  if (a || b) fitSummaries();
  renderFooter();
}

// Summary amounts don't wrap (a break between "+" and "₹2,38,235.76" reads
// as two values). Most fit at the design size; the occasional long one —
// IDR or KRW balances, a peso amount shown with its ISO code — steps down
// until it fits its column. A hidden view measures 0 wide and is left alone;
// applyRoute() fits it when it's shown.
function fitSummaries() {
  document.querySelectorAll(".bt-stat__value").forEach((el) => {
    el.style.fontSize = "";
    let size = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 1 && size > 12) {
      size -= 1;
      el.style.fontSize = size + "px";
    }
  });
}

// --- market list ----------------------------------------------------------
function renderAssetClasses() {
  $("asset-class").innerHTML = ASSET_CLASSES.map((id) =>
    `<option value="${id}"${id === assetFilter ? " selected" : ""}>${th("tabs." + id)}</option>`).join("");
}

function visibleStocks() {
  const term = searchTerm.trim().toUpperCase();
  return Object.values(stocks)
    .filter((s) => assetFilter === "all" || (assetFilter === "fav" ? favorites.has(s.symbol) : s.assetClass === assetFilter))
    .filter((s) => !term || s.symbol.includes(term) || s.name.toUpperCase().includes(term))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

function rowHTML(s) {
  const sel = s.symbol === selected;
  const fav = favorites.has(s.symbol);
  const bell = alerts.some((a) => a.symbol === s.symbol)
    ? `${ICON_BELL}<span class="acme-visually-hidden">${th("alerts.set")}</span>` : "";
  return `<tr data-key="${esc(s.symbol)}" ${act("market", s.symbol)} aria-selected="${sel}">
    <td class="bt-col-star"><button type="button" class="bt-star" ${act("star", s.symbol)} aria-pressed="${fav}"
      aria-label="${th(fav ? "markets.unstar" : "markets.star", { symbol: s.symbol })}">${ICON_STAR}</button></td>
    <td>
      <button type="button" class="bt-row-btn" ${act("market", s.symbol)}${sel ? ' aria-current="true"' : ""}>
        <span class="bt-sym-line"><span class="mono">${esc(s.symbol)}</span>${bell}</span>
        <span class="bt-row-name"><bdi>${esc(s.name)}</bdi></span>
      </button>
    </td>
    <td class="acme-table__num">${quote(s, s.price)}<span class="bt-sub${plClass(s.changePct)}">${fmt.pct(s.changePct)}</span></td>
  </tr>`;
}

function renderMarketList() {
  const items = visibleStocks();
  const total = Object.keys(stocks).length;
  $("market-count").textContent = items.length === total
    ? t("markets.count", { count: total })
    : t("markets.countFiltered", { shown: items.length, total });
  $("col-price").textContent = assetFilter === "forex" ? t("fx.colRate") : t("markets.colPrice", { currency: i18n.currency });
  const empty = !total ? th("chart.loading")
    : assetFilter === "fav" && !favorites.size && !searchTerm.trim() ? th("markets.noFavorites")
    : th("markets.noMatch", { term: searchTerm.trim() });
  setHTML($("market-list"), items.map(rowHTML).join("") || `<tr><td></td><td colspan="2" class="bt-muted">${empty}</td></tr>`);
}

function toggleFavorite(symbol) {
  favorites.has(symbol) ? favorites.delete(symbol) : favorites.add(symbol);
  saveFavorites();
  renderMarketList();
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
    <h2 id="alerts-h" class="card-title">${th("alerts.title")}</h2>
    <form class="bt-alerts__form" novalidate>
      <div class="acme-field">
        <label class="acme-label" for="alert-px">${th("alerts.price", { symbol: s.symbol, currency: BASE_CURRENCY })}</label>
        <input id="alert-px" class="acme-input" type="number" min="${tick}" step="${tick}" inputmode="decimal" value="${esc(alertPx)}" />
      </div>
      <button type="submit" class="acme-btn acme-btn--secondary">${th("alerts.add")}</button>
    </form>
    ${alerts.length ? `<ul class="bt-alerts__list">${alerts.map((a) => `<li>
        <span>${esc(alertText(a))}</span>
        <button type="button" class="acme-btn acme-btn--ghost acme-btn--sm" ${act("remove-alert", a.id)}
          aria-label="${th("alerts.remove", { condition: alertText(a) })}">${th("open.cancel")}</button>
      </li>`).join("")}</ul>` : `<p class="caption bt-muted">${th("alerts.empty")}</p>`}
    <p class="caption bt-muted">${th("alerts.note")}</p>`;

  $("alert-px").addEventListener("input", (e) => (alertPx = e.target.value));
  card.querySelector("form").addEventListener("submit", (e) => {
    e.preventDefault();
    addAlert(s, Number(alertPx));
  });
}

function removeAlert(id) {
  alerts = alerts.filter((a) => String(a.id) !== id);
  saveAlerts();
  renderAlerts();
  renderMarketList();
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
  if (!s) { setHTML(card, `<h2 id="chart-h" class="card-title">${th("chart.loading")}</h2>`); return; }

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
  const chart = list.length > 1 ? candleChart(s, list) : null;
  setHTML(card, `
    <div class="bt-chart__head">
      <div class="bt-chart__sym">
        <h2 id="chart-h" class="heading-3" tabindex="-1"><span class="mono">${esc(s.symbol)}</span> <bdi class="bt-chart__name">${esc(s.name)}</bdi></h2>
        <span class="acme-badge">${th("class." + s.assetClass)} · ${esc(sectorLabel(s))}</span>
      </div>
      <div class="bt-chart__quote num">
        <div class="bt-chart__price">${quote(s, s.price, { withSymbol: true })}</div>
        <div class="bt-chart__chg${plClass(s.change)}">${th("chart.today", {
          change: quote(s, s.change, { signed: true }), pct: fmt.pct(s.changePct) })}</div>
      </div>
    </div>
    <div class="acme-tabs" role="group" aria-label="${th("chart.interval")}">
      ${INTERVALS.map((iv) => `<button type="button" class="acme-tab" ${act("interval", iv)} aria-pressed="${iv === interval}">${th("chart.tf." + iv)}</button>`).join("")}
    </div>
    <figure class="bt-figure" dir="ltr"${chart ? ` style="--bt-axis:${chart.axis}"` : ""}>
      <div class="bt-plot">${chart ? chart.html : `<div class="bt-plot__empty">${th("chart.loading")}</div>`}</div>
      ${chart ? `<figcaption class="num"><span>${esc(fmt.dateTime(list[0].t, withDate))}</span><span class="bt-figure__note">${th("chart.candlesCaption", {
        count: list.length, interval: t("chart.tf." + interval) })}</span><span>${esc(fmt.dateTime(list[list.length - 1].t, withDate))}</span></figcaption>` : "<figcaption>&nbsp;</figcaption>"}
    </figure>
    <dl class="bt-stats">
      ${stats.map(([k, v]) => `<div><dt>${th(k)}</dt><dd>${v}</dd></div>`).join("")}
    </dl>`);
}

function setChartInterval(iv) {
  if (iv === interval || !INTERVALS.includes(iv)) return;
  interval = iv;
  writePref(PREF_INTERVAL, interval);
  renderChart();
  loadCandles();
}

// --- order book + recent trades ---------------------------------------
// Asks above the spread, best ask nearest it; bids below, best bid nearest.
// Sides are named in words, not colour. Each row's grey bar is its cumulative
// size against the deepest level shown.
// What a price column is in: index points, the pair's quote currency, or
// the display currency.
const pxUnit = (s) => (isPoints(s) ? t("depth.points") : isFx(s) ? s.quote : i18n.currency);

const depthURLs = (symbol) => [
  `/api/orderbook/${encodeURIComponent(symbol)}?depth=${BOOK_LEVELS}`,
  `/api/trades/${encodeURIComponent(symbol)}?limit=${TAPE_ROWS}`,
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
    const loading = `<p class="caption bt-muted bt-depth__note">${th("chart.loading")}</p>`;
    setHTML(bookEl, loading);
    setHTML(tapeEl, loading);
    return;
  }
  const { book, trades } = depth;
  const spot = isSpot(s);
  $("book-unit").textContent = t("depth.unit", { symbol: isFx(s) ? s.base : isPerp(s) ? s.underlying : s.symbol });
  $("book-pick").hidden = !spot;
  const maxTotal = Math.max(book.asks.at(-1).total, book.bids.at(-1).total) || 1;
  // On spot books a price is a button: it pre-fills a limit order there.
  const px = (l) => !spot ? quote(s, l.price)
    : `<button type="button" class="bt-book__px" ${act("limit", l.price)} aria-label="${th("depth.useLimit", { price: quote(s, l.price) })}">${quote(s, l.price)}</button>`;
  // Prices or totals in the millions (rupiah, XRP) need the smaller size to fit.
  const long = quote(s, s.price).length > 10 || qtyCol(s, maxTotal).length > 8 ? " bt-tight--long" : "";
  const half = (caption, head, levels) => `<table class="acme-table bt-tight bt-book${long}">
    <caption class="acme-visually-hidden">${th(caption)}</caption>
    <thead><tr>
      <th scope="col" style="width:38%">${th(head)} (${esc(pxUnit(s))})</th>
      <th scope="col" class="acme-table__num">${th("orders.colQty")}</th>
      <th scope="col" class="acme-table__num" style="width:36%">${th("orders.colTotal")}</th>
    </tr></thead>
    <tbody>${levels.map((l) => `<tr style="--depth:${((l.total / maxTotal) * 100).toFixed(1)}%">
      <td class="num">${px(l)}</td>
      <td class="acme-table__num">${qtyCol(s, l.size)}</td>
      <td class="acme-table__num">${qtyCol(s, l.total)}</td>
    </tr>`).join("")}</tbody>
  </table>`;
  setHTML(bookEl, `${half("depth.asks", "depth.colAsk", book.asks.slice().reverse())}
    <div class="bt-book__spread"><strong>${quote(s, s.price, { withSymbol: true })}</strong>
      <span class="caption bt-muted">${th("depth.spread", {
        amount: quote(s, book.spread), pct: fmt.pct((book.spread / s.price) * 100, { digits: 3, signed: false }) })}</span></div>
    ${half("depth.bids", "depth.colBid", book.bids)}`);

  setHTML(tapeEl, !trades.length ? `<p class="caption bt-muted bt-depth__note">${th("depth.noTrades")}</p>` : `<table class="acme-table bt-tight bt-tape${long}">
    <caption class="acme-visually-hidden">${th("depth.trades")}</caption>
    <thead><tr>
      <th scope="col">${th("orders.colTime")}</th>
      <th scope="col">${th("positions.colSide")}</th>
      <th scope="col" class="acme-table__num">${th("ticket.price")}</th>
      <th scope="col" class="acme-table__num">${th("orders.colQty")}</th>
    </tr></thead>
    <tbody>${trades.map((tr) => `<tr${tr.own ? ' class="bt-tape__own"' : ""}>
      <td class="bt-muted">${fmt.clock(tr.time)}</td>
      <td>${esc(sideLabel(tr.side))}${tr.own ? ` <span class="bt-muted">${th("depth.you")}</span>` : ""}</td>
      <td class="acme-table__num">${quote(s, tr.price)}</td>
      <td class="acme-table__num">${qtyCol(s, tr.size)}</td>
    </tr>`).join("")}</tbody>
  </table>`);
}

function limitAt(price) {
  const s = stocks[selected];
  if (!isSpot(s) || !(price > 0)) return;
  orderType = "limit";
  triggerPx = price;
  triggerFor = [s.symbol, side, "limit"].join("|");
  renderTicket();
  openTicket();
  // The ticket is rebuilt only if its shape changed, so set the field too.
  $("trigger").value = price;
  $("trigger").focus();
}

// --- ticket ----------------------------------------------------------
function ticketSides(s) {
  return isSpot(s) ? ["buy", "sell"] : ["long", "short"];
}

// The open perp/forex position in `s`, if any.
const positionOf = (s) =>
  (isPerp(s) ? portfolio?.perpPositions : isFx(s) ? portfolio?.fxPositions : null)?.find((p) => p.symbol === s.symbol);
// Any open margin position in `s`, futures included; undefined for spot.
const marginPosition = (s) => isFuture(s) ? portfolio?.positions?.find((p) => p.symbol === s.symbol) : positionOf(s);
// An open position's leverage, else the one picked, else the default.
const chosenLev = (s) => positionOf(s)?.leverage || levPick[s.kind] || s.defaultLeverage;

function maxQty(s) {
  if (!portfolio) return 0;
  // Perp margin per coin is price ÷ leverage, plus the taker fee on the
  // notional; forex margin per unit is its USD value ÷ leverage, no fee.
  if (isPerp(s)) return floorToStep(s, portfolio.cash / (s.price * (1 / chosenLev(s) + FEES.futures.taker)));
  if (isFx(s)) return Math.floor(portfolio.cash / (s.baseUSD / chosenLev(s)) / s.step) * s.step;
  if (isFuture(s)) return Math.floor(portfolio.cash / (s.marginPerContract + s.notional * FEES.futures.taker));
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
  if (!s) { card.innerHTML = `<h2 id="ticket-h" class="card-title">${th("ticket.title")}</h2>`; ticketKey = ""; return; }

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

  const button = (attrs, text) => `<button type="button" class="acme-btn acme-btn--secondary acme-btn--sm" ${attrs}>${text}</button>`;
  const field = (id, label, control, help = "") => `<div class="acme-field">
      <label class="acme-label" for="${id}">${label}</label>${control}
      ${help && `<p class="acme-help" id="${id}-help">${help}</p>`}
    </div>`;

  card.innerHTML = `
    <div>
      <h2 id="ticket-h" class="card-title">${th(deriv ? "ticket.titleFuture" : "ticket.title")} · <span class="mono">${esc(s.symbol)}</span></h2>
      <p class="caption bt-muted">${fx ? th("fx.sub", { max: lev(s.maxLeverage), level: fmt.pct(s.stopOutLevel * 100, { digits: 0, signed: false }) })
        : perp ? th("perp.sub", { max: lev(s.maxLeverage) })
        : fut ? th("ticket.subFuture", { rate: fmt.pct(s.marginRate * 100, { digits: 0, signed: false }) })
        : th("ticket.subSpot")}</p>
    </div>
    <div class="acme-tabs bt-side" role="group" aria-label="${th(deriv ? "ticket.direction" : "ticket.side")}">
      <button type="button" class="acme-tab" data-side="${a}" aria-pressed="${side === a}">${esc(sideLabel(a))}</button>
      <button type="button" class="acme-tab" data-side="${b}" aria-pressed="${side === b}">${esc(sideLabel(b))}</button>
    </div>
    ${!isLevered(s) ? "" : field("lev", th("perp.leverage"), `<select id="lev" class="acme-input"${posLev ? ' disabled aria-describedby="lev-help"' : ""}>
        ${LEVERAGES.filter((n) => n <= s.maxLeverage).map((n) => `<option value="${n}"${n === chosenLev(s) ? " selected" : ""}>${lev(n)}</option>`).join("")}
      </select>`, posLev ? th("perp.levLocked", { lev: lev(posLev) }) : "")}
    ${deriv ? "" : field("otype", th("ticket.orderType"), `<select id="otype" class="acme-input">
        ${ORDER_TYPES.map((ty) => `<option value="${ty}"${ty === type ? " selected" : ""}>${th(TYPE_LABEL[ty])}</option>`).join("")}
      </select>`)}
    ${type === "market" ? "" : field("trigger", th(type === "limit" ? "ticket.limitPrice" : "ticket.stopPrice", { currency: BASE_CURRENCY }),
      `<input id="trigger" class="acme-input" type="number" min="${tick}" step="${tick}" value="${triggerPx}" inputmode="decimal" aria-describedby="trigger-help" />`,
      th(type === "limit" ? "ticket.limitHelp" : side === "buy" ? "ticket.stopHelpBuy" : "ticket.stopHelpSell"))}
    ${field("qty", th(fx ? "fx.units" : fut ? "ticket.contracts" : "ticket.quantity", { base: s.base }),
      `<input id="qty" class="acme-input" type="number" min="${s.step}" step="${s.step}" value="${qty}" inputmode="${frac ? "decimal" : "numeric"}" aria-describedby="qty-help" />`,
      esc(sizeHelp))}
    <div class="bt-quick">
      ${pctSizing
        // Coins: size the order as a share of buying power (or of the holding
        // when selling), like the 25/50/75/Max row on crypto exchanges.
        ? [25, 50, 75].map((p) => button(`data-pct="${p}" aria-label="${
            th(side === "sell" ? "ticket.pctSell" : "ticket.pctBuy", { pct: fmt.pct(p, { digits: 0, signed: false }), symbol: s.symbol })}"`,
            fmt.pct(p, { digits: 0, signed: false }))).join("")
        : quick.map((n) => button(`data-qty="${n}"`, fx ? th("fx.lot", { count: n / s.lotSize }) : fmt.int(n))).join("")}
      ${button('data-qty="max"', th("ticket.max"))}
    </div>
    <dl class="bt-rows bt-estimate" id="ticket-est"></dl>
    <p class="caption bt-muted" id="ticket-held" hidden></p>
    <div class="bt-ticket__foot">
      <button type="button" id="place-order" class="acme-btn acme-btn--primary acme-btn--lg acme-btn--block bt-place"></button>
      <p class="caption bt-muted">${th("ticket.fineprint")}${settles}</p>
    </div>`;
  ticketHelp = sizeHelp;

  card.querySelectorAll("[data-side]").forEach((btn) =>
    btn.addEventListener("click", () => {
      side = btn.dataset.side;
      renderTicket();
      card.querySelector(`[data-side="${side}"]`).focus();
    }));
  $("lev")?.addEventListener("change", (e) => { levPick[s.kind] = Number(e.target.value); renderTicket(); $("lev").focus(); });
  $("otype")?.addEventListener("change", (e) => { orderType = e.target.value; renderTicket(); $("otype").focus(); });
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

let ticketHelp = "";       // the quantity field's help when nothing is wrong
let placing = false;       // an order is on its way to the server

function updateTicket() {
  const s = stocks[selected];
  if (!s) return;
  let est = "", held = "", label;
  let need = 0;            // cash the order takes
  let unitsShort = null;   // units free to sell, when that's too few
  const row = (key, v, params) => (est += `<div><dt>${th(key, params)}</dt><dd>${v}</dd></div>`);
  const feeRow = (amt, liquidity, rate) =>
    row("ticket.fee", fmt.money(amt), { liquidity: t(LIQ_LABEL[liquidity]), rate: feeRateText(rate) });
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
    row(side === "long" ? "ticket.bestAsk" : "ticket.bestBid", quote(s, px));
    row("fx.lots", fmt.qty(qty / s.lotSize, 5));
    row("ticket.notional", fmt.money(notional));
    row("holding.margin", fmt.money(margin));
    row("fx.pipValue", fmt.money(qty * s.pipSize * s.quoteUSD));
    row("fx.stopOut", quote(s, stop));
    row("fx.swapNight", fmt.money(swapNight, { signed: true }));
    row("fx.commission", th("fx.noCommission"));
    need = margin;
    label = t(side === "long" ? "perp.btnLong" : "perp.btnShort", { count: fmt.int(qty), symbol: s.symbol, lev: lev(levN) });
  } else if (isPerp(s)) {
    const levN = chosenLev(s);
    const notional = qty * s.price;
    const margin = notional / levN;
    const feeAmt = notional * FEES.futures.taker;
    const mmr = s.maintenanceMarginRate;
    // Isolated margin: liquidated when margin + P&L falls to maintenance.
    const liq = side === "long" ? (s.price * (1 - 1 / levN)) / (1 - mmr) : (s.price * (1 + 1 / levN)) / (1 + mmr);
    row("perp.mark", quote(s, s.price, { withSymbol: true }));
    row("ticket.notional", fmt.money(notional));
    row("perp.initialMargin", fmt.money(margin));
    feeRow(feeAmt, "taker", FEES.futures.taker);
    row("perp.liqPrice", quote(s, liq, { withSymbol: true }));
    row("perp.fundingRate", fmt.pct(s.fundingRate * 100, { digits: 4 }));
    need = margin + feeAmt;
    label = t(side === "long" ? "perp.btnLong" : "perp.btnShort", { count: qty, symbol: s.symbol, lev: lev(levN) });
  } else if (isFuture(s)) {
    const notional = qty * s.notional;
    const margin = qty * s.marginPerContract;
    const feeAmt = notional * FEES.futures.taker;
    // Isolated margin: liquidated when margin + P&L falls to maintenance.
    const mmr = s.maintenanceMarginRate;
    const liq = side === "long" ? (s.price * (1 - s.marginRate)) / (1 - mmr) : (s.price * (1 + s.marginRate)) / (1 + mmr);
    row("ticket.notional", fmt.money(notional));
    row("ticket.marginLocked", fmt.money(margin));
    feeRow(feeAmt, "taker", FEES.futures.taker);
    row("ticket.leverage", lev(s.leverage));
    row("perp.liqPrice", quote(s, liq, { withSymbol: true }));
    if (isPoints(s)) row("ticket.perPoint", fmt.money(qty * s.multiplier));
    else row("ticket.perMove", fmt.money(qty * s.multiplier), { move: fmt.usd(1) });
    need = margin + feeAmt;
    label = t(side === "long" ? "ticket.btnLong" : "ticket.btnShort", { count: qty, symbol: s.symbol });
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
    if (type === "market") row(side === "buy" ? "ticket.bestAsk" : "ticket.bestBid", quote(s, fill, { withSymbol: true }));
    else {
      row(type === "limit" ? "ticket.limitPrice" : "ticket.stopPrice", usdPrice(s, fill), { currency: BASE_CURRENCY });
      row("ticket.onHold", side === "buy" ? fmt.money(total) : th("ticket.holdQty", { count: qtyText(s, qty), symbol: s.symbol }));
    }
    feeRow(feeAmt, liquidity, FEES.spot[liquidity]);
    if (side === "buy") {
      need = total;
      row("ticket.estCost", fmt.money(total));
      row("ticket.cashAfter", `<span class="${total > cash ? "down" : ""}">${fmt.money(cash - total)}</span>`);
      if (holding) held = t("ticket.heldSpot", { count: holding.shares, symbol: s.symbol, price: quote(s, holding.avgCost, { withSymbol: true }) });
    } else {
      const free = holding?.available || 0;
      if (qty > free) unitsShort = free;
      row("ticket.estProceeds", fmt.money(total));
      row("ticket.youHold", th("ticket.holdQty", { count: holding ? holding.shares : 0, symbol: s.symbol }));
    }
    const btnKey = type === "market" ? (side === "buy" ? "ticket.btnBuy" : "ticket.btnSell")
      : type === "limit" ? (side === "buy" ? "ticket.btnLimitBuy" : "ticket.btnLimitSell")
      : (side === "buy" ? "ticket.btnStopBuy" : "ticket.btnStopSell");
    label = t(btnKey, { count: qty, symbol: s.symbol, price: usdPrice(s, fill) });
  }

  const pos = isSpot(s) ? null : marginPosition(s);
  if (pos) {
    held = `${t("ticket.heldFuture", { direction: sideLabel(pos.direction), count: pos.contracts ?? pos.quantity, symbol: s.symbol })} ${
      t(pos.direction === side ? "ticket.heldAdds" : "ticket.heldReduces")}`;
    // Trading against a position releases margin; the server does that sum.
    if (pos.direction !== side) need = 0;
  }

  const cashShort = need - cash > 0.005 ? need - cash : 0;
  const problem = cashShort ? t("ticket.needCash", { amount: fmt.money(cashShort) })
    : unitsShort !== null ? t("ticket.needUnits", { count: qtyText(s, unitsShort), symbol: s.symbol }) : "";
  const help = $("qty-help");
  help.textContent = problem || ticketHelp;
  help.className = problem ? "acme-error" : "acme-help";
  $("qty").setAttribute("aria-invalid", String(!!problem));

  setHTML($("ticket-est"), est);
  $("ticket-held").textContent = held;
  $("ticket-held").hidden = !held;
  const btn = $("place-order");
  btn.textContent = label;
  btn.disabled = placing || !!problem || qty <= 0 || (effType(s) !== "market" && !(triggerPx > 0));
}

// --- your position in the selected instrument ------------------------------
function renderHolding() {
  const s = stocks[selected];
  const card = $("holding-card");
  card.hidden = !s;
  if (!s) return;
  const spot = isSpot(s);
  const held = spot ? portfolio?.holdings?.find((h) => h.symbol === s.symbol) : marginPosition(s);
  const item = (key, v, cls = "") => `<div><dt>${th(key)}</dt><dd class="${cls.trim()}">${v}</dd></div>`;
  const pl = (n, pct) => `${fmt.money(n, { signed: true })} (${fmt.pct(pct)})`;

  let rows = "";
  if (held && isFx(s)) {
    rows = item("positions.colSide", esc(`${sideLabel(held.direction)} ${fmt.int(held.quantity)} · ${lev(held.leverage)}`)) +
      item("holding.margin", fmt.money(held.margin)) +
      item("positions.colEntry", quote(s, held.entry)) +
      item("fx.colStopOut", quote(s, held.liquidationPrice)) +
      item("perp.colPL", `${fmt.money(held.unrealizedPL, { signed: true })} (${esc(t("fx.pips", { count: held.pips }))})`, plClass(held.unrealizedPL)) +
      item("fx.colSwap", fmt.money(held.swap, { signed: true }));
  } else if (held && isPerp(s)) {
    rows = item("positions.colSide", esc(`${sideLabel(held.direction)} ${qtyText(s, held.quantity)} · ${lev(held.leverage)}`)) +
      item("holding.margin", fmt.money(held.margin)) +
      item("positions.colEntry", quote(s, held.entry)) +
      item("perp.colLiq", quote(s, held.liquidationPrice)) +
      item("perp.colPL", pl(held.unrealizedPL, held.roePct), plClass(held.unrealizedPL)) +
      item("perp.colFunding", fmt.money(held.funding, { signed: true }));
  } else if (held && isFuture(s)) {
    rows = item("positions.colSide", th("stat.holdFuture", { direction: sideLabel(held.direction), count: held.contracts })) +
      item("holding.margin", fmt.money(held.margin)) +
      item("positions.colEntry", quote(s, held.entry)) +
      item("perp.colLiq", quote(s, held.liquidationPrice)) +
      item("positions.colOpenPL", pl(held.unrealizedPL, held.unrealizedPLPct), plClass(held.unrealizedPL));
  } else if (held) {
    rows = item("ticket.quantity", qtyText(s, held.shares)) +
      item("holding.value", fmt.money(held.marketValue)) +
      item("holding.avgCost", quote(s, held.avgCost, { withSymbol: true })) +
      item("holding.unrealized", pl(held.unrealizedPL, held.unrealizedPLPct), plClass(held.unrealizedPL));
  }
  const canClose = held && (!spot || held.available > 0);
  setHTML(card, `
    <h2 id="holding-h" class="card-title">${th("holding.title", { symbol: s.symbol })}</h2>
    ${held ? `<dl class="bt-rows">${rows}</dl>` : `<p class="caption bt-muted">${th("holding.none", { symbol: s.symbol })}</p>`}
    <div class="bt-actions-row">
      <a href="#portfolio">${th("holding.seeAll")}</a>
      ${canClose ? closeButton(s.symbol, s.kind, "holding.close") : ""}
    </div>`);
}

function renderTicket() {
  const s = stocks[selected];
  if (s && !ticketSides(s).includes(side)) side = ticketSides(s)[0];
  if (!s || ticketKey !== ticketId()) buildTicket();
  updateTicket();
  renderHolding();
  $("open-ticket").textContent = s ? t("ticket.open", { symbol: s.symbol }) : "";
  $("ticket-back").textContent = s ? t("ticket.back", { symbol: s.symbol }) : "";
}

function selectStock(symbol) {
  if (!stocks[symbol]) return;
  const changed = selected !== symbol;
  // A fresh ticket starts at one unit, or one lot where the lot is bigger
  // (forex trades in 1,000-unit micro lots).
  if (changed) { side = ticketSides(stocks[symbol])[0]; qty = Math.max(1, stocks[symbol].step); }
  selected = symbol;
  // One whole coin can cost more than the account holds; start those at a
  // quarter of what it can buy rather than on an error.
  if (changed && (isFractional(stocks[symbol]) || isPerp(stocks[symbol])) && qty > maxQty(stocks[symbol])) {
    qty = floorToStep(stocks[symbol], maxQty(stocks[symbol]) / 4) || qty;
  }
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
  if (placing) return;
  placing = true;
  updateTicket();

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
    closeTicket();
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
    placing = false;
    updateTicket();
  }
}

// The compact list has no Cancel button to press deliberately (the whole row
// is the control), so it asks first.
async function askCancel(id) {
  const o = openOrders.find((x) => x.id === id);
  if (!o) return;
  const inst = stocks[o.symbol] || { kind: "spot" };
  if (await confirmAction({
    title: t("confirm.cancelTitle"),
    body: t("confirm.cancelBody", { order: orderText(o, inst), held: heldText(o, inst) }),
    yes: t("confirm.cancelYes"), no: t("confirm.keepOrder"),
  })) await cancelOrder(id);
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
const heldText = (o, inst) =>
  o.side === "buy" ? fmt.money(o.reserved) : t("ticket.holdQty", { count: qtyText(inst, o.reserved), symbol: o.symbol });
const orderText = (o, inst) => `${sideLabel(o.side)} ${qtyText(inst, o.quantity)} ${o.symbol} · ${t(TYPE_LABEL[o.type])} ${quote(inst, o.limitPrice ?? o.stopPrice, { withSymbol: true })}`;
const orderCell = (label, symbol, sub) =>
  `<td><strong>${esc(label)}</strong> <span class="mono">${esc(symbol)}</span><span class="bt-sub"><bdi>${sub}</bdi></span></td>`;

function renderOpenOrders() {
  $("open-meta").textContent = openOrders.length ? t("open.meta", { count: openOrders.length }) : "";
  setHTML($("open-body"), !openOrders.length ? emptyHTML("open.empty") : tableHTML("open.title",
    [["open.colPlaced", 12], ["orders.colOrder", 23], ["orders.colQty", 12, 1], ["open.colPrice", 14, 1], ["open.colHeld", 16, 1], ["open.colType", 13], [null, 10, 1]],
    openOrders.map((o) => {
      const inst = stocks[o.symbol] || { kind: "spot" };
      return `<tr data-key="${esc(o.id)}">
        <td class="bt-muted">${fmt.time(o.createdAt)}</td>
        ${orderCell(sideLabel(o.side), o.symbol, esc(inst.name || ""))}
        <td class="acme-table__num">${qtyText(inst, o.quantity)}</td>
        <td class="acme-table__num">${quote(inst, o.limitPrice ?? o.stopPrice)}</td>
        <td class="acme-table__num">${esc(heldText(o, inst))}</td>
        <td>${th(TYPE_LABEL[o.type])}</td>
        <td class="acme-table__num"><button type="button" class="acme-btn acme-btn--secondary acme-btn--sm" ${act("cancel", o.id)}
          aria-label="${esc(`${t("open.cancel")}: ${orderText(o, inst)}`)}">${th("open.cancel")}</button></td>
      </tr>`;
    })) + listHTML("open.title", openOrders.map((o) => {
      const inst = stocks[o.symbol] || { kind: "spot" };
      return {
        key: o.id, action: act("ask-cancel", o.id),
        title: `${esc(`${sideLabel(o.side)} ${qtyText(inst, o.quantity)}`)} <span class="mono">${esc(o.symbol)}</span>`,
        meta: esc(`${t(TYPE_LABEL[o.type])} · ${quote(inst, o.limitPrice ?? o.stopPrice, { withSymbol: true })}`),
        value: esc(heldText(o, inst)), sub: th("open.colHeld"),
      };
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

async function askClose(symbol, kind) {
  const s = stocks[symbol];
  if (!s || !portfolio) return;
  const price = quote(s, s.price, { withSymbol: true });
  let body, yes;
  if (kind === "spot") {
    const h = portfolio.holdings?.find((x) => x.symbol === symbol);
    if (!h || !(h.available > 0)) return;
    const count = qtyText(s, h.available);
    body = t("confirm.sellBody", { count, symbol, price });
    if (h.reserved > 0) body += " " + t("confirm.onHold", { count: qtyText(s, h.reserved), symbol });
    yes = t("ticket.btnSell", { count, symbol });
  } else {
    const p = marginPosition(s);
    if (!p) return;
    const count = qtyText(s, p.contracts ?? p.quantity);
    body = t("confirm.closeBody", { position: `${sideLabel(p.direction)} ${count} ${symbol}`, price });
    yes = t("confirm.closeYes", { count, symbol });
  }
  if (await confirmAction({ title: t("confirm.closeTitle", { symbol }), body, yes, no: t("confirm.keepPosition") })) {
    await closePosition(symbol, kind);
  }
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

// --- positions: a table, and the same rows as a list for compact ------------
const emptyHTML = (key) => `<p class="bt-empty">${th(key)}</p>`;

// head: [message key or null for the actions column, width %, numeric?]
function tableHTML(caption, head, rows) {
  return `<div class="bt-table-scroll"><table class="acme-table bt-table">
    <caption class="acme-visually-hidden">${th(caption)}</caption>
    <thead><tr>${head.map(([key, width, num]) =>
      `<th scope="col" style="width:${width}%"${num ? ' class="acme-table__num"' : ""}>${
        key ? th(key) : `<span class="acme-visually-hidden">${th("positions.colActions")}</span>`}</th>`).join("")}</tr></thead>
    <tbody>${rows.join("")}</tbody>
  </table></div>`;
}

// rows: { key, href or action, title, meta, value, sub, cls }, already escaped.
function listHTML(label, rows) {
  return `<div class="bt-list"><ul class="acme-list" aria-label="${th(label)}">${rows.map((r) => {
    const tag = r.href ? "a" : r.action ? "button" : "div";
    return `<li${r.key === undefined ? "" : ` data-key="${esc(r.key)}"`}><${tag} class="acme-list__row"${r.href ? ` href="${esc(r.href)}"` : r.action ? ` type="button" ${r.action}` : ""}>
      <span class="acme-list__body"><span class="acme-list__title">${r.title}</span><span class="acme-list__meta">${r.meta}</span></span>
      <span class="acme-list__value${r.cls || ""}">${r.value}${r.sub ? `<span class="bt-sub">${r.sub}</span>` : ""}</span>
    </${tag}></li>`;
  }).join("")}</ul></div>`;
}

const POSITION_WIDTHS = [21, 15, 11, 11, 11, 12, 11, 8];
const positionHead = (...keys) => [...keys, null].map((key, i) => [key, POSITION_WIDTHS[i], i > 1]);
const instrumentCell = (symbol, name) =>
  `<td><a class="bt-row-btn" href="${esc(marketHref(symbol))}"><span class="mono">${esc(symbol)}</span><span class="bt-row-name"><bdi>${esc(name)}</bdi></span></a></td>`;
const closeButton = (symbol, kind, key = "side.close", disabled = false) =>
  `<button type="button" class="acme-btn acme-btn--secondary acme-btn--sm" ${act("close-" + kind, symbol)}${
    key === "side.close" ? ` aria-label="${esc(`${t(key)} ${symbol}`)}"` : ""}${disabled ? " disabled" : ""}>${th(key)}</button>`;
const numCell = (v, sub = "", cls = "") =>
  `<td class="acme-table__num${cls}">${v}${sub && `<span class="bt-sub">${sub}</span>`}</td>`;
const levText = (n) => `${t("stat.leverage")} ${lev(n)}`;

// One section of the portfolio: count, then table + list, or the empty note.
function renderPositions({ meta, body, title, empty, items, head, cells, row }) {
  $(meta).textContent = items.length ? t("positions.meta", { count: items.length }) : "";
  setHTML($(body), !items.length ? emptyHTML(empty)
    : tableHTML(title, head, items.map((p) => `<tr data-key="${esc(p.symbol)}">${instrumentCell(p.symbol, p.name)}${cells(p)}</tr>`)) +
      listHTML(title, items.map((p) => ({
        key: p.symbol, href: marketHref(p.symbol), title: `<span class="mono">${esc(p.symbol)}</span>`,
        value: fmt.money(p.unrealizedPL, { signed: true }), cls: plClass(p.unrealizedPL), ...row(p),
      }))));
}

function renderPortfolio() {
  if (!portfolio) return;
  const plCell = (p, sub) => numCell(fmt.money(p.unrealizedPL, { signed: true }), sub, plClass(p.unrealizedPL));
  const sideCell = (text, sub) => `<td>${esc(text)}<span class="bt-sub">${esc(sub)}</span></td>`;
  const closeCell = (p, kind, disabled) => `<td class="acme-table__num">${closeButton(p.symbol, kind, "side.close", disabled)}</td>`;

  renderPositions({
    meta: "spot-meta", body: "spot-body", title: "summary.spot", empty: "positions.spotEmpty",
    items: portfolio.holdings || [],
    head: positionHead("positions.colInstrument", "ticket.quantity", "holding.avgCost", "ticket.price", "positions.colToday", "holding.value", "positions.colOpenPL"),
    cells: (h) => {
      const inst = stocks[h.symbol] || { kind: "spot" };
      const today = inst.changePct ?? 0;
      return `<td>${qtyText(inst, h.shares)}${h.reserved > 0 ? `<span class="bt-sub">${th("holding.inOrders", { count: qtyText(inst, h.reserved) })}</span>` : ""}</td>` +
        numCell(quote(inst, h.avgCost)) + numCell(quote(inst, h.price)) + numCell(fmt.pct(today), "", plClass(today)) +
        numCell(fmt.money(h.marketValue)) + plCell(h, fmt.pct(h.unrealizedPLPct)) + closeCell(h, "spot", !(h.available > 0));
    },
    row: (h) => ({ meta: `${qtyText(stocks[h.symbol], h.shares)} · ${fmt.money(h.marketValue)}`, sub: fmt.pct(h.unrealizedPLPct) }),
  });

  renderPositions({
    meta: "fut-meta", body: "futures-body", title: "positions.futuresTitle", empty: "positions.futuresEmpty",
    items: portfolio.positions || [],
    head: positionHead("positions.colContract", "positions.colSide", "positions.colEntry", "positions.colMark", "perp.colLiq", "holding.margin", "positions.colOpenPL"),
    cells: (p) => {
      const inst = stocks[p.symbol] || { kind: "future" };
      return sideCell(`${sideLabel(p.direction)} ${fmt.int(p.contracts)}`, [p.leverage && levText(p.leverage),
          inst.daysToExpiry !== undefined && t("stat.days", { count: inst.daysToExpiry })].filter(Boolean).join(" · ")) +
        numCell(quote(inst, p.entry)) + numCell(quote(inst, p.mark)) +
        numCell(quote(inst, p.liquidationPrice)) +
        numCell(fmt.money(p.margin), `${th("stat.notional")} ${fmt.money(p.notional)}`) +
        plCell(p, fmt.pct(p.unrealizedPLPct)) + closeCell(p, "future");
    },
    row: (p) => {
      const inst = stocks[p.symbol] || { kind: "future" };
      return { meta: esc(`${sideLabel(p.direction)} ${fmt.int(p.contracts)}${p.leverage ? ` · ${lev(p.leverage)}` : ""} · ${t("perp.colLiq")} ${quote(inst, p.liquidationPrice)}`), sub: fmt.pct(p.unrealizedPLPct) };
    },
  });

  renderPositions({
    meta: "perps-meta", body: "perps-body", title: "perp.title", empty: "perp.empty",
    items: portfolio.perpPositions || [],
    head: positionHead("positions.colContract", "positions.colSide", "positions.colEntry", "positions.colMark", "perp.colLiq", "holding.margin", "perp.colPL"),
    cells: (p) => {
      const inst = stocks[p.symbol] || { kind: "perp" };
      return sideCell(`${sideLabel(p.direction)} ${qtyText(inst, p.quantity)}`, levText(p.leverage)) +
        numCell(quote(inst, p.entry)) + numCell(quote(inst, p.mark)) + numCell(quote(inst, p.liquidationPrice)) +
        numCell(fmt.money(p.margin), `${th("perp.colFunding")} ${fmt.money(p.funding, { signed: true })}`) +
        plCell(p, fmt.pct(p.roePct)) + closeCell(p, "perp");
    },
    row: (p) => {
      const inst = stocks[p.symbol] || { kind: "perp" };
      return { meta: esc(`${sideLabel(p.direction)} ${qtyText(inst, p.quantity)} · ${lev(p.leverage)} · ${t("perp.colLiq")} ${quote(inst, p.liquidationPrice)}`), sub: fmt.pct(p.roePct) };
    },
  });

  renderPositions({
    meta: "fx-meta", body: "fx-body", title: "fx.title", empty: "fx.empty",
    items: portfolio.fxPositions || [],
    head: positionHead("fx.colPair", "positions.colSide", "positions.colEntry", "fx.colRate", "fx.colStopOut", "holding.margin", "perp.colPL"),
    cells: (p) => {
      const inst = stocks[p.symbol] || { kind: "fx", priceDecimals: 5 };
      return sideCell(`${sideLabel(p.direction)} ${fmt.int(p.quantity)}`, `${t("fx.lot", { count: p.lots })} · ${levText(p.leverage)}`) +
        numCell(quote(inst, p.entry)) + numCell(quote(inst, p.mark)) + numCell(quote(inst, p.liquidationPrice)) +
        numCell(fmt.money(p.margin), `${th("fx.colSwap")} ${fmt.money(p.swap, { signed: true })}`) +
        plCell(p, `${th("fx.pips", { count: p.pips })} · ${fmt.pct(p.roePct)}`) + closeCell(p, "fx");
    },
    row: (p) => {
      const inst = stocks[p.symbol] || { kind: "fx", priceDecimals: 5 };
      return { meta: esc(`${sideLabel(p.direction)} ${fmt.int(p.quantity)} · ${lev(p.leverage)} · ${t("fx.colStopOut")} ${quote(inst, p.liquidationPrice)}`), sub: fmt.pct(p.roePct) };
    },
  });
}

// --- order history ------------------------------------------------------
// What a row says, shared by the table and the compact list.
function describeOrder(o) {
  const realized = `<span class="${plClass(o.realizedPL).trim()}">${th("orders.realized", { amount: fmt.money(o.realizedPL, { signed: true }) })}</span>`;
  const status = o.action === "liquidation" ? "perp.liquidated" : o.action === "stopout" ? "fx.stoppedOut"
    : o.status === "cancelled" ? "orders.cancelled" : o.status === "rejected" ? "orders.rejected" : "orders.filled";
  let label, total;
  if (o.kind === "perp" || o.kind === "fx") {
    label = (o.action === "liquidation" ? t("perp.liquidated") : o.action === "stopout" ? t("fx.stoppedOut")
      : sideLabel(o.action === "close" ? "close" : o.direction))
      + " · " + lev(o.leverage);
    total = o.action === "open" ? th("positions.margin", { amount: fmt.money(o.margin) }) : realized;
  } else if (o.kind === "future") {
    label = o.action === "liquidation" ? t("perp.liquidated") : sideLabel(o.action === "close" ? "close" : o.direction);
    total = o.action !== "open" ? realized : th("positions.margin", { amount: fmt.money(o.margin) });
  } else {
    label = sideLabel(o.side) + (o.type && o.type !== "market" ? " · " + t(TYPE_LABEL[o.type]) : "");
    total = o.status === "filled" ? fmt.money(o.total) : "—";
  }
  const inst = stocks[o.symbol] || { kind: o.kind || "spot" };
  return {
    label, total, status, inst,
    count: qtyText(inst, o.kind === "future" ? o.contracts : o.quantity),
    price: o.price === undefined ? "—" : quote(inst, o.price),
  };
}

function orderRow(o) {
  const d = describeOrder(o);
  // Liquidations and stop-outs get a plain badge, not "Filled".
  const badge = d.status === "orders.filled"
    ? `<span class="acme-badge acme-badge--success">${ICON_CHECK}${th(d.status)}</span>`
    : `<span class="acme-badge">${th(d.status)}</span>`;
  return `<tr>
    <td class="bt-muted">${fmt.time(o.timestamp)}</td>
    ${orderCell(d.label, o.symbol, esc(d.inst.name || ""))}
    ${numCell(d.count)}${numCell(d.price)}${numCell(d.total)}
    ${numCell(o.fee === undefined ? "—" : fmt.money(o.fee), o.liquidity ? th(LIQ_LABEL[o.liquidity]) : "")}
    <td>${badge}</td>
  </tr>`;
}

function renderOrders() {
  const shown = orders.slice(0, HISTORY_ROWS);
  $("orders-meta").textContent = !orders.length ? ""
    : orders.length > shown.length ? t("orders.metaLatest", { shown: shown.length, count: orders.length })
    : t("orders.meta", { count: orders.length });
  setHTML($("orders-body"), !shown.length ? emptyHTML("orders.empty") : tableHTML("orders.title",
    [["orders.colTime", 12], ["orders.colOrder", 23], ["orders.colQty", 12, 1], ["orders.colFill", 14, 1], ["orders.colTotal", 16, 1], ["orders.colFee", 10, 1], ["orders.colStatus", 13]],
    shown.map(orderRow)) + listHTML("orders.title", shown.map((o) => {
      const d = describeOrder(o);
      return {
        title: `${esc(d.label)} ${esc(d.count)} <span class="mono">${esc(o.symbol)}</span>`,
        meta: `${th(d.status)} · ${esc(d.price)} · ${fmt.time(o.timestamp)}`,
        value: d.total,
      };
    })));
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
    offline = false;
    checkAlerts();

    renderHeader();
    renderPortfolio();
    renderOpenOrders();
    renderOrders();

    if (route.symbol && !stocks[route.symbol]) { history.replaceState(null, "", "#trade"); applyRoute(); }
    if (!selected) selectStock(route.symbol || s[0]?.symbol);
    else { renderMarketList(); renderChart(); renderDepth(); renderTicket(); }
  } catch (err) {
    console.error("refresh failed:", err);
    setUpdated(t("header.offline"));
    // Said once per outage: compact screens have no "updated" line to show it.
    if (!offline) toast(t("header.offline"), true);
    offline = true;
  }
}

async function loadFees() {
  try {
    FEES = await fetch("/api/fees").then((r) => r.json());
  } catch (err) {
    console.error("fee schedule unavailable, using defaults:", err);
  }
}

// Every click on re-rendered markup, by its data-act (see act()).
const ACTIONS = {
  market: openMarket,
  star: toggleFavorite,
  interval: setChartInterval,
  limit: (price) => limitAt(Number(price)),
  "remove-alert": removeAlert,
  cancel: (id) => cancelOrder(Number(id)),
  "ask-cancel": (id) => askCancel(Number(id)),
  "close-spot": (symbol) => askClose(symbol, "spot"),
  "close-future": (symbol) => askClose(symbol, "future"),
  "close-perp": (symbol) => askClose(symbol, "perp"),
  "close-fx": (symbol) => askClose(symbol, "fx"),
};

async function init() {
  // Independent of each other, so one round trip rather than a chain of them.
  await Promise.all([initI18n(), loadFees()]);
  applyStaticText();
  renderPrefs();
  renderAssetClasses();
  renderFooter();
  $("search").addEventListener("input", (e) => {
    searchTerm = e.target.value;
    renderMarketList();
  });
  $("asset-class").addEventListener("change", (e) => {
    assetFilter = e.target.value;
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
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (el) ACTIONS[el.dataset.act]?.(el.dataset.arg);
  });
  $("open-ticket").addEventListener("click", openTicket);
  $("ticket-sheet").addEventListener("close", closeTicket);
  for (const d of document.querySelectorAll("dialog")) {
    d.addEventListener("close", () => { if (d.contains($("toast"))) document.body.append($("toast")); });
  }
  // Browsers without closedby (Safari) still close the sheet on a tap outside.
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const sheet = $("ticket-sheet");
    const outside = (e) => e.clientY < sheet.getBoundingClientRect().top;
    let pressed = false;
    sheet.addEventListener("pointerdown", (e) => { pressed = outside(e); });
    sheet.addEventListener("pointerup", (e) => { if (pressed && outside(e)) sheet.close(); });
  }
  // Scroll is handled in applyRoute(): the page keeps one document for every
  // view, so the browser's own restoration lands on the wrong one.
  history.scrollRestoration = "manual";
  window.addEventListener("hashchange", applyRoute);
  compact.addEventListener("change", () => { closeTicket(); renderPrefs(); });
  window.addEventListener("resize", fitSummaries, { passive: true });
  applyRoute();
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

showView();
document.addEventListener("DOMContentLoaded", init);
