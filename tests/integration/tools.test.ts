import { describe, expect, it, vi } from "vitest";
import { AuthRequiredError } from "../../src/errors.js";
import { connectClient, fakeAuth, googleError, makeDeps, textOf } from "../helpers.js";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_-0123456789";

describe("tool registry", () => {
  it("lists send_gmail, create_gmail_draft and append_to_google_doc with schemas and annotations", async () => {
    const client = await connectClient(makeDeps().deps);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["append_to_google_doc", "create_gmail_draft", "send_gmail"]);

    const draft = tools.find((t) => t.name === "create_gmail_draft")!;
    expect(draft.inputSchema.required).toEqual(expect.arrayContaining(["to", "subject", "body"]));
    expect(draft.outputSchema).toBeDefined();
    expect(draft.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });

    const send = tools.find((t) => t.name === "send_gmail")!;
    expect(send.inputSchema.required).toEqual(expect.arrayContaining(["to", "subject", "body"]));
    expect(send.inputSchema.properties).toHaveProperty("is_html");
    expect(send.outputSchema).toBeDefined();
    expect(send.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false, openWorldHint: true });
  });

  it("registers search_google_docs only when enabled", async () => {
    const client = await connectClient(makeDeps({ env: { ENABLE_DRIVE_SEARCH: "true" } }).deps);
    const { tools } = await client.listTools();
    const search = tools.find((t) => t.name === "search_google_docs");
    expect(search?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
  });
});

