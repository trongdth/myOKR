// Lazy-loaded in-app Streamable HTTP MCP engine (zero-sidecar architecture).
// Receives pre-authenticated HTTP POST /mcp payloads from Rust `mcp_http.rs`
// over a Tauri IPC Channel (`mcp_http_webview_ready`), runs the shared 30-tool
// MCP server against live Automerge state in memory, and replies via
// `mcp_http_response`. Zero MCP SDK bytes are loaded until the first request.

import { Channel, invoke } from '@tauri-apps/api/core';
import type { McpToolHost } from '../../mcp-server/src/host';
import { getAutomergeDoc } from './automerge-storage';
import { executeBridgeEnvelopeInMemory } from './mcp-write-handler';
import { normalizeAppState } from './normalizers';

export interface McpHttpWebEnvelope {
  requestId: string;
  deadlineEpochMs: number;
  body: string;
  accept?: string;
  protocolVersion?: string | null;
  readEnabled: boolean;
  deleteEnabled: boolean;
}

export interface McpHttpWebResponse {
  requestId: string;
  status: number;
  contentType: string;
  body: string;
}

interface LoadedMcpEngine {
  createMyOkrMcpServer: typeof import('../../mcp-server/src/server').createMyOkrMcpServer;
  McpHostError: typeof import('../../mcp-server/src/host').McpHostError;
  WebStandardStreamableHTTPServerTransport: typeof import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js').WebStandardStreamableHTTPServerTransport;
}

let enginePromise: Promise<LoadedMcpEngine> | null = null;
let registerPromise: Promise<void> | null = null;
let activeChannel: Channel<McpHttpWebEnvelope> | null = null;

function loadMcpEngine(): Promise<LoadedMcpEngine> {
  if (!enginePromise) {
    enginePromise = Promise.all([
      import('../../mcp-server/src/server'),
      import('../../mcp-server/src/host'),
      import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'),
    ]).then(([serverMod, hostMod, transportMod]) => ({
      createMyOkrMcpServer: serverMod.createMyOkrMcpServer,
      McpHostError: hostMod.McpHostError,
      WebStandardStreamableHTTPServerTransport: transportMod.WebStandardStreamableHTTPServerTransport,
    })).catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

function jsonRpcErrorResponse(
  requestId: string,
  status: number,
  code: number,
  message: string,
): McpHttpWebResponse {
  return {
    requestId,
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    }),
  };
}

/** The keys a write returns its one created or changed item under. */
const WRITTEN_ITEM_KEYS = ['task', 'habit', 'cycle', 'objective', 'keyResult', 'review'] as const;

/**
 * What a write answers while "Allow AI reads" is off: that it happened, and to
 * which item. The full result holds whole items, or the whole Day plan.
 */
function writeReceipt(data: unknown): { ok: true; id?: string } {
  const result = data as Partial<Record<(typeof WRITTEN_ITEM_KEYS)[number], { id: string }>>;
  const key = WRITTEN_ITEM_KEYS.find((k) => result[k]);
  return key ? { ok: true, id: result[key]!.id } : { ok: true };
}

/**
 * Handles a single Streamable HTTP POST /mcp payload inside the WebView.
 * Exported for Playwright/unit integration tests as well as the Rust Channel.
 */
