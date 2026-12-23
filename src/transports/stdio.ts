import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, type ServerDeps } from "../server.js";

/** Safety net: route any third-party console output to stderr so it can't corrupt JSON-RPC on stdout. */
export function redirectConsoleToStderr(): void {
  const toStderr = (...args: unknown[]) => console.error(...args);
  /* eslint-disable no-console */
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  /* eslint-enable no-console */
}

export async function startStdio(deps: ServerDeps): Promise<() => Promise<void>> {
  redirectConsoleToStderr();
  const server = createServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  deps.logger.info("stdio transport ready");
  return () => server.close();
}
