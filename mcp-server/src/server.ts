import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import pkg from '../package.json' with { type: 'json' };
import { registerPrompts } from './prompts';
import { registerAnalyticsTools } from './tools/analytics';
import { registerFocusTools } from './tools/focus';
import { registerPlanTools } from './tools/plan';

export function createMyOkrMcpServer(): McpServer {
  const server = new McpServer({
    name: 'myokr',
    version: pkg.version,
  });

  registerFocusTools(server);
  registerPlanTools(server);
  registerAnalyticsTools(server);
  registerPrompts(server);

  return server;
}
