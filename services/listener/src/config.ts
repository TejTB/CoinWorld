// Listener configuration, read from the environment.
const heliusApiKey = process.env.HELIUS_API_KEY ?? "";

export const config = {
  port: Number(process.env.LISTENER_PORT ?? 8787),
  engineUrl: process.env.ENGINE_URL ?? "http://127.0.0.1:8000",
  heliusApiKey,
  heliusRpcUrl:
    process.env.HELIUS_RPC_URL ??
    `https://mainnet.helius-rpc.com/?api-key=${heliusApiKey}`,
  // Live holder + cluster enrichment (paid RPC). DEFAULT OFF for production
  // safety: true ONLY when a Helius key is present AND explicitly opted in via
  // LIVE_ENRICH=1|true. Never commit a key — set it in .env only.
  liveEnrich:
    Boolean(heliusApiKey) &&
    (process.env.LIVE_ENRICH === "1" || process.env.LIVE_ENRICH === "true"),
  // Live launch feed (WebSocket subscription to pump.fun launches). DEFAULT OFF,
  // same convention as liveEnrich: true ONLY when a Helius key is present AND
  // explicitly opted in via LIVE_FEED=1|true. With it off the listener is a pure
  // receiver, byte-identical to before this feature.
  liveFeed:
    Boolean(heliusApiKey) &&
    (process.env.LIVE_FEED === "1" || process.env.LIVE_FEED === "true"),
  // Which subscription the launch feed uses. "logs" (default) works on the free
  // tier via logsSubscribe + client-side CreateEvent decode; "transactions" uses
  // Helius enhanced transactionSubscribe (paid plans). Overridable so an operator
  // on a paid plan can opt into the richer stream. The active mode is logged at
  // startup, and "transactions" falls back to "logs" if the plan rejects it.
  launchFeedMode: (process.env.LAUNCH_FEED_MODE === "transactions"
    ? "transactions"
    : "logs") as "logs" | "transactions",
  // Helius WebSocket endpoint (mirrors heliusRpcUrl; key stays in the URL only).
  heliusWsUrl:
    process.env.HELIUS_WS_URL ??
    `wss://mainnet.helius-rpc.com/?api-key=${heliusApiKey}`,
  // Outbound-RPC budget for the launch feed. Each admitted launch costs ~1 DAS
  // getAsset (+ enrichLive only if it crosses the floor), so we cap admissions
  // per second and drop the excess (observe mode tolerates undersampling; a 429
  // storm it does not). Free tier is 10 req/s; default leaves headroom.
  launchFeedRps: Number(process.env.LAUNCH_FEED_RPS ?? 5),
  // Curve-yield measurement (Sprint 02b-pre). DEFAULT OFF, same convention as
  // liveFeed: re-polls each detected launch's bonding curve for a bounded
  // window to measure what fraction ever cross the real-liquidity floor and
  // how fast. Requires LIVE_FEED (there is nothing to track without it).
  trackYield:
    Boolean(heliusApiKey) &&
    (process.env.TRACK_YIELD === "1" || process.env.TRACK_YIELD === "true"),
  // How long a mint stays tracked after detection (minutes).
  trackWindowMin: Number(process.env.TRACK_WINDOW_MIN ?? 30),
  // Re-poll cadence per tracked mint (seconds). Polls are BATCHED (<=100 curve
  // accounts per RPC call), so cost scales with ceil(tracked/100)/cadence.
  trackPollS: Number(process.env.TRACK_POLL_S ?? 20),
  // Concurrent tracked-mint cap; oldest evicted (recorded as censored) beyond it.
  maxTracked: Number(process.env.MAX_TRACKED ?? 300),
  // Quote mint we care about (wrapped SOL).
  wsolMint: "So11111111111111111111111111111111111111112",
};
