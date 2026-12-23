# Google Workspace MCP Server

An agent-agnostic [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI agents **send email with Gmail**, **append text to Google Docs**, and optionally **search Google Docs by title**. It works with Cursor, Claude Desktop, Antigravity, Gemini CLI, ChatGPT, and any other MCP host.

| Tool | What it does | Scope |
|------|--------------|-------|
| `send_gmail` | Sends an email (to / cc / bcc, plain text or HTML) | `gmail.send` |
| `create_gmail_draft` | Saves the same email as a Gmail draft without sending it | `gmail.compose` |
| `append_to_google_doc` | Appends text to the end of a Doc (accepts an ID or full URL) | `documents` |
| `search_google_docs` | Finds Docs by title (opt-in via `ENABLE_DRIVE_SEARCH=true`) | `drive.readonly` |

Design details are in [`docs/architecture.md`](docs/architecture.md).

---

## 1. Prerequisites

- Node.js 18 or newer
- A Google account (personal or Workspace)

## 2. Google Cloud Console setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and **create a project** (or pick an existing one).
2. Open **APIs & Services > Library** and enable:
   - **Gmail API**
   - **Google Docs API**
   - **Google Drive API** (only if you'll turn on `search_google_docs`)
3. Open **APIs & Services > OAuth consent screen** (Google Auth Platform):
   - User type: **External** for personal accounts, or **Internal** for a Workspace organization.
   - Fill in the app name and support email.
   - Under **Audience / Test users**, add the Google account you'll use.
4. Open **APIs & Services > Credentials > Create credentials > OAuth client ID**:
   - Application type: **Desktop app**
   - Copy the **Client ID** and **Client secret**, or download the JSON as `credentials.json`.

> **Refresh tokens expire after 7 days in Testing mode.** For External apps whose publishing status is *Testing*, Google revokes refresh tokens after 7 days, so you'd need to re-run `npm run auth` weekly. To avoid that, publish the app (**OAuth consent screen > Publish app**). For personal use you can click through the "unverified app" warning. A Workspace **Internal** app doesn't have this limit.

## 3. Install, configure, and authorize

```bash
npm install
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
# Edit .env: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (or GOOGLE_CREDENTIALS_PATH)
npm run build
npm run auth
```

`npm run auth` opens your browser and asks you to grant the scopes. It then saves `token.json`, including a refresh token, to:

- Windows: `%APPDATA%\google-workspace-mcp\token.json`
- macOS/Linux: `~/.config/google-workspace-mcp/token.json`

You can change the location with `GOOGLE_TOKEN_PATH`. On a headless machine, run `npm run auth -- --no-browser` and open the printed URL yourself.

If you later set `ENABLE_DRIVE_SEARCH=true`, run `npm run auth` again so the Drive scope is granted.

## 4. Connect your AI agent (stdio)

Every host uses the same block. Replace the path with the absolute path to `dist/index.js`. Forward slashes work on Windows, or you can escape backslashes as `\\`.

The server reads `.env` from the current working directory and from the project root, next to `package.json`. If you've filled in `.env`, the `env` block is optional. Values in `env` override `.env`.

### Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project):

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "node",
      "args": ["D:/MCP Server/dist/index.js"],
      "env": {
        "GOOGLE_CLIENT_ID": "xxxxxxxx.apps.googleusercontent.com",
        "GOOGLE_CLIENT_SECRET": "xxxxxxxx",
        "ENABLE_DRIVE_SEARCH": "true"
      }
    }
  }
}
```

### Claude Desktop

**Settings > Developer > Edit Config** opens `claude_desktop_config.json`:

- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "node",
      "args": ["D:/MCP Server/dist/index.js"],
      "env": {
        "GOOGLE_CLIENT_ID": "xxxxxxxx.apps.googleusercontent.com",
        "GOOGLE_CLIENT_SECRET": "xxxxxxxx"
      }
    }
  }
}
```

Fully quit and restart Claude Desktop after editing.

### Antigravity

In the Agent panel, open **... > MCP Servers > Manage MCP Servers > View raw config**. This opens `mcp_config.json`, usually `~/.gemini/antigravity/mcp_config.json`.

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "node",
      "args": ["D:/MCP Server/dist/index.js"],
      "env": {
        "GOOGLE_CLIENT_ID": "xxxxxxxx.apps.googleusercontent.com",
        "GOOGLE_CLIENT_SECRET": "xxxxxxxx"
      }
    }
  }
}
```

### Gemini CLI

`~/.gemini/settings.json` (or `.gemini/settings.json` in a project) takes the same `mcpServers` block.

## 5. Remote / HTTP mode (ChatGPT, web agents)

```bash
# Local only (127.0.0.1, DNS-rebinding protection on)
npm run start:http

