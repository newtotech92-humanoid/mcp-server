import request from "supertest";
import { describe, expect, it } from "vitest";
import { createHttpApp } from "../../src/transports/http.js";
import { makeDeps } from "../helpers.js";

const ACCEPT = "application/json, text/event-stream";
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
};

function appWith(env: Record<string, string> = {}) {
  return createHttpApp(makeDeps({ env }).deps).app;
}

describe("HTTP transport", () => {
  it("serves /healthz without auth", async () => {
    const res = await request(appWith({ MCP_API_KEY: "k" })).get("/healthz").set("Host", "127.0.0.1");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "ok", name: "google-workspace-mcp" });
  });

  it("rejects missing or wrong bearer tokens", async () => {
    const app = appWith({ MCP_API_KEY: "secret-key" });
    const none = await request(app).post("/mcp").set("Host", "127.0.0.1").set("Accept", ACCEPT).send(initialize);
    expect(none.status).toBe(401);
    const wrong = await request(app)
      .post("/mcp")
      .set("Host", "127.0.0.1")
      .set("Authorization", "Bearer nope")
      .set("Accept", ACCEPT)
      .send(initialize);
    expect(wrong.status).toBe(401);
  });

  it("rejects disallowed Host and Origin headers (DNS rebinding)", async () => {
    const app = appWith();
    const badHost = await request(app).post("/mcp").set("Host", "evil.com").set("Accept", ACCEPT).send(initialize);
    expect(badHost.status).toBe(403);
    const badOrigin = await request(app)
      .post("/mcp")
      .set("Host", "127.0.0.1")
      .set("Origin", "https://evil.com")
      .set("Accept", ACCEPT)
      .send(initialize);
    expect(badOrigin.status).toBe(403);
  });

  it("returns 405 for GET /mcp in stateless mode", async () => {
    const res = await request(appWith()).get("/mcp").set("Host", "127.0.0.1");
    expect(res.status).toBe(405);
  });

  it("handles initialize, tools/list and tools/call with a valid key", async () => {
    const app = appWith({ MCP_API_KEY: "secret-key" });
    const post = (body: object) =>
      request(app)
        .post("/mcp")
        .set("Host", "127.0.0.1")
        .set("Authorization", "Bearer secret-key")
        .set("Accept", ACCEPT)
        .set("Mcp-Protocol-Version", "2025-06-18")
        .send(body);

    const init = await post(initialize);
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("google-workspace-mcp");

    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toContain("send_gmail");

    const call = await post({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "send_gmail", arguments: { to: "a@x.com", subject: "S", body: "B" } },
    });
    expect(call.status).toBe(200);
    expect(call.body.result.structuredContent).toMatchObject({ status: "sent", messageId: "msg-1" });
  });

  it("supports stateful sessions", async () => {
    const app = appWith({ HTTP_STATEFUL: "true" });
    const init = await request(app).post("/mcp").set("Host", "localhost").set("Accept", ACCEPT).send(initialize);
    expect(init.status).toBe(200);
    const sessionId = init.headers["mcp-session-id"];
    expect(sessionId).toBeTruthy();

    const noSession = await request(app)
      .post("/mcp")
      .set("Host", "localhost")
      .set("Accept", ACCEPT)
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(noSession.status).toBe(400);
  });
});
