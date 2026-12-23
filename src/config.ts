import os from "node:os";
import path from "node:path";
import { z } from "zod";

export type TransportKind = "stdio" | "http";
export type LogLevel = "debug" | "info" | "warn" | "error";

const envBool = (defaultValue: boolean) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return defaultValue;
      if (["true", "1", "yes", "on"].includes(v)) return true;
      if (["false", "0", "no", "off"].includes(v)) return false;
      ctx.addIssue({ code: "custom", message: `expected a boolean, got "${v}"` });
      return z.NEVER;
    });

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

const optionalString = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));

const EnvSchema = z.object({
  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,
  GOOGLE_REDIRECT_URI: z.string().trim().url().default("http://127.0.0.1:53682/oauth2callback"),
  GOOGLE_CREDENTIALS_PATH: optionalString,
  GOOGLE_TOKEN_PATH: optionalString,
  GOOGLE_REFRESH_TOKEN: optionalString,
  ENABLE_DRIVE_SEARCH: envBool(false),
  GMAIL_ALLOWED_DOMAINS: csv,
  GMAIL_MAX_RECIPIENTS: z.coerce.number().int().min(1).max(500).default(100),
  TRANSPORT: z.enum(["stdio", "http"]).default("stdio"),
  HTTP_HOST: z.string().trim().default("127.0.0.1"),
  HTTP_PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  MCP_API_KEY: optionalString,
  HTTP_ALLOWED_ORIGINS: csv,
  HTTP_ALLOWED_HOSTS: csv,
  RENDER_EXTERNAL_HOSTNAME: optionalString,
  HTTP_STATEFUL: envBool(false),
  ENABLE_LEGACY_SSE: envBool(false),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export interface AppConfig {
  google: {
    clientId?: string;
    clientSecret?: string;
    redirectUri: string;
    credentialsPath?: string;
    tokenPath: string;
    refreshToken?: string;
  };
  enableDriveSearch: boolean;
  gmail: {
    allowedDomains: string[];
    maxRecipients: number;
  };
  transport: TransportKind;
  http: {
    host: string;
    port: number;
    apiKey?: string;
    allowedOrigins: string[];
    allowedHosts: string[];
    stateful: boolean;
    enableLegacySse: boolean;
  };
  logLevel: LogLevel;
}

export class ConfigError extends Error {}

export function defaultTokenPath(): string {
  const base =
    process.platform === "win32"
      ? process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(base, "google-workspace-mcp", "token.json");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // PaaS hosts (Render, Heroku, Railway) inject PORT; an explicit HTTP_PORT still wins.
  const parsed = EnvSchema.safeParse({ ...env, HTTP_PORT: env.HTTP_PORT || env.PORT });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Invalid configuration:\n${details}`);
  }
  const e = parsed.data;
  return {
    google: {
      clientId: e.GOOGLE_CLIENT_ID,
      clientSecret: e.GOOGLE_CLIENT_SECRET,
      redirectUri: e.GOOGLE_REDIRECT_URI,
      credentialsPath: e.GOOGLE_CREDENTIALS_PATH && path.resolve(e.GOOGLE_CREDENTIALS_PATH),
      tokenPath: path.resolve(e.GOOGLE_TOKEN_PATH ?? defaultTokenPath()),
      refreshToken: e.GOOGLE_REFRESH_TOKEN,
    },
    enableDriveSearch: e.ENABLE_DRIVE_SEARCH,
    gmail: {
      allowedDomains: e.GMAIL_ALLOWED_DOMAINS.map((d) => d.toLowerCase()),
      maxRecipients: e.GMAIL_MAX_RECIPIENTS,
    },
    transport: e.TRANSPORT,
    http: {
      host: e.HTTP_HOST,
      port: e.HTTP_PORT,
      apiKey: e.MCP_API_KEY,
      allowedOrigins: e.HTTP_ALLOWED_ORIGINS,
      allowedHosts: (e.HTTP_ALLOWED_HOSTS.length > 0
        ? e.HTTP_ALLOWED_HOSTS
        : e.RENDER_EXTERNAL_HOSTNAME
          ? [e.RENDER_EXTERNAL_HOSTNAME]
          : []
      ).map((h) => h.toLowerCase()),
      stateful: e.HTTP_STATEFUL,
      enableLegacySse: e.ENABLE_LEGACY_SSE,
    },
    logLevel: e.LOG_LEVEL,
  };
}

/** CLI flag `--transport <kind>` (or `--transport=<kind>`) wins over the TRANSPORT env var. */
export function resolveTransport(argv: string[], config: AppConfig): TransportKind {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    let value: string | undefined;
    if (arg === "--transport") value = argv[i + 1];
    else if (arg.startsWith("--transport=")) value = arg.slice("--transport=".length);
    if (value !== undefined) {
      if (value !== "stdio" && value !== "http") {
        throw new ConfigError(`Invalid --transport "${value}". Expected "stdio" or "http".`);
      }
      return value;
    }
  }
  return config.transport;
}

export function isLoopbackHost(host: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.toLowerCase());
}
