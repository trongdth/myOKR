export type TauriEvent = { payload?: unknown };

const listeners: Record<string, Array<(event: TauriEvent) => void>> = {};

// Test-configured `get_timer_state` return: `[remaining_secs, is_running,
// session_type]`. Null → the command reports nothing (frontend treats the
// response as absent, as before).
let mockTimerState: [number, boolean, string] | null = null;

// One-shot delay for the next `get_timer_state` response (fake-clock-driven
// setTimeout): lets a test issue a poll, change the world (complete the
// session, start a new one), and only then deliver the now-stale response —
// the suspended-webview race where a response resolves after the JS thread
// was blocked (e.g. by an Automerge write) past a session transition.
let mockTimerStateDelayMs: number | null = null;

export class Channel<T = unknown> {
  onmessage?: (response: T) => void;

  constructor(onmessage?: (response: T) => void) {
    this.onmessage = onmessage;
  }
}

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

const mockBridgeState: {
  channel: Channel<any> | null;
  running: boolean;
  port: number | null;
  deleteEnabled: boolean;
  lastRequestEpochMs: number;
  pending: Map<string, MockPendingRequest>;
} = {
  channel: null,
  running: false,
  port: null,
  deleteEnabled: false,
  lastRequestEpochMs: 0,
  pending: new Map(),
};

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
      mockBridgeState.channel!.onmessage!(envelope);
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
  };
}

installMockMcpHelpers();

export async function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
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
    mockBridgeState.running = true;
    mockBridgeState.port = mockBridgeState.port ?? 45900;
    if (typeof args?.deleteEnabled === 'boolean') {
      mockBridgeState.deleteEnabled = args.deleteEnabled;
    }
    return {
      running: true,
      port: mockBridgeState.port,
      deleteEnabled: mockBridgeState.deleteEnabled,
      lastRequestEpochMs: mockBridgeState.lastRequestEpochMs,
      bridgePath: '/mock/com.trongdth.myokr.bridge/mcp-bridge.json',
    };
  }
  if (cmd === 'mcp_bridge_stop') {
    mockBridgeState.running = false;
    mockBridgeState.port = null;
    return {
      running: false,
      port: null,
      deleteEnabled: mockBridgeState.deleteEnabled,
      lastRequestEpochMs: mockBridgeState.lastRequestEpochMs,
      bridgePath: null,
    };
  }
  if (cmd === 'mcp_bridge_status') {
    return {
      running: mockBridgeState.running,
      port: mockBridgeState.port,
      deleteEnabled: mockBridgeState.deleteEnabled,
      lastRequestEpochMs: mockBridgeState.lastRequestEpochMs,
      bridgePath: mockBridgeState.running ? '/mock/com.trongdth.myokr.bridge/mcp-bridge.json' : null,
    };
  }
  if (cmd === 'mcp_rotate_token') {
    return {
      running: mockBridgeState.running,
      port: mockBridgeState.port,
      deleteEnabled: mockBridgeState.deleteEnabled,
      lastRequestEpochMs: mockBridgeState.lastRequestEpochMs,
      bridgePath: mockBridgeState.running ? '/mock/com.trongdth.myokr.bridge/mcp-bridge.json' : null,
    };
  }
  if (cmd === 'mcp_set_delete_enabled') {
    if (typeof args?.enabled === 'boolean') {
      mockBridgeState.deleteEnabled = args.enabled;
    }
    return {
      running: mockBridgeState.running,
      port: mockBridgeState.port,
      deleteEnabled: mockBridgeState.deleteEnabled,
      lastRequestEpochMs: mockBridgeState.lastRequestEpochMs,
      bridgePath: mockBridgeState.running ? '/mock/com.trongdth.myokr.bridge/mcp-bridge.json' : null,
    };
  }
  if (cmd === 'get_timer_state') {
    if (mockTimerStateDelayMs === null) return mockTimerState ?? undefined;
    const state = mockTimerState;
    const delay = mockTimerStateDelayMs;
    mockTimerStateDelayMs = null;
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
    mockTimerState = state;
  };
  window.__delayNextTimerState = (ms: number) => {
    mockTimerStateDelayMs = ms;
  };
}
