import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { isLoopbackHost } from "../config.js";
import { SERVER_NAME, SERVER_VERSION, createServer, type ServerDeps } from "../server.js";

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1"];
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function jsonRpcError(res: Response, status: number, message: string, code = -32000): void {
  if (res.headersSent) return;
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function bearerAuth(apiKey: string | undefined) {
  const expected = apiKey ? digest(apiKey) : undefined;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected) return next();
    const header = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match?.[1] || !timingSafeEqual(digest(match[1].trim()), expected)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="mcp"');
      return jsonRpcError(res, 401, "Unauthorized: missing or invalid bearer token.");
    }
    next();
  };
}

/** DNS-rebinding protection: validate Host and Origin headers. */
export function hostAndOriginGuard(deps: ServerDeps) {
  const { host, allowedHosts, allowedOrigins } = deps.config.http;
  const loopback = isLoopbackHost(host);
  const hosts = allowedHosts.length > 0 ? allowedHosts : loopback ? LOOPBACK_HOSTS : [];
  return (req: Request, res: Response, next: NextFunction) => {
    if (hosts.length > 0) {
      const hostHeader = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
      if (!hosts.includes(hostHeader)) {
        deps.logger.warn("http: rejected host", { host: hostHeader });
        return jsonRpcError(res, 403, "Forbidden: host not allowed.");
      }
    }
    const origin = req.headers.origin;
    if (origin) {
      const ok = allowedOrigins.length > 0 ? allowedOrigins.includes(origin) : loopback && LOOPBACK_ORIGIN.test(origin);
      if (!ok) {
        deps.logger.warn("http: rejected origin", { origin });
        return jsonRpcError(res, 403, "Forbidden: origin not allowed.");
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    }
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  };
}

export interface HttpApp {
  app: express.Express;
  close(): Promise<void>;
}

export function createHttpApp(deps: ServerDeps): HttpApp {
  const { stateful, enableLegacySse, apiKey } = deps.config.http;
  const app = express();
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", name: SERVER_NAME, version: SERVER_VERSION });
  });

  app.use(hostAndOriginGuard(deps));
  app.use(bearerAuth(apiKey));
  app.use(express.json({ limit: "4mb" }));
  app.use((req, res, next) => {
    req.setTimeout(60_000);
    res.setTimeout(60_000);
    next();
  });

  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const sseSessions = new Map<string, SSEServerTransport>();

  if (stateful) {
    app.post("/mcp", async (req, res) => {
      try {
        const sessionId = req.headers["mcp-session-id"];
        let transport = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
        if (!transport) {
          if (sessionId || !isInitializeRequest(req.body)) {
            return jsonRpcError(res, 400, "Bad Request: no valid session. Send an initialize request first.");
          }
          const created = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
              sessions.set(id, created);
              deps.logger.info("http: session started", { sessionId: id });
            },
          });
          created.onclose = () => {
            if (created.sessionId) sessions.delete(created.sessionId);
          };
          await createServer(deps).connect(created);
          transport = created;
        }
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        deps.logger.error("http: request failed", { error: err });
        jsonRpcError(res, 500, "Internal server error", -32603);
      }
    });
    const sessionRequest = async (req: Request, res: Response) => {
      const sessionId = req.headers["mcp-session-id"];
      const transport = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!transport) return jsonRpcError(res, 400, "Bad Request: invalid or missing Mcp-Session-Id.");
      await transport.handleRequest(req, res);
    };
    app.get("/mcp", sessionRequest);
    app.delete("/mcp", sessionRequest);
  } else {
    app.post("/mcp", async (req, res) => {
      const server = createServer(deps);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        deps.logger.error("http: request failed", { error: err });
        jsonRpcError(res, 500, "Internal server error", -32603);
      }
    });
    const notAllowed = (_req: Request, res: Response) => {
      res.setHeader("Allow", "POST");
      jsonRpcError(res, 405, "Method not allowed in stateless mode.");
    };
    app.get("/mcp", notAllowed);
    app.delete("/mcp", notAllowed);
  }

  if (enableLegacySse) {
    app.get("/sse", async (_req, res) => {
      const transport = new SSEServerTransport("/messages", res);
      sseSessions.set(transport.sessionId, transport);
      res.on("close", () => sseSessions.delete(transport.sessionId));
      await createServer(deps).connect(transport);
    });
    app.post("/messages", async (req, res) => {
      const transport = sseSessions.get(String(req.query.sessionId ?? ""));
      if (!transport) return jsonRpcError(res, 400, "Unknown or missing sessionId.");
      await transport.handlePostMessage(req, res, req.body);
    });
  }

  return {
    app,
    async close() {
      await Promise.allSettled([...sessions.values(), ...sseSessions.values()].map((t) => t.close()));
      sessions.clear();
      sseSessions.clear();
    },
  };
}

export async function startHttp(deps: ServerDeps): Promise<() => Promise<void>> {
  const { host, port, apiKey } = deps.config.http;
  if (!isLoopbackHost(host) && !apiKey) {
    throw new Error(
      `Refusing to bind HTTP transport to non-loopback host "${host}" without MCP_API_KEY. Set MCP_API_KEY or use HTTP_HOST=127.0.0.1.`,
    );
  }
  const { app, close } = createHttpApp(deps);
  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.on("error", reject);
  });
  deps.logger.info("http transport ready", {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}/mcp`,
    stateful: deps.config.http.stateful,
    auth: apiKey ? "bearer" : "none",
  });
  return async () => {
    await close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}
