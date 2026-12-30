
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { SERVER_NAME, SERVER_VERSION } from "./constants.js";
import { LibreTranslateClient } from "./services/libretranslate.js";
import { registerDetectTools } from "./tools/detect.js";
import { registerLanguagesTools } from "./tools/languages.js";
import { registerTranslateTools } from "./tools/translate.js";

/** Build a fresh MCP server with all three tools registered. */
export function createServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  const client = new LibreTranslateClient();

  registerTranslateTools(server, client);
  registerDetectTools(server, client);
  registerLanguagesTools(server, client);

  return server;
}
