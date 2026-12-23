import type { drive_v3 } from "googleapis";
import { mapGoogleError } from "../errors.js";
import { withRetry } from "../utils/retry.js";
import { documentUrl } from "./docsService.js";

export interface SearchDocsResultItem {
  document_id: string;
  title: string;
  modified_time: string;
  url: string;
  owner: string;
}

export interface SearchDocsResult {
  results: SearchDocsResultItem[];
  count: number;
  message: string;
}

/** Escapes a value for use inside a single-quoted Drive query string literal. */
export function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function buildDocsQuery(query: string): string {
  return [
    `name contains '${escapeDriveQueryValue(query.trim())}'`,
    "mimeType = 'application/vnd.google-apps.document'",
    "trashed = false",
  ].join(" and ");
}

export async function searchDocs(
  drive: drive_v3.Drive,
  query: string,
  maxResults: number,
): Promise<SearchDocsResult> {
  let files: drive_v3.Schema$File[];
  try {
    const { data } = await withRetry(() =>
      drive.files.list({
        q: buildDocsQuery(query),
        pageSize: maxResults,
        orderBy: "modifiedTime desc",
        fields: "files(id,name,modifiedTime,webViewLink,owners(displayName))",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        spaces: "drive",
      }),
    );
    files = data.files ?? [];
  } catch (err) {
    throw mapGoogleError(err, { api: "Google Drive" });
  }

  const results = files
    .filter((f): f is drive_v3.Schema$File & { id: string } => Boolean(f.id))
    .map((f) => ({
      document_id: f.id,
      title: f.name ?? "",
      modified_time: f.modifiedTime ?? "",
      url: f.webViewLink ?? documentUrl(f.id),
      owner: f.owners?.[0]?.displayName ?? "",
    }));

  return {
    results,
    count: results.length,
    message:
      results.length === 0
        ? `No Google Docs found with a title containing "${query}". Try a shorter or different query.`
        : `Found ${results.length} Google Doc${results.length === 1 ? "" : "s"} matching "${query}".`,
  };
}
