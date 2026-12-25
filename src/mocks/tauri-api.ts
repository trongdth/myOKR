import type { McpHttpWebEnvelope, McpHttpWebResponse } from '../lib/mcp-inapp-server';

export type TauriEvent = { payload?: unknown };

const MOCK_TAURI_STATE_SYMBOL = Symbol.for('myokr.mock.tauri_api_state');

interface MockPendingRequest {
  resolve: (value: {
    requestId: string;
    ok: boolean;
    status?: number;
    data?: unknown;
    error?: string;
    code?: string;
  }) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface MockBridgeState {
  channel: Channel<any> | null;
  running: boolean;
  port: number | null;
  deleteEnabled: boolean;
  lastRequestEpochMs: number;
  pending: Map<string, MockPendingRequest>;
}

interface MockHttpState {
  channel: Channel<McpHttpWebEnvelope> | null;
  pending: Map<string, (response: McpHttpWebResponse) => void>;
  running: boolean;
  port: number;
  allowRead: boolean;
  allowWrite: boolean;
  allowUrlToken: boolean;
  tokenHex: string;
  /** Rust asks the keychain only once something needs the token. */
  tokenConfigured: boolean;
  tokenPersisted: boolean;
  lastRequestEpochMs: number;
}

interface MockMcpRuntimeInfo {
  platform: string;
  available: boolean;
  unavailableReason: string | null;
  serverPath: string;
  dataPath: string;
  defaultHttpPort: number;
  launch: {
    command: string;
    args: string[];
    env: Record<string, string>;
  } | null;
}

interface MockTauriRuntimeState {
  listeners: Record<string, Array<(event: TauriEvent) => void>>;
  // Test-configured `get_timer_state` return: `[remaining_secs, is_running,
  // session_type]`. Null -> the command reports nothing (frontend treats the
  // response as absent, as before).
  mockTimerState: [number, boolean, string] | null;
  // One-shot delay for the next `get_timer_state` response (fake-clock-driven
  // setTimeout): lets a test issue a poll, change the world (complete the
  // session, start a new one), and only then deliver the now-stale response -
  // the suspended-webview race where a response resolves after the JS thread
  // was blocked (e.g. by an Automerge write) past a session transition.
  mockTimerStateDelayMs: number | null;
  mockMcpStatusDelayMs: number | null;
  mockMcpRuntimeInfo: MockMcpRuntimeInfo;
  mockCommandFailures: Record<string, string | null>;
  heldCommands: Array<() => void>;
  bridge: MockBridgeState;
  http: MockHttpState;
}

function getSharedMockState(): MockTauriRuntimeState {
  const host = globalThis as Record<PropertyKey, unknown>;
  let state = host[MOCK_TAURI_STATE_SYMBOL] as MockTauriRuntimeState | undefined;
  if (!state) {
    state = {
      listeners: {},
      mockTimerState: null,
      mockTimerStateDelayMs: null,
      mockMcpStatusDelayMs: null,
      mockMcpRuntimeInfo: {
        platform: 'macos',
        available: true,
        unavailableReason: null,
        serverPath: '/Applications/myOKR.app/Contents/MacOS/myokr-mcp-stdio',
        dataPath: '/Users/test/Library/Application Support/com.trongdth.myokr/myokr-data.automerge',
        defaultHttpPort: 47821,
        launch: {
          command: '/Applications/myOKR.app/Contents/MacOS/myokr-mcp-stdio',
          args: [],
          env: {},
        },
      },
      mockCommandFailures: {},
      heldCommands: [],
      bridge: {
        channel: null,
        running: false,
        port: null,
        deleteEnabled: false,
        lastRequestEpochMs: 0,
        pending: new Map(),
      },
      http: {
        channel: null,
        pending: new Map(),
        running: false,
        port: 47821,
        allowRead: true,
        allowWrite: false,
        allowUrlToken: false,
        tokenHex: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        tokenConfigured: false,
        tokenPersisted: true,
        lastRequestEpochMs: 0,
      },
    };
    host[MOCK_TAURI_STATE_SYMBOL] = state;
  }
  return state;
}

const sharedState = getSharedMockState();
const listeners = sharedState.listeners;
const mockBridgeState = sharedState.bridge;
const mockHttpState = sharedState.http;

function currentBridgeStatus() {
  return {
    running: mockBridgeState.running,
    port: mockBridgeState.port,
    deleteEnabled: mockBridgeState.deleteEnabled,
    lastRequestEpochMs: mockBridgeState.lastRequestEpochMs,
    bridgePath: mockBridgeState.running ? '/mock/com.trongdth.myokr.bridge/mcp-bridge.json' : null,
  };
}

// Same as Rust: a bridge that already runs keeps its port and its delete choice.
function startMockBridge(): void {
  if (mockBridgeState.running) return;
  mockBridgeState.running = true;
  mockBridgeState.port = mockBridgeState.port ?? 45900;
  mockBridgeState.deleteEnabled = false;
  mockBridgeState.lastRequestEpochMs = 0;
}

function stopMockBridge(): void {
  mockBridgeState.running = false;
  mockBridgeState.port = null;
  mockBridgeState.deleteEnabled = false;
}

/** Tauri refuses a command that is missing one of its arguments. */
function requireArgs(cmd: string, args: Record<string, unknown> | undefined, ...keys: string[]): void {
  const missing = keys.find((key) => args?.[key] === undefined);
  if (missing) throw new Error(`command ${cmd} missing required key ${missing}`);
}

function currentHttpStatus() {
  return {
    running: mockHttpState.running,
    port: mockHttpState.port,
    allowRead: mockHttpState.allowRead,
    allowWrite: mockHttpState.allowWrite,
    allowUrlToken: mockHttpState.allowUrlToken,
    tokenConfigured: mockHttpState.tokenConfigured,
    tokenPersisted: mockHttpState.tokenConfigured && mockHttpState.tokenPersisted,
    lastRequestEpochMs: mockHttpState.lastRequestEpochMs,
    sidecarAvailable: sharedState.mockMcpRuntimeInfo.available,
    serverError: null,
  };
}

export class Channel<T = unknown> {
  onmessage?: (response: T) => void;