export async function handleInAppMcpRequest(
  envelope: McpHttpWebEnvelope,
): Promise<McpHttpWebResponse> {
  if (Date.now() > envelope.deadlineEpochMs) {
    return jsonRpcErrorResponse(envelope.requestId, 504, -32000, 'Request deadline expired before execution.');
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(envelope.body);
  } catch {
    return jsonRpcErrorResponse(envelope.requestId, 400, -32700, 'Invalid JSON body.');
  }

  const engine = await loadMcpEngine();
  // Rust refuses reads as well, but by its own reading of the request. This goes by
  // what a tool really asks for.
  const assertReadsAllowed = () => {
    if (envelope.readEnabled !== true) {
      throw new engine.McpHostError(
        'Read access is disabled in myOKR Settings. Turn on Allow AI reads to view data.',
        { status: 403, code: 'READ_DISABLED' },
      );
    }
  };
  const host: McpToolHost = {
    async loadState() {
      assertReadsAllowed();
      const doc = await getAutomergeDoc();
      return {
        exists: true,
        dataPath: 'in-memory',
        state: normalizeAppState(doc),
        fromCache: false,
      };
    },

    async readLiveFocus() {
      assertReadsAllowed();
      const res = await executeBridgeEnvelopeInMemory({
        requestId: `${envelope.requestId}:focus`,
        deadlineEpochMs: envelope.deadlineEpochMs,
        kind: 'read',
        op: 'focus_get_day_plan',
        params: {},
        deleteEnabled: envelope.deleteEnabled,
      });
      if (!res.ok) {
        throw new engine.McpHostError(res.error ?? 'Failed to read live focus state.', {
          status: res.status,
          code: res.code,
        });
      }
      return res.data;
    },

    async executeWrite(op, params, idempotencyKey) {
      const res = await executeBridgeEnvelopeInMemory({
        requestId: `${envelope.requestId}:${idempotencyKey}`,
        deadlineEpochMs: envelope.deadlineEpochMs,
        kind: 'write',
        op,
        params,
        idempotencyKey,
        deleteEnabled: envelope.deleteEnabled,
      });
      if (!res.ok) {
        throw new engine.McpHostError(res.error ?? `Write operation "${op}" failed.`, {
          status: res.status,
          code: res.code,
        });
      }
      return envelope.readEnabled === true ? res.data : writeReceipt(res.data);
    },
  };

  const server = engine.createMyOkrMcpServer(host);
  const transport = new engine.WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: envelope.accept || 'application/json, text/event-stream',
    };
    if (envelope.protocolVersion) {
      headers['mcp-protocol-version'] = envelope.protocolVersion;
    }
    const req = new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers,
      body: envelope.body,
    });
    const res = await transport.handleRequest(req, { parsedBody });
    const bodyText = res.status === 202 ? '' : await res.text();
    return {
      requestId: envelope.requestId,
      status: res.status,
      contentType: res.headers.get('content-type') || 'application/json; charset=utf-8',
      body: bodyText,
    };
  } catch (err) {
    console.error('[mcp-http] in-app request failed:', err);
    return jsonRpcErrorResponse(envelope.requestId, 500, -32603, 'Internal MCP server error.');
  } finally {
    await Promise.allSettled([transport.close(), server.close()]);
  }
}

async function sendHttpResponse(response: McpHttpWebResponse): Promise<void> {
  try {
    await invoke('mcp_http_response', { response });
  } catch (err) {
    console.warn('[mcp-http] failed to send mcp_http_response:', err);
  }
}

export async function dispatchMcpHttpEnvelope(
  envelope: McpHttpWebEnvelope,
): Promise<McpHttpWebResponse> {
  const response = await handleInAppMcpRequest(envelope);
  await sendHttpResponse(response);
  return response;
}

/**
 * Registers the singleton IPC Channel with Rust (`mcp_http_webview_ready`).
 * Safe across React StrictMode double-mounts; re-registers cleanly when reset in tests.
 */
export async function ensureMcpHttpHandler(): Promise<void> {
  if (registerPromise) return registerPromise;
  registerPromise = (async () => {
    const channel = new Channel<McpHttpWebEnvelope>();
    channel.onmessage = (envelope) => {
      void dispatchMcpHttpEnvelope(envelope);
    };
    activeChannel = channel;
    try {
      await invoke('mcp_http_webview_ready', { channel });
    } catch (err) {
      registerPromise = null;
      activeChannel = null;
      console.warn('[mcp-http] mcp_http_webview_ready failed:', err);
    }
  })();
  return registerPromise;
}

export function resetMcpHttpHandlerForTesting(): void {
  activeChannel = null;
  registerPromise = null;
}

export function getActiveMcpHttpChannelForTesting(): Channel<McpHttpWebEnvelope> | null {
  return activeChannel;
}
