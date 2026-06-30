import { config } from "./config.js";
import type { MarketEvent } from "./types.js";

// Thin client that forwards normalized events to the Python engine.
export async function sendEvent(event: MarketEvent): Promise<void> {
  await post("/events", event);
}

export async function sendPrice(mint: string, priceSol: number): Promise<void> {
  await post("/price", { mint, price_sol: priceSol });
}

async function post(path: string, body: unknown): Promise<void> {
  const url = `${config.engineUrl}${path}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.warn(`[engine] ${path} -> ${res.status} ${await res.text()}`);
      return;
    }
    const data = (await res.json()) as { kind?: string; detail?: string };
    if (data.kind && data.kind !== "noop") {
      console.log(`[engine] ${path} -> ${data.kind}: ${data.detail ?? ""}`);
    }
  } catch (err) {
    console.error(`[engine] failed to reach ${url}:`, (err as Error).message);
  }
}
