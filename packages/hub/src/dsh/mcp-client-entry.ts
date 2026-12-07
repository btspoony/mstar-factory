/**
 * The one resolution of the MCP client the factory carrier plugin imports. Production and the
 * real-runtime suites both call it, so a copy the Hub cannot resolve refuses here instead of
 * staying green in a suite that decoded the install by hand.
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";

/** The package the managed runtime hands the factory child; the pin's installation provides it. */
export const MCP_CLIENT_PACKAGE = "@deepseek-ai/dsh-mcp-client";

/**
 * The absolute entry `executable`'s own installation resolves for {@link MCP_CLIENT_PACKAGE}.
 * Throws Node's resolution error when that installation does not ship the package.
 */
export function resolveMcpClientEntry(executable: string): string {
  return createRequire(resolve(executable)).resolve(MCP_CLIENT_PACKAGE);
}
