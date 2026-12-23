import { InvalidInputError } from "../errors.js";

/** Normalizes `string | string[] | undefined` into a trimmed, case-insensitively de-duplicated list. */
export function normalizeRecipients(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const addr = raw.trim();
    if (!addr) continue;
    const key = addr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(addr);
  }
  return out;
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

export interface RecipientPolicy {
  allowedDomains: string[];
  maxRecipients: number;
}

export function enforceRecipientPolicy(all: string[], policy: RecipientPolicy): void {
  if (all.length > policy.maxRecipients) {
    throw new InvalidInputError(
      `Too many recipients (${all.length}). This server allows at most ${policy.maxRecipients} across to/cc/bcc.`,
    );
  }
  if (policy.allowedDomains.length > 0) {
    const blocked = all.filter((a) => !policy.allowedDomains.includes(domainOf(a)));
    if (blocked.length > 0) {
      throw new InvalidInputError(
        `Recipients outside the allowed domains (${policy.allowedDomains.join(", ")}): ${blocked.join(", ")}.`,
      );
    }
  }
}
