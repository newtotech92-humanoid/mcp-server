import { google } from "googleapis";
import type { AppConfig } from "../config.js";
import { PermissionError } from "../errors.js";
import type { Logger } from "../utils/logger.js";
import { loadClientCredentials } from "./credentials.js";
import { missingScopes } from "./scopes.js";
import { TokenStore, type StoredToken } from "./tokenStore.js";

export type OAuth2Client = InstanceType<typeof google.auth.OAuth2>;

export interface AuthProvider {
  /** Returns an authorized client; googleapis refreshes the access token automatically. */
  getClient(requiredScopes?: string[]): Promise<OAuth2Client>;
  /** Drops the cached client, e.g. after `invalid_grant`. */
  reset(): void;
}

interface Cached {
  client: OAuth2Client;
  token: StoredToken;
  mtimeMs?: number;
}

export function createAuthProvider(config: AppConfig, logger: Logger): AuthProvider {
  const store = new TokenStore(config.google.tokenPath);
  let cached: Cached | undefined;

  async function build(): Promise<Cached> {
    const creds = loadClientCredentials(config);
    const client = new google.auth.OAuth2(creds.clientId, creds.clientSecret, creds.redirectUri);

    if (config.google.refreshToken) {
      const token: StoredToken = { refresh_token: config.google.refreshToken };
      client.setCredentials(token);
      logger.debug("auth: using GOOGLE_REFRESH_TOKEN from environment");
      return { client, token };
    }

    const token = await store.read();
    const mtimeMs = await store.mtimeMs();
    client.setCredentials(token);
    const entry: Cached = { client, token, mtimeMs };

    client.on("tokens", (fresh) => {
      const merged: StoredToken = {
        ...entry.token,
        ...fresh,
        refresh_token: fresh.refresh_token ?? entry.token.refresh_token,
        scope: fresh.scope ?? entry.token.scope,
      };
      entry.token = merged;
      store
        .write(merged)
        .then(async () => {
          entry.mtimeMs = await store.mtimeMs();
          logger.debug("auth: refreshed access token persisted");
        })
        .catch((err: unknown) => logger.warn("auth: failed to persist refreshed token", { error: err }));
    });
    logger.debug("auth: loaded token from disk", { path: store.filePath });
    return entry;
  }

  return {
    async getClient(requiredScopes = []) {
      if (cached && !config.google.refreshToken) {
        const mtime = await store.mtimeMs();
        if (mtime !== cached.mtimeMs) {
          logger.info("auth: token file changed on disk, reloading");
          cached = undefined;
        }
      }
      cached ??= await build();

      const missing = missingScopes(cached.token.scope, requiredScopes);
      if (missing.length > 0) {
        throw new PermissionError(
          `The stored Google token is missing required scope(s): ${missing.join(", ")}. Ask the user to re-run \`npm run auth\`, then retry.`,
        );
      }
      return cached.client;
    },
    reset() {
      cached = undefined;
    },
  };
}
