import { describe, expect, it, vi } from "vitest";
import {
  fetchMarketPriceHistory,
  fetchOraclePriceUpdates,
  getOracleFeedHealth,
} from "../../server/oraclePriceFeeds";

const now = Date.UTC(2026, 10, 20, 12, 0, 0);

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function providerFetch(overrides: { bitcoin?: unknown; ethereum?: unknown } = {}) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("coingecko.com")) {
      return jsonResponse({
        bitcoin: overrides.bitcoin ?? {
          usd: 67_000.125,
          last_updated_at: Math.floor((now - 30_000) / 1000),
        },
        ethereum: overrides.ethereum ?? {
          usd: 3_400.5,
          last_updated_at: Math.floor((now - 30_000) / 1000),
        },
      });
    }
    throw new Error(`Unexpected price source: ${url}`);
  }) as unknown as typeof fetch;
}

describe("automatic oracle price refresh", () => {
  it("accepts recent verified provider prices and never invents a GYDS quote", async () => {
    const result = await fetchOraclePriceUpdates(providerFetch(), now);

    expect(result.updates.map((update) => update.feedId)).toEqual(["BTC/USD", "ETH/USD"]);
    expect(result.updates.find((update) => update.feedId === "BTC/USD")?.value).toBe("67000.125");
    expect(result.errors["GYD/USD"]).toMatch(/Fiat exchange rates are not treated as token prices/);
    expect(result.errors["GYDS/USD"]).toMatch(/No verified public market listing/);
  });

  it("rejects stale and invalid upstream quotes", async () => {
    const fetcher = providerFetch({
      bitcoin: {
        usd: 67_000,
        last_updated_at: Math.floor((now - 10 * 60_000) / 1000),
      },
      ethereum: {
        usd: -1,
        last_updated_at: Math.floor((now - 30_000) / 1000),
      },
    });
    const result = await fetchOraclePriceUpdates(fetcher, now);

    expect(result.updates.some((update) => update.feedId === "BTC/USD")).toBe(false);
    expect(result.updates.some((update) => update.feedId === "ETH/USD")).toBe(false);
    expect(result.errors["BTC/USD"]).toMatch(/recent USD price/);
    expect(result.errors["ETH/USD"]).toMatch(/positive, recent USD price/);
  });

  it("reports provider outages without returning old or fabricated values", async () => {
    const fetcher = vi.fn(async () => jsonResponse({ error: "temporarily unavailable" }, 503)) as unknown as typeof fetch;
    const result = await fetchOraclePriceUpdates(fetcher, now);

    expect(result.updates).toEqual([]);
    expect(result.errors["BTC/USD"]).toMatch(/HTTP 503/);
    expect(result.errors["ETH/USD"]).toMatch(/HTTP 503/);
  });

  it("serves only fresh supported provider values as live", () => {
    const live = getOracleFeedHealth({
      feed_id: "BTC/USD",
      value: "67000",
      provider: "CoinGecko",
      active: true,
      source_updated_at: new Date(now - 30_000),
      last_updated: new Date(now - 10_000),
    }, now);
    const stale = getOracleFeedHealth({
      feed_id: "BTC/USD",
      value: "67000",
      provider: "CoinGecko",
      active: true,
      source_updated_at: new Date(now - 10 * 60_000),
      last_updated: new Date(now - 10 * 60_000),
    }, now);
    const manual = getOracleFeedHealth({
      feed_id: "GYDS/USD",
      value: "0.08",
      provider: "manual",
      active: true,
      last_updated: new Date(now),
    }, now);

    expect(live.status).toBe("live");
    expect(stale.status).toBe("stale");
    expect(manual.status).toBe("unavailable");
    expect(manual.source).toBeNull();
  });
});

describe("verified market price history", () => {
  it("returns timestamped CoinGecko candles for allowlisted assets", async () => {
    const history = vi.fn(async () => jsonResponse([
      [now - 2 * 60 * 60_000, 100, 110, 95, 105],
      [now - 60 * 60_000, 105, 115, 100, 112],
    ])) as unknown as typeof fetch;

    const result = await fetchMarketPriceHistory("ETH", 7, history, now);

    expect(result.status).toBe("live");
    expect(result.source).toBe("CoinGecko");
    expect(result.sourceUpdatedAt).toBe(new Date(now - 60 * 60_000).toISOString());
    expect(result.candles).toHaveLength(2);
    expect(result.candles[0]).toMatchObject({ open: 100, high: 110, low: 95, close: 105 });
    expect(String(history.mock.calls[0]?.[0])).toContain("/ethereum/ohlc");
  });

  it("does not request history for unsupported project-token quotes", async () => {
    const provider = vi.fn() as unknown as typeof fetch;

    const gyds = await fetchMarketPriceHistory("GYDS", 30, provider, now);
    const gyd = await fetchMarketPriceHistory("GYD", 30, provider, now);

    expect(gyds.status).toBe("unavailable");
    expect(gyds.candles).toEqual([]);
    expect(gyds.reason).toMatch(/No verified public market listing/);
    expect(gyd.status).toBe("unavailable");
    expect(gyd.reason).toMatch(/Fiat exchange rates are not treated as token prices/);
    expect(provider).not.toHaveBeenCalled();
  });

  it("rejects malformed candles and marks old provider data stale", async () => {
    const provider = vi.fn(async () => jsonResponse([
      [now - 60 * 60_000, 100, 90, 95, 105],
      [now - 60 * 60_000, 0, 110, 95, 105],
      [now - 72 * 60 * 60_000, 100, 110, 95, 105],
    ])) as unknown as typeof fetch;

    const result = await fetchMarketPriceHistory("BTC", 90, provider, now);

    expect(result.status).toBe("stale");
    expect(result.candles).toHaveLength(1);
    expect(result.reason).toMatch(/older than 48 hours/);
  });

  it("returns unavailable instead of inventing candles when the provider fails", async () => {
    const provider = vi.fn(async () => jsonResponse({ error: "unavailable" }, 503)) as unknown as typeof fetch;

    const result = await fetchMarketPriceHistory("BNB", 30, provider, now);

    expect(result.status).toBe("unavailable");
    expect(result.candles).toEqual([]);
    expect(result.reason).toMatch(/HTTP 503/);
  });
});
