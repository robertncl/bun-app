import { startServer, testing, isAllowedHost } from '../src/index.js';
import { describe, test, expect, beforeAll, afterAll } from "bun:test";

let server;
let port;

beforeAll(() => {
  server = startServer(0);   // any free port
  port = server.port;
});

afterAll(() => {
  if (server?.stop) server.stop();
});

function api(path, options) {
  return fetch(`http://localhost:${port}${path}`, options);
}

function postOrder(body) {
  return api('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postFuture(body) {
  return api('/api/futures/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function closeFuture(body) {
  return api('/api/futures/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// `actual` is `exact` rounded to cents, so it may be a full half cent away.
// toBeCloseTo(exact, 2) allows strictly less than that and fails whenever a
// random price lands on the boundary (3511.50 × 0.05 = 175.575 → 175.58).
function expectCents(actual, exact) {
  expect(Math.abs(actual - exact)).toBeLessThanOrEqual(0.005 + 1e-6);
}

describe('Static site', () => {
  test('GET / returns the trading UI', async () => {
    const res = await api('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('BunTrade');
  });

  test('directory traversal is blocked', async () => {
    const res = await api('/../package.json');
    expect([403, 404]).toContain(res.status);
  });

  test('static files carry an ETag, must revalidate, and answer 304 when unchanged', async () => {
    const res = await api('/app.js');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    const etag = res.headers.get('etag');
    expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    await res.arrayBuffer();

    const again = await api('/app.js', { headers: { 'If-None-Match': etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect((await again.arrayBuffer()).byteLength).toBe(0);
    // Security headers still apply to a 304.
    expect(again.headers.get('x-content-type-options')).toBe('nosniff');

    const stale = await api('/app.js', { headers: { 'If-None-Match': 'W/"0-0"' } });
    expect(stale.status).toBe(200);
  });
});

describe('Compression', () => {
  const raw = (path, encoding) =>
    api(path, { headers: encoding === undefined ? {} : { 'Accept-Encoding': encoding }, decompress: false });

  test('gzips large API and static responses when the client accepts gzip', async () => {
    for (const path of ['/api/stocks', '/app.js']) {
      const res = await raw(path, 'gzip, deflate, br');
      expect(res.headers.get('content-encoding')).toBe('gzip');
      expect(res.headers.get('vary')).toContain('Accept-Encoding');
      const gz = new Uint8Array(await res.arrayBuffer());
      const unzipped = new TextDecoder().decode(Bun.gunzipSync(gz));
      const plain = await (await raw(path, 'identity')).text();
      // Prices move between requests, so the API body is checked for shape;
      // the static file must round-trip exactly.
      if (path === '/app.js') expect(unzipped).toBe(plain);
      else expect(JSON.parse(unzipped).length).toBe(JSON.parse(plain).length);
      expect(gz.byteLength).toBeLessThan(plain.length / 3);
    }
  });

  test('sends identity when gzip is not accepted, refused with q=0, or the body is small', async () => {
    for (const encoding of ['identity', 'br', 'gzip;q=0', '*;q=0']) {
      const res = await raw('/api/stocks', encoding);
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(Array.isArray(await res.json())).toBe(true);
    }
    const small = await raw('/api/health', 'gzip');
    expect(small.headers.get('content-encoding')).toBeNull();
    expect((await small.json()).status).toBe('ok');
  });

  test('a wildcard Accept-Encoding allows gzip', async () => {
    const res = await raw('/api/stocks', '*');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    await res.arrayBuffer();
  });
});

describe('Quote feed cache', () => {
  const FEEDS = { '/api/stocks': 'AAPL', '/api/futures': 'ES', '/api/perps': 'BTC-PERP', '/api/forex': 'EURUSD' };
  const get = async (path, encoding) => {
    const res = await api(path, { headers: { 'Accept-Encoding': encoding } });
    return { res, list: await res.json() };
  };

  test('gzip and identity clients get the same instruments and headers', async () => {
    for (const path of Object.keys(FEEDS)) {
      const gz = await get(path, 'gzip');
      const id = await get(path, 'identity');
      expect(gz.res.headers.get('content-encoding')).toBe('gzip');
      expect(id.res.headers.get('content-encoding')).toBeNull();
      for (const { res } of [gz, id]) {
        expect(res.headers.get('vary')).toBe('Accept-Encoding');
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      }
      const symbols = (l) => l.map((q) => q.symbol);
      expect(symbols(gz.list)).toEqual(symbols(id.list));
      expect(gz.list.length).toBeGreaterThan(0);
    }
  });

  test('a price change shows up in the very next response, in both encodings', async () => {
    for (const [path, symbol] of Object.entries(FEEDS)) {
      const { price: original, priceDecimals } = await (await api('/api/stocks/' + symbol)).json();
      for (const encoding of ['gzip', 'identity', 'gzip', 'identity']) {
        const { list: old } = await get(path, encoding);   // make sure a cached copy exists
        const price = Number((old.find((q) => q.symbol === symbol).price * 1.001).toFixed(priceDecimals));
        testing.setPrice(symbol, price);
        const { list } = await get(path, encoding);
        expect(list.find((q) => q.symbol === symbol).price).toBe(price);
      }
      testing.setPrice(symbol, original);
    }
  });
});

describe('Market data', () => {
  test('GET /api/health returns ok', async () => {
    const res = await api('/api/health');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
  });

  test('GET /api/stocks returns an array of quotes', async () => {
    const res = await api('/api/stocks');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThan(0);
  });

  test('each quote has the required fields', async () => {
    const data = await (await api('/api/stocks')).json();
    const q = data[0];
    expect(typeof q.symbol).toBe('string');
    expect(typeof q.name).toBe('string');
    expect(typeof q.price).toBe('number');
    expect(typeof q.change).toBe('number');
    expect(typeof q.changePct).toBe('number');
    expect(Array.isArray(q.spark)).toBe(true);
  });

  test('GET /api/stocks/:symbol returns one quote with history', async () => {
    const res = await api('/api/stocks/aapl'); // case-insensitive
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.symbol).toBe('AAPL');
    expect(data.name).toBe('Apple Inc.');
    expect(Array.isArray(data.history)).toBe(true);
    expect(data.history.length).toBeGreaterThan(1);
  });

  test('GET /api/stocks/:unknown returns 404', async () => {
    const res = await api('/api/stocks/NOPE');
    expect(res.status).toBe(404);
  });

  test('unknown API route returns 404', async () => {
    const res = await api('/api/unknown');
    expect(res.status).toBe(404);
  });
});

describe('Portfolio', () => {
  test('starts with the seed cash balance', async () => {
    const data = await (await api('/api/portfolio')).json();
    expect(typeof data.cash).toBe('number');
    expect(typeof data.equity).toBe('number');
    expect(data.startingCash).toBe(100000);
    expect(Array.isArray(data.holdings)).toBe(true);
  });
});

describe('Trading', () => {
  test('a buy order debits cash and opens a position', async () => {
    const before = await (await api('/api/portfolio')).json();

    const res = await postOrder({ symbol: 'AAPL', side: 'buy', quantity: 10 });
    expect(res.status).toBe(200);
    const { order, portfolio } = await res.json();

    expect(order.side).toBe('buy');
    expect(order.symbol).toBe('AAPL');
    expect(order.quantity).toBe(10);
    expect(order.total).toBeCloseTo(order.price * 10, 2);

    // Cash pays the notional plus the taker fee.
    expectCents(order.fee, order.total * 0.001);
    expect(portfolio.cash).toBeCloseTo(before.cash - order.total - order.fee, 2);
    const held = portfolio.holdings.find((h) => h.symbol === 'AAPL');
    expect(held).toBeDefined();
    expect(held.shares).toBeGreaterThanOrEqual(10);
  });

  test('a sell order reduces the position', async () => {
    const before = await (await api('/api/portfolio')).json();
    const heldBefore = before.holdings.find((h) => h.symbol === 'AAPL');
    expect(heldBefore.shares).toBeGreaterThanOrEqual(4);

    const res = await postOrder({ symbol: 'AAPL', side: 'sell', quantity: 4 });
    expect(res.status).toBe(200);
    const { order, portfolio } = await res.json();

    expect(order.side).toBe('sell');
    const heldAfter = portfolio.holdings.find((h) => h.symbol === 'AAPL');
    expect(heldAfter.shares).toBe(heldBefore.shares - 4);
  });

  test('rejects a buy that exceeds available cash', async () => {
    const res = await postOrder({ symbol: 'AAPL', side: 'buy', quantity: 1_000_000_000 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/insufficient funds/i);
  });

  test('rejects selling shares that are not held', async () => {
    const res = await postOrder({ symbol: 'WMT', side: 'sell', quantity: 1 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/insufficient shares/i);
  });

  test('rejects an unknown symbol', async () => {
    const res = await postOrder({ symbol: 'NOPE', side: 'buy', quantity: 1 });
    expect(res.status).toBe(400);
  });

  test('rejects an invalid side', async () => {
    const res = await postOrder({ symbol: 'AAPL', side: 'hold', quantity: 1 });
    expect(res.status).toBe(400);
  });

  test('rejects non-positive and fractional quantities', async () => {
    expect((await postOrder({ symbol: 'AAPL', side: 'buy', quantity: 0 })).status).toBe(400);
    expect((await postOrder({ symbol: 'AAPL', side: 'buy', quantity: -5 })).status).toBe(400);
    expect((await postOrder({ symbol: 'AAPL', side: 'buy', quantity: 1.5 })).status).toBe(400);
  });

  test('rejects an invalid JSON body', async () => {
    const res = await api('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
  });

  test('GET /api/orders lists executed orders newest first', async () => {
    const data = await (await api('/api/orders')).json();
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThan(0);
    expect(data[0].timestamp).toBeGreaterThanOrEqual(data[data.length - 1].timestamp);
  });
});

describe('Commodities', () => {
  test('the spot feed includes commodities', async () => {
    const data = await (await api('/api/stocks')).json();
    const gold = data.find((q) => q.symbol === 'XAU');
    expect(gold).toBeDefined();
    expect(gold.assetClass).toBe('commodity');
    expect(gold.kind).toBe('spot');
  });

  test('a commodity trades like any other spot instrument', async () => {
    const res = await postOrder({ symbol: 'XAU', side: 'buy', quantity: 2 });
    expect(res.status).toBe(200);
    const { order, portfolio } = await res.json();
    expect(order.symbol).toBe('XAU');
    const held = portfolio.holdings.find((h) => h.symbol === 'XAU');
    expect(held).toBeDefined();
    expect(held.shares).toBeGreaterThanOrEqual(2);
  });
});

describe('Derivatives — futures', () => {
  test('GET /api/futures lists contracts with margin metadata', async () => {
    const res = await api('/api/futures');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
    const cl = data.find((q) => q.symbol === 'CL');
    expect(cl).toBeDefined();
    expect(cl.kind).toBe('future');
    expect(cl.assetClass).toBe('future');
    expect(typeof cl.multiplier).toBe('number');
    expect(typeof cl.marginRate).toBe('number');
    expect(cl.leverage).toBe(Math.round(1 / cl.marginRate));
    expect(cl.notional).toBeCloseTo(cl.price * cl.multiplier, 1);
    expect(cl.marginPerContract).toBeCloseTo(cl.price * cl.multiplier * cl.marginRate, 1);
  });

  test('futures do not appear in the spot feed', async () => {
    const spot = await (await api('/api/stocks')).json();
    expect(spot.find((q) => q.symbol === 'CL')).toBeUndefined();
  });

  test('the spot desk rejects a futures symbol', async () => {
    const res = await postOrder({ symbol: 'CL', side: 'buy', quantity: 1 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/derivatives/i);
  });

  test('opening a long locks margin and creates a position', async () => {
    const before = await (await api('/api/portfolio')).json();
    const res = await postFuture({ symbol: 'GC', direction: 'long', contracts: 1 });
    expect(res.status).toBe(200);
    const { order, portfolio } = await res.json();

    expect(order.kind).toBe('future');
    expect(order.action).toBe('open');
    expect(order.direction).toBe('long');
    expect(order.margin).toBeGreaterThan(0);

    const pos = portfolio.positions.find((p) => p.symbol === 'GC');
    expect(pos).toBeDefined();
    expect(pos.direction).toBe('long');
    expect(pos.contracts).toBe(1);

    // Opening locks margin (plus the taker fee) out of free cash; equity is
    // ~unchanged at entry apart from the fee.
    expect(portfolio.cash).toBeCloseTo(before.cash - order.margin - order.fee, 0);
    expect(portfolio.marginUsed).toBeCloseTo(order.margin, 0);
  });

  test('opening a short position is allowed', async () => {
    const res = await postFuture({ symbol: 'NG', direction: 'short', contracts: 2 });
    expect(res.status).toBe(200);
    const { portfolio } = await res.json();
    const pos = portfolio.positions.find((p) => p.symbol === 'NG');
    expect(pos).toBeDefined();
    expect(pos.direction).toBe('short');
    expect(pos.contracts).toBe(2);
  });

  test('closing a position realizes P&L and frees margin', async () => {
    const before = await (await api('/api/portfolio')).json();
    const res = await closeFuture({ symbol: 'GC' });
    expect(res.status).toBe(200);
    const { order, portfolio } = await res.json();
    expect(order.action).toBe('close');
    expect(portfolio.positions.find((p) => p.symbol === 'GC')).toBeUndefined();
    expect(portfolio.marginUsed).toBeLessThan(before.marginUsed);
  });

  test('a partial close reduces the contract count', async () => {
    await postFuture({ symbol: 'CL', direction: 'long', contracts: 3 });
    const res = await closeFuture({ symbol: 'CL', contracts: 1 });
    expect(res.status).toBe(200);
    const { portfolio } = await res.json();
    const pos = portfolio.positions.find((p) => p.symbol === 'CL');
    expect(pos).toBeDefined();
    expect(pos.contracts).toBe(2);
  });

  test('rejects an unknown futures contract', async () => {
    const res = await postFuture({ symbol: 'NOPE', direction: 'long', contracts: 1 });
    expect(res.status).toBe(400);
  });

  test('rejects an invalid direction', async () => {
    const res = await postFuture({ symbol: 'GC', direction: 'hold', contracts: 1 });
    expect(res.status).toBe(400);
  });

  test('rejects non-positive and fractional contract counts', async () => {
    expect((await postFuture({ symbol: 'GC', direction: 'long', contracts: 0 })).status).toBe(400);
    expect((await postFuture({ symbol: 'GC', direction: 'long', contracts: -2 })).status).toBe(400);
    expect((await postFuture({ symbol: 'GC', direction: 'long', contracts: 1.5 })).status).toBe(400);
  });

  test('rejects an order that exceeds available margin', async () => {
    const res = await postFuture({ symbol: 'ES', direction: 'long', contracts: 100000 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/margin/i);
  });

  test('closing with no open position is rejected', async () => {
    const res = await closeFuture({ symbol: 'ZW' });
    expect(res.status).toBe(400);
  });

  test('closing an unknown futures contract is rejected', async () => {
    const res = await closeFuture({ symbol: 'NOPE' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/unknown futures contract/i);
  });

  test('closing rejects non-positive and fractional contract counts', async () => {
    await postFuture({ symbol: 'SI', direction: 'long', contracts: 2 });
    expect((await closeFuture({ symbol: 'SI', contracts: 0 })).status).toBe(400);
    expect((await closeFuture({ symbol: 'SI', contracts: -1 })).status).toBe(400);
    expect((await closeFuture({ symbol: 'SI', contracts: 1.5 })).status).toBe(400);
  });

  test('an opposite-direction order larger than the position flips it', async () => {
    await postFuture({ symbol: 'HG', direction: 'long', contracts: 2 });
    const res = await postFuture({ symbol: 'HG', direction: 'short', contracts: 5 });
    expect(res.status).toBe(200);
    const { portfolio } = await res.json();
    const pos = portfolio.positions.find((p) => p.symbol === 'HG');
    expect(pos).toBeDefined();
    expect(pos.direction).toBe('short');
    expect(pos.contracts).toBe(3);
  });

  // Small grain contracts: the suite shares one account, and these lose money.
  describe('liquidation', () => {
    const position = async (symbol) =>
      (await (await api('/api/portfolio')).json()).positions.find((p) => p.symbol === symbol);
    const move = (symbol, price) => { testing.setPrice(symbol, price); testing.checkLiquidation(symbol); };

    for (const [direction, sign] of [['long', 1], ['short', -1]]) {
      test(`a ${direction} is liquidated at its liquidation price, losing exactly its margin`, async () => {
        const { portfolio: opened } = await (await postFuture({ symbol: 'ZC', direction, contracts: 2 })).json();
        const pos = opened.positions.find((p) => p.symbol === 'ZC');
        expect(Math.sign(pos.entry - pos.liquidationPrice)).toBe(sign);

        move('ZC', pos.liquidationPrice + sign * 0.01);
        expect(await position('ZC')).toBeDefined();

        move('ZC', pos.liquidationPrice - sign * 0.01);
        expect(await position('ZC')).toBeUndefined();
        const after = await (await api('/api/portfolio')).json();
        expect(after.cash).toBeCloseTo(opened.cash, 2);
        expect(after.realizedPL).toBeCloseTo(opened.realizedPL - pos.margin, 2);
        const [latest] = await (await api('/api/orders')).json();
        expect(latest).toMatchObject({ kind: 'future', symbol: 'ZC', action: 'liquidation', direction, contracts: 2, realizedPL: -pos.margin });
        testing.setPrice('ZC', 4.42);
      });
    }

    test('a price gap far past the liquidation price costs no more than the margin', async () => {
      const { portfolio: opened } = await (await postFuture({ symbol: 'ZW', direction: 'long', contracts: 1 })).json();
      move('ZW', 3);
      const after = await (await api('/api/portfolio')).json();
      expect(after.positions.find((p) => p.symbol === 'ZW')).toBeUndefined();
      expect(after.cash).toBeCloseTo(opened.cash, 2);
      testing.setPrice('ZW', 5.92);
    });

    test('a losing position short of liquidation can always be closed', async () => {
      const { portfolio: opened } = await (await postFuture({ symbol: 'ZW', direction: 'long', contracts: 1 })).json();
      const pos = opened.positions.find((p) => p.symbol === 'ZW');
      move('ZW', pos.liquidationPrice + 0.01);
      const res = await closeFuture({ symbol: 'ZW' });
      expect(res.status).toBe(200);
      // What's left of the margin (just above maintenance) comes back.
      expect((await res.json()).portfolio.cash).toBeGreaterThan(opened.cash);
      testing.setPrice('ZW', 5.92);
    });
  });

  test('portfolio exposes derivative summary fields', async () => {
    const data = await (await api('/api/portfolio')).json();
    expect(Array.isArray(data.positions)).toBe(true);
    expect(typeof data.marginUsed).toBe('number');
    expect(typeof data.derivativesPL).toBe('number');
  });

  test('rejects an invalid JSON body when opening a futures order', async () => {
    const res = await api('/api/futures/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/invalid json/i);
  });

  test('rejects an invalid JSON body when closing a futures order', async () => {
    const res = await api('/api/futures/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/invalid json/i);
  });
});

describe('Security', () => {
  test('rejects a text/plain order body (CSRF via simple request)', async () => {
    const res = await api('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ symbol: 'AAPL', side: 'buy', quantity: 1 }),
    });
    expect(res.status).toBe(415);
  });

  test('rejects writes the browser marks as cross-site', async () => {
    for (const path of ['/api/orders', '/api/futures/orders', '/api/futures/close']) {
      const res = await api(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify({ symbol: 'AAPL', side: 'buy', quantity: 1 }),
      });
      expect(res.status).toBe(403);
    }
  });

  test('the API refuses hostnames that could be DNS-rebound', async () => {
    const Host = `evil.example:${port}`;
    const cash = async () => (await (await api('/api/portfolio')).json()).cash;
    const before = await cash();
    // What a browser sends after a rebind: everything looks same-origin.
    const write = await api('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: `http://${Host}`, Host },
      body: JSON.stringify({ symbol: 'AAPL', side: 'buy', quantity: 1 }),
    });
    expect(write.status).toBe(403);
    expect(await cash()).toBe(before);
    expect((await api('/api/portfolio', { headers: { Host } })).status).toBe(403);
    expect((await api('/api/health', { headers: { Host } })).status).toBe(200);
    for (const ok of [`localhost:${port}`, `127.0.0.1:${port}`, `192.168.1.42:${port}`, `[::1]:${port}`]) {
      expect((await api('/api/portfolio', { headers: { Host: ok } })).status).toBe(200);
    }
  });

  test('ALLOWED_HOSTS admits extra names exactly, or all with *', () => {
    const allowed = new Set(['trade.example.com']);
    expect(isAllowedHost('trade.example.com', allowed)).toBe(true);
    for (const h of ['example.com', 'x.trade.example.com', 'localhost.evil.example', '127.0.0.1.evil.example', '']) {
      expect(isAllowedHost(h, allowed)).toBe(false);
    }
    expect(isAllowedHost('anything.example', new Set(['*']))).toBe(true);
  });

  test('listens on loopback only unless told otherwise', () => {
    expect(server.hostname).toBe('127.0.0.1');
    const open = startServer(0, '0.0.0.0');
    try {
      expect(open.hostname).toBe('0.0.0.0');
    } finally {
      open.stop(true);
    }
  });

  test('malformed percent-encoding returns 400 without leaking source', async () => {
    const res = await api('/api/stocks/%E0%A4%A');
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('__bunfallback');
  });

  test('responses carry security headers', async () => {
    for (const path of ['/', '/api/health', '/nope']) {
      const res = await api(path);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    }
  });

  test('responses are closed to cross-origin embedding and unused browser features', async () => {
    for (const path of ['/', '/api/portfolio']) {
      const res = await api(path);
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(res.headers.get('permissions-policy')).toContain('camera=()');
    }
  });

  test('API responses are never cached, whatever their encoding or status', async () => {
    for (const path of ['/api/portfolio', '/api/stocks', '/api/nope']) {
      for (const encoding of ['gzip', 'identity']) {
        const res = await api(path, { headers: { 'Accept-Encoding': encoding } });
        expect(res.headers.get('cache-control')).toBe('no-store');
      }
    }
    expect((await api('/app.js')).headers.get('cache-control')).toBe('no-cache');
  });

  test('static files answer only GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await api('/', { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, HEAD');
    }
    expect((await api('/', { method: 'HEAD' })).status).toBe(200);
  });

  test('oversized request bodies are refused', async () => {
    const res = await api('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(128 * 1024) }),
    });
    expect(res.status).toBe(413);
  });
});

describe('Market ticker', () => {
  test('prices tick upward in volume and refresh updatedAt over time', async () => {
    const before = await (await api('/api/stocks/AAPL')).json();

    // The background ticker runs every 2s (TICK_MS); wait for at least one tick.
    await new Promise((resolve) => setTimeout(resolve, 2200));

    const after = await (await api('/api/stocks/AAPL')).json();
    expect(after.volume).toBeGreaterThan(before.volume);
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(after.history.length).toBeLessThanOrEqual(60);
  }, 4000);
});

describe('Localization & display currency', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const LOCALE_DIR = path.join(import.meta.dir, '..', 'public', 'locales');
  const LOCALE_CODES = ['en', 'zh-CN', 'hi', 'es', 'ar', 'fr', 'bn', 'pt-BR', 'ru', 'id'];
  const load = (code) => JSON.parse(fs.readFileSync(path.join(LOCALE_DIR, `${code}.json`), 'utf8'));
  const placeholders = (v) =>
    new Set([...(typeof v === 'string' ? [v] : Object.values(v)).join(' ').matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

  test('GET /api/fx returns USD-based indicative rates', async () => {
    const res = await api('/api/fx');
    expect(res.status).toBe(200);
    const fx = await res.json();
    expect(fx.base).toBe('USD');
    expect(fx.indicative).toBe(true);
    expect(fx.rates.USD).toBe(1);
    for (const [code, rate] of Object.entries(fx.rates)) {
      expect(code).toMatch(/^[A-Z]{3}$/);
      expect(rate).toBeGreaterThan(0);
    }
  });

  test('order errors carry a stable code the UI can translate', async () => {
    const funds = await postOrder({ symbol: 'BTC', side: 'buy', quantity: 1_000_000 });
    expect(await funds.json()).toMatchObject({ code: 'insufficient_funds' });
    const qty = await postOrder({ symbol: 'AAPL', side: 'buy', quantity: 0 });
    expect(await qty.json()).toMatchObject({ code: 'invalid_quantity' });
    const close = await closeFuture({ symbol: 'NQ' });
    expect(await close.json()).toMatchObject({ code: 'no_position' });
  });

  test('every error code the server can return has an English message', () => {
    const src = fs.readFileSync(path.join(import.meta.dir, '..', 'src', 'index.js'), 'utf8');
    const codes = [...src.matchAll(/code: "(\w+)"/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(0);
    const en = load('en');
    for (const code of codes) expect(en).toHaveProperty([`error.${code}`]);
  });

  test('i18n script and locale files are served as static assets', async () => {
    const js = await api('/i18n.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    const en = await api('/locales/en.json');
    expect(en.status).toBe(200);
    expect(en.headers.get('content-type')).toContain('application/json');
  });

  test.each(LOCALE_CODES)('%s catalog matches English keys and placeholders', (code) => {
    const en = load('en');
    const messages = load(code);
    expect(Object.keys(messages).sort()).toEqual(Object.keys(en).sort());
    for (const [key, enValue] of Object.entries(en)) {
      const value = messages[key];
      expect(typeof value).toBe(typeof enValue);
      const want = placeholders(enValue);
      const got = placeholders(value);
      // Plural forms may spell the number out ("one", "two"), so {count} is
      // optional there; every other placeholder must survive translation.
      for (const p of got) expect(want.has(p)).toBe(true);
      for (const p of want) {
        if (p === 'count' && typeof enValue === 'object') continue;
        expect(got.has(p)).toBe(true);
      }
      if (typeof enValue === 'object') expect(value).toHaveProperty('other');
    }
  });
});

describe('Crypto markets & fractional trading', () => {
  const COINS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'DOT', 'LTC'];

  test('the spot feed lists the major coins with a lot size and price precision', async () => {
    const data = await (await api('/api/stocks')).json();
    for (const sym of COINS) {
      const q = data.find((x) => x.symbol === sym);
      expect(q).toBeDefined();
      expect(q.assetClass).toBe('crypto');
      expect(q.step).toBeLessThanOrEqual(1);
      expect(Number.isInteger(q.priceDecimals)).toBe(true);
    }
    const aapl = data.find((x) => x.symbol === 'AAPL');
    expect(aapl.step).toBe(1);
  });

  test('sub-dollar coins quote beyond two decimals', async () => {
    const doge = await (await api('/api/stocks/DOGE')).json();
    expect(doge.priceDecimals).toBe(5);
    // Every price sits on the 5-decimal grid.
    for (const p of doge.history) expect(Math.round(p * 1e5) / 1e5).toBeCloseTo(p, 10);
  });

  test('crypto volume is counted in coins, not millions of units', async () => {
    const btc = await (await api('/api/stocks/BTC')).json();
    expect(btc.volume * btc.price).toBeLessThan(1e10);
  });

  test('buys and sells a fraction of a coin', async () => {
    const buy = await postOrder({ symbol: 'BTC', side: 'buy', quantity: 0.0025 });
    expect(buy.status).toBe(200);
    const { order, portfolio } = await buy.json();
    expect(order.quantity).toBe(0.0025);
    expectCents(order.total, order.price * 0.0025);
    expect(portfolio.holdings.find((h) => h.symbol === 'BTC').shares).toBeCloseTo(0.0025, 8);

    const sell = await postOrder({ symbol: 'BTC', side: 'sell', quantity: 0.0025 });
    expect(sell.status).toBe(200);
    const after = (await sell.json()).portfolio;
    // Selling the whole fractional holding removes it — no 1e-17 dust left behind.
    expect(after.holdings.find((h) => h.symbol === 'BTC')).toBeUndefined();
  });

  test('rejects a quantity that is not a whole number of lots, with the lot size', async () => {
    const res = await postOrder({ symbol: 'BTC', side: 'buy', quantity: 0.000015 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_step', step: 0.00001 });
  });

  test('huge fractional quantities are judged by lot, not floating-point drift', async () => {
    // 1,000,000 / 0.00001 isn't exactly an integer in floating point; this must
    // still read as a valid lot count and fail on funds instead.
    const res = await postOrder({ symbol: 'BTC', side: 'buy', quantity: 1_000_000 });
    expect(await res.json()).toMatchObject({ code: 'insufficient_funds' });
  });

  test('rejects dust quantities that round to zero lots and leaves the account intact', async () => {
    for (const [symbol, quantity, code] of [['AAPL', 1e-20, 'invalid_quantity'], ['BTC', 1e-20, 'invalid_step'], ['DOGE', 1e-17, 'invalid_quantity']]) {
      const res = await postOrder({ symbol, side: 'buy', quantity });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code });
    }
    // Nothing was booked, so every P&L figure is still a real number.
    const p = await (await api('/api/portfolio')).json();
    for (const key of ['realizedPL', 'unrealizedPL', 'costBasis', 'equity']) expect(Number.isFinite(p[key])).toBe(true);
    for (const h of p.holdings) expect(Number.isFinite(h.avgCost)).toBe(true);
  });

  test('shares still trade in whole units only', async () => {
    const res = await postOrder({ symbol: 'MSFT', side: 'buy', quantity: 0.5 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_quantity' });
  });
});

describe('Candles', () => {
  const candles = (path) => api(`/api/candles/${path}`).then(async (r) => ({ status: r.status, body: await r.json() }));

  test('returns 1-minute OHLCV candles, oldest first, ending at the live price', async () => {
    const { status, body } = await candles('BTC?interval=1m&limit=30');
    expect(status).toBe(200);
    expect(body).toMatchObject({ symbol: 'BTC', interval: '1m' });
    expect(body.candles).toHaveLength(30);
    for (const c of body.candles) {
      expect(c.h).toBeGreaterThanOrEqual(Math.max(c.o, c.c));
      expect(c.l).toBeLessThanOrEqual(Math.min(c.o, c.c));
      expect(c.v).toBeGreaterThanOrEqual(0);
      expect(c.t % 60_000).toBe(0);
    }
    for (let i = 1; i < body.candles.length; i++) {
      expect(body.candles[i].t - body.candles[i - 1].t).toBe(60_000);
    }
    const quote = await (await api('/api/stocks/BTC')).json();
    // The newest candle closes at the current price (allow one tick of drift).
    expect(Math.abs(body.candles.at(-1).c - quote.price) / quote.price).toBeLessThan(0.1);
  });

  test('coarser intervals aggregate the 1-minute series on interval boundaries', async () => {
    const [one, five] = await Promise.all([candles('ETH?interval=1m&limit=300'), candles('ETH?interval=5m&limit=10')]);
    const fives = five.body.candles;
    expect(fives).toHaveLength(10);
    // Check a complete 5-minute bucket (not the still-forming last one).
    const bucket = fives.at(-2);
    expect(bucket.t % 300_000).toBe(0);
    const parts = one.body.candles.filter((c) => c.t >= bucket.t && c.t < bucket.t + 300_000);
    expect(parts).toHaveLength(5);
    expect(bucket.o).toBe(parts[0].o);
    expect(bucket.c).toBe(parts.at(-1).c);
    expect(bucket.h).toBe(Math.max(...parts.map((c) => c.h)));
    expect(bucket.l).toBe(Math.min(...parts.map((c) => c.l)));
    expect(bucket.v).toBeCloseTo(parts.reduce((a, c) => a + c.v, 0), 3);
  });

  test('keeps days of history for hourly and 4-hour charts', async () => {
    const hourly = await candles('SOL?interval=1h&limit=48');
    expect(hourly.body.candles).toHaveLength(48);
    const fourH = await candles('SOL?interval=4h&limit=12');
    expect(fourH.body.candles).toHaveLength(12);
    expect(fourH.body.candles.every((c) => c.t % (4 * 3_600_000) === 0)).toBe(true);
  });

  test('quotes candles at the instrument precision', async () => {
    const { body } = await candles('DOGE?interval=15m&limit=20');
    for (const c of body.candles) for (const p of [c.o, c.h, c.l, c.c]) {
      expect(Math.round(p * 1e5) / 1e5).toBeCloseTo(p, 10);
    }
  });

  test('defaults to 100 one-minute candles', async () => {
    const { body } = await candles('AAPL');
    expect(body.interval).toBe('1m');
    expect(body.candles).toHaveLength(100);
  });

  test('rejects unknown symbols, intervals and out-of-range limits', async () => {
    expect((await candles('NOPE')).status).toBe(404);
    expect(await candles('BTC?interval=2m')).toMatchObject({ status: 400, body: { code: 'invalid_interval' } });
    for (const limit of ['0', '301', '1.5', 'x']) {
      expect(await candles(`BTC?limit=${limit}`)).toMatchObject({ status: 400, body: { code: 'invalid_limit' } });
    }
    expect((await candles('%E0%A4%A')).status).toBe(400);
  });
});

describe('Order book & recent trades', () => {
  const getJSON = (path) => api(path).then(async (r) => ({ status: r.status, body: await r.json() }));

  test('every quote carries a bid below and an ask above the last price', async () => {
    const data = await (await api('/api/stocks')).json();
    for (const q of data) {
      expect(q.bid).toBeLessThanOrEqual(q.price);
      expect(q.ask).toBeGreaterThanOrEqual(q.price);
      expect(q.ask).toBeGreaterThan(q.bid);
    }
  });

  test('market buys fill at the ask and sells at the bid', async () => {
    const quote = async () => (await getJSON('/api/stocks/ETH')).body;
    // Retry until quote → order → quote happens inside one 2-second tick, so
    // the touch the order crossed is known exactly.
    for (const side of ['buy', 'sell']) {
      let checked = false;
      for (let attempt = 0; attempt < 5 && !checked; attempt++) {
        const q1 = await quote();
        const { order } = await (await postOrder({ symbol: 'ETH', side, quantity: 0.01 })).json();
        const q2 = await quote();
        if (q1.updatedAt !== q2.updatedAt) continue;
        expect(order.price).toBe(side === 'buy' ? q1.ask : q1.bid);
        checked = true;
      }
      expect(checked).toBe(true);
    }
  });

  test('the book is sorted away from the touch with cumulative totals', async () => {
    const { status, body } = await getJSON('/api/orderbook/BTC?depth=10');
    expect(status).toBe(200);
    expect(body.asks).toHaveLength(10);
    expect(body.bids).toHaveLength(10);
    expect(body.asks[0].price).toBe(body.ask);
    expect(body.bids[0].price).toBe(body.bid);
    expect(body.spread).toBeCloseTo(body.ask - body.bid, 2);
    for (const [levels, dir] of [[body.asks, 1], [body.bids, -1]]) {
      let cum = 0;
      for (let i = 0; i < levels.length; i++) {
        if (i) expect(Math.sign(levels[i].price - levels[i - 1].price)).toBe(dir);
        expect(levels[i].size).toBeGreaterThanOrEqual(0.00001);
        cum += levels[i].size;
        expect(levels[i].total).toBeCloseTo(cum, 5);
      }
    }
  });

  test('the book is stable within a tick', async () => {
    const [a, b] = await Promise.all([getJSON('/api/orderbook/SOL'), getJSON('/api/orderbook/SOL')]);
    if (a.body.updatedAt === b.body.updatedAt) expect(a.body).toEqual(b.body);
  });

  test('the tape lists recent prints newest first and flags your own fills', async () => {
    const res = await postOrder({ symbol: 'LTC', side: 'buy', quantity: 0.5 });
    const { order } = await res.json();
    const { body } = await getJSON('/api/trades/LTC?limit=50');
    expect(body.symbol).toBe('LTC');
    const own = body.trades.find((t) => t.own && t.time === order.timestamp);
    expect(own).toMatchObject({ price: order.price, size: 0.5, side: 'buy' });
    for (let i = 1; i < body.trades.length; i++) expect(body.trades[i - 1].time).toBeGreaterThanOrEqual(body.trades[i].time);
    expect(body.trades.every((t) => t.side === 'buy' || t.side === 'sell')).toBe(true);
  });

  test('validates symbol, depth and limit', async () => {
    expect((await getJSON('/api/orderbook/NOPE')).status).toBe(404);
    expect((await getJSON('/api/trades/NOPE')).status).toBe(404);
    expect(await getJSON('/api/orderbook/BTC?depth=51')).toMatchObject({ status: 400, body: { code: 'invalid_limit' } });
    expect(await getJSON('/api/trades/BTC?limit=0')).toMatchObject({ status: 400, body: { code: 'invalid_limit' } });
    expect((await getJSON('/api/orderbook/%E0%A4%A')).status).toBe(400);
  });
});

describe('Limit & stop orders', () => {
  const portfolio = () => api('/api/portfolio').then((r) => r.json());
  const openOrders = () => api('/api/orders/open').then((r) => r.json());
  const history = () => api('/api/orders').then((r) => r.json());
  const cancel = (id) => api('/api/orders/cancel', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
  });

  test('a limit buy below the market rests and reserves its cash', async () => {
    const { bid } = testing.touch('LINK');
    const limit = Math.round(bid * 0.9 * 1000) / 1000;
    const before = await portfolio();
    const res = await postOrder({ symbol: 'LINK', side: 'buy', quantity: 10, type: 'limit', price: limit });
    expect(res.status).toBe(200);
    const { order, portfolio: after } = await res.json();
    expect(order).toMatchObject({ status: 'open', type: 'limit', limitPrice: limit, quantity: 10 });
    // The reservation covers the notional plus the maker fee it'll pay.
    expectCents(order.reserved, limit * 10 * 1.0008);
    expect(after.cash).toBeCloseTo(before.cash - order.reserved, 2);
    expect(after.reserved).toBeCloseTo(before.reserved + order.reserved, 2);
    // Reserved cash is still the account's: equity doesn't drop.
    expect(Math.abs(after.equity - before.equity)).toBeLessThan(before.equity * 0.01);
    expect((await openOrders()).some((o) => o.id === order.id)).toBe(true);

    // Cancelling releases the cash and records the cancellation.
    const c = await cancel(order.id);
    expect(c.status).toBe(200);
    const cancelled = await c.json();
    expect(cancelled.order.status).toBe('cancelled');
    expect(cancelled.portfolio.cash).toBeCloseTo(before.cash, 2);
    expect((await openOrders()).some((o) => o.id === order.id)).toBe(false);
    expect((await history()).find((o) => o.id === order.id).status).toBe('cancelled');
  });

  test('a resting limit buy fills at its limit when the ask comes down to it', async () => {
    const { bid } = testing.touch('DOT');
    const limit = Math.round(bid * 0.95 * 1000) / 1000;
    const { order } = await (await postOrder({ symbol: 'DOT', side: 'buy', quantity: 20, type: 'limit', price: limit })).json();
    expect(order.status).toBe('open');

    testing.setPrice('DOT', limit * 0.999);   // ask now at/below the limit
    testing.matchOrders('DOT');

    expect((await openOrders()).some((o) => o.id === order.id)).toBe(false);
    const fill = (await history()).find((o) => o.id === order.id);
    expect(fill).toMatchObject({ status: 'filled', type: 'limit', price: limit, quantity: 20 });
    const p = await portfolio();
    expect(p.holdings.find((h) => h.symbol === 'DOT').shares).toBeGreaterThanOrEqual(20);
  });

  test('a marketable limit fills immediately at the touch, never worse than the limit', async () => {
    const { ask } = testing.touch('ADA');
    const limit = Math.round(ask * 1.05 * 10000) / 10000;
    const { order } = await (await postOrder({ symbol: 'ADA', side: 'buy', quantity: 100, type: 'limit', price: limit })).json();
    expect(order.status).toBe('filled');
    expect(order.limitPrice).toBe(limit);
    expect(order.price).toBeLessThanOrEqual(limit);
  });

  test('a limit sell reserves the units it will sell', async () => {
    const { ask } = testing.touch('ADA');
    const held = (await portfolio()).holdings.find((h) => h.symbol === 'ADA');
    const qty = held.available;
    const limit = Math.round(ask * 1.2 * 10000) / 10000;
    const { order } = await (await postOrder({ symbol: 'ADA', side: 'sell', quantity: qty, type: 'limit', price: limit })).json();
    expect(order.status).toBe('open');

    const after = (await portfolio()).holdings.find((h) => h.symbol === 'ADA');
    expect(after.reserved).toBeCloseTo(qty, 4);
    expect(after.available).toBe(0);
    // Those units can't be sold twice.
    const again = await postOrder({ symbol: 'ADA', side: 'sell', quantity: 1 });
    expect(await again.json()).toMatchObject({ code: 'insufficient_shares' });

    testing.setPrice('ADA', limit * 1.01);    // bid now at/above the limit
    testing.matchOrders('ADA');
    const fill = (await history()).find((o) => o.id === order.id);
    expect(fill).toMatchObject({ status: 'filled', price: limit });
    expect((await portfolio()).holdings.find((h) => h.symbol === 'ADA')).toBeUndefined();
  });

  test('a stop sell triggers when the bid falls to it and fills at market', async () => {
    await postOrder({ symbol: 'AVAX', side: 'buy', quantity: 2 });
    const { bid } = testing.touch('AVAX');
    const stop = Math.round(bid * 0.97 * 1000) / 1000;
    const { order } = await (await postOrder({ symbol: 'AVAX', side: 'sell', quantity: 2, type: 'stop', stopPrice: stop })).json();
    expect(order).toMatchObject({ status: 'open', type: 'stop', stopPrice: stop });

    testing.setPrice('AVAX', stop * 0.98);    // gap through the stop
    testing.matchOrders('AVAX');
    const fill = (await history()).find((o) => o.id === order.id);
    expect(fill.status).toBe('filled');
    // Stop-market: fills at the bid after the gap, below the stop.
    expect(fill.price).toBe(testing.touch('AVAX').bid);
    expect(fill.price).toBeLessThan(stop);
  });

  test('rejects a stop that would trigger immediately', async () => {
    const { bid } = testing.touch('LINK');
    const res = await postOrder({ symbol: 'LINK', side: 'sell', quantity: 1, type: 'stop', stopPrice: bid * 1.1 });
    expect(await res.json()).toMatchObject({ code: 'stop_would_trigger' });
  });

  test('validates order type, price and cancel id', async () => {
    expect(await (await postOrder({ symbol: 'LINK', side: 'buy', quantity: 1, type: 'iceberg' })).json())
      .toMatchObject({ code: 'invalid_order_type' });
    for (const price of [0, -1, 'abc', undefined]) {
      expect(await (await postOrder({ symbol: 'LINK', side: 'buy', quantity: 1, type: 'limit', price })).json())
        .toMatchObject({ code: 'invalid_price' });
    }
    const c = await cancel(999999);
    expect(c.status).toBe(404);
    expect(await c.json()).toMatchObject({ code: 'order_not_found' });
  });

  test('market orders still default and are logged as filled market orders', async () => {
    const { order } = await (await postOrder({ symbol: 'LINK', side: 'buy', quantity: 1 })).json();
    expect(order).toMatchObject({ type: 'market', status: 'filled' });
  });
});

describe('Malformed order fields', () => {
  const post = (path, body) => api(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  // Number() and String() throw on this one.
  const hostile = { toString: 1, valueOf: 1 };

  test('non-numeric values are a 4xx with a code, never a 500 or a fill', async () => {
    for (const bad of [hostile, [1], true, null, '', {}]) {
      const cases = [
        ['/api/orders', { symbol: 'AAPL', side: 'buy', quantity: bad }, 'invalid_quantity'],
        ['/api/orders', { symbol: 'AAPL', side: 'buy', quantity: 1, type: bad }, 'invalid_order_type'],
        ['/api/orders', { symbol: 'AAPL', side: 'buy', quantity: 1, type: 'limit', price: bad }, 'invalid_price'],
        ['/api/orders', { symbol: 'AAPL', side: 'buy', quantity: 1, type: 'stop', stopPrice: bad }, 'invalid_price'],
        ['/api/futures/orders', { symbol: 'CL', direction: 'long', contracts: bad }, 'invalid_contracts'],
        ['/api/perps/orders', { symbol: 'BTC-PERP', direction: 'long', quantity: bad }, 'invalid_step'],
        ['/api/perps/orders', { symbol: 'BTC-PERP', direction: 'long', quantity: 0.01, leverage: bad }, 'invalid_leverage'],
        ['/api/orders/cancel', { id: bad }, 'order_not_found'],
      ];
      for (const [path, body, code] of cases) {
        const res = await post(path, body);
        expect(res.status).toBe(code === 'order_not_found' ? 404 : 400);
        expect(await res.json()).toMatchObject({ code });
      }
    }
  });

  test('a price that overflows when rounded is rejected, not rested as null', async () => {
    const res = await post('/api/orders', { symbol: 'BTC', side: 'sell', quantity: 0.001, type: 'limit', price: 1e308 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_price' });
  });

  test('numeric strings are still accepted', async () => {
    const res = await post('/api/orders', { symbol: 'XOM', side: 'buy', quantity: '1' });
    expect(res.status).toBe(200);
    expect((await res.json()).order.quantity).toBe(1);
    await post('/api/orders', { symbol: 'XOM', side: 'sell', quantity: 1 });
  });
});

describe('Trading fees', () => {
  const portfolio = () => api('/api/portfolio').then((r) => r.json());
  const history = () => api('/api/orders').then((r) => r.json());

  test('GET /api/fees publishes the maker/taker schedule', async () => {
    const fees = await (await api('/api/fees')).json();
    expect(fees).toEqual({
      spot: { maker: 0.0008, taker: 0.001 },
      futures: { maker: 0.0002, taker: 0.0005 },
      forex: { maker: 0, taker: 0 },
    });
  });

  test('market orders pay the taker fee and it is tracked', async () => {
    const before = await portfolio();
    const { order, portfolio: after } = await (await postOrder({ symbol: 'XRP', side: 'buy', quantity: 1000 })).json();
    expect(order).toMatchObject({ liquidity: 'taker', feeRate: 0.001 });
    expectCents(order.fee, order.total * 0.001);
    expect(after.cash).toBeCloseTo(before.cash - order.total - order.fee, 2);
    expect(after.feesPaid).toBeCloseTo(before.feesPaid + order.fee, 2);

    // Selling pays the fee out of the proceeds.
    const sell = await (await postOrder({ symbol: 'XRP', side: 'sell', quantity: 1000 })).json();
    expect(sell.portfolio.cash).toBeCloseTo(after.cash + sell.order.total - sell.order.fee, 2);
  });

  test('a resting limit order fills as maker at the lower rate', async () => {
    const { bid } = testing.touch('XRP');
    const limit = Math.round(bid * 0.95 * 10000) / 10000;
    const { order } = await (await postOrder({ symbol: 'XRP', side: 'buy', quantity: 500, type: 'limit', price: limit })).json();
    const before = await portfolio();
    testing.setPrice('XRP', limit * 0.999);
    testing.matchOrders('XRP');
    const fill = (await history()).find((o) => o.id === order.id);
    expect(fill).toMatchObject({ status: 'filled', liquidity: 'maker', feeRate: 0.0008 });
    expectCents(fill.fee, fill.total * 0.0008);
    const after = await portfolio();
    // Reservation (notional + maker fee) released and spent exactly.
    expect(after.reserved).toBeCloseTo(before.reserved - order.reserved, 2);
    expect(after.cash).toBeCloseTo(before.cash, 2);
  });

  test('the funds check includes the fee', async () => {
    // Size a buy whose notional fits in cash but whose notional + fee
    // doesn't; it must be refused. Retry if a tick moved the price.
    let refused = false;
    for (let attempt = 0; attempt < 5 && !refused; attempt++) {
      const { cash } = await portfolio();
      const { ask } = testing.touch('DOGE');
      const qty = Math.floor(cash / ask);
      expect(qty * ask).toBeLessThanOrEqual(cash);
      const body = await (await postOrder({ symbol: 'DOGE', side: 'buy', quantity: qty })).json();
      if (body.code === 'insufficient_funds') refused = true;
      else if (body.order) await postOrder({ symbol: 'DOGE', side: 'sell', quantity: qty });
    }
    expect(refused).toBe(true);
  });

  test('futures trades pay the futures taker fee on notional', async () => {
    const { order } = await (await postFuture({ symbol: 'ZW', direction: 'long', contracts: 1 })).json();
    expect(order).toMatchObject({ liquidity: 'taker', feeRate: 0.0005 });
    expectCents(order.fee, order.price * order.multiplier * 0.0005);
    const close = await (await closeFuture({ symbol: 'ZW' })).json();
    expect(close.order.fee).toBeGreaterThan(0);
  });
});

describe('Perpetual futures', () => {
  const post = (path, body) => api(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const openPerp = (body) => post('/api/perps/orders', body);
  const closePerp = (body) => post('/api/perps/close', body);
  const portfolio = () => api('/api/portfolio').then((r) => r.json());
  const perp = async (symbol) => (await (await api('/api/perps')).json()).find((p) => p.symbol === symbol);

  test('lists BTC/ETH/SOL/DOGE perps priced off their spot index', async () => {
    const perps = await (await api('/api/perps')).json();
    expect(perps.map((p) => p.symbol).sort()).toEqual(['BTC-PERP', 'DOGE-PERP', 'ETH-PERP', 'SOL-PERP']);
    for (const p of perps) {
      expect(p).toMatchObject({ kind: 'perp', assetClass: 'perp', maxLeverage: 50, maintenanceMarginRate: 0.005 });
      expect(Math.abs(p.markPrice / p.indexPrice - 1)).toBeLessThanOrEqual(0.0021);
      expect(Math.abs(p.fundingRate)).toBeLessThanOrEqual(0.0005);
      expect(p.nextFundingTime % 3_600_000).toBe(0);
    }
    // Perps aren't spot instruments.
    expect((await (await api('/api/stocks')).json()).some((q) => q.kind === 'perp')).toBe(false);
    expect((await postOrder({ symbol: 'BTC-PERP', side: 'buy', quantity: 1 })).status).toBe(400);
  });

  test('opening locks notional ÷ leverage plus the fee, with a liquidation price', async () => {
    const before = await portfolio();
    const { status, body } = await openPerp({ symbol: 'ETH-PERP', direction: 'long', quantity: 0.5, leverage: 10 });
    expect(status).toBe(200);
    const { order, portfolio: after } = body;
    expect(order).toMatchObject({ kind: 'perp', action: 'open', direction: 'long', quantity: 0.5, leverage: 10 });
    expectCents(order.margin, (order.price * 0.5) / 10);
    expectCents(order.fee, order.price * 0.5 * 0.0005);
    expect(after.cash).toBeCloseTo(before.cash - order.margin - order.fee, 2);
    const pos = after.perpPositions.find((p) => p.symbol === 'ETH-PERP');
    expect(pos).toMatchObject({ direction: 'long', quantity: 0.5, leverage: 10 });
    // Long at 10×: liquidated ~9.5% below entry (10% margin − 0.5% maintenance).
    expect(pos.liquidationPrice / pos.entry).toBeCloseTo((1 - 0.1) / (1 - 0.005), 3);
  });

  test('adding keeps the position leverage; asking for another is refused', async () => {
    const add = await openPerp({ symbol: 'ETH-PERP', direction: 'long', quantity: 0.1 });
    expect(add.body.order.leverage).toBe(10);
    const mismatch = await openPerp({ symbol: 'ETH-PERP', direction: 'long', quantity: 0.1, leverage: 20 });
    expect(mismatch.body).toMatchObject({ code: 'leverage_mismatch', leverage: 10 });
  });

  test('closing realizes P&L and releases the margin', async () => {
    const before = await portfolio();
    const pos = before.perpPositions.find((p) => p.symbol === 'ETH-PERP');
    const { body } = await closePerp({ symbol: 'ETH-PERP' });
    expect(body.order).toMatchObject({ action: 'close', direction: 'long', quantity: pos.quantity });
    expect(body.portfolio.perpPositions.find((p) => p.symbol === 'ETH-PERP')).toBeUndefined();
    expect(body.portfolio.cash).toBeCloseTo(before.cash + pos.margin + body.order.realizedPL - body.order.fee, 1);
  });

  test('an opposite order larger than the position flips it', async () => {
    await openPerp({ symbol: 'SOL-PERP', direction: 'long', quantity: 1, leverage: 5 });
    const { body } = await openPerp({ symbol: 'SOL-PERP', direction: 'short', quantity: 3, leverage: 5 });
    const pos = body.portfolio.perpPositions.find((p) => p.symbol === 'SOL-PERP');
    expect(pos).toMatchObject({ direction: 'short', quantity: 2, leverage: 5 });
    await closePerp({ symbol: 'SOL-PERP' });
  });

  test('a position is liquidated when the mark crosses its liquidation price', async () => {
    const { body } = await openPerp({ symbol: 'DOGE-PERP', direction: 'short', quantity: 1000, leverage: 50 });
    const pos = body.portfolio.perpPositions.find((p) => p.symbol === 'DOGE-PERP');
    // Short at 50×: liquidated ~1.5% above entry.
    expect(pos.liquidationPrice).toBeGreaterThan(pos.entry);
    testing.setPrice('DOGE-PERP', pos.liquidationPrice * 1.001);
    testing.checkLiquidation('DOGE-PERP');
    const after = await portfolio();
    expect(after.perpPositions.find((p) => p.symbol === 'DOGE-PERP')).toBeUndefined();
    const liq = (await (await api('/api/orders')).json()).find((o) => o.symbol === 'DOGE-PERP' && o.action === 'liquidation');
    expect(liq).toMatchObject({ direction: 'short', quantity: 1000, realizedPL: -pos.margin });
  });

  test('hourly funding: longs pay shorts when the perp trades above its index', async () => {
    const { body } = await openPerp({ symbol: 'BTC-PERP', direction: 'long', quantity: 0.01, leverage: 3 });
    expect(body.portfolio.perpPositions).toHaveLength(1);
    testing.setPremium('BTC-PERP', 0.002);
    const { fundingRate, markPrice } = await perp('BTC-PERP');
    expect(fundingRate).toBeGreaterThan(0);
    const before = await portfolio();
    testing.settleFunding();
    const after = await portfolio();
    const paid = Math.round(0.01 * markPrice * fundingRate * 100) / 100;
    expect(after.cash).toBeCloseTo(before.cash - paid, 2);
    expect(after.fundingPL).toBeCloseTo(before.fundingPL - paid, 2);
    expect(after.perpPositions[0].funding).toBeCloseTo(-paid, 2);
    await closePerp({ symbol: 'BTC-PERP' });
  });

  test('validates contract, direction, quantity and leverage', async () => {
    expect((await openPerp({ symbol: 'NOPE', direction: 'long', quantity: 1 })).body).toMatchObject({ code: 'unknown_contract' });
    expect((await openPerp({ symbol: 'BTC-PERP', direction: 'up', quantity: 1 })).body).toMatchObject({ code: 'invalid_direction' });
    expect((await openPerp({ symbol: 'BTC-PERP', direction: 'long', quantity: 0.000015 })).body).toMatchObject({ code: 'invalid_step' });
    // Dust that rounds to zero coins must not open a zero-size position.
    expect((await openPerp({ symbol: 'BTC-PERP', direction: 'long', quantity: 1e-20 })).body).toMatchObject({ code: 'invalid_step' });
    for (const leverage of [0, 51, 2.5, 'x']) {
      expect((await openPerp({ symbol: 'BTC-PERP', direction: 'long', quantity: 0.001, leverage })).body).toMatchObject({ code: 'invalid_leverage' });
    }
    expect((await closePerp({ symbol: 'BTC-PERP' })).body).toMatchObject({ code: 'no_position' });
  });
});

describe('Forex', () => {
  const post = (path, body) => api(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const openFx = (body) => post('/api/forex/orders', body);
  const closeFx = (body) => post('/api/forex/close', body);
  const portfolio = () => api('/api/portfolio').then((r) => r.json());
  const pairs = async () => Object.fromEntries((await (await api('/api/forex')).json()).map((p) => [p.symbol, p]));
  const PAIRS = ['AUDUSD', 'EURGBP', 'EURJPY', 'EURUSD', 'GBPJPY', 'GBPUSD', 'NZDUSD', 'USDCAD', 'USDCHF', 'USDJPY'];

  test('lists 7 majors and 3 crosses with pip size, lot size and USD conversions', async () => {
    const fx = await pairs();
    expect(Object.keys(fx).sort()).toEqual(PAIRS);
    for (const p of Object.values(fx)) {
      expect(p).toMatchObject({ kind: 'fx', assetClass: 'forex', step: 1000, lotSize: 100000, maxLeverage: 50, defaultLeverage: 30, stopOutLevel: 0.5 });
      expect(p.pipSize).toBe(p.quote === 'JPY' ? 0.01 : 0.0001);
      expect(p.priceDecimals).toBe(p.quote === 'JPY' ? 3 : 5);
      expect(p.ask).toBeGreaterThan(p.bid);
      // Tight spreads: under 2 pips.
      expect((p.ask - p.bid) / p.pipSize).toBeLessThan(2);
    }
    expect(fx.EURUSD.baseUSD).toBeCloseTo(fx.EURUSD.price, 5);
    expect(fx.USDJPY.quoteUSD).toBeCloseTo(1 / fx.USDJPY.price, 8);
    // FX isn't spot or perp.
    expect((await (await api('/api/stocks')).json()).some((q) => q.kind === 'fx')).toBe(false);
  });

  test('crosses always equal the product or ratio of their USD legs', async () => {
    const fx = await pairs();
    expect(fx.EURGBP.price).toBeCloseTo(fx.EURUSD.price / fx.GBPUSD.price, 4);
    expect(fx.EURJPY.price).toBeCloseTo(fx.EURUSD.price * fx.USDJPY.price, 1);
    expect(fx.GBPJPY.price).toBeCloseTo(fx.GBPUSD.price * fx.USDJPY.price, 1);
  });

  test('opening locks the USD notional ÷ leverage and charges no commission', async () => {
    const before = await portfolio();
    const { status, body } = await openFx({ symbol: 'EURUSD', direction: 'long', quantity: 10000, leverage: 30 });
    expect(status).toBe(200);
    const { order, portfolio: after } = body;
    expect(order).toMatchObject({ kind: 'fx', action: 'open', quantity: 10000, leverage: 30, fee: 0 });
    expectCents(order.margin, (10000 * order.price) / 30);
    expect(after.cash).toBeCloseTo(before.cash - order.margin, 2);
    const pos = after.fxPositions.find((p) => p.symbol === 'EURUSD');
    expect(pos).toMatchObject({ direction: 'long', quantity: 10000, lots: 0.1, leverage: 30 });
    // Stop-out sits where half the margin is gone: 1/30 × 50% below entry.
    expect((pos.entry - pos.liquidationPrice) / pos.entry).toBeCloseTo(0.5 / 30, 4);
    await closeFx({ symbol: 'EURUSD' });
  });

  test('USDJPY margin is in USD and its yen P&L is converted to USD', async () => {
    const { body } = await openFx({ symbol: 'USDJPY', direction: 'long', quantity: 100000, leverage: 10 });
    // Base is USD: 100,000 units are $100,000 of notional.
    expect(body.order.margin).toBeCloseTo(10000, 2);
    const entry = body.order.price;
    testing.setPrice('USDJPY', entry + 1);          // +100 pips
    const pos = (await portfolio()).fxPositions.find((p) => p.symbol === 'USDJPY');
    expect(pos.pips).toBeCloseTo(100, 0);
    // ¥100,000 of P&L, worth 100,000 / (entry + 1) dollars.
    expect(pos.unrealizedPL).toBeCloseTo(100000 / (entry + 1), 0);
    const closed = await closeFx({ symbol: 'USDJPY' });
    expect(closed.body.order.realizedPL).toBeCloseTo(pos.unrealizedPL, 0);
  });

  test('trades in whole micro lots of 1,000 units', async () => {
    expect((await openFx({ symbol: 'GBPUSD', direction: 'long', quantity: 1500 })).body).toMatchObject({ code: 'invalid_step', step: 1000 });
    expect((await openFx({ symbol: 'GBPUSD', direction: 'long', quantity: 999 })).body).toMatchObject({ code: 'invalid_step' });
  });

  test('a 50% margin level stops the position out and returns the remaining equity', async () => {
    const { body } = await openFx({ symbol: 'AUDUSD', direction: 'short', quantity: 100000, leverage: 50 });
    const margin = body.order.margin;
    const pos = body.portfolio.fxPositions.find((p) => p.symbol === 'AUDUSD');
    const before = await portfolio();
    testing.setPrice('AUDUSD', pos.liquidationPrice * 1.0002);
    testing.checkLiquidation('AUDUSD');
    const after = await portfolio();
    expect(after.fxPositions.find((p) => p.symbol === 'AUDUSD')).toBeUndefined();
    const stop = (await (await api('/api/orders')).json()).find((o) => o.symbol === 'AUDUSD' && o.action === 'stopout');
    expect(stop).toBeDefined();
    // About half the margin is lost and half comes back to cash.
    expect(stop.realizedPL).toBeLessThan(-margin * 0.49);
    expect(after.cash - before.cash).toBeCloseTo(margin + stop.realizedPL, 1);
    expect(after.cash - before.cash).toBeGreaterThan(0);
  });

  test('the daily rollover pays or charges the interest-rate difference, triple on Wednesday', async () => {
    const fx = await pairs();
    // Long EURUSD: hold EUR (2.75%), borrow USD (4.5%), less 0.25% markup.
    expect(fx.EURUSD.swapLong).toBeCloseTo(0.0275 - 0.045 - 0.0025, 6);
    expect(fx.EURUSD.swapShort).toBeCloseTo(0.045 - 0.0275 - 0.0025, 6);
    await openFx({ symbol: 'NZDUSD', direction: 'short', quantity: 100000, leverage: 20 });
    const p0 = await portfolio();
    const notional = p0.fxPositions.find((p) => p.symbol === 'NZDUSD').notional;
    const tuesday = Date.UTC(2026, 11, 8, 21);
    testing.settleRollover(tuesday);
    const p1 = await portfolio();
    const daily = Math.round(((notional * fx.NZDUSD.swapShort) / 365) * 100) / 100;
    expectCents(p1.swapPL - p0.swapPL, daily);
    expectCents(p1.fxPositions.find((p) => p.symbol === 'NZDUSD').swap, daily);
    testing.settleRollover(Date.UTC(2026, 11, 9, 21));   // Wednesday
    const p2 = await portfolio();
    expect(p2.swapPL - p1.swapPL).toBeCloseTo(daily * 3, 1);
    await closeFx({ symbol: 'NZDUSD' });
  });

  test('display-currency rates come from the live pairs', async () => {
    const [fx, rates] = await Promise.all([pairs(), api('/api/fx').then((r) => r.json())]);
    expect(rates.rates.EUR).toBeCloseTo(1 / fx.EURUSD.price, 3);
    expect(rates.rates.JPY).toBeCloseTo(fx.USDJPY.price, 0);
    // Currencies without a pair keep their indicative rate.
    expect(rates.rates.INR).toBe(84);
  });

  test('validates pair, direction and leverage', async () => {
    expect((await openFx({ symbol: 'EURXYZ', direction: 'long', quantity: 1000 })).body).toMatchObject({ code: 'unknown_contract' });
    expect((await openFx({ symbol: 'BTC-PERP', direction: 'long', quantity: 1000 })).body).toMatchObject({ code: 'unknown_contract' });
    expect((await openFx({ symbol: 'EURUSD', direction: 'sideways', quantity: 1000 })).body).toMatchObject({ code: 'invalid_direction' });
    expect((await openFx({ symbol: 'EURUSD', direction: 'long', quantity: 1000, leverage: 100 })).body).toMatchObject({ code: 'invalid_leverage', max: 50 });
    expect((await closeFx({ symbol: 'EURUSD' })).body).toMatchObject({ code: 'no_position' });
  });
});
