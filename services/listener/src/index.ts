import express from "express";
import { config } from "./config.js";
import { sendEvent, sendPrice } from "./engineClient.js";
import { normalizeWebhook } from "./normalize.js";
import { maybeStartLaunchFeed } from "./subscribe.js";
import type { MarketEvent } from "./types.js";

// The listener exposes a small HTTP surface:
//   POST /helius/webhook  -> raw Helius enhanced-tx payloads (configure in Helius)
//   POST /event           -> push an already-normalized MarketEvent (testing/manual)
//   POST /price           -> push a price tick for a held token
//   GET  /health
const app = express();
app.use(express.json({ limit: "5mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, engine: config.engineUrl, helius: Boolean(config.heliusApiKey) });
});

app.post("/helius/webhook", async (req, res) => {
  // Acknowledge fast so Helius doesn't retry; process asynchronously.
  res.json({ received: true });
  try {
    const events = await normalizeWebhook(req.body);
    for (const ev of events) await sendEvent(ev);
    if (events.length) console.log(`[listener] forwarded ${events.length} event(s)`);
  } catch (err) {
    console.error("[listener] webhook processing failed:", (err as Error).message);
  }
});

app.post("/event", async (req, res) => {
  await sendEvent(req.body as MarketEvent);
  res.json({ ok: true });
});

app.post("/price", async (req, res) => {
  const { mint, price_sol } = req.body as { mint: string; price_sol: number };
  await sendPrice(mint, price_sol);
  res.json({ ok: true });
});

app.listen(config.port, () => {
  console.log(`[listener] up on :${config.port} -> engine ${config.engineUrl}`);
  if (!config.heliusApiKey) {
    console.warn("[listener] HELIUS_API_KEY not set — enrichment disabled (paper-friendly).");
  }

  // Live launch feed (LIVE_FEED=1). Off by default: with the flag unset this is
  // a no-op and the listener is a pure receiver, exactly as before. When on,
  // each detected pump.fun launch is fed through the SAME path as an inbound
  // webhook (normalize -> floor gate -> enrich-if-crossed -> engine).
  const launchFeed = maybeStartLaunchFeed({
    onLaunch: async (payload) => {
      const events = await normalizeWebhook(payload);
      for (const ev of events) await sendEvent(ev);
    },
  });
  // When LIVE_FEED is off, maybeStartLaunchFeed returns null with no side
  // effects (no socket, no log) — startup output stays byte-identical to before.
  if (launchFeed) {
    console.log(
      `[listener] LIVE_FEED on — subscribing to pump.fun launches (${config.launchFeedMode} mode, <=${config.launchFeedRps} admissions/s).`,
    );
    const shutdown = () => launchFeed.stop();
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
});
