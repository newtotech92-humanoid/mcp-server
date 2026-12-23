import { describe, expect, it } from "vitest";
import {
  AuthRequiredError,
  InvalidInputError,
  mapGoogleError,
  toToolError,
} from "../../src/errors.js";
import { googleError } from "../helpers.js";

const gmail = { api: "Gmail" as const };
const docs = { api: "Google Docs" as const, resource: 'Document "abc"' };

describe("mapGoogleError", () => {
  it("maps invalid_grant (OAuth refresh failure) to AUTH_REQUIRED", () => {
    const err = googleError(400, { data: { error: "invalid_grant", error_description: "Token has been expired or revoked." } });
    const mapped = mapGoogleError(err, gmail);
    expect(mapped.code).toBe("AUTH_REQUIRED");
    expect(mapped.message).toMatch(/npm run auth/);
  });

  it("maps 401 to AUTH_REQUIRED", () => {
    expect(mapGoogleError(googleError(401), gmail).code).toBe("AUTH_REQUIRED");
  });

  it("maps disabled API 403 to PERMISSION_DENIED naming the API", () => {
    const mapped = mapGoogleError(googleError(403, { reason: "accessNotConfigured" }), gmail);
    expect(mapped.code).toBe("PERMISSION_DENIED");
    expect(mapped.message).toMatch(/Gmail API is not enabled/);
  });

  it("detects SERVICE_DISABLED in error details", () => {
    const err = googleError(403, {
      data: { error: { code: 403, message: "x", status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } },
    });
    expect(mapGoogleError(err, docs).message).toMatch(/Google Docs API is not enabled/);
  });

  it("maps insufficient scopes to a re-auth hint", () => {
    const mapped = mapGoogleError(googleError(403, { reason: "insufficientPermissions" }), docs);
    expect(mapped.message).toMatch(/missing a scope/);
  });

  it("maps a generic 403 on a doc to an access message", () => {
    const mapped = mapGoogleError(googleError(403, { reason: "forbidden" }), docs);
    expect(mapped.code).toBe("PERMISSION_DENIED");
    expect(mapped.message).toMatch(/Document "abc" cannot be accessed/);
  });

  it("maps 404 to NOT_FOUND", () => {
    const mapped = mapGoogleError(googleError(404), docs);
    expect(mapped.code).toBe("NOT_FOUND");
    expect(mapped.message).toContain('Document "abc"');
  });

  it("maps 429 to RATE_LIMITED using Retry-After", () => {
    const mapped = mapGoogleError(googleError(429, { headers: { "retry-after": "12" } }), gmail);
    expect(mapped.code).toBe("RATE_LIMITED");
    expect(mapped.retryable).toBe(true);
    expect(mapped.message).toMatch(/about 12 seconds/);
  });

  it("maps 403 userRateLimitExceeded to RATE_LIMITED", () => {
    expect(mapGoogleError(googleError(403, { reason: "userRateLimitExceeded" }), gmail).code).toBe("RATE_LIMITED");
  });

  it("maps 5xx and network errors to UPSTREAM_ERROR", () => {
    expect(mapGoogleError(googleError(503), gmail).code).toBe("UPSTREAM_ERROR");
    expect(mapGoogleError(Object.assign(new Error("x"), { code: "ECONNRESET" }), gmail).code).toBe("UPSTREAM_ERROR");
  });

  it("passes AppErrors through unchanged", () => {
    const e = new InvalidInputError("bad");
    expect(mapGoogleError(e, gmail)).toBe(e);
  });
});

describe("toToolError", () => {
  it("returns an isError result prefixed with the code", () => {
    const result = toToolError(new AuthRequiredError("Run npm run auth."), { tool: "send_gmail" });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: "text", text: "AUTH_REQUIRED: Run npm run auth." });
  });

  it("hides unknown error details and includes the correlation id", () => {
    const result = toToolError(new Error("secret internals"), { tool: "send_gmail", correlationId: "abc-123" });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toMatch(/^INTERNAL: Unexpected error while running `send_gmail`/);
    expect(text).toContain("abc-123");
    expect(text).not.toContain("secret internals");
  });
});
