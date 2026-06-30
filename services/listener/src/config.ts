// Listener configuration, read from the environment.
export const config = {
  port: Number(process.env.LISTENER_PORT ?? 8787),
  engineUrl: process.env.ENGINE_URL ?? "http://127.0.0.1:8000",
  heliusApiKey: process.env.HELIUS_API_KEY ?? "",
  heliusRpcUrl:
    process.env.HELIUS_RPC_URL ??
    `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY ?? ""}`,
  // Quote mint we care about (wrapped SOL).
  wsolMint: "So11111111111111111111111111111111111111112",
};
