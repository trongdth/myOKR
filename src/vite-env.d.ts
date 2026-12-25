/// <reference types="vite/client" />
declare const __APP_VERSION__: string;

interface Window {
  __runMigration?: typeof import('./lib/automerge-storage').initAndMigrateData;
  __getAutomergeDoc?: typeof import('./lib/automerge-storage').getAutomergeDoc;
  __updateAutomergeDoc?: typeof import('./lib/automerge-storage').updateAutomergeDoc;
  __flushAutomergeQueue?: typeof import('./lib/automerge-storage').flushAutomergeQueue;
  __getQueueInfoForTesting?: typeof import('./lib/automerge-storage').getQueueInfoForTesting;
  __mergeExternalBinary?: typeof import('./lib/automerge-storage').mergeExternalBinary;
  __getEffectiveCurrentValue?: typeof import('./lib/okr-storage').getEffectiveCurrentValue;
  __getEffectiveCurrentValueAsOf?: typeof import('./lib/okr-storage').getEffectiveCurrentValueAsOf;
  __isTickInCycleMonth?: typeof import('./lib/okr-storage').isTickInCycleMonth;
  
  __fsTestAdapter?: {
    writeFile: typeof import('@tauri-apps/plugin-fs').writeFile;
    readFile: typeof import('@tauri-apps/plugin-fs').readFile;
  };
  
  __cleanupCloseHandler?: () => void;
  __triggerTauriEvent?: (event: string, payload?: unknown) => void;
  __tauriInvokes?: string[];
  __tauriInvokeCalls?: Array<{ cmd: string; args?: Record<string, unknown> }>;
  __getActiveListenerCount?: (event: string) => number;
  __mockUnlistenCalls?: string[];
  __mockListen?: typeof import('./mocks/tauri-api').listen;
  __setMockTimerState?: (state: [number, boolean, string] | null) => void;
  __delayNextTimerState?: (ms: number) => void;
  __delayNextMcpStatusResponse?: (ms: number) => void;
  __mockClipboardText?: string;
  __mockClipboardShouldFail?: boolean;
  __mockMcpPrebootFailures?: Record<string, number>;
  /** Commands that wait for `__releaseMockMcpCommands` before they do anything. */
  __mockMcpHeldCommands?: string[];
  __releaseMockMcpCommands?: () => void;
  __setMockMcpRuntimeInfo?: (patch: {
    platform?: string;
    available?: boolean;
    unavailableReason?: string | null;
    serverPath?: string;
    dataPath?: string;
  }) => void;
  __setMockMcpCommandFailure?: (cmd: string, message: string | null) => void;
  __setMockMcpDeleteEnabled?: (enabled: boolean) => void;
  __setMockMcpTokenPersisted?: (persisted: boolean) => void;
  __dispatchMockMcpBridgeRequest?: (envelope: {
    requestId: string;
    deadlineEpochMs: number;
    kind: 'read' | 'write';
    op: string;
    params: unknown;
    idempotencyKey?: string | null;
    deleteEnabled?: boolean;
  }) => Promise<{
    requestId: string;
    ok: boolean;
    status?: number;
    data?: unknown;
    error?: string;
    code?: string;
  }>;
  /** Sends one request down the channel the in-app MCP engine registered, as Rust would. */
  __dispatchMockMcpHttpRequest?: (
    request: Omit<import('./lib/mcp-inapp-server').McpHttpWebEnvelope, 'requestId' | 'deadlineEpochMs'>
      & { deadlineEpochMs?: number },
  ) => Promise<import('./lib/mcp-inapp-server').McpHttpWebResponse>;
  __resetMockMcpBridge?: () => void;
}
