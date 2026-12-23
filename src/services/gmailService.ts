import { randomBytes } from "node:crypto";
import type { gmail_v1 } from "googleapis";
import { InvalidInputError, mapGoogleError } from "../errors.js";
import { enforceRecipientPolicy, normalizeRecipients, type RecipientPolicy } from "../utils/recipients.js";

export interface SendEmailInput {
  to: string | string[];
  subject: string;
  body: string;
  cc?: string | string[];
  bcc?: string | string[];
  is_html?: boolean;
}

export interface SendEmailResult {
  status: "sent";
  messageId: string;
  threadId: string;
  recipients: { to: number; cc: number; bcc: number };
  message: string;
}

export interface CreateDraftResult {
  status: "drafted";
  draftId: string;
  messageId: string;
  threadId: string;
  recipients: { to: number; cc: number; bcc: number };
  message: string;
}

export interface MimeInput {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  isHtml: boolean;
  boundary?: string;
}

const CRLF = "\r\n";
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

export function assertNoLineBreaks(field: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new InvalidInputError(`\`${field}\` must not contain line breaks.`);
  }
}

/** RFC 2047 encoded-words, split so each stays under the 75-char limit without breaking characters. */
export function encodeHeaderValue(value: string): string {
  if (PRINTABLE_ASCII.test(value)) return value;
  const words: string[] = [];
  let chunk = "";
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join(`${CRLF} `);
}

export function base64Wrapped(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return b64.match(/.{1,76}/g)?.join(CRLF) ?? "";
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function textPart(contentType: string, content: string): string {
  return [
    `Content-Type: ${contentType}; charset="UTF-8"`,
    "Content-Transfer-Encoding: base64",
    "",
    base64Wrapped(content),
  ].join(CRLF);
}

/** Builds an RFC 2822 / MIME message. Bcc is included; Gmail strips it before delivery. */
export function buildMimeMessage(input: MimeInput): string {
  assertNoLineBreaks("subject", input.subject);
  for (const addr of [...input.to, ...input.cc, ...input.bcc]) assertNoLineBreaks("recipient", addr);

  const headers = [`To: ${input.to.join(", ")}`];
  if (input.cc.length) headers.push(`Cc: ${input.cc.join(", ")}`);
  if (input.bcc.length) headers.push(`Bcc: ${input.bcc.join(", ")}`);
  headers.push(`Subject: ${encodeHeaderValue(input.subject)}`, "MIME-Version: 1.0");

  const body = input.body.replace(/\r?\n/g, "\n");
  if (!input.isHtml) {
    return [...headers, textPart("text/plain", body)].join(CRLF);
  }

  const boundary = input.boundary ?? `=_gwmcp_${randomBytes(12).toString("hex")}`;
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    textPart("text/plain", htmlToText(body)),
    `--${boundary}`,
    textPart("text/html", body),
    `--${boundary}--`,
    "",
  ].join(CRLF);
}

export function encodeRaw(mime: string): string {
  return Buffer.from(mime, "utf8").toString("base64url");
}

function prepareMessage(input: SendEmailInput, policy: RecipientPolicy) {
  const to = normalizeRecipients(input.to);
  const cc = normalizeRecipients(input.cc);
  const bcc = normalizeRecipients(input.bcc);
  if (to.length === 0) throw new InvalidInputError("`to` must contain at least one recipient.");
  enforceRecipientPolicy([...to, ...cc, ...bcc], policy);

  const mime = buildMimeMessage({
    to,
    cc,
    bcc,
    subject: input.subject,
    body: input.body,
    isHtml: input.is_html ?? false,
  });
  const counts = { to: to.length, cc: cc.length, bcc: bcc.length };
  return { raw: encodeRaw(mime), counts, total: to.length + cc.length + bcc.length };
}

const plural = (n: number) => `${n} recipient${n === 1 ? "" : "s"}`;

/** Not idempotent: never retried automatically. */
export async function sendEmail(
  gmail: gmail_v1.Gmail,
  input: SendEmailInput,
  policy: RecipientPolicy,
): Promise<SendEmailResult> {
  const { raw, counts, total } = prepareMessage(input, policy);

  let data: gmail_v1.Schema$Message;
  try {
    ({ data } = await gmail.users.messages.send({ userId: "me", requestBody: { raw } }));
  } catch (err) {
    throw mapGoogleError(err, { api: "Gmail" });
  }

  return {
    status: "sent",
    messageId: data.id ?? "",
    threadId: data.threadId ?? "",
    recipients: counts,
    message: `Email sent successfully to ${plural(total)}.`,
  };
}

/** Saves the message in Drafts without sending it. Not idempotent: never retried automatically. */
export async function createDraft(
  gmail: gmail_v1.Gmail,
  input: SendEmailInput,
  policy: RecipientPolicy,
): Promise<CreateDraftResult> {
  const { raw, counts, total } = prepareMessage(input, policy);

  let data: gmail_v1.Schema$Draft;
  try {
    ({ data } = await gmail.users.drafts.create({ userId: "me", requestBody: { message: { raw } } }));
  } catch (err) {
    throw mapGoogleError(err, { api: "Gmail" });
  }

  return {
    status: "drafted",
    draftId: data.id ?? "",
    messageId: data.message?.id ?? "",
    threadId: data.message?.threadId ?? "",
    recipients: counts,
    message: `Draft created for ${plural(total)}. It has not been sent.`,
  };
}
