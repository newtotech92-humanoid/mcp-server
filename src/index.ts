#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { createAuthProvider } from "./auth/oauth.js";
import { ConfigError, loadConfig, resolveTransport } from "./config.js";
import { defaultGoogleApis } from "./services/apis.js";
import type { ServerDeps } from "./server.js";
import { startHttp } from "./transports/http.js";
import { startStdio } from "./transports/stdio.js";
import { logger } from "./utils/logger.js";

// Hosts rarely launch us from the project folder, so also read the project-root .env. Existing vars win.
loadDotenv({ quiet: true });
loadDotenv({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env"), quiet: true });

async function main(): Promise<void> {
  const config = loadConfig();
  logger.setLevel(config.logLevel);
  const transport = resolveTransport(process.argv.slice(2), config);

  const deps: ServerDeps = {
    config,
    logger,
    auth: createAuthProvider(config, logger),
    apis: defaultGoogleApis,
  };

  logger.info("starting google-workspace-mcp", {
    transport,
    driveSearch: config.enableDriveSearch,
    tokenPath: config.google.tokenPath,
  });

  const stop = transport === "http" ? await startHttp(deps) : await startStdio(deps);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    stop()
      .catch((err: unknown) => logger.error("error during shutdown", { error: err }))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  if (transport === "stdio") process.stdin.on("end", () => shutdown("stdin closed"));
}

process.on("unhandledRejection", (reason) => {
  logger.error("unhandled promise rejection", { error: reason });
});
process.on("uncaughtException", (err) => {
  logger.error("uncaught exception", { error: err });
});

main().catch((err: unknown) => {
  const message = err instanceof ConfigError ? err.message : `Fatal startup error: ${(err as Error)?.message ?? err}`;
  logger.error(message);
  process.exit(1);
});
