import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AuthProvider, OAuth2Client } from "../auth/oauth.js";
import type { AppConfig } from "../config.js";
import { AppError, AuthRequiredError, toToolError } from "../errors.js";
import type { GoogleApis } from "../services/apis.js";
import type { Logger } from "../utils/logger.js";

export interface ServerDeps {
  config: AppConfig;
  logger: Logger;
  auth: AuthProvider;
  apis: GoogleApis;
}

/**
 * Shared wrapper for every tool: auth, correlation IDs, timing, and error -> `isError` result mapping.
 * Never throws, so a failing Google call can't take down the server.
 */
export async function runTool<T extends Record<string, unknown>>(
  deps: ServerDeps,
  tool: string,
  scopes: string[],
  fn: (client: OAuth2Client) => Promise<{ text: string; structured: T }>,
): Promise<CallToolResult> {
  const correlationId = randomUUID();
  const started = Date.now();
  deps.logger.info("tool call started", { tool, correlationId });
  try {
    const client = await deps.auth.getClient(scopes);
    const { text, structured } = await fn(client);
    deps.logger.info("tool call succeeded", { tool, correlationId, durationMs: Date.now() - started });
    return { content: [{ type: "text", text }], structuredContent: structured };
  } catch (err) {
    if (err instanceof AuthRequiredError) deps.auth.reset();
    const code = err instanceof AppError ? err.code : "INTERNAL";
    const cause = err instanceof AppError ? err.cause : err;
    deps.logger[code === "INTERNAL" ? "error" : "warn"]("tool call failed", {
      tool,
      correlationId,
      code,
      durationMs: Date.now() - started,
      error: err,
      cause,
    });
    return toToolError(err, { tool, correlationId });
  }
}
