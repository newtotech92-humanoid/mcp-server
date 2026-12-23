import { spawn } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");

/** Spawns the real server over stdio and asserts stdout carries nothing but JSON-RPC. */
describe("stdio transport hygiene", () => {
  it("emits only JSON-RPC on stdout and answers initialize + tools/list", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "--transport", "stdio"], {
      cwd: root,
      env: {
        ...process.env,
        GOOGLE_CLIENT_ID: "id",
        GOOGLE_CLIENT_SECRET: "secret",
        GOOGLE_TOKEN_PATH: path.join(root, "does-not-exist", "token.json"),
        LOG_LEVEL: "debug",
        TRANSPORT: "stdio",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));

    const responses = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout; stderr:\n${stderr}`)), 20_000);
      child.stdout.on("data", (d) => {
        stdout += d;
        if (stdout.split("\n").filter(Boolean).length >= 3) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "send_gmail", arguments: { to: "a@x.com", subject: "S", body: "B" } },
    });

    try {
      await responses;
    } finally {
      child.kill();
    }

    const lines = stdout.split("\n").filter(Boolean);
    const messages = lines.map((l) => JSON.parse(l) as { jsonrpc: string; id?: number; result?: any });
    for (const m of messages) expect(m.jsonrpc).toBe("2.0");

    const list = messages.find((m) => m.id === 2)!;
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining(["send_gmail", "append_to_google_doc"]),
    );
    const call = messages.find((m) => m.id === 3)!;
    expect(call.result.isError).toBe(true);
    expect(call.result.content[0].text).toMatch(/^AUTH_REQUIRED/);

    expect(stderr).toContain("stdio transport ready");
  }, 30_000);
});
