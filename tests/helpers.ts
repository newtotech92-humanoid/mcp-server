import { vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AuthProvider, OAuth2Client } from "../src/auth/oauth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import type { GoogleApis } from "../src/services/apis.js";
import { createServer, type ServerDeps } from "../src/server.js";
import { createLogger } from "../src/utils/logger.js";

export function googleError(
  status: number,
  opts: { reason?: string; message?: string; status?: string; headers?: Record<string, string>; data?: unknown } = {},
): Error {
  const err = new Error(opts.message ?? `Request failed with status ${status}`);
  return Object.assign(err, {
    status,
    response: {
      status,
      headers: opts.headers ?? {},
      data: opts.data ?? {
        error: {
          code: status,
          message: opts.message ?? "error",
          status: opts.status,
          errors: opts.reason ? [{ reason: opts.reason }] : [],
        },
      },
    },
  });
}

export function testConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    GOOGLE_CLIENT_ID: "id",
    GOOGLE_CLIENT_SECRET: "secret",
    GOOGLE_TOKEN_PATH: "./does-not-exist/token.json",
    ...env,
  });
}

export interface Fakes {
  send: ReturnType<typeof vi.fn>;
  createDraft: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  batchUpdate: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
}

export function fakeApis(): { apis: GoogleApis; fakes: Fakes } {
  const fakes: Fakes = {
    send: vi.fn().mockResolvedValue({ data: { id: "msg-1", threadId: "thr-1" } }),
    createDraft: vi.fn().mockResolvedValue({ data: { id: "draft-1", message: { id: "msg-d1", threadId: "thr-d1" } } }),
    get: vi.fn().mockResolvedValue({
      data: { documentId: "doc", title: "Notes", revisionId: "rev-1", body: { content: [{ endIndex: 1 }, { endIndex: 42 }] } },
    }),
    batchUpdate: vi.fn().mockResolvedValue({ data: {} }),
    list: vi.fn().mockResolvedValue({ data: { files: [] } }),
  };
  const apis = {
    gmail: () => ({ users: { messages: { send: fakes.send }, drafts: { create: fakes.createDraft } } }),
    docs: () => ({ documents: { get: fakes.get, batchUpdate: fakes.batchUpdate } }),
    drive: () => ({ files: { list: fakes.list } }),
  } as unknown as GoogleApis;
  return { apis, fakes };
}

export function fakeAuth(impl?: () => Promise<OAuth2Client>) {
  return {
    getClient: vi.fn<AuthProvider["getClient"]>(impl ?? (async () => ({}) as OAuth2Client)),
    reset: vi.fn<() => void>(),
  };
}

export function makeDeps(overrides: Partial<ServerDeps> & { env?: Record<string, string> } = {}) {
  const { apis, fakes } = fakeApis();
  const deps: ServerDeps = {
    config: overrides.config ?? testConfig(overrides.env),
    logger: overrides.logger ?? createLogger("error", () => undefined),
    auth: overrides.auth ?? fakeAuth(),
    apis: overrides.apis ?? apis,
  };
  return { deps, fakes };
}

export async function connectClient(deps: ServerDeps): Promise<Client> {
  const server = createServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

export function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.map((c) => c.text ?? "").join("\n") ?? "";
}
