import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools, type ServerDeps } from "./tools/index.js";

const pkg = createRequire(import.meta.url)("../package.json") as { name: string; version: string };

export const SERVER_NAME = "google-workspace-mcp";
export const SERVER_VERSION = pkg.version;

/** Transport-agnostic: stdio and HTTP both connect the server returned here. */
export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {}, logging: {} },
      instructions:
        "Google Workspace tools for the authenticated user: send emails with Gmail and append text to Google Docs" +
        (deps.config.enableDriveSearch ? ", and search Google Docs by title." : ".") +
        " Only send email or modify documents when the user explicitly asks to.",
    },
  );
  registerAllTools(server, deps);
  return server;
}

export type { ServerDeps };
