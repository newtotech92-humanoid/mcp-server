#!/usr/bin/env node
/**
 * One-time interactive OAuth flow: `npm run auth`.
 * Never run as an MCP server, so writing to stdout here is fine.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { config as loadDotenv } from "dotenv";
import { Auth, google } from "googleapis";
import { loadConfig } from "../config.js";
import { loadClientCredentials } from "./credentials.js";
import { requiredScopes } from "./scopes.js";
import { TokenStore } from "./tokenStore.js";

loadDotenv({ quiet: true });
loadDotenv({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".env"), quiet: true });

const TIMEOUT_MS = 5 * 60 * 1000;

function page(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui;max-width:560px;margin:4rem auto;line-height:1.5">
<h2>${title}</h2><p>${message}</p></body></html>`;
}

function waitForCode(redirect: URL, expectedState: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", redirect);
      if (url.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const finish = (status: number, title: string, msg: string, result: Error | string) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(page(title, msg));
        clearTimeout(timer);
        server.close();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      if (error) return finish(400, "Authorization failed", `Google returned: ${error}`, new Error(`Authorization denied: ${error}`));
      if (state !== expectedState) return finish(400, "Authorization failed", "State mismatch.", new Error("OAuth state mismatch (possible CSRF)."));
      if (!code) return finish(400, "Authorization failed", "Missing code.", new Error("No authorization code in callback."));
      finish(200, "Authorization complete", "You can close this tab and return to the terminal.", code);
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("Timed out waiting for the OAuth callback (5 minutes)."));
    }, TIMEOUT_MS);
    server.on("error", reject);
    server.listen(Number(redirect.port || 80), redirect.hostname);
  });
}

async function main(): Promise<void> {
  const noBrowser = process.argv.includes("--no-browser");
  const config = loadConfig();
  const creds = loadClientCredentials(config);
  const redirect = new URL(creds.redirectUri);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(redirect.hostname)) {
    throw new Error(`GOOGLE_REDIRECT_URI must be a loopback URL for the setup CLI (got ${creds.redirectUri}).`);
  }

  const scopes = requiredScopes(config.enableDriveSearch);
  const client = new google.auth.OAuth2(creds.clientId, creds.clientSecret, creds.redirectUri);
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  const state = randomBytes(16).toString("hex");

  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: false,
    scope: scopes,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: Auth.CodeChallengeMethod.S256,
  });

  const codePromise = waitForCode(redirect, state);
  console.log("\nGoogle Workspace MCP - OAuth setup");
  console.log("Requesting scopes:\n  " + scopes.join("\n  "));
  console.log(`\nOpen this URL in your browser if it does not open automatically:\n\n${authUrl}\n`);
  if (!noBrowser) {
    try {
      const { default: open } = await import("open");
      await open(authUrl);
    } catch {
      // URL is already printed.
    }
  }

  const code = await codePromise;
  const { tokens } = await client.getToken({ code, codeVerifier });
  if (!tokens.refresh_token) {
    throw new Error(
      "Google did not return a refresh_token. Revoke the app at https://myaccount.google.com/permissions and run `npm run auth` again.",
    );
  }

  const store = new TokenStore(config.google.tokenPath);
  await store.write({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expiry_date: tokens.expiry_date,
    scope: tokens.scope,
    token_type: tokens.token_type,
  });

  const granted = new Set((tokens.scope ?? "").split(/\s+/));
  const missing = scopes.filter((s) => !granted.has(s));
  console.log(`Token saved to ${config.google.tokenPath}`);
  console.log("Granted scopes:\n  " + [...granted].filter(Boolean).join("\n  "));
  if (missing.length > 0) {
    console.warn(`\nWARNING: these scopes were NOT granted (some tools will fail):\n  ${missing.join("\n  ")}`);
    process.exitCode = 2;
  } else {
    console.log("\nSuccess. You can now connect the MCP server to your AI agent.");
  }
}

main().catch((err: unknown) => {
  console.error(`\nOAuth setup failed: ${(err as Error).message}`);
  process.exit(1);
});
