import { setTimeout as sleep } from "node:timers/promises";
import { Photon } from "@photon-ai/api/2026-07-01";
import { Capy } from "./capy.ts";
import { loadConfig } from "./config.ts";
import { CaptainProxy } from "./proxy.ts";

const config = loadConfig(process.env);
const photon = new Photon({
  baseUrl: config.photonApiUrl,
  headers: { Authorization: `Bearer ${config.photonApiKey}` },
});
const proxy = new CaptainProxy(photon, new Capy(config.capyApiUrl, config.capyApiKey), config);

/** Neither stream reconnects by itself. Each run resumes from the last cursor it read. */
async function keepRunning(name: string, run: () => Promise<void>): Promise<never> {
  let failures = 0;
  for (;;) {
    const started = Date.now();
    await run().catch((error: Error) => console.error(`${name}: ${error.message}`));
    failures = Date.now() - started > 60_000 ? 1 : failures + 1;
    await sleep(Math.min(1000 * 2 ** failures, 60_000));
  }
}

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

await proxy.restoreChat().catch((error: Error) => console.error(`Couldn't look up the last chat: ${error.message}`));
await Promise.all([
  keepRunning("Photon stream", () => proxy.readPhoton()),
  keepRunning("Capy stream", () => proxy.readCaptain()),
]);
