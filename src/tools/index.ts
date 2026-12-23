import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerDeps } from "./common.js";
import { registerDocsTools } from "./docs.js";
import { registerDriveTools } from "./drive.js";
import { registerGmailTools } from "./gmail.js";

export function registerAllTools(server: McpServer, deps: ServerDeps): void {
  registerGmailTools(server, deps);
  registerDocsTools(server, deps);
  if (deps.config.enableDriveSearch) registerDriveTools(server, deps);
}

export type { ServerDeps } from "./common.js";