  constructor(onmessage?: (response: T) => void) {
    this.onmessage = onmessage;
  }
}

function installMockMcpHelpers(): void {
  if (typeof window === 'undefined') return;
  window.__dispatchMockMcpBridgeRequest = (envelope) => {
    mockBridgeState.lastRequestEpochMs = Date.now();
    if (!mockBridgeState.channel?.onmessage) {
      return Promise.resolve({
        requestId: envelope.requestId,
        ok: false,
        status: 503,
        error: 'Mock MCP WebView channel is not registered.',
        code: 'WEBVIEW_NOT_READY',
      });
    }
    const timeoutMs = Math.max(50, envelope.deadlineEpochMs - Date.now() + 200);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        mockBridgeState.pending.delete(envelope.requestId);
        resolve({
          requestId: envelope.requestId,
          ok: false,
          status: 504,
          error: 'Mock MCP bridge request timed out.',
          code: 'TIMEOUT',
        });
      }, timeoutMs);
      mockBridgeState.pending.set(envelope.requestId, { resolve, timer });
      mockBridgeState.channel!.onmessage!({
        ...envelope,
        deleteEnabled: envelope.deleteEnabled ?? mockBridgeState.deleteEnabled,
      });
    });
  };
  window.__dispatchMockMcpHttpRequest = (request) => {
    mockHttpState.lastRequestEpochMs = Date.now();
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      if (!mockHttpState.channel?.onmessage) {
        reject(new Error('The MCP engine has not registered its channel.'));
        return;
      }
      mockHttpState.pending.set(requestId, resolve);
      mockHttpState.channel.onmessage({ deadlineEpochMs: Date.now() + 12_000, ...request, requestId });
    });
  };
  window.__resetMockMcpBridge = () => {
    for (const p of mockBridgeState.pending.values()) clearTimeout(p.timer);
    mockBridgeState.pending.clear();
    mockBridgeState.channel = null;
    mockBridgeState.running = false;
    mockBridgeState.port = null;
    mockBridgeState.deleteEnabled = false;
    mockBridgeState.lastRequestEpochMs = 0;
    mockHttpState.running = false;
    mockHttpState.port = 47821;
    mockHttpState.allowRead = true;
    mockHttpState.allowWrite = false;
    mockHttpState.allowUrlToken = false;
    mockHttpState.tokenHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    mockHttpState.tokenConfigured = false;
    mockHttpState.tokenPersisted = true;
    mockHttpState.lastRequestEpochMs = 0;
    sharedState.mockCommandFailures = {};
    sharedState.mockMcpStatusDelayMs = null;
  };
  window.__setMockMcpRuntimeInfo = (patch) => {
    Object.assign(sharedState.mockMcpRuntimeInfo, patch);
    if (patch.available === false) {
      sharedState.mockMcpRuntimeInfo.unavailableReason = patch.unavailableReason ?? 'server_missing';
      sharedState.mockMcpRuntimeInfo.launch = null;
    } else if (patch.available === true) {
      sharedState.mockMcpRuntimeInfo.unavailableReason = null;
      sharedState.mockMcpRuntimeInfo.launch = {
        command: sharedState.mockMcpRuntimeInfo.serverPath,
        args: [],
        env: {},
      };
    }
  };
  window.__setMockMcpCommandFailure = (cmd, message) => {
    sharedState.mockCommandFailures[cmd] = message;
  };
  window.__releaseMockMcpCommands = () => {
    window.__mockMcpHeldCommands = [];
    for (const release of sharedState.heldCommands.splice(0)) release();
  };
  window.__setMockMcpTokenPersisted = (persisted) => {
    mockHttpState.tokenPersisted = persisted;
  };
  window.__setMockMcpDeleteEnabled = (enabled) => {
    mockBridgeState.deleteEnabled = enabled;
  };
  window.__delayNextMcpStatusResponse = (ms) => {
    sharedState.mockMcpStatusDelayMs = ms;
  };
}

