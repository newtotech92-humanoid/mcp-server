export const SCOPES = {
  gmailSend: "https://www.googleapis.com/auth/gmail.send",
  gmailCompose: "https://www.googleapis.com/auth/gmail.compose",
  documents: "https://www.googleapis.com/auth/documents",
  driveReadonly: "https://www.googleapis.com/auth/drive.readonly",
} as const;

/** Scopes requested by `npm run auth`; Drive is only requested when search is enabled. */
export function requiredScopes(enableDriveSearch: boolean): string[] {
  const scopes: string[] = [SCOPES.gmailSend, SCOPES.gmailCompose, SCOPES.documents];
  if (enableDriveSearch) scopes.push(SCOPES.driveReadonly);
  return scopes;
}

export function missingScopes(granted: string | undefined, required: string[]): string[] {
  if (!granted) return [];
  const have = new Set(granted.split(/\s+/).filter(Boolean));
  return required.filter((s) => !have.has(s));
}
