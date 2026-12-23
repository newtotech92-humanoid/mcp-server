# Architecture: Generic Google Workspace MCP Server

> Companion design document for [`problemStatement.md`](./problemStatement.md).
> Target stack: **TypeScript on Node.js 18+** with `@modelcontextprotocol/sdk`, `googleapis`, `zod`, and `dotenv`.

---

## Table of Contents

1. [Goals and Non-Goals](#1-goals-and-non-goals)
2. [System Context](#2-system-context)
3. [High-Level Architecture](#3-high-level-architecture)
4. [Project Structure](#4-project-structure)
5. [Component Design](#5-component-design)
6. [Tool Specifications](#6-tool-specifications)
7. [Transport Layer](#7-transport-layer)
8. [Authentication and Token Lifecycle](#8-authentication-and-token-lifecycle)
9. [Error Handling Model](#9-error-handling-model)
10. [Logging and Observability](#10-logging-and-observability)
11. [Configuration Reference](#11-configuration-reference)
12. [Security Design](#12-security-design)
13. [Testing Strategy](#13-testing-strategy)
14. [Deployment and Client Integration](#14-deployment-and-client-integration)
15. [Implementation Plan](#15-implementation-plan)
16. [Acceptance Criteria Traceability](#16-acceptance-criteria-traceability)
17. [Future Extensions](#17-future-extensions)

---

## 1. Goals and Non-Goals

### Goals

| # | Goal |
|---|------|
| G1 | Expose `send_gmail` and `append_to_google_doc` (plus optional `search_google_docs`) as MCP tools with strict Zod/JSON Schema contracts. |
| G2 | Be **agent-agnostic**: rely only on the open MCP specification so the server works with Cursor, Claude Desktop, Antigravity, Gemini CLI, ChatGPT and any other MCP host. |
| G3 | Support two transports from a single codebase: **stdio** (default) and **Streamable HTTP**. |
| G4 | Use Google OAuth 2.0 with least-privilege scopes, persistent refresh tokens and silent auto-refresh. |
| G5 | Never crash on user or API errors. Every failure becomes an MCP result with `isError: true` and a message the LLM can act on. |
| G6 | Never corrupt the stdio JSON-RPC stream and never log secrets or message content. |
| G7 | Stay lightweight and make it easy to add more Workspace tools later (Sheets, Calendar, Drive). |

### Non-Goals (v1)

- Multi-tenant hosting with per-user Google identities. v1 is **single-user**: one Google account per server instance. See [Future Extensions](#17-future-extensions).
- Reading email, managing drafts, or attachments.
- Rich Docs formatting (headings, tables, images). v1 appends plain text only.
- A UI. The only interactive surface is the one-time OAuth setup CLI.

---

## 2. System Context

```mermaid
flowchart LR
    subgraph Hosts["MCP Hosts (AI agents)"]
        C[Cursor]
        CD[Claude Desktop]
        AG[Antigravity]
        GC[Gemini CLI]
        GPT[ChatGPT / web agents]
    end

    subgraph Server["google-workspace-mcp"]
        S[MCP Server]
    end

    subgraph Google["Google Cloud"]
        OA[OAuth 2.0<br/>accounts.google.com]
        GM[Gmail API]
        GD[Docs API]
        DR[Drive API]
    end

    C -- stdio --> S
    CD -- stdio --> S
    AG -- stdio --> S
    GC -- stdio --> S
    GPT -- HTTPS /mcp --> S

    S -- token refresh --> OA
    S -- users.messages.send --> GM
    S -- documents.get / batchUpdate --> GD
    S -- files.list --> DR
```

**Actors**

- **MCP host:** launches the server (stdio) or connects to it (HTTP), lists tools, and calls them on behalf of the LLM.
- **End user:** runs the OAuth setup once, then talks to the agent.
- **Google APIs:** the only systems the server sends data to.

---

## 3. High-Level Architecture

The server is split into layers. Each layer depends only on the layers below it.

```mermaid
flowchart TB
    subgraph L1["1. Entry and Transport"]
        IDX[index.ts<br/>bootstrap and transport selection]
        STDIO[transports/stdio.ts]
        HTTP[transports/http.ts<br/>Express + Streamable HTTP]
    end

    subgraph L2["2. MCP Layer"]
        SRV[server.ts<br/>McpServer factory + tool registry]
    end

    subgraph L3["3. Tool Layer (thin adapters)"]
        TG[tools/gmail.ts]
        TD[tools/docs.ts]
        TS[tools/drive.ts]
    end

    subgraph L4["4. Service Layer (Google logic)"]
        SG[services/gmailService.ts<br/>MIME builder + send]
        SD[services/docsService.ts<br/>index math + insert]
        SDR[services/driveService.ts<br/>search]
    end

    subgraph L5["5. Infrastructure"]
        AUTH[auth/oauth.ts<br/>OAuth2 client, token store, refresh]
        CFG[config.ts<br/>env parsing with zod]
        ERR[errors.ts<br/>error mapping]
        LOG[utils/logger.ts<br/>stderr only]
    end

    IDX --> STDIO & HTTP
    STDIO & HTTP --> SRV
    SRV --> TG & TD & TS
    TG --> SG
    TD --> SD
    TS --> SDR
    SG & SD & SDR --> AUTH
    TG & TD & TS --> ERR
    L1 & L2 & L3 & L4 --> LOG
    L1 & L5 --> CFG
```

**Design principles**

1. **Transport-agnostic core.** `createServer()` returns a fully configured `McpServer`. Transports only connect it to I/O, so tool code never knows whether it runs over stdio or HTTP.
2. **Thin tools, thick services.** Tool files hold the schema, description, annotations and result formatting. Services hold the Google API calls and business rules (MIME building, index math), so they can be unit tested without MCP.
3. **Errors are data.** Services throw typed errors. One function, `toToolError()`, turns them into MCP results.
4. **Lazy auth.** The server starts and lists tools even when no token exists. Auth is only checked when a tool is called, and a missing token produces an actionable error instead of a startup crash. This matters because many hosts hide stderr and treat a crashing server as "no tools".

---

## 4. Project Structure

This extends the structure proposed in the problem statement with a service layer, centralized config and error handling, and a test suite.

```text
google-workspace-mcp/
├── src/
│   ├── index.ts                 # Entry: load config, build server, start chosen transport
│   ├── server.ts                # createServer(): McpServer + registers all tools
│   ├── config.ts                # Zod-validated environment config (single source of truth)
│   ├── errors.ts                # Error classes + toToolError() mapper
│   ├── auth/
│   │   ├── oauth.ts             # getAuthClient(): OAuth2Client with auto-refresh + persistence
│   │   ├── tokenStore.ts        # Atomic read/write of token.json with restricted permissions
│   │   └── setup.ts             # `npm run auth`: loopback browser OAuth flow
│   ├── transports/
│   │   ├── stdio.ts             # StdioServerTransport wiring
│   │   └── http.ts              # Express app: /mcp, /healthz, bearer auth, origin check
│   ├── tools/
│   │   ├── index.ts             # registerAllTools(server)
│   │   ├── gmail.ts             # send_gmail definition + handler
│   │   ├── docs.ts              # append_to_google_doc definition + handler
│   │   └── drive.ts             # search_google_docs definition + handler (optional)
│   ├── services/
│   │   ├── gmailService.ts      # buildMimeMessage(), sendEmail()
│   │   ├── docsService.ts       # parseDocumentId(), getEndIndex(), appendText()
│   │   └── driveService.ts      # searchDocs()
│   └── utils/
│       ├── logger.ts            # stderr-only structured logger with redaction
│       ├── recipients.ts        # Normalize string | string[] -> validated string[]
│       └── retry.ts             # Backoff helper (idempotent reads only)
├── tests/
│   ├── unit/                    # MIME builder, ID parser, index math, error mapper
│   ├── integration/             # Tool handlers with mocked googleapis
│   └── e2e/                     # MCP client <-> server over stdio and HTTP (InMemory/real)
├── scripts/
│   └── check-no-stdout.mjs      # CI guard: fail on console.log / process.stdout.write in src/
├── .env.example
├── .gitignore                   # includes .env, token.json, credentials.json
├── Dockerfile                   # For HTTP mode deployments
├── package.json
├── tsconfig.json
└── README.md
```

### `package.json` scripts

| Script | Command | Purpose |
|--------|---------|---------|
| `build` | `tsc -p .` | Compile to `dist/` |
| `start` | `node dist/index.js` | Run (stdio by default) |
| `start:http` | `node dist/index.js --transport http` | Run Streamable HTTP |
| `auth` | `node dist/auth/setup.js` | One-time OAuth browser flow |
| `dev` | `tsx watch src/index.ts` | Local development |
| `test` | `vitest run` | Unit + integration tests |
| `lint` | `eslint . && node scripts/check-no-stdout.mjs` | Static checks incl. stdout guard |
| `inspect` | `npx @modelcontextprotocol/inspector node dist/index.js` | Manual testing in MCP Inspector |

A `bin` entry (`"google-workspace-mcp": "dist/index.js"` with a `#!/usr/bin/env node` shebang) lets hosts launch the server with `npx google-workspace-mcp`.

---

## 5. Component Design

### 5.1 `index.ts` (bootstrap)

Responsibilities:

1. Load `.env` with `dotenv` **quietly**. Some `dotenv` versions print a banner to stdout, which would corrupt stdio. Use `{ quiet: true }` where supported, or load it before anything else and check.
2. Parse config with `config.ts`. On invalid config, log to stderr and exit with code `1`. This is the **only** case where the process exits on purpose.
3. Resolve the transport: CLI flag `--transport` wins over env `TRANSPORT`, which wins over the default `stdio`.
4. Start the transport and install handlers for `SIGINT`, `SIGTERM`, `unhandledRejection` and `uncaughtException`. All of them log to stderr. The rejection handler must not exit, so the server stays alive.

```ts
// Pseudocode
const config = loadConfig();
const transport = resolveTransport(process.argv, config);
if (transport === "http") await startHttp(config);
else await startStdio(config);
```

### 5.2 `server.ts` (MCP server factory)

```ts
export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { name: "google-workspace-mcp", version: pkg.version },
    { capabilities: { tools: {}, logging: {} } }
  );
  registerGmailTools(server, deps);
  registerDocsTools(server, deps);
  if (deps.config.enableDriveSearch) registerDriveTools(server, deps);
  return server;
}
```

`ServerDeps` holds `config`, `logger` and an `authProvider` (`() => Promise<OAuth2Client>`). Injecting these lets tests swap in fakes.

### 5.3 Tool layer

Every tool follows the same template:

```ts
server.registerTool(
  "send_gmail",
  {
    title: "Send Gmail",
    description: "...LLM-optimized description...",
    inputSchema: SendGmailInput.shape,     // zod raw shape -> JSON Schema
    outputSchema: SendGmailOutput.shape,   // enables structuredContent
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (args) => {
    try {
      const result = await gmailService.sendEmail(await deps.authProvider(), args);
      return {
        content: [{ type: "text", text: `Email sent to ${n} recipient(s). messageId=${result.messageId}` }],
        structuredContent: result,
      };
    } catch (err) {
      return toToolError(err, { tool: "send_gmail" });
    }
  }
);
```

Every result includes both `content` (human-readable text) and `structuredContent` (machine-readable). Older hosts only read `content`; newer hosts validate `structuredContent` against `outputSchema`.

### 5.4 Service layer

Services are pure TypeScript modules that take an authenticated `OAuth2Client` and plain inputs, and return plain objects or throw typed errors. They don't import MCP.

### 5.5 Infrastructure

- **`config.ts`:** one Zod schema for all env vars. It gives typed config and clear startup errors.
- **`errors.ts`:** the error hierarchy and the mapper. See [section 9](#9-error-handling-model).
- **`logger.ts`:** writes JSON lines to `process.stderr` only, with log levels and key-based redaction.
- **`auth/*`:** see [section 8](#8-authentication-and-token-lifecycle).

---

## 6. Tool Specifications

### 6.1 `send_gmail`

**Description (sent to the LLM):**

> Send an email from the authenticated user's Gmail account. Use this when the user explicitly asks to send or email something. Supports multiple recipients, CC, BCC, and optional HTML bodies. Returns the Gmail messageId and threadId.

**Input schema (Zod):**

```ts
const Email = z.string().trim().email();
const Recipients = z.union([Email, z.array(Email).min(1).max(100)]);

export const SendGmailInput = z.object({
  to:      Recipients.describe("Recipient email address or list of addresses."),
  subject: z.string().min(1).max(998).describe("Subject line of the email."),
  body:    z.string().min(1).max(5_000_000).describe("Email body. Plain text unless is_html is true."),
  cc:      Recipients.optional().describe("CC recipient(s)."),
  bcc:     Recipients.optional().describe("BCC recipient(s)."),
  is_html: z.boolean().optional().default(false).describe("Set true if body contains HTML markup."),
});
```

The `subject` must also be rejected if it contains `\r` or `\n`. Addresses can't contain them either, because they must pass the `email()` check. This blocks **header injection**.

**Output schema:**

```ts
export const SendGmailOutput = z.object({
  status:     z.literal("sent"),
  messageId:  z.string(),
  threadId:   z.string(),
  recipients: z.object({ to: z.number(), cc: z.number(), bcc: z.number() }),
  message:    z.string(), // e.g. "Email sent successfully to 2 recipients."
});
```

**Processing sequence:**

```mermaid
sequenceDiagram
    participant H as MCP Host
    participant T as tools/gmail.ts
    participant S as gmailService
    participant A as auth/oauth
    participant G as Gmail API

    H->>T: tools/call send_gmail {to, subject, body, ...}
    T->>T: Zod validation (SDK) and normalize recipients
    T->>A: authProvider()
    A-->>T: OAuth2Client (refreshed if needed)
    T->>S: sendEmail(client, input)
    S->>S: buildMimeMessage() -> RFC 2822 string
    S->>S: base64url encode
    S->>G: users.messages.send({userId:"me", requestBody:{raw}})
    G-->>S: {id, threadId}
    S-->>T: {messageId, threadId}
    T-->>H: content + structuredContent
```

**MIME construction rules (`buildMimeMessage`):**

| Concern | Rule |
|---------|------|
| Line endings | CRLF (`\r\n`) between headers and before the body. |
| Required headers | `To`, `Subject`, `MIME-Version: 1.0`, `Content-Type`, `Content-Transfer-Encoding`. `From` is optional because Gmail fills in the authenticated user. |
| Recipients | Normalize `string \| string[]` to a de-duplicated `string[]` and join with `, `. |
| BCC | Include a `Bcc:` header in the raw message. Gmail delivers to BCC recipients and strips the header before sending. |
| Non-ASCII subject | Encode as RFC 2047: `=?UTF-8?B?<base64>?=`. |
| Body (plain) | `Content-Type: text/plain; charset="UTF-8"`, `Content-Transfer-Encoding: base64`, body base64-encoded and wrapped at 76 chars. |
| Body (HTML) | `multipart/alternative` with a generated boundary: a `text/plain` part (tags stripped) and a `text/html` part. This improves deliverability and gives a fallback for clients that don't render HTML. |
| Final encoding | `Buffer.from(mime).toString("base64url")`, which is the URL-safe alphabet without padding that Gmail's `raw` field expects. |

**Annotations:** `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`. Sending is not idempotent, so the server **never auto-retries** this call. See [section 9.3](#93-retry-policy).

---

### 6.2 `append_to_google_doc`

**Description (sent to the LLM):**

> Append text to the end of an existing Google Doc. Accepts either a document ID or a full Google Docs URL. If you only know the document's title, call search_google_docs first to find its ID.

**Input schema:**

```ts
export const AppendToDocInput = z.object({
  document_id: z.string().min(1).describe("Google Doc ID or full URL (https://docs.google.com/document/d/<ID>/edit)."),
  content:     z.string().min(1).max(1_000_000).describe("Plain text to append."),
  add_newline: z.boolean().optional().default(true).describe("Prepend a newline so content starts on a new line."),
});
```

**Output schema:**

```ts
export const AppendToDocOutput = z.object({
  status:            z.literal("appended"),
  document_id:       z.string(),
  title:             z.string(),
  inserted_at_index: z.number().int(),
  characters_added:  z.number().int(),
  document_url:      z.string().url(),   // https://docs.google.com/document/d/<id>/edit
});
```

**Document ID parsing (`parseDocumentId`):**

```ts
const URL_RE = /\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{20,})/;
const ID_RE  = /^[a-zA-Z0-9_-]{20,}$/;
```

1. Trim the input. If it matches `URL_RE`, use the capture group. This handles `/edit`, `/view`, `?tab=...`, `#heading=...` and `/u/0/` variants.
2. Otherwise, if it matches `ID_RE`, use it as is.
3. Otherwise, throw `InvalidInputError("document_id is not a valid Google Doc ID or URL")`.
4. Reject non-Docs URLs such as `/spreadsheets/d/...` and point the user to the right file type.

**Processing sequence:**

```mermaid
sequenceDiagram
    participant H as MCP Host
    participant T as tools/docs.ts
    participant S as docsService
    participant D as Docs API

    H->>T: tools/call append_to_google_doc
    T->>S: parseDocumentId(document_id)
    S->>D: documents.get(id, fields="title,revisionId,body.content(endIndex)")
    D-->>S: document metadata
    S->>S: endIndex = last body element endIndex
    S->>S: insertIndex = max(1, endIndex - 1)
    S->>S: text = (add_newline && !isEmpty ? "\n" : "") + content
    S->>D: documents.batchUpdate([insertText{location:{index}, text}],<br/>writeControl{requiredRevisionId})
    alt revision conflict (400 / FAILED_PRECONDITION)
        S->>D: re-fetch and retry once
    end
    D-->>S: OK
    S-->>T: {document_id, inserted_at_index, url, ...}
    T-->>H: content + structuredContent
```

**Index rules and edge cases:**

| Case | Handling |
|------|----------|
| Normal doc | `body.content[last].endIndex` is the index just past the final newline. Insert at `endIndex - 1`, which is just before the document's mandatory trailing `\n`. |
| Empty / new doc | The body has a section break (0 to 1) and one empty paragraph (1 to 2), so `endIndex = 2` and the insert index is `1`. Don't prepend `\n` here, even if `add_newline` is true, to avoid a leading blank line. Detect "empty" as `endIndex <= 2`. |
| Missing `body.content` | Fall back to index `1`. Never compute below `1`, because index 0 is invalid. |
| Concurrent edits | Use `writeControl.requiredRevisionId` from the `get` call. On conflict, re-fetch and retry **once**, then return a retryable error. |
| Fetch only what's needed | Pass a `fields` mask to `documents.get` to avoid downloading large documents. |
| Multi-tab docs | v1 targets the first (default) tab body. A `tab_id` input can be added later. |
| Content contains `\r\n` | Normalize to `\n` before inserting. |

**Annotations:** `destructiveHint: false` (it only adds content), `idempotentHint: false`, `openWorldHint: true`.

---

### 6.3 `search_google_docs` (optional, recommended)

Enabled when `ENABLE_DRIVE_SEARCH=true`. The Drive scope is only requested when this is enabled.

**Input schema:**

```ts
export const SearchDocsInput = z.object({
  query:       z.string().min(1).max(200).describe("Text to match against document titles."),
  max_results: z.number().int().min(1).max(25).optional().default(10),
});
```

**Behavior:**

- Build a Drive query with escaping. Backslashes and single quotes must be escaped to prevent query injection:
  `name contains '<escaped>' and mimeType = 'application/vnd.google-apps.document' and trashed = false`
- Call `drive.files.list` with `fields: "files(id,name,modifiedTime,webViewLink,owners(displayName))"`, `orderBy: "modifiedTime desc"`, and `pageSize: max_results`. Set `supportsAllDrives` and `includeItemsFromAllDrives` to `true` so shared drives are included.

**Output:** `{ results: Array<{ document_id, title, modified_time, url, owner }>, count }`. When there are zero results, return a successful result with `count: 0` and a hint such as "Try a shorter or different query." This is not an error.

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`.

---

## 7. Transport Layer

### 7.1 Selection

| Source | Example | Precedence |
|--------|---------|-----------|
| CLI flag | `--transport http` | 1 (highest) |
| Env var | `TRANSPORT=http` | 2 |
| Default | `stdio` | 3 |

### 7.2 stdio transport

```ts
const server = createServer(deps);
await server.connect(new StdioServerTransport());
logger.info("stdio transport ready");
```

**stdout hygiene. This is critical, because one stray byte breaks the JSON-RPC stream.**

1. `logger.ts` only writes to `process.stderr`.
2. ESLint rule `no-console` is set to error, with an allowlist for `console.error` only.
3. CI runs `scripts/check-no-stdout.mjs`, which greps `src/` for `console.log`, `console.info`, `console.debug` and `process.stdout.write`.
4. At startup in stdio mode, `console.log`, `console.info` and `console.debug` are redirected to stderr as a safety net for third-party libraries.
5. `dotenv` is loaded with quiet output.
6. An e2e test spawns the server, sends `initialize`, and checks that every stdout line parses as JSON-RPC.

### 7.3 Streamable HTTP transport

```mermaid
flowchart LR
    Client -->|POST /mcp JSON-RPC| MW1[Origin check]
    MW1 --> MW2[Bearer token auth]
    MW2 --> MW3[Body size limit 4 MB]
    MW3 --> H[StreamableHTTPServerTransport]
    H --> SRV[McpServer]
    Client -->|GET /healthz| HZ[200 OK, no auth]
```

**Endpoints**

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/mcp` | JSON-RPC requests. Responses are JSON or an SSE stream. |
| `GET` | `/mcp` | SSE stream for server-to-client messages. Returns `405` in stateless mode. |
| `DELETE` | `/mcp` | Ends a session. Stateful mode only. |
| `GET` | `/healthz` | Liveness check. No auth and no Google calls. |
| `GET` / `POST` | `/sse`, `/messages` | *Optional* legacy HTTP+SSE transport for older clients, behind `ENABLE_LEGACY_SSE=true`. |

**Session mode.** The default is **stateless**: a new `McpServer` and transport are created for each request with `sessionIdGenerator: undefined`. These tools don't need server-initiated messages, and stateless mode scales horizontally without sticky sessions. Stateful mode (`HTTP_STATEFUL=true`) keeps a `Map<sessionId, transport>` and uses the `Mcp-Session-Id` header for clients that need it.

**HTTP security controls**

| Control | Implementation |
|---------|----------------|
| Bind address | `HTTP_HOST` defaults to `127.0.0.1`. Binding to `0.0.0.0` must be set explicitly. |
| Authentication | If `MCP_API_KEY` is set, require `Authorization: Bearer <key>` and compare with `crypto.timingSafeEqual`. If the host isn't loopback and no key is set, refuse to start. |
| DNS-rebinding protection | Validate the `Origin` and `Host` headers against `HTTP_ALLOWED_ORIGINS` / `HTTP_ALLOWED_HOSTS`, using the SDK's built-in options where available. |
| CORS | Off by default. Can be enabled per origin, and must expose the `Mcp-Session-Id` header. |
| TLS | Terminated at a reverse proxy (Caddy, nginx, Cloud Run). Remote clients such as ChatGPT require HTTPS. |
| Limits | JSON body limit of 4 MB, request timeout of 60 s, optional per-IP rate limit. |

---

## 8. Authentication and Token Lifecycle

### 8.1 Google Cloud prerequisites

1. Create a Google Cloud project.
2. Enable the **Gmail API**, the **Google Docs API**, and the **Google Drive API** if search is used.
3. Configure the OAuth consent screen and add the user as a test user while the app is in Testing.
4. Create an OAuth client ID of type **Desktop app**. This allows loopback redirect URIs on any port without registering each one.

> **Testing-mode caveat:** For External apps with publishing status *Testing*, Google expires refresh tokens after **7 days**. The README must explain this and how to fix it: publish the app (sensitive scopes trigger a verification warning for personal use) or use a Workspace *Internal* app.

### 8.2 Scopes

| Scope | Needed by | Requested when |
|-------|-----------|----------------|
| `https://www.googleapis.com/auth/gmail.send` | `send_gmail` | Always |
| `https://www.googleapis.com/auth/documents` | `append_to_google_doc` | Always |
| `https://www.googleapis.com/auth/drive.readonly` | `search_google_docs` | Only if `ENABLE_DRIVE_SEARCH=true` |

The scope list is computed in one place (`auth/scopes.ts` or `config.ts`) and shared by the setup CLI and the runtime. At runtime, the scopes granted in `token.json` are compared with the required set. If any are missing, the affected tool returns a "re-run `npm run auth`" error.

### 8.3 Setup CLI (`npm run auth`)

```mermaid
sequenceDiagram
    participant U as User
    participant CLI as auth/setup.ts
    participant B as Browser
    participant G as Google OAuth

    U->>CLI: npm run auth
    CLI->>CLI: Load client creds (env or credentials.json)
    CLI->>CLI: Start loopback server on 127.0.0.1:<port>
    CLI->>CLI: Generate state + PKCE verifier
    CLI->>B: Open auth URL (access_type=offline, prompt=consent)
    B->>G: User signs in and grants scopes
    G->>B: Redirect to http://127.0.0.1:<port>/oauth2callback?code&state
    B->>CLI: Callback
    CLI->>CLI: Verify state
    CLI->>G: Exchange code (+ verifier) for tokens
    G-->>CLI: access_token, refresh_token, expiry, scope
    CLI->>CLI: Write token.json atomically (0600)
    CLI->>G: Optional sanity call: gmail users.getProfile
    CLI-->>U: "Authorized as user@example.com. Token saved to <path>."
```

Key details:

- `access_type: "offline"` and `prompt: "consent"` guarantee that a `refresh_token` is returned.
- Credentials are resolved in this order: env vars `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI`, then the `GOOGLE_CREDENTIALS_PATH` file (`credentials.json`).
- In headless environments, a `--no-browser` flag prints the URL instead of opening it.
- The setup CLI **may** write to stdout because it is never run as an MCP server.

### 8.4 Runtime auth (`auth/oauth.ts`)

```ts
let cached: OAuth2Client | undefined;

export async function getAuthClient(): Promise<OAuth2Client> {
  if (cached) return cached;
  const token = await tokenStore.read();             // throws AuthRequiredError if missing
  const client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  client.setCredentials(token);
  client.on("tokens", async (t) => {                  // fired on every refresh
    await tokenStore.write({ ...token, ...t,          // keep the old refresh_token if a new one isn't issued
      refresh_token: t.refresh_token ?? token.refresh_token });
  });
  cached = client;
  return client;
}
```

- **Auto-refresh:** `googleapis` refreshes the access token before a request when it is expired or about to expire. The `tokens` event saves the new token.
- **Concurrency:** `tokenStore.write` writes to a temp file and then renames it, so the file is never half-written. Writes are serialized through a promise chain.
- **Revoked or expired refresh token** (`invalid_grant`): clear the cache and throw `AuthRequiredError` with the message *"Google authorization expired or was revoked. Run `npm run auth` and retry."* The process keeps running.
- **Hot reload:** if `token.json` changes on disk (for example, after the user re-runs auth while the server is running), the next tool call drops the cached client, detected by comparing the file's mtime.

### 8.5 Token storage

| Aspect | Decision |
|--------|----------|
| Location | `GOOGLE_TOKEN_PATH`, default `~/.config/google-workspace-mcp/token.json` (on Windows, `%APPDATA%\google-workspace-mcp\token.json`). The default is outside the repo so it can't be committed by accident. |
| Permissions | `0600` on POSIX. On Windows, the user-profile directory ACL protects it, and the README says so. |
| Contents | `access_token`, `refresh_token`, `expiry_date`, `scope`, `token_type`. |
| Optional | Read the refresh token from `GOOGLE_REFRESH_TOKEN` for container or secret-manager deployments, in which case nothing is written to disk. |

---

## 9. Error Handling Model

### 9.1 Error taxonomy

```ts
abstract class AppError extends Error { abstract code: string; retryable = false; }

class InvalidInputError   extends AppError { code = "INVALID_INPUT"; }
class AuthRequiredError   extends AppError { code = "AUTH_REQUIRED"; }
class PermissionError     extends AppError { code = "PERMISSION_DENIED"; }
class NotFoundError       extends AppError { code = "NOT_FOUND"; }
class RateLimitError      extends AppError { code = "RATE_LIMITED"; retryable = true; retryAfterSec?: number; }
class ConflictError       extends AppError { code = "CONFLICT"; retryable = true; }
class UpstreamError       extends AppError { code = "UPSTREAM_ERROR"; retryable = true; }
```

`mapGoogleError(err)` looks at `GaxiosError.response.status` and `response.data.error.errors[0].reason` and converts it to one of these classes.

### 9.2 Mapping table

| Condition | Detected by | Error | Message returned to the LLM |
|-----------|-------------|-------|------------------------------|
| Schema violation | Zod (SDK validates before the handler runs) | `INVALID_INPUT` | "Invalid input: `to[1]` must be a valid email address." |
| Bad Doc ID / URL | `parseDocumentId` | `INVALID_INPUT` | "`document_id` is not a valid Google Doc ID or URL. Expected `https://docs.google.com/document/d/<ID>/...`." |
| No token file | `tokenStore.read` | `AUTH_REQUIRED` | "Not authorized with Google. Ask the user to run `npm run auth` in the server directory." |
| `invalid_grant` | OAuth refresh | `AUTH_REQUIRED` | "Google authorization expired or was revoked. Re-run `npm run auth`." |
| 401 | Google API | `AUTH_REQUIRED` | Same as above. |
| 403 `accessNotConfigured` / `SERVICE_DISABLED` | Google API | `PERMISSION_DENIED` | "The Gmail API is not enabled for this Google Cloud project. Enable it in Cloud Console > APIs & Services." |
| 403 `insufficientPermissions` | Google API | `PERMISSION_DENIED` | "The token is missing a required scope. Re-run `npm run auth` to grant it." |
| 403 on a doc | Docs API | `PERMISSION_DENIED` | "The authenticated account can't edit this document. Ask the owner for Editor access." |
| 404 | Docs API | `NOT_FOUND` | "Document `<id>` was not found. Check the ID, or use `search_google_docs` to find it by title." |
| 429 / 403 `rateLimitExceeded` / `userRateLimitExceeded` | Google API | `RATE_LIMITED` | "Google API rate limit reached. Wait about N seconds before retrying." N comes from `Retry-After` if present. |
| Revision conflict | Docs batchUpdate | `CONFLICT` | "The document changed during the update. Retry the request." |
| 5xx / network | Google API | `UPSTREAM_ERROR` | "Google returned a temporary error (503). Retry shortly." |
| Anything else | catch-all | `INTERNAL` | "Unexpected error while running `<tool>`. See server logs (ref: `<correlationId>`)." |

### 9.3 Retry policy

| Operation | Automatic retry? | Reason |
|-----------|------------------|--------|
| `documents.get`, `files.list` | Yes, 3 attempts with exponential backoff and jitter on 429/5xx | Read-only and idempotent. |
| `users.messages.send` | **No** | Not idempotent. A retry after a timeout could send the email twice. Return a retryable error and let the agent or user decide. |
| `documents.batchUpdate` | One retry, only on revision conflict | `requiredRevisionId` guarantees the first attempt didn't apply. |

### 9.4 Tool error result shape

```json
{
  "isError": true,
  "content": [{
    "type": "text",
    "text": "PERMISSION_DENIED: The Gmail API is not enabled for this Google Cloud project. Enable it in Cloud Console > APIs & Services, then retry."
  }]
}
```

- Tool failures use `isError: true` results, **not** JSON-RPC protocol errors. This way the LLM sees the message and can recover. Protocol errors are only used for real protocol problems such as an unknown tool or malformed JSON-RPC, and the SDK handles those.
- Messages start with the error code, state the cause, and end with the next action.
- Raw stack traces, tokens and Google response bodies are never included in results.

---

## 10. Logging and Observability

| Aspect | Design |
|--------|--------|
| Sink | `process.stderr` only, as JSON lines: `{ts, level, msg, tool?, correlationId?, durationMs?, code?}`. |
| Levels | `LOG_LEVEL` = `debug` \| `info` \| `warn` \| `error`. Default is `info`. |
| Redaction | A recursive redactor masks keys matching `/token\|secret\|authorization\|password\|body\|content\|raw/i`. Email bodies, document content and OAuth tokens are **never** logged. Recipients are logged only as a count, or as domains at `debug` level. |
| Correlation | Each tool call gets a `correlationId` (UUID). It is logged at the start and end of the call and included in `INTERNAL` error messages. |
| Metrics | Per-tool call count, error count by code, and latency, logged as structured lines. A Prometheus `/metrics` endpoint is a later option for HTTP mode. |
| MCP logging | Optionally forward `warn` and higher to the client with `server.sendLoggingMessage` when the client supports the logging capability. |

---

## 11. Configuration Reference

All configuration comes from environment variables, which can be loaded from `.env`, and is validated in `config.ts`.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GOOGLE_CLIENT_ID` | Yes\* | — | OAuth client ID. |
| `GOOGLE_CLIENT_SECRET` | Yes\* | — | OAuth client secret. |
| `GOOGLE_REDIRECT_URI` | No | `http://127.0.0.1:53682/oauth2callback` | Loopback redirect used by the setup CLI. |
| `GOOGLE_CREDENTIALS_PATH` | No | — | Path to `credentials.json`. Alternative to the three variables above. |
| `GOOGLE_TOKEN_PATH` | No | OS config dir `/token.json` | Where the OAuth token is stored. |
| `GOOGLE_REFRESH_TOKEN` | No | — | Inject a refresh token directly (containers). |
| `ENABLE_DRIVE_SEARCH` | No | `false` | Registers `search_google_docs` and requests the Drive scope. |
| `TRANSPORT` | No | `stdio` | `stdio` or `http`. |
| `HTTP_HOST` | No | `127.0.0.1` | HTTP bind address. |
| `HTTP_PORT` | No | `3000` | HTTP port. |
| `MCP_API_KEY` | Conditional | — | Bearer token for HTTP. Required when `HTTP_HOST` isn't loopback. |
| `HTTP_ALLOWED_ORIGINS` | No | — | Comma-separated Origin allowlist. |
| `HTTP_ALLOWED_HOSTS` | No | `127.0.0.1,localhost` | Host header allowlist. |
| `HTTP_STATEFUL` | No | `false` | Enables session-based Streamable HTTP. |
| `ENABLE_LEGACY_SSE` | No | `false` | Exposes `/sse` + `/messages`. |
| `LOG_LEVEL` | No | `info` | Logging verbosity. |

\* Either the client ID and secret or `GOOGLE_CREDENTIALS_PATH` must be provided.

`.env.example` contains every variable with placeholder values and comments.

---

## 12. Security Design

### 12.1 Threat model

| Threat | Mitigation |
|--------|------------|
| **Prompt injection** makes the agent send unwanted email or edit documents | The `openWorldHint` and non-read-only annotations prompt hosts to ask the user for confirmation. Descriptions say "only when the user explicitly asks". An optional `GMAIL_ALLOWED_DOMAINS` / `GMAIL_MAX_RECIPIENTS` guard can restrict recipients. |
| **Email header injection** through subject or addresses | Reject CR/LF characters, enforce strict email validation, and build headers only in the MIME builder. |
| **Drive query injection** | Escape `\` and `'` in `search_google_docs` queries. |
| **Token theft** | Store tokens outside the repo with restricted permissions, ignore them in git, never log them, and use least-privilege scopes. |
| **Unauthorized HTTP access** | Loopback bind by default, required bearer token off-loopback, constant-time comparison, and TLS at the proxy. |
| **DNS rebinding** against the localhost HTTP server | Validate Origin and Host headers. |
| **Denial of service / quota exhaustion** | Body size limits, zod `max` lengths, optional rate limiting, and recipient caps. |
| **Secret leakage in errors** | The error mapper only returns curated messages. Raw upstream payloads go to debug logs after redaction. |
| **Supply chain** | Pin dependencies with a lockfile, run `npm audit` in CI, and keep the dependency list small (four runtime packages plus `express`). |

### 12.2 Data handling

- The server keeps no state apart from `token.json`. Email bodies and document content are only held in memory for the duration of a request.
- Data is only sent to Google API endpoints over TLS.

---

## 13. Testing Strategy

| Level | Scope | Tools |
|-------|-------|-------|
| **Unit** | `buildMimeMessage` (CRLF, RFC 2047 subjects, multipart HTML, BCC, base64url), `parseDocumentId` (all URL shapes and bad inputs), index math (empty and normal docs), `mapGoogleError` (each status and reason), recipient normalization, Drive query escaping, redaction | Vitest |
| **Integration** | Tool handlers with `googleapis` mocked through `nock` or dependency injection, checking request payloads and both success and error result shapes | Vitest + nock |
| **Protocol / e2e** | Connect the MCP SDK `Client` to the server with `InMemoryTransport`, then call `listTools` (check schemas and annotations) and `callTool` (success and error) | `@modelcontextprotocol/sdk` client |
| **stdio hygiene** | Spawn `node dist/index.js`, send `initialize` + `tools/list`, and check that every stdout line is valid JSON-RPC | Vitest + child_process |
| **HTTP** | Supertest against the Express app: 401 without a key, 403 for a bad Origin, 200 on `/healthz`, and a full `initialize` -> `tools/call` flow | Supertest |
| **Manual** | MCP Inspector, plus a real Gmail and Docs smoke test against a test account | `npm run inspect` |

**Key test cases**

- `send_gmail` with `to` as a string, as an array, and invalid; non-ASCII subject; HTML body; CC and BCC present.
- `append_to_google_doc` on an empty doc (insert at 1, no leading newline), a normal doc, a URL input, a Sheets URL (rejected), 404, 403, and a revision conflict followed by a successful retry.
- No token file: tools return `AUTH_REQUIRED` and the server keeps running.
- `invalid_grant` during refresh is handled gracefully.
- 429 with `Retry-After` puts the wait time in the message.

CI (GitHub Actions or similar) runs `lint`, `build`, `test` and `npm audit` on Node 18, 20 and 22.

---

## 14. Deployment and Client Integration

### 14.1 Local (stdio) client configs

Each config uses absolute paths. On Windows, escape backslashes in JSON.

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json` in the project):

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "node",
      "args": ["D:/path/to/google-workspace-mcp/dist/index.js"],
      "env": {
        "GOOGLE_CLIENT_ID": "xxx.apps.googleusercontent.com",
        "GOOGLE_CLIENT_SECRET": "xxx",
        "GOOGLE_TOKEN_PATH": "C:/Users/<you>/AppData/Roaming/google-workspace-mcp/token.json"
      }
    }
  }
}
```

**Claude Desktop** (`%APPDATA%\Claude\claude_desktop_config.json` on Windows, or `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS) uses the same `mcpServers` block.

**Antigravity** uses its MCP settings (`mcp_config.json`) with the same `command`/`args`/`env` structure.

**Gemini CLI** (`~/.gemini/settings.json`) uses the same `mcpServers` block.

### 14.2 Remote (HTTP) deployment

```mermaid
flowchart LR
    GPT[ChatGPT / remote agent] -->|HTTPS + Bearer| RP[Reverse proxy / Cloud Run TLS]
    RP -->|HTTP| APP[Container: node dist/index.js --transport http]
    APP --> SM[(Secret Manager:<br/>client secret, refresh token, MCP_API_KEY)]
    APP --> GAPI[Google APIs]
```

- **Container:** a multi-stage `Dockerfile` (builder then `node:20-alpine` runtime) that runs as a non-root user and sets `TRANSPORT=http` and `HTTP_HOST=0.0.0.0`.
- **Secrets:** inject `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` and `MCP_API_KEY` from a secret manager. Don't bake `token.json` into the image.
- **Remote client config** (hosts that support remote MCP):

```json
{
  "mcpServers": {
    "google-workspace": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <MCP_API_KEY>" }
    }
  }
}
```

- **ChatGPT:** add the server as a custom connector (remote MCP) pointing at the HTTPS `/mcp` URL. For OpenAPI-only integrations, a thin adapter can map REST endpoints to the same service layer. The transport-agnostic design keeps that adapter small.

### 14.3 README contents (deliverable)

1. Prerequisites (Node 18+).
2. Google Cloud Console setup, step by step: project, enable APIs, consent screen, test users, Desktop OAuth client.
3. `npm install && npm run build && npm run auth`.
4. Ready-to-paste configs for Cursor, Claude Desktop, Antigravity and Gemini CLI.
5. HTTP mode and Docker usage.
6. Troubleshooting: 7-day token expiry, `accessNotConfigured`, missing scopes, and how to check stderr logs in each host.

---

## 15. Implementation Plan

| Phase | Deliverables | Exit criteria |
|-------|--------------|---------------|
| **0. Scaffold** | `package.json`, `tsconfig.json` (`module: NodeNext`, `strict: true`), ESLint with `no-console`, Vitest, `.gitignore`, `.env.example` | `npm run build` and `npm test` pass on an empty skeleton. |
| **1. Infrastructure** | `config.ts`, `logger.ts`, `errors.ts`, stdout guard script | Unit tests for config parsing, redaction and error mapping. |
| **2. Auth** | `tokenStore.ts`, `oauth.ts`, `setup.ts` | `npm run auth` produces `token.json` with a `refresh_token`. A forced expiry refreshes silently and saves the new token. |
| **3. MCP core + stdio** | `server.ts`, `transports/stdio.ts`, `index.ts` | The MCP Inspector connects and lists tools, and the stdout hygiene test passes. |
| **4. `send_gmail`** | `gmailService.ts`, `tools/gmail.ts` | Unit tests for the MIME builder, plus a real test email to the test account. |
| **5. `append_to_google_doc`** | `docsService.ts`, `tools/docs.ts` | Correct appends to empty and non-empty docs, URL parsing, and 404/403 messages. |
| **6. `search_google_docs`** | `driveService.ts`, `tools/drive.ts` | Finds docs by partial title. The Drive scope is only requested when the feature is enabled. |
| **7. HTTP transport** | `transports/http.ts`, Dockerfile | Supertest suite passes and a remote client config works end to end. |
| **8. Docs and hardening** | README, client configs, CI pipeline | All acceptance criteria checked, and tested in Cursor and Claude Desktop. |

---

## 16. Acceptance Criteria Traceability

| Acceptance criterion (problem statement section 7) | Satisfied by |
|---------------------------------------------------|--------------|
| `send_gmail` and `append_to_google_doc` implemented and validated with Zod | Sections 6.1 and 6.2, `tools/*.ts` + `services/*.ts`, unit and integration tests |
| OAuth setup script produces a valid `token.json` with refresh capability | Sections 8.3 and 8.4 (`access_type=offline`, `prompt=consent`, `tokens` event persistence) |
| Clean stdio transport with zero stray `console.log` | Section 7.2 (stderr logger, ESLint `no-console`, CI guard, e2e hygiene test) |
| `TRANSPORT=http` mode for remote and cross-agent use | Section 7.3 (Streamable HTTP `/mcp`, bearer auth, Origin validation) |
| README with Google Cloud Console steps and configs for Cursor, Claude Desktop and Antigravity | Sections 14.1 and 14.3 |
| Error handling for problem statement section 6 edge cases (validation, bad ID, 403, empty doc, 429) | Section 9.2 mapping table and the section 6.2 index rules |

---

## 17. Future Extensions

- **More tools:** `read_google_doc`, `create_google_doc`, `append_to_sheet`, `create_calendar_event`, `create_gmail_draft` (a safer alternative to sending directly), and attachments for `send_gmail`.
- **Rich Docs content:** Markdown-to-Docs conversion (headings, bold, lists) through `updateTextStyle` / `createParagraphBullets` requests.
- **Multi-user remote mode:** implement the MCP Authorization spec (OAuth 2.1 protected resource) so each remote user signs in with their own Google account, with a per-user token store such as encrypted Firestore or Redis.
- **Service account / domain-wide delegation** for Workspace admins automating on behalf of users.
- **MCP resources and prompts:** expose recent docs as resources, and prompt templates such as "summarize and email".
- **Elicitation:** use MCP elicitation to ask the user to confirm before sending email, on hosts that support it.
