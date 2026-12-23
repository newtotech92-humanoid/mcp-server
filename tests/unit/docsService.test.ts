import { describe, expect, it, vi } from "vitest";
import type { docs_v1 } from "googleapis";
import { ConflictError, InvalidInputError, NotFoundError } from "../../src/errors.js";
import { appendText, bodyEndIndex, computeInsertion, parseDocumentId } from "../../src/services/docsService.js";
import { googleError } from "../helpers.js";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_-0123456789";

describe("parseDocumentId", () => {
  it.each([
    [ID],
    [`https://docs.google.com/document/d/${ID}/edit`],
    [`https://docs.google.com/document/d/${ID}/edit?tab=t.0#heading=h.abc`],
    [`https://docs.google.com/document/d/${ID}/view`],
    [`https://docs.google.com/document/d/${ID}`],
    [`https://docs.google.com/document/u/0/d/${ID}/edit`],
    [`  ${ID}  `],
  ])("extracts the ID from %s", (input) => {
    expect(parseDocumentId(input)).toBe(ID);
  });

  it("rejects Sheets URLs with a helpful message", () => {
    expect(() => parseDocumentId(`https://docs.google.com/spreadsheets/d/${ID}/edit`)).toThrow(/spreadsheets file/);
  });

  it.each(["", "abc", "https://example.com/foo", "not an id at all!!!!!!!!!!!!"])("rejects %j", (input) => {
    expect(() => parseDocumentId(input)).toThrow(InvalidInputError);
  });
});

describe("computeInsertion", () => {
  it("inserts before the trailing newline of a normal doc", () => {
    expect(computeInsertion(42)).toEqual({ index: 41, isEmpty: false });
  });
  it("treats endIndex 2 as an empty doc and inserts at 1", () => {
    expect(computeInsertion(2)).toEqual({ index: 1, isEmpty: true });
  });
  it("never returns an index below 1", () => {
    expect(computeInsertion(1)).toEqual({ index: 1, isEmpty: true });
    expect(computeInsertion(undefined)).toEqual({ index: 1, isEmpty: true });
  });
});

describe("bodyEndIndex", () => {
  it("returns the last element's endIndex", () => {
    expect(bodyEndIndex({ body: { content: [{ endIndex: 1 }, { endIndex: 10 }] } })).toBe(10);
  });
  it("returns undefined for missing content", () => {
    expect(bodyEndIndex({})).toBeUndefined();
  });
});

describe("appendText", () => {
  function docsWith(get: ReturnType<typeof vi.fn>, batchUpdate: ReturnType<typeof vi.fn>) {
    return { documents: { get, batchUpdate } } as unknown as docs_v1.Docs;
  }
  const doc = (endIndex: number, revisionId = "rev-1") => ({
    data: { title: "Notes", revisionId, body: { content: [{ endIndex: 1 }, { endIndex }] } },
  });

  it("appends with a leading newline and revision write control", async () => {
    const get = vi.fn().mockResolvedValue(doc(42));
    const batchUpdate = vi.fn().mockResolvedValue({});
    const result = await appendText(docsWith(get, batchUpdate), {
      documentId: `https://docs.google.com/document/d/${ID}/edit`,
      content: "Hello\r\nWorld",
      addNewline: true,
    });
    expect(result).toEqual({
      status: "appended",
      document_id: ID,
      title: "Notes",
      inserted_at_index: 41,
      characters_added: 12,
      document_url: `https://docs.google.com/document/d/${ID}/edit`,
    });
    expect(get.mock.calls[0]![0]).toMatchObject({ documentId: ID });
    expect(batchUpdate.mock.calls[0]![0]).toEqual({
      documentId: ID,
      requestBody: {
        requests: [{ insertText: { location: { index: 41 }, text: "\nHello\nWorld" } }],
        writeControl: { requiredRevisionId: "rev-1" },
      },
    });
  });

  it("skips the leading newline on an empty doc", async () => {
    const batchUpdate = vi.fn().mockResolvedValue({});
    const result = await appendText(docsWith(vi.fn().mockResolvedValue(doc(2)), batchUpdate), {
      documentId: ID,
      content: "First line",
      addNewline: true,
    });
    expect(result.inserted_at_index).toBe(1);
    expect(batchUpdate.mock.calls[0]![0].requestBody.requests[0].insertText.text).toBe("First line");
  });

  it("does not add a newline when add_newline is false", async () => {
    const batchUpdate = vi.fn().mockResolvedValue({});
    await appendText(docsWith(vi.fn().mockResolvedValue(doc(42)), batchUpdate), {
      documentId: ID,
      content: "x",
      addNewline: false,
    });
    expect(batchUpdate.mock.calls[0]![0].requestBody.requests[0].insertText.text).toBe("x");
  });

  it("re-fetches and retries once on a revision conflict", async () => {
    const get = vi.fn().mockResolvedValueOnce(doc(42, "rev-1")).mockResolvedValueOnce(doc(50, "rev-2"));
    const batchUpdate = vi
      .fn()
      .mockRejectedValueOnce(googleError(400, { message: "The required revision ID 'rev-1' does not match the latest revision." }))
      .mockResolvedValueOnce({});
    const result = await appendText(docsWith(get, batchUpdate), { documentId: ID, content: "x", addNewline: true });
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.inserted_at_index).toBe(49);
    expect(batchUpdate.mock.calls[1]![0].requestBody.writeControl).toEqual({ requiredRevisionId: "rev-2" });
  });

  it("returns a ConflictError after a second conflict", async () => {
    const get = vi.fn().mockResolvedValue(doc(42));
    const batchUpdate = vi.fn().mockRejectedValue(googleError(400, { message: "revision mismatch" }));
    await expect(appendText(docsWith(get, batchUpdate), { documentId: ID, content: "x", addNewline: true })).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(batchUpdate).toHaveBeenCalledTimes(2);
  });

  it("maps 404 to NotFoundError mentioning the document", async () => {
    const get = vi.fn().mockRejectedValue(googleError(404));
    await expect(appendText(docsWith(get, vi.fn()), { documentId: ID, content: "x", addNewline: true })).rejects.toThrow(
      NotFoundError,
    );
    await expect(appendText(docsWith(get, vi.fn()), { documentId: ID, content: "x", addNewline: true })).rejects.toThrow(ID);
  });

  it("retries the read on transient 503", async () => {
    const get = vi.fn().mockRejectedValueOnce(googleError(503)).mockResolvedValueOnce(doc(42));
    const batchUpdate = vi.fn().mockResolvedValue({});
    await appendText(docsWith(get, batchUpdate), { documentId: ID, content: "x", addNewline: true });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
