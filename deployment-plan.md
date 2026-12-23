# Render Deployment Plan — `google-workspace-mcp`

This plan covers deploying the `google-workspace-mcp` server to [Render](https://render.com) as a remote **Streamable HTTP** MCP service (`POST /mcp`) with Bearer token authentication and HTTPS termination provided by Render.

---

## 1. Architecture Overview

- **Runtime:** Node.js 20 (`Dockerfile` already provided using `node:20-alpine`, non-root `node` user).
- **Transport:** HTTP (`TRANSPORT=http`, `HTTP_HOST=0.0.0.0`), stateless by default (`HTTP_STATEFUL=false`) so it handles Render restarts, zero-downtime deploys, and horizontal scaling cleanly.
- **Endpoints:**
  - `GET /healthz` — Unauthenticated liveness check (registered before auth and host guards).
  - `POST /mcp` — Streamable HTTP MCP endpoint protected by `Authorization: Bearer <MCP_API_KEY>`.
  - `GET /sse` & `POST /messages` — Legacy SSE transport (disabled by default; enable only if needed via `ENABLE_LEGACY_SSE=true`).
- **Google Auth in Production:** Uses `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN` injected as Render environment secrets (no `credentials.json` or `token.json` on Render's ephemeral disk).

---

## 2. Pre-Deployment Checklist

### 2.1 Prepare the Git Repository
1. Ensure `.env`, `credentials.json`, and `token.json` are **not** committed (already listed in `.gitignore`).
2. Push this repository to GitHub, GitLab, or Bitbucket so Render can connect to it.

### 2.2 Obtain a Long-Lived Google Refresh Token
1. In **Google Cloud Console > APIs & Services > OAuth consent screen**:
   - **Important:** If using an **External** app, click **Publish app** (or use **Internal** for Google Workspace). Apps left in *Testing* mode revoke refresh tokens after **7 days**.
2. Locally, set `ENABLE_DRIVE_SEARCH=true` in `.env` if you plan to enable `search_google_docs` on Render, then run:
   ```bash
   npm run build
   npm run auth
   ```
3. Copy the `refresh_token` value from your local token file:
   - **Windows:** `%APPDATA%\google-workspace-mcp\token.json`
   - **macOS/Linux:** `~/.config/google-workspace-mcp/token.json`

### 2.3 Generate an `MCP_API_KEY`
Because `HTTP_HOST=0.0.0.0` is non-loopback, the server refuses to start without `MCP_API_KEY`. Generate a strong 32-byte hex key:
```bash
# macOS / Linux / Git Bash
openssl rand -hex 32

# PowerShell
-join ((1..32) | ForEach-Object { "{0:x2}" -f (Get-Random -Maximum 256) })
```

---

## 3. Render Service Configuration

You can deploy using **Docker (Recommended)** or **Native Node.js**.

### Option A: Docker Web Service (Recommended)
Uses the repository's existing `Dockerfile`.

| Setting | Value |
|---------|-------|
| **Service Type** | Web Service |
| **Runtime** | Docker |
| **Dockerfile Path** | `./Dockerfile` |
| **Health Check Path** | `/healthz` |
| **Plan** | Starter ($7/mo) recommended to avoid cold starts; Free tier works for testing |

> **Port Note:** The server reads `HTTP_PORT` and falls back to `PORT`, which Render injects automatically (default `10000`). Don't set `HTTP_PORT` on Render. The `Dockerfile`'s `PORT=3000` only applies to local `docker run`.

### Option B: Native Node.js Web Service
| Setting | Value |
|---------|-------|
| **Service Type** | Web Service |
| **Runtime** | Node |
| **Build Command** | `npm ci && npm run build` |
| **Start Command** | `npm run start:http` |
| **Health Check Path** | `/healthz` |

> **Port Note:** No port setting is needed; the server picks up Render's `PORT` automatically.

---

## 4. Environment Variables (Render Dashboard)

Configure these under **Service > Environment**. Mark secrets as **Secret** where applicable.

### Required
| Variable | Value | Notes |
|----------|-------|-------|
| `TRANSPORT` | `http` | Already set in `Dockerfile`; required for native Node |
| `HTTP_HOST` | `0.0.0.0` | Required so Render's proxy can reach the container |
| `MCP_API_KEY` | `<generated 64-char hex>` | **Secret.** Required for non-loopback `HTTP_HOST` |
| `GOOGLE_CLIENT_ID` | `<client-id>.apps.googleusercontent.com` | **Secret.** From Google Cloud Console |
| `GOOGLE_CLIENT_SECRET` | `<client-secret>` | **Secret.** From Google Cloud Console |
| `GOOGLE_REFRESH_TOKEN` | `<refresh_token>` | **Secret.** From local `token.json` |

### Recommended / Optional
| Variable | Example / Default | Notes |
|----------|-------------------|-------|
| `HTTP_ALLOWED_HOSTS` | `RENDER_EXTERNAL_HOSTNAME` | Defaults to the `*.onrender.com` hostname Render provides. If you add a custom domain, set this explicitly to include **both** hostnames (comma-separated), or requests to the custom domain get `403` |
| `HTTP_ALLOWED_ORIGINS` | `https://chat.openai.com` | Only needed for browser-based MCP clients sending an `Origin` header |
| `ENABLE_DRIVE_SEARCH` | `false` | Set `true` to register `search_google_docs` (refresh token must include `drive.readonly` scope) |
| `GMAIL_ALLOWED_DOMAINS` | `example.com,company.org` | Optional allowlist to restrict who agents can email |
| `GMAIL_MAX_RECIPIENTS` | `100` | Max recipients across `to`/`cc`/`bcc` |
| `HTTP_STATEFUL` | `false` | Keep `false` unless a client strictly requires `Mcp-Session-Id` sessions |
| `ENABLE_LEGACY_SSE` | `false` | Set `true` only for legacy SSE MCP clients |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` (JSON logs written to `stderr`) |

---

## 5. Blueprint Deployment (`render.yaml`)

The repo includes a [`render.yaml`](render.yaml) Blueprint at the root. In the Render dashboard choose **New > Blueprint**, select the repo, and Render creates the Docker web service from it.

- `MCP_API_KEY` uses `generateValue: true`, so Render generates a random key for you. Copy it from **Service > Environment** to configure clients (you can skip step 2.3).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN` use `sync: false`, so Render prompts for them during Blueprint creation.
- Change `plan: starter` to `plan: free` if you only want to test.

---

## 6. Post-Deployment Verification

Replace `<YOUR_SERVICE>` and `<MCP_API_KEY>` with your actual values.

### 6.1 Health Check
```bash
curl -i https://<YOUR_SERVICE>.onrender.com/healthz
```
Expected: `200 OK` with `{"status":"ok","name":"google-workspace-mcp","version":"1.0.0"}`.

### 6.2 Auth Enforcement Check
```bash
curl -i -X POST https://<YOUR_SERVICE>.onrender.com/mcp \
  -H "Content-Type: application/json" \
  -d '{}'
```
Expected: `401 Unauthorized`.

### 6.3 MCP Initialize Check
```bash
curl -i -X POST https://<YOUR_SERVICE>.onrender.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer <MCP_API_KEY>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1.0.0"}}}'
```
Expected: `200 OK` with server capabilities JSON.

---

## 7. Connecting MCP Clients

### Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "google-workspace": {
      "url": "https://<YOUR_SERVICE>.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_API_KEY>"
      }
    }
  }
}
```

### ChatGPT / Web Agents
- Point the custom MCP connector to `https://<YOUR_SERVICE>.onrender.com/mcp` with Bearer token `<MCP_API_KEY>`.
- If the client connects directly from a browser, add its origin to `HTTP_ALLOWED_ORIGINS`.

---

## 8. Operations & Maintenance

- **Cold Starts:** Render's Free tier spins down after 15 minutes of inactivity (~30–50s cold start), which can cause MCP client timeouts on the first tool call. Upgrade to **Starter** for always-on availability.
- **Rotating `MCP_API_KEY`:** Update the secret in Render's Environment tab (triggers a redeploy) and update client configs.
- **Refreshing Revoked Google Tokens:** If Google revokes the refresh token (`invalid_grant`), re-run `npm run auth` locally and update `GOOGLE_REFRESH_TOKEN` in Render.
- **Monitoring:** Check Render **Logs** for structured JSON lines (`stderr`). Secrets, OAuth tokens, email bodies, and document contents are never logged.
