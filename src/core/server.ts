/** Builds one McpServer for one request (stateless, R1). */
import { McpServer } from "@modelcontextprotocol/server";
import { ANNOTATIONS, TOOLS, runTool, type ToolContext } from "./tools.js";
import { SERVER_INSTRUCTIONS } from "./texts.js";
import { VERSION } from "./version.js";

export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: "schooldigger", title: "SchoolDigger", version: VERSION, websiteUrl: "https://www.schooldigger.com" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  for (const def of TOOLS) {
    server.registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: def.inputSchema, annotations: { title: def.title, ...ANNOTATIONS } },
      (args: unknown) => runTool(def, args, ctx),
    );
  }
  return server;
}
