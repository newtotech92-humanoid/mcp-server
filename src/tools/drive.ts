import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SCOPES } from "../auth/scopes.js";
import { searchDocs } from "../services/driveService.js";
import { runTool, type ServerDeps } from "./common.js";

export const SearchDocsInput = z.object({
  query: z.string().trim().min(1).max(200).describe("Text to match against Google Doc titles (case-insensitive, partial match)."),
  max_results: z.number().int().min(1).max(25).optional().default(10).describe("Maximum number of results (1-25)."),
});

export const SearchDocsOutput = z.object({
  results: z.array(
    z.object({
      document_id: z.string(),
      title: z.string(),
      modified_time: z.string(),
      url: z.string(),
      owner: z.string(),
    }),
  ),
  count: z.number().int(),
  message: z.string(),
});

export function registerDriveTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    "search_google_docs",
    {
      title: "Search Google Docs",
      description:
        "Find Google Docs by title in the user's Google Drive (including shared drives). " +
        "Use this to look up a document_id when the user only gives a document name, then pass it to append_to_google_doc. " +
        "Results are sorted by most recently modified.",
      inputSchema: SearchDocsInput.shape,
      outputSchema: SearchDocsOutput.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) =>
      runTool(deps, "search_google_docs", [SCOPES.driveReadonly], async (client) => {
        const result = await searchDocs(deps.apis.drive(client), args.query, args.max_results);
        const lines = result.results.map((r) => `- ${r.title} (id: ${r.document_id}, modified: ${r.modified_time})`);
        return { text: [result.message, ...lines].join("\n"), structured: { ...result } };
      }),
  );
}
