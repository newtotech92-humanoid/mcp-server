import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SCOPES } from "../auth/scopes.js";
import { createDraft, sendEmail } from "../services/gmailService.js";
import { runTool, type ServerDeps } from "./common.js";

const Email = z.email({ message: "must be a valid email address" });
const Recipients = z.union([Email, z.array(Email).min(1).max(100)]);
const noLineBreaks = (s: string) => !/[\r\n]/.test(s);

export const SendGmailInput = z.object({
  to: Recipients.describe("Recipient email address, or a list of addresses."),
  subject: z
    .string()
    .min(1)
    .max(998)
    .refine(noLineBreaks, "must not contain line breaks")
    .describe("Subject line of the email."),
  body: z.string().min(1).max(5_000_000).describe("Email body. Plain text unless is_html is true."),
  cc: Recipients.optional().describe("CC recipient address, or a list of addresses."),
  bcc: Recipients.optional().describe("BCC recipient address, or a list of addresses."),
  is_html: z.boolean().optional().default(false).describe("Set to true if `body` contains HTML markup."),
});

export const SendGmailOutput = z.object({
  status: z.literal("sent"),
  messageId: z.string(),
  threadId: z.string(),
  recipients: z.object({ to: z.number(), cc: z.number(), bcc: z.number() }),
  message: z.string(),
});

export const CreateGmailDraftOutput = z.object({
  status: z.literal("drafted"),
  draftId: z.string(),
  messageId: z.string(),
  threadId: z.string(),
  recipients: z.object({ to: z.number(), cc: z.number(), bcc: z.number() }),
  message: z.string(),
});

export function registerGmailTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    "create_gmail_draft",
    {
      title: "Create Gmail Draft",
      description:
        "Save an email as a draft in the authenticated user's Gmail account without sending it, so the user can review and send it. " +
        "Supports one or more recipients, CC, BCC, and optional HTML bodies (set is_html=true). Returns the draftId, messageId and threadId. " +
        "Prefer this over send_gmail when the user wants to review before sending. Never retried automatically.",
      inputSchema: SendGmailInput.shape,
      outputSchema: CreateGmailDraftOutput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) =>
      runTool(deps, "create_gmail_draft", [SCOPES.gmailCompose], async (client) => {
        const result = await createDraft(deps.apis.gmail(client), args, deps.config.gmail);
        return {
          text: `${result.message} draftId=${result.draftId} messageId=${result.messageId}`,
          structured: { ...result },
        };
      }),
  );

  server.registerTool(
    "send_gmail",
    {
      title: "Send Gmail",
      description:
        "Send an email from the authenticated user's Gmail account. Use this only when the user explicitly asks to send or email something. " +
        "Supports one or more recipients, CC, BCC, and optional HTML bodies (set is_html=true). Returns the Gmail messageId and threadId. " +
        "This action is not reversible and is never retried automatically.",
      inputSchema: SendGmailInput.shape,
      outputSchema: SendGmailOutput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) =>
      runTool(deps, "send_gmail", [SCOPES.gmailSend], async (client) => {
        const result = await sendEmail(deps.apis.gmail(client), args, deps.config.gmail);
        return {
          text: `${result.message} messageId=${result.messageId} threadId=${result.threadId}`,
          structured: { ...result },
        };
      }),
  );
}
