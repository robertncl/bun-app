# BunTrade — Multi-Asset Trading Platform (MVP)

A paper-trading platform built with the [Bun](https://bun.sh) runtime. It serves a
single-page trading dashboard backed by a simulated live market and a REST API for
trading **stocks, crypto, commodities and derivatives** against an in-memory portfolio.

> ⚠️ **This is a simulation.** Prices are randomly generated, no real money or
> brokerage is involved, and all state is held in memory (it resets on restart).
> It is a learning/demo MVP, not a real trading system.

## Features

- **Live market** — 56 instruments whose prices random-walk every 2 seconds at realistic
  daily volatility (BTC ≈ 3.5%/day, AAPL ≈ 1.2%/day), each with
  day open/high/low, volume and a rolling price history, across four asset classes:
  - **Stocks** (12 equities) — traded spot in whole shares.
  - **Crypto** (11 coins: BTC, ETH, SOL, BNB, XRP, DOGE, ADA, AVAX, LINK, DOT, LTC) — traded
    spot in **fractions**. Each coin has a lot size (`step`, e.g. 0.00001 BTC) and its own
    quote precision (`priceDecimals`, e.g. 5 for DOGE); the ticket offers 25/50/75%/Max of
    buying power, and volume is counted in coins.
  - **Commodities** (10) — gold, silver, crude (WTI/Brent), natural gas, copper, and
    agricultural products (wheat, corn, coffee, sugar) — also traded spot.
  - **Derivatives** (9 futures) — metals, energy, grains and equity-index contracts.
  - **Perpetuals** (4) and **Forex** (10 currency pairs) — see below.
- **Spot trading** — buy/sell instruments outright and hold long-only. Market orders fill
  instantly and **cross the spread**: buys at the best ask, sells at the best bid.
- **Watchlist & price alerts** — star any market (☆/★) to pin it under a **Favorites** tab, and
  set one-shot price alerts on any market ("SOL rises to $170" / "falls to $150" — the
  direction follows the target's side of the market). Markets with an alert show a bell; when
  the price reaches it you get a toast, plus a browser notification if you allowed them and
  the tab is in the background. Both are kept in this browser (per viewer), not on the shared
  account.
- **Forex** — 7 majors (EURUSD, GBPUSD, USDJPY, USDCHF, AUDUSD, USDCAD, NZDUSD) and 3 crosses
  (EURGBP, EURJPY, GBPJPY), traded the way retail FX brokers offer them: on margin up to
  **50×** (default 30×), long or short, in units of the base currency (1,000 = a micro lot,
  100,000 = a standard lot), quoted to fractional pips with sub-pip spreads and **no
  commission** — the spread is the cost. P&L accrues in the quote currency and is converted to
  USD (USDJPY P&L is in yen). Crosses are derived from their USD legs, so EURGBP is always
  EURUSD ÷ GBPUSD. A position is **stopped out at a 50% margin level** (closed at market, the
  remaining equity returned), and a daily **swap** at the 21:00 UTC rollover pays or charges
  the two currencies' interest-rate difference (triple on Wednesdays). Rates are never
  converted by the display currency.
- **Perpetual futures** — BTC-PERP, ETH-PERP, SOL-PERP, DOGE-PERP: no expiry, sized in coins,
  priced off the spot index plus a small mean-reverting premium. Pick **1–50× leverage** per
  position on **isolated margin** (initial margin = notional ÷ leverage, maintenance 0.5%).
  Every position has a liquidation price; if the mark reaches it the position is
  **liquidated** and its margin lost. **Funding** settles hourly (premium-based, capped at
  ±0.05%): when the perp trades above its index, longs pay shorts. The trade screen shows
  mark, index, funding rate with a countdown and an estimated liquidation price.
- **Limit & stop orders** (spot) — a limit that crosses the book fills at once at the touch;
  otherwise it rests and its cash (buys) or units (sells) are **reserved**, so they can't be
  spent twice. Stops are stop-market orders that trigger when the touch reaches the stop
  price. Resting orders are matched every tick (limits fill at their price, triggered stops
  at the touch), appear under **Open orders** with Cancel, and toast when they fill.
  Clicking a price in the order book pre-fills a limit order there.
- **Maker/taker fees** — spot **0.10% taker / 0.08% maker**, futures 0.05% / 0.02%, charged in
  USD on every fill (market orders, marketable limits and triggered stops are takers; resting
  limits that fill are makers). Funds checks and buy reservations include the fee; the ticket
  shows the fee and its rate, history shows each fill's fee and liquidity, and the summary
  tracks **Fees paid**. Realized P&L is reported gross, with fees separate.
- **Order book & trade tape** — every quote carries a bid/ask spread scaled to the
  instrument's volatility (BTC ≈ 1.75 bp, never under one price tick). The trade screen
  shows an order book (8 levels a side, cumulative depth bars, spread row; synthetic depth
  that's stable within a tick) and a recent-trades tape where your own fills are marked
  "You".
- **Derivatives trading** — cash-settled futures that trade on **margin** (leverage =
  1 ⁄ margin rate), can be held **long _or_ short**, and are **marked to market**
  continuously. Each contract controls a `multiplier` of the underlying, so notional =
  price × multiplier and only a fraction is locked as margin. Margin is isolated: a position
  whose equity falls to the maintenance margin (0.5% of notional) is **liquidated** and its
  margin lost, so a loss never exceeds the margin. Positions can be opened,
  added to, partially closed, fully closed, or flipped from one side to the other.
- **Trading dashboard** — a searchable market list with an asset-class filter and
  favorites, a **candlestick chart** for the selected symbol (1m / 5m / 15m / 1h / 4h,
  with volume; rising candles hollow, falling solid, so direction never relies on colour;
  three days of history, interval remembered per browser), and a ticket that adapts to the
  instrument: buy/sell with an estimated cost for spot, or long/short with margin and
  notional for futures. It says so before you submit when an order needs more cash or
  units than you have.
- **Three views, desktop and phone** — Trade, Portfolio and Orders each have their own
  address (`#trade/AAPL`, `#portfolio`, `#orders`). Below 640px the app uses a bottom tab
  bar, a screen per market with the ticket in a bottom sheet, and lists in place of tables.
- **Paper portfolio** — a single account seeded with **$100,000**. Tracks cash, spot
  holdings (with average cost), open futures positions (entry, mark, margin, leverage,
  open P&L), margin used, and combined realized / unrealized P&L. Equity rolls up cash,
  spot value, locked margin and open derivative P&L.
- **10 languages, 20 display currencies** — English, 中文（简体）, हिन्दी, Español,
  العربية (right-to-left), Français, বাংলা, Português (Brasil), Русский and Bahasa
  Indonesia, picked from the browser language on first visit. All numbers, dates and
  plurals are formatted with `Intl` for the chosen locale. A currency picker converts
  every amount for display (`/api/fx` — live from the forex pairs where the platform trades one, fixed indicative rates otherwise); the account itself
  stays in USD and orders always settle in USD. Index futures stay in index points.
  Both choices are remembered per browser.
- **No build step, no runtime dependencies** — vanilla JS/CSS front end served straight
  from `public/`; charts are hand-rendered SVG.

## Project Structure

```
bun-app
├── src
│   └── index.js          # Bun server: market simulation, portfolio, order engine, API
├── public
│   ├── index.html        # Markup for the three views
│   ├── acme/             # ACME design system: tokens, components, fonts (copied, don't edit)
│   ├── app.js            # Front-end controller (polling, rendering, trading)
│   ├── i18n.js           # Locale loading, t() with plurals, Intl/currency formatting
│   ├── locales/          # One JSON message catalog per language (en.json is the source)
│   └── style.css         # App layout on top of the ACME design system
├── tests
│   └── index.test.js     # API + trading-engine tests
├── package.json
└── README.md
```

## Getting Started

```sh
bun install
bun run src/index.js      # or: bun run dev   (hot reload)
```

The server starts on http://localhost:3000 and accepts connections from this machine only:
there is no login, so anyone who can reach the port can trade on the account. To open it to
your network (another computer, a phone), set the address to listen on:

```sh
BIND_ADDRESS=0.0.0.0 bun run src/index.js
```

The Docker image sets this already. Publish its port with `-p 127.0.0.1:3000:3000` to keep
the container private to your machine.

To block DNS-rebinding attacks, the API only answers requests addressed to `localhost` or an
IP address. If you serve it under another name (a domain, a LAN hostname, a proxy that
forwards the original `Host`), list that name in `ALLOWED_HOSTS`:

```sh
ALLOWED_HOSTS=trade.example.com,my-pc.local bun run src/index.js
```

## API

| Method | Endpoint               | Description                                              |
| ------ | ---------------------- | -------------------------------------------------------- |
| GET    | `/api/health`          | Liveness probe — `{ "status": "ok" }`.                   |
| GET    | `/api/stocks`          | Spot instruments (equities, crypto, commodities) with price, change and sparkline. |
| GET    | `/api/stocks/:symbol`  | One instrument with full price `history` (case-insensitive). |
| GET    | `/api/orderbook/:symbol` | `{ bid, ask, spread, asks[], bids[] }`, each level `{ price, size, total }` (cumulative). `depth` 1–50 (default 15). |
| GET    | `/api/trades/:symbol`  | Recent prints, newest first: `{ price, size, side, time, own? }`. `limit` 1–50 (default 30). |
| GET    | `/api/candles/:symbol` | OHLCV candles, oldest first. `interval` = `1m` (default) / `5m` / `15m` / `1h` / `4h`; `limit` 1–300 (default 100). |
| GET    | `/api/futures`         | Futures contracts with `multiplier`, `marginRate`, `leverage`, `notional` and `marginPerContract`. |
| GET    | `/api/portfolio`       | Cash, holdings, futures positions, margin used, equity and realized/unrealized P&L. |
| GET    | `/api/orders`          | Executed orders (spot and futures), newest first.       |
| POST   | `/api/orders`          | Place a spot order: `{ symbol, side, quantity, type?, price?, stopPrice? }`. `type` = `market` (default) / `limit` (`price`) / `stop` (`stopPrice`). Resting orders return `status: "open"`. |
| GET    | `/api/orders/open`     | Resting limit/stop orders, newest first, with what each has `reserved`. |
| POST   | `/api/orders/cancel`   | `{ id }` — cancel a resting order and release its reservation. |
| POST   | `/api/futures/orders`  | Open/add a futures position (long/short).                |
| POST   | `/api/futures/close`   | Close a futures position (all, or `contracts` of it).    |
| GET    | `/api/perps`           | Perpetual contracts with `markPrice`, `indexPrice`, `fundingRate` (hourly), `nextFundingTime`, `maxLeverage`, `maintenanceMarginRate`. |
| POST   | `/api/perps/orders`    | `{ symbol, direction, quantity, leverage? }` — open/add/reduce/flip a perp position (leverage 1–50, default 10; adding keeps the position's). |
| POST   | `/api/perps/close`     | `{ symbol, quantity? }` — close all or part of a perp position. |
| GET    | `/api/forex`           | Currency pairs with `base`, `quote`, `pipSize`, `lotSize`, `baseUSD` / `quoteUSD` (USD per unit), `swapLong` / `swapShort` (annual), `nextRollover`, `maxLeverage`, `stopOutLevel`. |
| POST   | `/api/forex/orders`    | `{ symbol, direction, quantity, leverage? }` — quantity in base units, multiples of 1,000 (leverage 1–50, default 30). |
| POST   | `/api/forex/close`     | `{ symbol, quantity? }` — close all or part of a forex position. |
| GET    | `/api/fees`            | Fee schedule: `{ spot: { maker, taker }, futures: { maker, taker } }` (fractions of notional). |
| GET    | `/api/fx`              | Display-currency rates per 1 USD (`{ base, indicative, rates }`): live from the forex pairs where one exists, otherwise fixed indicative rates. |

Error responses are `{ "error": "<English message>", "code": "<stable_code>" }`; the UI
shows the translation for `code` (see the `error.*` keys in `public/locales/`).

### Adding a language

Copy `public/locales/en.json` to `public/locales/<code>.json`, translate the values
(keep `{placeholders}`; plural entries are keyed by `Intl.PluralRules` category), and add
the locale to `LOCALES` in `public/i18n.js` and to the list in the catalog test.
`bun test` fails if a catalog is missing keys or drops a placeholder.

### Placing a spot order

```sh
curl -X POST http://localhost:3000/api/orders \
  -H "Content-Type: application/json" \
  -d '{ "symbol": "AAPL", "side": "buy", "quantity": 10 }'
```

```json
{
  "order": { "id": 1, "kind": "spot", "symbol": "AAPL", "side": "buy", "quantity": 10, "price": 195.2, "total": 1952 },
  "portfolio": { "cash": 98048, "equity": 100000, "holdings": [ ... ], "positions": [] }
}
```

Spot orders are rejected with HTTP `400` for an unknown symbol, a futures symbol (use the
derivatives endpoints), an invalid side, a non-positive/fractional quantity, insufficient
funds (buy), or insufficient shares (sell).

### Trading a future

```sh
# Go long 2 crude-oil contracts (only the margin is locked, not the full notional)
curl -X POST http://localhost:3000/api/futures/orders \
  -H "Content-Type: application/json" \
  -d '{ "symbol": "CL", "direction": "long", "contracts": 2 }'

# Later, close one of them
curl -X POST http://localhost:3000/api/futures/close \
  -H "Content-Type: application/json" \
  -d '{ "symbol": "CL", "contracts": 1 }'
```

```json
{
  "order": { "id": 2, "kind": "future", "symbol": "CL", "action": "open", "direction": "long", "contracts": 2, "price": 78.6, "margin": 11004 },
  "portfolio": { "cash": 88996, "marginUsed": 11004, "derivativesPL": 0, "equity": 100000, "positions": [ { "symbol": "CL", "direction": "long", "contracts": 2, "entry": 78.6, "mark": 78.6, "leverage": 14, "margin": 11004, "unrealizedPL": 0 } ] }
}
```

Futures orders are rejected with HTTP `400` for an unknown contract, an invalid direction
(must be `long`/`short`), a non-positive/fractional contract count, or insufficient
margin. An order opposite an existing position offsets it (and may flip the side); a
close never flips. Auto-settlement at expiry is intentionally out of scope for this MVP.

## Testing

```sh
bun test
```

The suite covers static serving, directory-traversal protection, every API endpoint, the
spot order engine (fills, P&L bookkeeping, validation), commodities, and the derivatives
engine (margin locking, long/short, partial close, and the rejection paths).

## Vulnerability Scanning

This project includes **Trivy** scanning for Docker image vulnerabilities.

**Local scan** (requires Docker and Trivy):
```sh
./scan-image.sh              # Show summary
./scan-image.sh --strict     # Fail on HIGH/CRITICAL
./scan-image.sh --json       # Output JSON
```

## Continuous Integration

GitHub Actions installs dependencies, runs `bun test`, and verifies the server boots
on push/PR. See `.github/workflows/build.yaml`.

## Roadmap / non-goals

Out of scope for this MVP but natural next steps: persistence (DB), authentication and
multi-user accounts, limit/stop orders, an order book and partial fills, a real
market-data feed, options (calls/puts), and futures auto-settlement and roll at expiry.

## Contributing

Issues and pull requests welcome.