# Exposed to the network: an API key is REQUIRED
HTTP_HOST=0.0.0.0 MCP_API_KEY=$(openssl rand -hex 32) npm run start:http
```

| Endpoint | Purpose |
|----------|---------|
| `POST /mcp` | Streamable HTTP MCP endpoint (send `Authorization: Bearer <MCP_API_KEY>`) |
| `GET /healthz` | Liveness check, no auth required |
| `GET /sse` + `POST /messages` | Legacy SSE transport, only when `ENABLE_LEGACY_SSE=true` |

By default the server is stateless and scales horizontally. Set `HTTP_STATEFUL=true` for session-based mode using the `Mcp-Session-Id` header.

Remote clients need **HTTPS**, so put a TLS-terminating proxy in front (Caddy, nginx, Cloud Run, and so on). Example remote client config:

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

For **ChatGPT**, add a custom connector (remote MCP server) pointing at `https://<your-host>/mcp`.

### Docker

```bash
docker build -t google-workspace-mcp .
docker run -p 3000:3000 \
  -e GOOGLE_CLIENT_ID=... -e GOOGLE_CLIENT_SECRET=... \
  -e GOOGLE_REFRESH_TOKEN=<refresh_token from token.json> \
  -e MCP_API_KEY=<long random string> \
  google-workspace-mcp
```

`GOOGLE_REFRESH_TOKEN` lets a container authenticate without a `token.json` file. Inject it from a secret manager rather than baking it into the image.

### Render

The repo includes a [`render.yaml`](render.yaml) Blueprint. See [`deployment-plan.md`](deployment-plan.md) for the full walkthrough.

## 6. Configuration

All settings are environment variables. See [`.env.example`](.env.example) for the full list with comments.

| Variable | Default | Notes |
|----------|---------|-------|
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | — | Or use `GOOGLE_CREDENTIALS_PATH` |
| `GOOGLE_TOKEN_PATH` | OS config dir | Where `token.json` is stored |
| `GOOGLE_REFRESH_TOKEN` | — | Use instead of `token.json` (containers) |
| `ENABLE_DRIVE_SEARCH` | `false` | Registers `search_google_docs` |
| `GMAIL_ALLOWED_DOMAINS` | any | Comma-separated recipient domain allowlist |
| `GMAIL_MAX_RECIPIENTS` | `100` | Cap across to/cc/bcc |
| `TRANSPORT` | `stdio` | `stdio` or `http`. The `--transport` CLI flag overrides it |
| `HTTP_HOST` / `HTTP_PORT` | `127.0.0.1` / `3000` | `HTTP_PORT` falls back to `PORT` |
| `MCP_API_KEY` | — | Required when `HTTP_HOST` isn't loopback |
| `HTTP_ALLOWED_ORIGINS` / `HTTP_ALLOWED_HOSTS` | loopback | DNS-rebinding protection. On Render, hosts default to `RENDER_EXTERNAL_HOSTNAME` |
| `LOG_LEVEL` | `info` | Logs go to **stderr** only |

## 7. Development

```bash
npm run dev        # watch mode (stdio)
npm test           # unit + integration + stdio/HTTP end-to-end tests
npm run lint       # ESLint + guard against stdout writes in src/
npm run typecheck
npm run inspect    # open the MCP Inspector against dist/index.js
```

## 8. Troubleshooting

| Symptom | Fix |
|---------|-----|
| `AUTH_REQUIRED: Not authorized with Google` | Run `npm run auth`. Make sure the host's `env` points at the same `GOOGLE_TOKEN_PATH`. |
| `AUTH_REQUIRED: ... expired or was revoked` | Re-run `npm run auth`. In Testing mode this happens every 7 days (see section 2). |
| `PERMISSION_DENIED: The Gmail API is not enabled` | Enable the API in Cloud Console > APIs & Services > Library, wait a minute, then retry. |
| `PERMISSION_DENIED: ... missing required scope` | Re-run `npm run auth`, for example after turning on `ENABLE_DRIVE_SEARCH`. |
| `NOT_FOUND: Document ...` | Check the ID or URL, and that the signed-in account can open the doc. |
| `RATE_LIMITED` | Wait the suggested number of seconds before retrying. |
| Host shows no tools | Check the host's MCP logs. Server logs are JSON lines on stderr. Make sure the path in `args` is absolute and that `npm run build` was run. |

## Security notes

- Secrets, OAuth tokens, email bodies, and document content are never logged.
- `send_gmail` and `create_gmail_draft` are never retried automatically, so an email can't be sent (or drafted) twice.
- Tokens issued before `create_gmail_draft` was added lack the `gmail.compose` scope. Run `npm run auth` again, and on hosted deployments update `GOOGLE_REFRESH_TOKEN`. The other tools keep working in the meantime.
- Use `GMAIL_ALLOWED_DOMAINS` to limit who an agent can email, which helps against prompt injection.
- Keep `token.json` private. It is ignored by git and stored outside the repo by default.
