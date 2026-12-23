import type { docs_v1 } from "googleapis";
import { ConflictError, InvalidInputError, httpStatusOf, mapGoogleError } from "../errors.js";
import { withRetry } from "../utils/retry.js";

export interface AppendInput {
  documentId: string;
  content: string;
  addNewline: boolean;
}

export interface AppendResult {
  status: "appended";
  document_id: string;
  title: string;
  inserted_at_index: number;
  characters_added: number;
  document_url: string;
}

const DOC_URL_RE = /\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{20,})/;
const OTHER_GOOGLE_FILE_RE = /\/(spreadsheets|presentation|forms|drawings|file)\/(?:u\/\d+\/)?d\//;
const ID_RE = /^[a-zA-Z0-9_-]{20,}$/;

/** Accepts a raw Doc ID or any docs.google.com/document URL shape (/edit, /view, /u/0/, ?tab=, #heading=). */
export function parseDocumentId(input: string): string {
  const value = input.trim();
  const fromUrl = DOC_URL_RE.exec(value);
  if (fromUrl?.[1]) return fromUrl[1];
  const other = OTHER_GOOGLE_FILE_RE.exec(value);
  if (other) {
    throw new InvalidInputError(
      `\`document_id\` points to a Google ${other[1]} file, not a Google Doc. Provide a Google Docs URL (https://docs.google.com/document/d/<ID>/edit).`,
    );
  }
  if (ID_RE.test(value)) return value;
  throw new InvalidInputError(
    "`document_id` is not a valid Google Doc ID or URL. Expected an ID like `1AbC...` or a URL like `https://docs.google.com/document/d/<ID>/edit`.",
  );
}

export function documentUrl(id: string): string {
  return `https://docs.google.com/document/d/${id}/edit`;
}

/**
 * Every Doc body ends with a mandatory trailing newline, so text is inserted at `endIndex - 1`.
 * An empty doc is a section break (0-1) plus one empty paragraph (1-2), i.e. endIndex <= 2.
 */
export function computeInsertion(endIndex: number | undefined): { index: number; isEmpty: boolean } {
  if (endIndex === undefined || !Number.isFinite(endIndex)) return { index: 1, isEmpty: true };
  return { index: Math.max(1, endIndex - 1), isEmpty: endIndex <= 2 };
}

export function bodyEndIndex(doc: docs_v1.Schema$Document): number | undefined {
  const content = doc.body?.content;
  if (!content?.length) return undefined;
  return content[content.length - 1]?.endIndex ?? undefined;
}

function isRevisionConflict(err: unknown): boolean {
  const status = httpStatusOf(err);
  if (status === 409 || status === 412) return true;
  const msg = String((err as { message?: unknown })?.message ?? "");
  return status === 400 && /revision/i.test(msg);
}

export async function appendText(docs: docs_v1.Docs, input: AppendInput): Promise<AppendResult> {
  const documentId = parseDocumentId(input.documentId);
  const ctx = { api: "Google Docs" as const, resource: `Document "${documentId}"` };
  const content = input.content.replace(/\r\n?/g, "\n");

  for (let attempt = 1; attempt <= 2; attempt++) {
    let doc: docs_v1.Schema$Document;
    try {
      ({ data: doc } = await withRetry(() =>
        docs.documents.get({ documentId, fields: "documentId,title,revisionId,body.content(endIndex)" }),
      ));
    } catch (err) {
      throw mapGoogleError(err, ctx);
    }

    const { index, isEmpty } = computeInsertion(bodyEndIndex(doc));
    const text = (input.addNewline && !isEmpty ? "\n" : "") + content;

    try {
      await docs.documents.batchUpdate({
        documentId,
        requestBody: {
          requests: [{ insertText: { location: { index }, text } }],
          ...(doc.revisionId ? { writeControl: { requiredRevisionId: doc.revisionId } } : {}),
        },
      });
    } catch (err) {
      if (isRevisionConflict(err)) {
        if (attempt === 1) continue;
        throw new ConflictError(
          `Document "${documentId}" changed while appending (concurrent edit). Retry the request.`,
          { cause: err },
        );
      }
      throw mapGoogleError(err, ctx);
    }

    return {
      status: "appended",
      document_id: documentId,
      title: doc.title ?? "",
      inserted_at_index: index,
      characters_added: text.length,
      document_url: documentUrl(documentId),
    };
  }
  throw new ConflictError(`Document "${documentId}" changed while appending. Retry the request.`);
}
