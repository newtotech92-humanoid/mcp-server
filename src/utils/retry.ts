import { httpStatusOf, isNetworkError } from "../errors.js";

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry?: (err: unknown) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export function isTransientError(err: unknown): boolean {
  const status = httpStatusOf(err);
  return status === 429 || (status !== undefined && status >= 500) || isNetworkError(err);
}

/** Exponential backoff with full jitter. Only use for idempotent operations. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseDelayMs ?? 300;
  const max = opts.maxDelayMs ?? 4000;
  const shouldRetry = opts.shouldRetry ?? isTransientError;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === attempts || !shouldRetry(err)) throw err;
      await sleep(Math.random() * Math.min(max, base * 2 ** (attempt - 1)));
    }
  }
  throw lastErr;
}