installMockMcpHelpers();

/** Tauri rejects with what the Rust command returned, which is never an `Error`. */
export async function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  try {
    return await runCommand(cmd, args);
  } catch (err) {
    throw err instanceof Error ? err.message : err;
  }
}

async function runCommand(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (typeof window !== 'undefined') {
    if (!window.__tauriInvokes) {
      window.__tauriInvokes = [];
    }
    window.__tauriInvokes.push(cmd);
    if (!window.__tauriInvokeCalls) {
      window.__tauriInvokeCalls = [];
    }
    window.__tauriInvokeCalls.push({ cmd, args });
  }

  if (typeof window !== 'undefined') {
    if (window.__mockMcpHeldCommands?.includes(cmd)) {
      await new Promise<void>((release) => sharedState.heldCommands.push(release));
    }
    const remaining = window.__mockMcpPrebootFailures?.[cmd] ?? 0;
    if (remaining > 0) {
      window.__mockMcpPrebootFailures![cmd] = remaining - 1;
      throw new Error(`Injected mock failure for ${cmd}.`);
    }
  }

  const commandFailure = sharedState.mockCommandFailures[cmd];
  if (commandFailure) throw new Error(commandFailure);

  if (cmd === 'mcp_webview_ready') {
    mockBridgeState.channel = (args?.channel as Channel<any>) ?? null;
    return undefined;
  }
  if (cmd === 'mcp_write_response' || cmd === 'mcp_read_response') {
    const resp = args?.response as
      | { requestId: string; ok: boolean; status?: number; data?: unknown; error?: string; code?: string }
      | undefined;
    if (resp && mockBridgeState.pending.has(resp.requestId)) {
      const pending = mockBridgeState.pending.get(resp.requestId)!;
      clearTimeout(pending.timer);
      mockBridgeState.pending.delete(resp.requestId);
      pending.resolve(resp);
    }
    return undefined;
  }
  if (cmd === 'mcp_bridge_start') {
    if (mockHttpState.running && !mockHttpState.allowWrite) {
      throw new Error('The local MCP server is running with Allow AI edits off.');
    }
    startMockBridge();
    return currentBridgeStatus();
  }
  if (cmd === 'mcp_bridge_stop') {
    stopMockBridge();
    return currentBridgeStatus();
  }
  if (cmd === 'mcp_bridge_status') {
    if (sharedState.mockMcpStatusDelayMs !== null) {
      const delay = sharedState.mockMcpStatusDelayMs;
      sharedState.mockMcpStatusDelayMs = null;
      return new Promise((resolve) => {
        setTimeout(() => resolve(currentBridgeStatus()), delay);
      });
    }
    return currentBridgeStatus();
  }
  if (cmd === 'mcp_rotate_token') {
    if (!mockBridgeState.running) throw new Error('Local MCP bridge is not running.');
    return currentBridgeStatus();
  }
  if (cmd === 'mcp_set_delete_enabled') {
    const enabled = args?.enabled === true;
    if (enabled && !mockBridgeState.running) {
      throw new Error('Local MCP bridge is not running.');
    }
    mockBridgeState.deleteEnabled = enabled;
    return currentBridgeStatus();
  }
  if (cmd === 'mcp_get_runtime_info') {
    return JSON.parse(JSON.stringify(sharedState.mockMcpRuntimeInfo)) as MockMcpRuntimeInfo;
  }
  if (cmd === 'mcp_http_webview_ready') {
    mockHttpState.channel = (args?.channel as Channel<McpHttpWebEnvelope>) ?? null;
    return undefined;
  }
  if (cmd === 'mcp_http_response') {
    const response = args?.response as McpHttpWebResponse;
    mockHttpState.pending.get(response.requestId)?.(response);
    mockHttpState.pending.delete(response.requestId);
    return undefined;
  }
  if (cmd === 'mcp_http_status') {
    return currentHttpStatus();
  }
  if (cmd === 'mcp_http_start') {
    requireArgs(cmd, args, 'port', 'allowRead', 'allowWrite', 'allowUrlToken');
    const port = args!.port as number;
    if (port < 1024 || port > 65535) {
      throw new Error('Port must be between 1024 and 65535.');
    }
    if (mockHttpState.running) return currentHttpStatus();
    mockHttpState.running = true;
    mockHttpState.tokenConfigured = true;
    mockHttpState.port = port;
    mockHttpState.allowRead = args?.allowRead === true;
    mockHttpState.allowWrite = args?.allowWrite === true;
    mockHttpState.allowUrlToken = args?.allowUrlToken === true;
    mockHttpState.lastRequestEpochMs = 0;
    if (mockHttpState.allowWrite) startMockBridge();
    else stopMockBridge();
    return currentHttpStatus();
  }
  if (cmd === 'mcp_http_stop') {
    if (mockHttpState.running && mockHttpState.allowWrite) stopMockBridge();
    mockHttpState.running = false;
    return currentHttpStatus();
  }
  if (cmd === 'mcp_http_set_permissions') {
    requireArgs(cmd, args, 'allowRead', 'allowWrite', 'allowUrlToken');
    mockHttpState.allowRead = args?.allowRead === true;
    mockHttpState.allowWrite = args?.allowWrite === true;
    mockHttpState.allowUrlToken = args?.allowUrlToken === true;
    if (mockHttpState.running) {
      if (mockHttpState.allowWrite) startMockBridge();
      else stopMockBridge();
    }
    return currentHttpStatus();
  }
  if (cmd === 'mcp_http_get_token') {
    mockHttpState.tokenConfigured = true;
    return mockHttpState.tokenHex;
  }
  if (cmd === 'mcp_http_rotate_token') {
    const suffix = String(Date.now()).padStart(16, '0').slice(-16);
    mockHttpState.tokenHex = `fedcba9876543210fedcba9876543210fedcba9876543210${suffix}`;
    mockHttpState.tokenConfigured = true;
    return currentHttpStatus();
  }
  if (cmd === 'mcp_http_test_connection') {
    if (!mockHttpState.running) {
      return { ok: false, toolCount: null, latencyMs: 0, error: 'Local MCP server is not running.' };
    }
    mockHttpState.lastRequestEpochMs = Date.now();
    return { ok: true, toolCount: 30, latencyMs: 12, error: null };
  }
  if (cmd === 'get_timer_state') {
    if (sharedState.mockTimerStateDelayMs === null) return sharedState.mockTimerState ?? undefined;
    const state = sharedState.mockTimerState;
    const delay = sharedState.mockTimerStateDelayMs;
    sharedState.mockTimerStateDelayMs = null;
    return new Promise(resolve => { setTimeout(() => resolve(state ?? undefined), delay); });
  }
  return undefined;
}

export async function listen(event: string, handler: (event: TauriEvent) => void): Promise<() => void> {
  if (!listeners[event]) {
    listeners[event] = [];
  }
  if (!listeners[event].includes(handler)) {
    listeners[event].push(handler);
  }
  return () => {
    if (typeof window !== 'undefined') {
      if (!window.__mockUnlistenCalls) {
        window.__mockUnlistenCalls = [];
      }
      window.__mockUnlistenCalls.push(event);
    }
    listeners[event] = listeners[event].filter(h => h !== handler);
  };
}

if (typeof window !== 'undefined') {
  window.__triggerTauriEvent = (event: string, payload?: unknown) => {
    const list = listeners[event];
    if (list) {
      for (const handler of list) {
        handler({ payload });
      }
    }
  };
  window.__getActiveListenerCount = (event: string) => {
    return listeners[event] ? listeners[event].length : 0;
  };
  window.__mockListen = listen;
  window.__setMockTimerState = (state: [number, boolean, string] | null) => {
    sharedState.mockTimerState = state;
  };
  window.__delayNextTimerState = (ms: number) => {
    sharedState.mockTimerStateDelayMs = ms;
  };
}
