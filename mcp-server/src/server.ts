import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpToolHost } from './host';
import { registerPrompts } from './prompts';
import { registerAnalyticsTools } from './tools/analytics';
import { registerFocusTools } from './tools/focus';
import { registerPlanTools } from './tools/plan';
import { registerWriteAnalyticsTools } from './tools/write-analytics';
import { registerWritePlanTools } from './tools/write-plan';

export const MCP_SERVER_VERSION = '0.1.0';

export function createMyOkrMcpServer(host: McpToolHost): McpServer {
  const server = new McpServer({
    name: 'myokr',
    version: MCP_SERVER_VERSION,
  });

  registerFocusTools(server, host);
  registerPlanTools(server, host);
  registerAnalyticsTools(server, host);
  registerWritePlanTools(server, host);
  registerWriteAnalyticsTools(server, host);
  registerPrompts(server);

  return server;
}
