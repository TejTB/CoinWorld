import { describe, it, expect, vi, afterEach } from "vitest";
import fixtures from "./__fixtures__/pumpLaunchMessages.json";
import { config } from "./config.js";
import { normalizeWebhook } from "./normalize.js";
import {
  PUMP_FUN_BONDING_CURVE_PROGRAM,
  CREATE_EVENT_DISCRIMINATOR,
  detectLaunch,
  launchToWebhookPayload,
  MintDeduper,
  TokenBucket,
  backoffDelayMs,
  processLaunchMessage,
  maybeStartLaunchFeed,
  type LaunchFeedContext,
} from "./subscribe.js";

// Known-good decodes of the captured real launches (see fixture _comment).
const CREATE_MINTS = [
  "AdCM5fVquq6XQzhhmkkuCPDcbGT3BhacXh7Vgk1vpump",
  "VeCx3sVggdEsHzBpmRKcnknutRA54szuA2tFFDEpump",
  "FkgcXmdXMgT9ZKM4oKVZkjReYakcgFkrTt8fEWdipump",
];

afterEach(() => {
  config.liveFeed = false;
  vi.restoreAllMocks();
});

describe("detectLaunch (logs mode) against real captured fixtures", () => {
  it("extracts the launched mint from each real CreateEvent message", () => {
    fixtures.creates.forEach((msg, i) => {
      const launch = detectLaunch(msg, "logs");
      expect(launch, `create #${i}`).not.toBeNull();
      expect(launch!.mint).toBe(CREATE_MINTS[i]);
      expect(typeof launch!.signature).toBe("string");
      expect(launch!.signature!.length).toBeGreaterThan(40);
    });
  });

  it("returns null for non-create (buy/sell) messages touching the same program", () => {
    fixtures.nonCreates.forEach((msg, i) => {
      expect(detectLaunch(msg, "logs"), `nonCreate #${i}`).toBeNull();
    });
  });

  it("returns null for subscription-confirmation / malformed messages", () => {
    expect(detectLaunch({ jsonrpc: "2.0", id: 1, result: 12345 }, "logs")).toBeNull();
    expect(detectLaunch({}, "logs")).toBeNull();
    expect(detectLaunch(null, "logs")).toBeNull();
    expect(detectLaunch("nonsense", "logs")).toBeNull();
  });

  it("uses the CreateEvent anchor discriminator, not fragile instruction strings", () => {
    // The discriminator constant must match sha256('event:CreateEvent')[:8].
    expect(CREATE_EVENT_DISCRIMINATOR).toBe("1b72a94ddeeb6376");
  });
});

describe("launchToWebhookPayload -> existing normalizeWebhook path", () => {
  it("maps a detected launch into a payload the EXISTING normalizer consumes", async () => {
    config.liveEnrich = false; // keep the default (no-RPC) path
    const launch = detectLaunch(fixtures.creates[0], "logs")!;
    const payload = launchToWebhookPayload(launch);

    const events = await normalizeWebhook(payload);
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev.type).toBe("pool_created");
    expect(ev.token.mint).toBe(CREATE_MINTS[0]);
    // routed to the pump.fun adapter by program id
    expect(ev.meta?.adapter).toBe("pumpfun");
    // no raw account carried in a logs message => conservative baseline pool
    expect(ev.pool?.base_mint).toBe(CREATE_MINTS[0]);
  });

  it("tags the payload with the pump.fun bonding-curve program id", () => {
    const payload = launchToWebhookPayload({ mint: CREATE_MINTS[1], signature: "sig" }) as {
      instructions: { programId: string }[];
    };
    expect(payload.instructions[0].programId).toBe(PUMP_FUN_BONDING_CURVE_PROGRAM);
  });
});

