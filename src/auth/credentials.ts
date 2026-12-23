import fs from "node:fs";
import type { AppConfig } from "../config.js";
import { AuthRequiredError } from "../errors.js";

export interface ClientCredentials {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface CredentialsFile {
  installed?: { client_id?: string; client_secret?: string; redirect_uris?: string[] };
  web?: { client_id?: string; client_secret?: string; redirect_uris?: string[] };
}

/** Env vars win; otherwise read the `installed` (Desktop) or `web` block of credentials.json. */
export function loadClientCredentials(config: AppConfig): ClientCredentials {
  const g = config.google;
  if (g.clientId && g.clientSecret) {
    return { clientId: g.clientId, clientSecret: g.clientSecret, redirectUri: g.redirectUri };
  }
  if (g.credentialsPath) {
    let parsed: CredentialsFile;
    try {
      parsed = JSON.parse(fs.readFileSync(g.credentialsPath, "utf8")) as CredentialsFile;
    } catch (err) {
      throw new AuthRequiredError(
        `Could not read OAuth client file at GOOGLE_CREDENTIALS_PATH (${g.credentialsPath}): ${(err as Error).message}`,
        { cause: err },
      );
    }
    const block = parsed.installed ?? parsed.web;
    if (!block?.client_id || !block.client_secret) {
      throw new AuthRequiredError(
        `OAuth client file ${g.credentialsPath} has no "installed" or "web" client_id/client_secret.`,
      );
    }
    // Desktop ("installed") clients accept any loopback port, so the configured redirect is always valid.
    // Web clients only accept registered URIs, so prefer the file's unless one was set explicitly.
    const useFileRedirect = !parsed.installed && !process.env.GOOGLE_REDIRECT_URI && block.redirect_uris?.[0];
    return {
      clientId: block.client_id,
      clientSecret: block.client_secret,
      redirectUri: useFileRedirect ? block.redirect_uris![0]! : g.redirectUri,
    };
  }
  throw new AuthRequiredError(
    "Google OAuth client is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (or GOOGLE_CREDENTIALS_PATH) in the MCP server environment.",
  );
}
