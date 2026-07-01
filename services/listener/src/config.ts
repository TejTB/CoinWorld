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
  // Quote mint we care about (wrapped SOL).
  wsolMint: "So11111111111111111111111111111111111111112",
};