describe("MintDeduper", () => {
  it("reports the first sighting as new and repeats as duplicates", () => {
    const d = new MintDeduper(100);
    expect(d.add("mintA")).toBe(true);
    expect(d.add("mintA")).toBe(false);
    expect(d.add("mintB")).toBe(true);
    expect(d.add("mintA")).toBe(false);
  });

  it("evicts oldest entries beyond capacity (bounded memory)", () => {
    const d = new MintDeduper(2);
    d.add("a");
    d.add("b"); // window: a,b
    expect(d.add("c")).toBe(true); // new -> evicts oldest "a", window: b,c
    expect(d.add("a")).toBe(true); // "a" was evicted -> seen as new again
    expect(d.add("c")).toBe(false); // "c" still inside the window
  });
});

describe("TokenBucket rate limiter", () => {
  it("allows up to the burst then blocks until refilled", () => {
    let now = 1_000_000;
    const clock = () => now;
    const bucket = new TokenBucket(10, 3, clock); // 10/s, burst 3
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(false); // burst exhausted
    now += 100; // 0.1s -> +1 token at 10/s
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(false);
  });
});

describe("backoffDelayMs", () => {
  it("grows exponentially and caps", () => {
    expect(backoffDelayMs(0)).toBe(1000);
    expect(backoffDelayMs(1)).toBe(2000);
    expect(backoffDelayMs(2)).toBe(4000);
    expect(backoffDelayMs(10)).toBe(30000); // capped at 30s
  });
});

describe("processLaunchMessage pipeline (detect -> dedupe -> rate-limit -> feed)", () => {
  function ctx(overrides: Partial<LaunchFeedContext> = {}): LaunchFeedContext {
    return {
      mode: "logs",
      deduper: new MintDeduper(100),
      limiter: new TokenBucket(100, 100),
      onLaunch: vi.fn(async () => {}),
      log: () => {},
      stats: { detected: 0, deduped: 0, rateLimited: 0, forwarded: 0 },
      ...overrides,
    };
  }

  it("forwards a real launch exactly once and dedupes the repeat", async () => {
    const c = ctx();
    const r1 = await processLaunchMessage(fixtures.creates[0], c);
    const r2 = await processLaunchMessage(fixtures.creates[0], c); // same mint again
    expect(r1).toBe("forwarded");
    expect(r2).toBe("duplicate");
    expect(c.onLaunch).toHaveBeenCalledTimes(1);
    expect(c.stats.forwarded).toBe(1);
    expect(c.stats.deduped).toBe(1);
    // the payload handed downstream carries the mint
    const payload = (c.onLaunch as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      tokenTransfers: { mint: string }[];
    };
    expect(payload.tokenTransfers[0].mint).toBe(CREATE_MINTS[0]);
  });

  it("skips non-launch messages without calling downstream", async () => {
    const c = ctx();
    const r = await processLaunchMessage(fixtures.nonCreates[0], c);
    expect(r).toBe("skip");
    expect(c.onLaunch).not.toHaveBeenCalled();
  });

  it("drops (does not forward) when the outbound RPC budget is exhausted", async () => {
    const c = ctx({ limiter: new TokenBucket(0.0001, 0) }); // no tokens
    const r = await processLaunchMessage(fixtures.creates[1], c);
    expect(r).toBe("rate_limited");
    expect(c.onLaunch).not.toHaveBeenCalled();
    expect(c.stats.rateLimited).toBe(1);
  });
});

describe("LIVE_FEED gate (maybeStartLaunchFeed)", () => {
  it("does NOTHING and opens no socket when config.liveFeed is off", () => {
    config.liveFeed = false;
    const createSocket = vi.fn();
    const handle = maybeStartLaunchFeed({ onLaunch: async () => {}, createSocket });
    expect(handle).toBeNull();
    expect(createSocket).not.toHaveBeenCalled();
  });

  it("opens a socket when config.liveFeed is on", () => {
    config.liveFeed = true;
    const fakeSocket = {
      on: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
    };
    const createSocket = vi.fn(() => fakeSocket);
    const handle = maybeStartLaunchFeed({ onLaunch: async () => {}, createSocket });
    expect(handle).not.toBeNull();
    expect(createSocket).toHaveBeenCalledTimes(1);
    handle!.stop();
  });
});
