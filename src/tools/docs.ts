import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SCOPES } from "../auth/scopes.js";
import { appendText } from "../services/docsService.js";
import { runTool, type ServerDeps } from "./common.js";

export const AppendToDocInput = z.object({
  document_id: z
    .string()
    .min(1)
    .max(2048)
    .describe("Google Doc ID, or the full document URL (https://docs.google.com/document/d/<ID>/edit)."),
  content: z.string().min(1).max(1_000_000).describe("Plain text to append to the end of the document."),
  add_newline: z
    .boolean()
    .optional()
    .default(true)
    .describe("Prepend a newline so the content starts on a new line instead of merging with the last word."),
});

export const AppendToDocOutput = z.object({
  status: z.literal("appended"),
  document_id: z.string(),
  title: z.string(),
  inserted_at_index: z.number().int(),
  characters_added: z.number().int(),
  document_url: z.string(),
});

export function registerDocsTools(server: McpServer, deps: ServerDeps): void {
  const searchHint = deps.config.enableDriveSearch
    ? " If you only know the document's title, call search_google_docs first to find its ID."
    : "";
  server.registerTool(
    "append_to_google_doc",
    {
      title: "Append to Google Doc",
      description:
        "Append plain text to the end of an existing Google Doc. Accepts either a document ID or a full Google Docs URL. " +
        "Existing content is never modified." +
        searchHint,
      inputSchema: AppendToDocInput.shape,
      outputSchema: AppendToDocOutput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) =>
      runTool(deps, "append_to_google_doc", [SCOPES.documents], async (client) => {
        const result = await appendText(deps.apis.docs(client), {
          documentId: args.document_id,
          content: args.content,
          addNewline: args.add_newline,
        });
        const name = result.title ? `"${result.title}"` : result.document_id;
        return {
          text: `Appended ${result.characters_added} characters to ${name} at index ${result.inserted_at_index}. ${result.document_url}`,
          structured: { ...result },
        };
      }),
  );
}