describe("send_gmail", () => {
  it("returns content and structuredContent on success", async () => {
    const { deps, fakes } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({
      name: "send_gmail",
      arguments: { to: ["a@x.com", "b@x.com"], subject: "Hi", body: "<b>Hello</b>", is_html: true },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "sent", messageId: "msg-1", threadId: "thr-1" });
    expect(textOf(result)).toContain("messageId=msg-1");
    expect(fakes.send).toHaveBeenCalledTimes(1);
  });

  it("returns a validation error for an invalid email without calling Gmail", async () => {
    const { deps, fakes } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({
      name: "send_gmail",
      arguments: { to: ["ok@x.com", "not-an-email"], subject: "Hi", body: "B" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/email/i);
    expect(fakes.send).not.toHaveBeenCalled();
  });

  it("rejects a subject with line breaks", async () => {
    const { deps } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({
      name: "send_gmail",
      arguments: { to: "a@x.com", subject: "Hi\nBcc: x@y.com", body: "B" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/line breaks/);
  });

  it("returns AUTH_REQUIRED when not authorized, resets auth, and keeps serving", async () => {
    const auth = fakeAuth(async () => {
      throw new AuthRequiredError("Not authorized with Google. Run `npm run auth`.");
    });
    const { deps } = makeDeps({ auth });
    const client = await connectClient(deps);
    const result = await client.callTool({ name: "send_gmail", arguments: { to: "a@x.com", subject: "S", body: "B" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^AUTH_REQUIRED: .*npm run auth/);
    expect(auth.reset).toHaveBeenCalled();
    await expect(client.listTools()).resolves.toBeDefined();
  });

  it("surfaces rate limiting as a retryable message", async () => {
    const { deps, fakes } = makeDeps();
    fakes.send.mockRejectedValue(googleError(429, { headers: { "retry-after": "20" } }));
    const client = await connectClient(deps);
    const result = await client.callTool({ name: "send_gmail", arguments: { to: "a@x.com", subject: "S", body: "B" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/RATE_LIMITED: .*20 seconds/);
  });
});

describe("create_gmail_draft", () => {
  it("creates a draft, never sends, and returns structuredContent", async () => {
    const { deps, fakes } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({
      name: "create_gmail_draft",
      arguments: { to: "a@x.com", subject: "Groww Weekly Review Pulse — 2026-W51", body: "Pulse body" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "drafted", draftId: "draft-1", messageId: "msg-d1" });
    expect(textOf(result)).toContain("draftId=draft-1");
    expect(fakes.createDraft).toHaveBeenCalledTimes(1);
    expect(fakes.send).not.toHaveBeenCalled();
  });

  it("requests only the gmail.compose scope", async () => {
    const auth = fakeAuth();
    const { deps } = makeDeps({ auth });
    const client = await connectClient(deps);
    await client.callTool({ name: "create_gmail_draft", arguments: { to: "a@x.com", subject: "S", body: "B" } });
    expect(auth.getClient).toHaveBeenCalledWith(["https://www.googleapis.com/auth/gmail.compose"]);
  });

  it("validates recipients without calling Gmail", async () => {
    const { deps, fakes } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({ name: "create_gmail_draft", arguments: { to: "nope", subject: "S", body: "B" } });
    expect(result.isError).toBe(true);
    expect(fakes.createDraft).not.toHaveBeenCalled();
  });
});

describe("append_to_google_doc", () => {
  it("appends via URL input and returns the insertion details", async () => {
    const { deps, fakes } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({
      name: "append_to_google_doc",
      arguments: { document_id: `https://docs.google.com/document/d/${ID}/edit`, content: "New entry" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      status: "appended",
      document_id: ID,
      title: "Notes",
      inserted_at_index: 41,
      characters_added: 10,
      document_url: `https://docs.google.com/document/d/${ID}/edit`,
    });
    expect(fakes.batchUpdate).toHaveBeenCalledTimes(1);
  });

  it("returns a helpful 404", async () => {
    const { deps, fakes } = makeDeps();
    fakes.get.mockRejectedValue(googleError(404));
    const client = await connectClient(deps);
    const result = await client.callTool({ name: "append_to_google_doc", arguments: { document_id: ID, content: "x" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^NOT_FOUND: Document/);
  });

  it("returns INVALID_INPUT for a non-Docs URL", async () => {
    const { deps, fakes } = makeDeps();
    const client = await connectClient(deps);
    const result = await client.callTool({
      name: "append_to_google_doc",
      arguments: { document_id: `https://docs.google.com/spreadsheets/d/${ID}/edit`, content: "x" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^INVALID_INPUT/);
    expect(fakes.get).not.toHaveBeenCalled();
  });

  it("requests only the documents scope", async () => {
    const auth = fakeAuth();
    const { deps } = makeDeps({ auth });
    const client = await connectClient(deps);
    await client.callTool({ name: "append_to_google_doc", arguments: { document_id: ID, content: "x" } });
    expect(auth.getClient).toHaveBeenCalledWith(["https://www.googleapis.com/auth/documents"]);
  });
});

describe("search_google_docs", () => {
  it("returns results and a zero-result hint", async () => {
    const { deps, fakes } = makeDeps({ env: { ENABLE_DRIVE_SEARCH: "true" } });
    fakes.list
      .mockResolvedValueOnce({
        data: {
          files: [
            { id: ID, name: "Meeting Notes", modifiedTime: "2026-12-01T00:00:00Z", webViewLink: "https://x", owners: [{ displayName: "Kalpana" }] },
          ],
        },
      })
      .mockResolvedValueOnce({ data: { files: [] } });
    const client = await connectClient(deps);

    const found = await client.callTool({ name: "search_google_docs", arguments: { query: "meeting" } });
    expect(found.structuredContent).toMatchObject({
      count: 1,
      results: [{ document_id: ID, title: "Meeting Notes", owner: "Kalpana" }],
    });
    expect(fakes.list.mock.calls[0]![0]).toMatchObject({ pageSize: 10, orderBy: "modifiedTime desc" });

    const none = await client.callTool({ name: "search_google_docs", arguments: { query: "zzz", max_results: 3 } });
    expect(none.isError).toBeFalsy();
    expect(none.structuredContent).toMatchObject({ count: 0 });
    expect(textOf(none)).toMatch(/Try a shorter/);
  });

  it("is not exposed when disabled", async () => {
    const client = await connectClient(makeDeps().deps);
    const result = await client.callTool({ name: "search_google_docs", arguments: { query: "x" } }).catch((e: Error) => e);
    const message = result instanceof Error ? result.message : textOf(result);
    expect(message).toMatch(/not found|unknown/i);
    vi.restoreAllMocks();
  });
});
