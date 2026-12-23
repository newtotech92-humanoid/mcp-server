import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { missingScopes, requiredScopes, SCOPES } from "../../src/auth/scopes.js";
import { TokenStore } from "../../src/auth/tokenStore.js";
import { ConfigError, loadConfig, resolveTransport } from "../../src/config.js";
import { AuthRequiredError } from "../../src/errors.js";
import { buildDocsQuery, escapeDriveQueryValue } from "../../src/services/driveService.js";
import { createLogger, redact } from "../../src/utils/logger.js";
import { normalizeRecipients } from "../../src/utils/recipients.js";
import { withRetry } from "../../src/utils/retry.js";
import { googleError } from "../helpers.js";

describe("normalizeRecipients", () => {
  it("handles string, array, undefined and dedupes case-insensitively", () => {
    expect(normalizeRecipients(undefined)).toEqual([]);
    expect(normalizeRecipients(" a@x.com ")).toEqual(["a@x.com"]);
    expect(normalizeRecipients(["a@x.com", "A@X.com", "b@x.com"])).toEqual(["a@x.com", "b@x.com"]);
  });
});

describe("Drive query escaping", () => {
  it("escapes quotes and backslashes", () => {
    expect(escapeDriveQueryValue(`O'Brien \\ notes`)).toBe(`O\\'Brien \\\\ notes`);
  });
  it("builds a Docs-only, non-trashed query", () => {
    expect(buildDocsQuery("plan' or name contains '")).toBe(
      "name contains 'plan\\' or name contains \\'' and mimeType = 'application/vnd.google-apps.document' and trashed = false",
    );
  });
});

describe("scopes", () => {
  it("only requests Drive when search is enabled", () => {
    expect(requiredScopes(false)).toEqual([SCOPES.gmailSend, SCOPES.gmailCompose, SCOPES.documents]);
    expect(requiredScopes(true)).toContain(SCOPES.driveReadonly);
  });
  it("reports missing scopes, and skips the check when unknown", () => {
    expect(missingScopes(SCOPES.gmailSend, [SCOPES.gmailSend, SCOPES.documents])).toEqual([SCOPES.documents]);
    expect(missingScopes(undefined, [SCOPES.documents])).toEqual([]);
  });
});

describe("config", () => {
  it("applies defaults", () => {
    const c = loadConfig({});
    expect(c.transport).toBe("stdio");
    expect(c.http).toMatchObject({ host: "127.0.0.1", port: 3000, stateful: false });
    expect(c.enableDriveSearch).toBe(false);
    expect(c.google.tokenPath).toMatch(/google-workspace-mcp[\\/]token\.json$/);
  });
  it("parses booleans and lists", () => {
    const c = loadConfig({ ENABLE_DRIVE_SEARCH: "TRUE", GMAIL_ALLOWED_DOMAINS: "X.com, y.org", HTTP_PORT: "8080" });
    expect(c.enableDriveSearch).toBe(true);
    expect(c.gmail.allowedDomains).toEqual(["x.com", "y.org"]);
    expect(c.http.port).toBe(8080);
  });
  it("falls back to PORT when HTTP_PORT is unset", () => {
    expect(loadConfig({ PORT: "10000" }).http.port).toBe(10000);
    expect(loadConfig({ PORT: "10000", HTTP_PORT: "8080" }).http.port).toBe(8080);
  });
  it("defaults allowed hosts to RENDER_EXTERNAL_HOSTNAME", () => {
    expect(loadConfig({ RENDER_EXTERNAL_HOSTNAME: "MCP.onrender.com" }).http.allowedHosts).toEqual(["mcp.onrender.com"]);
    expect(
      loadConfig({ RENDER_EXTERNAL_HOSTNAME: "mcp.onrender.com", HTTP_ALLOWED_HOSTS: "mcp.example.com" }).http.allowedHosts,
    ).toEqual(["mcp.example.com"]);
  });
  it("throws ConfigError with field names on invalid values", () => {
    expect(() => loadConfig({ TRANSPORT: "websocket" })).toThrow(ConfigError);
    expect(() => loadConfig({ ENABLE_DRIVE_SEARCH: "maybe" })).toThrow(/ENABLE_DRIVE_SEARCH/);
  });
  it("CLI --transport overrides env", () => {
    const c = loadConfig({ TRANSPORT: "stdio" });
    expect(resolveTransport(["--transport", "http"], c)).toBe("http");
    expect(resolveTransport(["--transport=http"], c)).toBe("http");
    expect(resolveTransport([], c)).toBe("stdio");
    expect(() => resolveTransport(["--transport", "ws"], c)).toThrow(ConfigError);
  });
});

describe("logger", () => {
  it("redacts sensitive keys recursively", () => {
    expect(redact({ access_token: "t", nested: { body: "secret", to: 2 }, list: [{ refresh_token: "r" }] })).toEqual({
      access_token: "[REDACTED]",
      nested: { body: "[REDACTED]", to: 2 },
      list: [{ refresh_token: "[REDACTED]" }],
    });
  });
  it("respects level and writes JSON lines to the sink", () => {
    const lines: string[] = [];
    const log = createLogger("warn", (l) => lines.push(l));
    log.info("hidden");
    log.warn("shown", { authorization: "Bearer x" });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", msg: "shown", authorization: "[REDACTED]" });
  });
});

describe("withRetry", () => {
  const sleep = () => Promise.resolve();
  it("retries transient errors then succeeds", async () => {
    const fn = vi.fn().mockRejectedValueOnce(googleError(429)).mockResolvedValue("ok");
    await expect(withRetry(fn, { sleep })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it("does not retry non-transient errors", async () => {
    const fn = vi.fn().mockRejectedValue(googleError(404));
    await expect(withRetry(fn, { sleep })).rejects.toBeDefined();
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("gives up after the attempt limit", async () => {
    const fn = vi.fn().mockRejectedValue(googleError(500));
    await expect(withRetry(fn, { sleep, attempts: 3 })).rejects.toBeDefined();
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

describe("TokenStore", () => {
  const tmpPath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gwmcp-")), "nested", "token.json");

  it("throws AuthRequiredError when the file is missing", async () => {
    await expect(new TokenStore(tmpPath()).read()).rejects.toBeInstanceOf(AuthRequiredError);
  });
  it("writes atomically and reads back", async () => {
    const store = new TokenStore(tmpPath());
    await Promise.all([
      store.write({ refresh_token: "r1", access_token: "a1" }),
      store.write({ refresh_token: "r2", access_token: "a2" }),
    ]);
    expect(await store.read()).toEqual({ refresh_token: "r2", access_token: "a2" });
    const leftovers = fs.readdirSync(path.dirname(store.filePath)).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
  it("rejects a token without refresh_token", async () => {
    const store = new TokenStore(tmpPath());
    await store.write({ access_token: "a" });
    await expect(store.read()).rejects.toThrow(/no refresh_token/);
  });
});
