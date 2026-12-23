# Problem Statement: Generic Google Workspace MCP Server

## 1. Objective & Vision
Build a lightweight, extensible, and strictly compliant **Model Context Protocol (MCP) Server** that provides AI agents with standardized tools to interact with Google Workspace—specifically **sending emails via Gmail** and **appending data to existing Google Docs**. 

The server must be **agent-agnostic**, meaning it strictly adheres to the open MCP specification so it can seamlessly plug into **Cursor, Antigravity, Claude Desktop, ChatGPT (via MCP/OpenAPI adapters), Gemini CLI/agents**, or any other MCP-compliant host without requiring custom agent-side modifications.

---

## 2. Core Functional Requirements

The MCP server must expose the following tools with strict JSON Schema definitions, clear descriptions (optimized for LLM tool selection), and descriptive error handling:

### Tool 1: `send_gmail`
* **Purpose:** Send an email via the authenticated user's Gmail account.
* **Inputs:**
  * `to` (string | array of strings, required): Recipient email address(es).
  * `subject` (string, required): The subject line of the email.
  * `body` (string, required): The content of the email.
  * `cc` (string | array of strings, optional): CC recipient email address(es).
  * `bcc` (string | array of strings, optional): BCC recipient email address(es).
  * `is_html` (boolean, optional, default: `false`): Whether the body should be parsed as HTML or plain text.
* **Behavior:**
  * Construct a valid RFC 2822 email message.
  * Base64url-encode the raw message.
  * Call the Gmail API (`users.messages.send`).
* **Output:**
  * Structured confirmation containing the `messageId`, `threadId`, and a human-readable success status.

### Tool 2: `append_to_google_doc`
* **Purpose:** Append text or formatted content to the end of an existing Google Doc.
* **Inputs:**
  * `document_id` (string, required): The unique Google Doc ID (or full URL, which the server should safely parse to extract the ID).
  * `content` (string, required): The text content to append.
  * `add_newline` (boolean, optional, default: `true`): Whether to prepend a newline (`\n`) before appending to prevent merging with the last existing word.
* **Behavior:**
  * Fetch the document metadata via `docs.documents.get` to determine the current `endIndex` of the document body.
  * Calculate the safe insertion index (typically `endIndex - 1`).
  * Execute `docs.documents.batchUpdate` with an `insertText` request.
* **Output:**
  * Structured confirmation containing the `document_id`, `inserted_at_index`, and a direct link to the document.

*(Optional Extension Tool for Better UX)*
### Tool 3: `search_google_docs` (Optional / Recommended)
* **Purpose:** Allow agents to find a `document_id` by title if the user only provides a document name.
* **Inputs:** `query` (string, required).
* **Behavior:** Query Google Drive API (`files.list`) filtering by `mimeType='application/vnd.google-apps.document'`.

---

## 3. Transport & Interoperability Architecture

To guarantee compatibility with **ChatGPT, Claude, Gemini, Cursor, and Antigravity**, the server must support dual transport mechanisms (configurable via CLI flag or environment variable):

1. **`stdio` Transport (Default for Local Agents):**
   * Required for Cursor, Antigravity, Claude Desktop, and local Gemini/MCP clients.
   * **Critical Rule:** Never write debug logs or plain text to `stdout`. All logging must go to `stderr` so JSON-RPC messages remain uncorrupted.
2. **Streamable HTTP / SSE Transport (For Remote & Web Agents):**
   * Required for remote deployments, web-based agents, or ChatGPT custom integrations.
   * Should expose `/mcp` (or `/sse` and `/messages`) with optional API key/Bearer token protection.

---

## 4. Authentication & Security Requirements

* **Protocol:** Google OAuth 2.0.
* **Required Scopes (Least Privilege):**
  * `https://www.googleapis.com/auth/gmail.send`
  * `https://www.googleapis.com/auth/documents`
  * `https://www.googleapis.com/auth/drive.readonly` *(only if implementing `search_google_docs`)*
* **Credential Management:**
  * Load `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` (or path to `credentials.json`) from environment variables.
  * Persist the OAuth `token.json` (with `refresh_token`) securely on disk or in a configurable path (`GOOGLE_TOKEN_PATH`).
  * **Auto-Refresh:** Automatically refresh expired access tokens without crashing the MCP server.
  * **Setup Helper:** Provide a standalone CLI command (e.g., `npm run auth` or `python -m auth`) to complete the initial browser-based OAuth flow before connecting an AI agent.
* **Data Safety:** Never hardcode secrets or log email bodies/OAuth tokens.

---

## 5. Recommended Tech Stack & Project Structure

*(Choose either **TypeScript/Node.js** or **Python** based on preference; TypeScript is shown below as the recommended default for the MCP SDK).*

* **Runtime:** Node.js >= 18 (with TypeScript)
* **Key Dependencies:**
  * `@modelcontextprotocol/sdk` (Official MCP SDK)
  * `googleapis` (Official Google API Client)
  * `zod` (Schema validation for tool inputs)
  * `dotenv` (Environment variable management)

### Proposed Folder Structure
```text
google-workspace-mcp/
├── src/
│   ├── index.ts              # Entry point: initializes MCP server & selects transport (stdio/http)
│   ├── auth/
│   │   ├── oauth.ts          # OAuth2 client setup & auto-refresh logic
│   │   └── setup.ts          # Standalone CLI script for initial browser login
│   ├── tools/
│   │   ├── gmail.ts          # send_gmail tool definition & handler
│   │   └── docs.ts           # append_to_google_doc tool definition & handler
│   └── utils/
│       └── logger.ts         # stderr-only logger
├── .env.example              # Template for required environment variables
├── package.json
├── tsconfig.json
└── README.md                 # Setup instructions & config snippets for Cursor/Claude/Gemini
```

---

## 6. Error Handling & Edge Cases

The server must gracefully catch API and validation errors and return MCP-compliant error responses (`isError: true` with a clear, actionable message for the LLM) rather than crashing the process:
1. **Invalid Email / Missing Fields:** Return a clear Zod validation error explaining which field failed.
2. **Invalid Document ID / URL:** Gracefully extract the ID if a full Google Docs URL is passed (`https://docs.google.com/document/d/<ID>/edit`). If not found (`404`), return a helpful error.
3. **Permission Denied (`403`):** Instruct the user to check their Google Cloud Console API enablement or re-run the OAuth setup.
4. **Empty Document:** Handle `endIndex` edge cases on newly created/empty Google Docs safely.
5. **Rate Limits (`429`):** Return a retryable message instructing the agent to wait before retrying.

---

## 7. Deliverables & Acceptance Criteria

When building this project in Cursor or Antigravity, the implementation is considered complete when:
- [ ] Both `send_gmail` and `append_to_google_doc` tools are implemented and validated with Zod.
- [ ] The standalone OAuth setup script generates a valid `token.json` with refresh capabilities.
- [ ] The server supports `stdio` transport cleanly (zero stray `console.log` calls).
- [ ] A `TRANSPORT=http` mode is implemented for remote/cross-agent compatibility.
- [ ] `README.md` includes step-by-step Google Cloud Console setup instructions and ready-to-paste JSON configuration blocks for **Cursor**, **Claude Desktop**, and **Antigravity**.