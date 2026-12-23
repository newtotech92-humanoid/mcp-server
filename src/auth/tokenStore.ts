import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AuthRequiredError } from "../errors.js";

export interface StoredToken {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  scope?: string;
  token_type?: string | null;
  id_token?: string | null;
}

export class TokenStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly filePath: string) {}

  async read(): Promise<StoredToken> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AuthRequiredError(
          `Not authorized with Google: no token found at ${this.filePath}. Ask the user to run \`npm run auth\` in the MCP server directory, then retry.`,
        );
      }
      throw new AuthRequiredError(`Could not read Google token file ${this.filePath}: ${(err as Error).message}`, {
        cause: err,
      });
    }
    let token: StoredToken;
    try {
      token = JSON.parse(raw) as StoredToken;
    } catch (err) {
      throw new AuthRequiredError(
        `Google token file ${this.filePath} is corrupted. Re-run \`npm run auth\` to recreate it.`,
        { cause: err },
      );
    }
    if (!token.refresh_token) {
      throw new AuthRequiredError(
        `Google token file ${this.filePath} has no refresh_token. Re-run \`npm run auth\` to recreate it.`,
      );
    }
    return token;
  }

  /** Atomic (temp file + rename) and serialized so concurrent refreshes never interleave. */
  write(token: StoredToken): Promise<void> {
    const next = this.writeChain.then(() => this.writeNow(token));
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async mtimeMs(): Promise<number | undefined> {
    try {
      return (await fs.promises.stat(this.filePath)).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private async writeNow(token: StoredToken): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${randomBytes(6).toString("hex")}.tmp`);
    await fs.promises.writeFile(tmp, JSON.stringify(token, null, 2), { mode: 0o600 });
    try {
      await fs.promises.rename(tmp, this.filePath);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
    if (process.platform !== "win32") await fs.promises.chmod(this.filePath, 0o600);
  }
}
