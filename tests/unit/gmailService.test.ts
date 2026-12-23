import { describe, expect, it, vi } from "vitest";
import type { gmail_v1 } from "googleapis";
import { InvalidInputError, PermissionError } from "../../src/errors.js";
import {
  buildMimeMessage,
  createDraft,
  encodeHeaderValue,
  encodeRaw,
  htmlToText,
  sendEmail,
} from "../../src/services/gmailService.js";
import { googleError } from "../helpers.js";

const policy = { allowedDomains: [], maxRecipients: 100 };
const decode = (b64: string) => Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString("utf8");

describe("encodeHeaderValue", () => {
  it("leaves printable ASCII untouched", () => {
    expect(encodeHeaderValue("Hello world")).toBe("Hello world");
  });

  it("RFC 2047-encodes non-ASCII and keeps each encoded word <= 75 chars", () => {
    const subject = "Résumé ✓ ".repeat(10);
    const encoded = encodeHeaderValue(subject);
    const words = encoded.split("\r\n ");
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) {
      expect(w).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      expect(w.length).toBeLessThanOrEqual(75);
    }
    const decoded = words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf8")).join("");
    expect(decoded).toBe(subject);
  });
});

describe("buildMimeMessage", () => {
  it("builds a plain-text message with CRLF headers and base64 body", () => {
    const mime = buildMimeMessage({
      to: ["a@x.com", "b@x.com"],
      cc: ["c@x.com"],
      bcc: ["d@x.com"],
      subject: "Hi",
      body: "Line 1\nLine 2",
      isHtml: false,
    });
    const [head, body] = mime.split("\r\n\r\n");
    expect(head).toContain("To: a@x.com, b@x.com\r\n");
    expect(head).toContain("Cc: c@x.com\r\n");
    expect(head).toContain("Bcc: d@x.com\r\n");
    expect(head).toContain("Subject: Hi\r\n");
    expect(head).toContain("MIME-Version: 1.0");
    expect(head).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(head).toContain("Content-Transfer-Encoding: base64");
    expect(decode(body!)).toBe("Line 1\nLine 2");
  });

  it("omits Cc/Bcc headers when empty", () => {
    const mime = buildMimeMessage({ to: ["a@x.com"], cc: [], bcc: [], subject: "s", body: "b", isHtml: false });
    expect(mime).not.toMatch(/^Cc:/m);
    expect(mime).not.toMatch(/^Bcc:/m);
  });

  it("builds multipart/alternative with a plain-text fallback for HTML", () => {
    const mime = buildMimeMessage({
      to: ["a@x.com"],
      cc: [],
      bcc: [],
      subject: "s",
      body: "<p>Hello <b>there</b></p>",
      isHtml: true,
      boundary: "BOUNDARY",
    });
    expect(mime).toContain('Content-Type: multipart/alternative; boundary="BOUNDARY"');
    const parts = mime.split("--BOUNDARY");
    expect(parts).toHaveLength(4);
    expect(parts[1]).toContain("text/plain");
    expect(decode(parts[1]!.split("\r\n\r\n")[1]!)).toBe("Hello there");
    expect(parts[2]).toContain("text/html");
    expect(decode(parts[2]!.split("\r\n\r\n")[1]!)).toBe("<p>Hello <b>there</b></p>");
    expect(parts[3]!.startsWith("--")).toBe(true);
  });

  it("wraps long base64 bodies at 76 characters", () => {
    const mime = buildMimeMessage({ to: ["a@x.com"], cc: [], bcc: [], subject: "s", body: "x".repeat(500), isHtml: false });
    const body = mime.split("\r\n\r\n")[1]!;
    for (const line of body.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
  });

  it("rejects header injection via subject", () => {
    expect(() =>
      buildMimeMessage({ to: ["a@x.com"], cc: [], bcc: [], subject: "Hi\r\nBcc: evil@x.com", body: "b", isHtml: false }),
    ).toThrow(InvalidInputError);
  });
});

describe("encodeRaw", () => {
  it("produces unpadded base64url", () => {
    const raw = encodeRaw("To: a@x.com\r\n\r\n???>>>");
    expect(raw).not.toMatch(/[+/=]/);
    expect(Buffer.from(raw, "base64url").toString()).toBe("To: a@x.com\r\n\r\n???>>>");
  });
});

describe("htmlToText", () => {
  it("strips tags, scripts and decodes entities", () => {
    expect(htmlToText("<style>x{}</style><p>A &amp; B</p><br><ul><li>one</li></ul>")).toBe("A & B\n\n- one");
  });
});

describe("sendEmail", () => {
  const gmailWith = (send: ReturnType<typeof vi.fn>) =>
    ({ users: { messages: { send } } }) as unknown as gmail_v1.Gmail;

  it("normalizes recipients, sends raw message, and returns IDs", async () => {
    const send = vi.fn().mockResolvedValue({ data: { id: "m1", threadId: "t1" } });
    const result = await sendEmail(
      gmailWith(send),
      { to: ["a@x.com", "A@x.com"], cc: "c@x.com", subject: "S", body: "B" },
      policy,
    );
    expect(result).toEqual({
      status: "sent",
      messageId: "m1",
      threadId: "t1",
      recipients: { to: 1, cc: 1, bcc: 0 },
      message: "Email sent successfully to 2 recipients.",
    });
    const call = send.mock.calls[0]![0];
    expect(call.userId).toBe("me");
    const mime = Buffer.from(call.requestBody.raw, "base64url").toString();
    expect(mime).toContain("To: a@x.com\r\n");
  });

  it("enforces the recipient domain allowlist", async () => {
    const send = vi.fn();
    await expect(
      sendEmail(gmailWith(send), { to: "a@evil.com", subject: "S", body: "B" }, { allowedDomains: ["x.com"], maxRecipients: 10 }),
    ).rejects.toThrow(/outside the allowed domains/);
    expect(send).not.toHaveBeenCalled();
  });

  it("enforces the max recipient count", async () => {
    await expect(
      sendEmail(gmailWith(vi.fn()), { to: ["a@x.com", "b@x.com"], subject: "S", body: "B" }, { allowedDomains: [], maxRecipients: 1 }),
    ).rejects.toThrow(/Too many recipients/);
  });

  it("maps a disabled-API 403 and does not retry", async () => {
    const send = vi.fn().mockRejectedValue(googleError(403, { reason: "accessNotConfigured" }));
    await expect(sendEmail(gmailWith(send), { to: "a@x.com", subject: "S", body: "B" }, policy)).rejects.toBeInstanceOf(
      PermissionError,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not retry on 503 (sending is not idempotent)", async () => {
    const send = vi.fn().mockRejectedValue(googleError(503));
    await expect(sendEmail(gmailWith(send), { to: "a@x.com", subject: "S", body: "B" }, policy)).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("createDraft", () => {
  const gmailWith = (create: ReturnType<typeof vi.fn>, send = vi.fn()) =>
    ({ users: { drafts: { create }, messages: { send } } }) as unknown as gmail_v1.Gmail;

  it("saves a draft without sending and returns IDs", async () => {
    const create = vi.fn().mockResolvedValue({ data: { id: "d1", message: { id: "m1", threadId: "t1" } } });
    const send = vi.fn();
    const result = await createDraft(
      gmailWith(create, send),
      { to: "a@x.com", subject: "Weekly — pulse", body: "Body ✓" },
      policy,
    );
    expect(result).toEqual({
      status: "drafted",
      draftId: "d1",
      messageId: "m1",
      threadId: "t1",
      recipients: { to: 1, cc: 0, bcc: 0 },
      message: "Draft created for 1 recipient. It has not been sent.",
    });
    expect(send).not.toHaveBeenCalled();
    const call = create.mock.calls[0]![0];
    expect(call.userId).toBe("me");
    const mime = Buffer.from(call.requestBody.message.raw, "base64url").toString();
    expect(mime).toContain("To: a@x.com\r\n");
    expect(mime).toContain("Subject: =?UTF-8?B?");
  });

  it("applies the same recipient policy as sending", async () => {
    const create = vi.fn();
    await expect(
      createDraft(gmailWith(create), { to: "a@evil.com", subject: "S", body: "B" }, { allowedDomains: ["x.com"], maxRecipients: 10 }),
    ).rejects.toThrow(/outside the allowed domains/);
    expect(create).not.toHaveBeenCalled();
  });

  it("does not retry on 503 (creating a draft is not idempotent)", async () => {
    const create = vi.fn().mockRejectedValue(googleError(503));
    await expect(createDraft(gmailWith(create), { to: "a@x.com", subject: "S", body: "B" }, policy)).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
