import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export type ErrorCode =
  | "INVALID_INPUT"
  | "AUTH_REQUIRED"
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "CONFLICT"
  | "UPSTREAM_ERROR"
  | "INTERNAL";

export abstract class AppError extends Error {
  abstract readonly code: ErrorCode;
  readonly retryable: boolean = false;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class InvalidInputError extends AppError {
  readonly code = "INVALID_INPUT";
}
export class AuthRequiredError extends AppError {
  readonly code = "AUTH_REQUIRED";
}
export class PermissionError extends AppError {
  readonly code = "PERMISSION_DENIED";
}
export class NotFoundError extends AppError {
  readonly code = "NOT_FOUND";
}
export class RateLimitError extends AppError {
  readonly code = "RATE_LIMITED";
  override readonly retryable = true;
  constructor(
    message: string,
    readonly retryAfterSec?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
export class ConflictError extends AppError {
  readonly code = "CONFLICT";
  override readonly retryable = true;
}
export class UpstreamError extends AppError {
  readonly code = "UPSTREAM_ERROR";
  override readonly retryable = true;
}
export class InternalError extends AppError {
  readonly code = "INTERNAL";
}

export type GoogleApiName = "Gmail" | "Google Docs" | "Google Drive";

export interface GoogleErrorContext {
  api: GoogleApiName;
  /** Human description of the target, e.g. `Document "abc123"`. */
  resource?: string;
}

interface GoogleErrorShape {
  status?: number;
  code?: string | number;
  message?: string;
  response?: {
    status?: number;
    headers?: Record<string, string | string[] | undefined> | { get?(name: string): string | null };
    data?: unknown;
  };
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function httpStatusOf(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as GoogleErrorShape;
  if (typeof e.response?.status === "number") return e.response.status;
  if (typeof e.status === "number") return e.status;
  if (typeof e.code === "number" && e.code >= 100 && e.code < 600) return e.code;
  if (typeof e.code === "string" && /^\d{3}$/.test(e.code)) return Number(e.code);
  return undefined;
}

export function isNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && NETWORK_CODES.has(code);
}

function headerValue(err: GoogleErrorShape, name: string): string | undefined {
  const headers = err.response?.headers;
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const raw = (headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Extracts `reason` strings and the message from Google's error payloads (REST v1 and OAuth styles). */
function googleErrorDetails(err: GoogleErrorShape): { reasons: string[]; message: string } {
  const reasons: string[] = [];
  let message = err.message ?? "";
  const data = err.response?.data as
    | {
        error?:
          | string
          | {
              message?: string;
              status?: string;
              errors?: Array<{ reason?: string }>;
              details?: Array<{ reason?: string }>;
            };
        error_description?: string;
      }
    | undefined;
  if (data) {
    if (typeof data.error === "string") {
      reasons.push(data.error);
      if (data.error_description) message = data.error_description;
    } else if (data.error) {
      if (data.error.message) message = data.error.message;
      if (data.error.status) reasons.push(data.error.status);
      for (const e of data.error.errors ?? []) if (e.reason) reasons.push(e.reason);
      for (const d of data.error.details ?? []) if (d.reason) reasons.push(d.reason);
    }
  }
  if (/invalid_grant/i.test(message)) reasons.push("invalid_grant");
  return { reasons, message };
}

const REAUTH_HINT = "Ask the user to run `npm run auth` in the MCP server directory, then retry.";

/** Converts a googleapis/gaxios error into a typed AppError with an actionable message. */
export function mapGoogleError(err: unknown, ctx: GoogleErrorContext): AppError {
  if (err instanceof AppError) return err;
  const e = (err ?? {}) as GoogleErrorShape;
  const status = httpStatusOf(err);
  const { reasons, message } = googleErrorDetails(e);
  const has = (...r: string[]) => reasons.some((x) => r.includes(x));
  const target = ctx.resource ?? "The requested resource";

  if (has("invalid_grant")) {
    return new AuthRequiredError(`Google authorization expired or was revoked. ${REAUTH_HINT}`, { cause: err });
  }
  if (has("invalid_client", "unauthorized_client")) {
    return new AuthRequiredError(
      "The Google OAuth client ID/secret is invalid. Check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (or credentials.json), then re-run `npm run auth`.",
      { cause: err },
    );
  }
  if (status === 401) {
    return new AuthRequiredError(`Google rejected the credentials (401). ${REAUTH_HINT}`, { cause: err });
  }
  if (status === 429 || has("rateLimitExceeded", "userRateLimitExceeded", "RESOURCE_EXHAUSTED", "quotaExceeded")) {
    const retryAfter = Number(headerValue(e, "retry-after"));
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 30;
    return new RateLimitError(
      `${ctx.api} API rate limit reached. Wait about ${wait} seconds before retrying.`,
      wait,
      { cause: err },
    );
  }
  if (status === 403) {
    if (has("accessNotConfigured", "SERVICE_DISABLED") || /has not been used in project|is disabled/i.test(message)) {
      return new PermissionError(
        `The ${ctx.api} API is not enabled for this Google Cloud project. Enable it in Google Cloud Console > APIs & Services > Library, wait a minute, then retry.`,
        { cause: err },
      );
    }
    if (has("insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT") || /insufficient authentication scopes/i.test(message)) {
      return new PermissionError(
        `The stored Google token is missing a scope required by the ${ctx.api} API. ${REAUTH_HINT}`,
        { cause: err },
      );
    }
    return new PermissionError(
      `${target} cannot be accessed by the authenticated Google account (403). Make sure the account has edit access (ask the owner to share it), or re-run \`npm run auth\` with the correct account.`,
      { cause: err },
    );
  }
  if (status === 404) {
    return new NotFoundError(`${target} was not found (404). Check the ID or URL.`, { cause: err });
  }
  if (status === 409 || status === 412) {
    return new ConflictError(`${target} was modified concurrently. Retry the request.`, { cause: err });
  }
  if (status === 400) {
    return new InvalidInputError(`${ctx.api} API rejected the request: ${message || "bad request"}`, { cause: err });
  }
  if ((status !== undefined && status >= 500) || isNetworkError(err)) {
    return new UpstreamError(
      `${ctx.api} returned a temporary error${status ? ` (${status})` : ""}. Retry shortly.`,
      { cause: err },
    );
  }
  return new InternalError(`Unexpected ${ctx.api} error: ${message || "unknown error"}`, { cause: err });
}

export function toToolError(err: unknown, meta: { tool: string; correlationId?: string }): CallToolResult {
  let appErr: AppError;
  if (err instanceof AppError) appErr = err;
  else appErr = new InternalError(`Unexpected error while running \`${meta.tool}\`.`, { cause: err });

  let text = `${appErr.code}: ${appErr.message}`;
  if (appErr.code === "INTERNAL" && meta.correlationId) {
    text += ` See server logs (ref: ${meta.correlationId}).`;
  }
  if (appErr.retryable && !/retry/i.test(appErr.message)) text += " This error is retryable.";
  return { isError: true, content: [{ type: "text", text }] };
}
