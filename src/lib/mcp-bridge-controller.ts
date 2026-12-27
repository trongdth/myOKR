import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ensureMcpHttpHandler } from './mcp-inapp-server';
import { ensureMcpBridgeHandler } from './mcp-write-handler';
import type { McpLaunchSpec } from './mcp-setup-config';

export const MCP_BRIDGE_ENABLED_KEY = 'myokr_mcp_bridge_enabled';
export const MCP_HTTP_ENABLED_KEY = 'myokr_mcp_http_enabled';
export const MCP_HTTP_PORT_KEY = 'myokr_mcp_http_port';
export const MCP_ALLOW_READ_KEY = 'myokr_mcp_allow_read';
export const MCP_ALLOW_URL_TOKEN_KEY = 'myokr_mcp_allow_url_token';
export const DEFAULT_MCP_HTTP_PORT = 47821;
const LEGACY_MCP_ALLOW_DELETE_KEY = 'myokr_mcp_allow_delete';
const STATUS_POLL_MS = 2_000;

export interface McpRuntimeInfo {
  platform: string;
  available: boolean;
  unavailableReason: string | null;
  serverPath: string;
  dataPath: string;
  defaultHttpPort?: number;
  launch: McpLaunchSpec | null;
}

export interface McpBridgeStatus {
  running: boolean;
  port: number | null;
  deleteEnabled: boolean;
  lastRequestEpochMs: number;
  bridgePath: string | null;
}

export interface McpHttpStatus {
  running: boolean;
  port: number;
  allowRead: boolean;
  allowWrite: boolean;
  allowUrlToken: boolean;
  tokenConfigured: boolean;
  tokenPersisted: boolean;
  lastRequestEpochMs: number;
  sidecarAvailable: boolean;
  serverError: string | null;
}

export interface McpPermissions {
  allowRead: boolean;
  allowWrite: boolean;
  allowUrlToken: boolean;
}

/** The user's saved choices. Only a click changes them, never a status read from Rust. */
export interface McpPrefs extends McpPermissions {
  port: number;
}

export interface McpHttpTestResult {
  ok: boolean;
  toolCount: number | null;
  latencyMs: number;
  error: string | null;
}

export type McpBridgePending = 'start' | 'stop' | 'delete' | 'rotate' | null;
export type McpHttpPending = 'start' | 'stop' | 'perms' | 'rotate' | 'test' | null;

export interface McpBridgeSnapshot {
  initialized: boolean;
  runtime: McpRuntimeInfo | null;
  runtimeError: string | null;
  bridge: McpBridgeStatus | null;
  http: McpHttpStatus | null;
  prefs: McpPrefs;
  httpTestResult: McpHttpTestResult | null;
  pending: McpBridgePending;
  httpPending: McpHttpPending;
  error: string | null;
  httpError: string | null;
  statusError: string | null;
  warning: string | null;
  notice: string | null;
  statusStale: boolean;
}

function readBoolPref(key: string, defaultVal: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaultVal;
    return raw === 'true';
  } catch {
    return defaultVal;
  }
}

function writeBoolPref(key: string, val: boolean): boolean {
  try {
    localStorage.setItem(key, val ? 'true' : 'false');
    return true;
  } catch {
    return false;
  }
}

function readPortPref(): number {
  try {
    const raw = localStorage.getItem(MCP_HTTP_PORT_KEY);
    if (!raw) return DEFAULT_MCP_HTTP_PORT;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
      return parsed;
    }
    return DEFAULT_MCP_HTTP_PORT;
  } catch {
    return DEFAULT_MCP_HTTP_PORT;
  }
}

function readPrefs(): McpPrefs {
  return {
    port: readPortPref(),
    allowRead: readBoolPref(MCP_ALLOW_READ_KEY, true),
    allowWrite: readBoolPref(MCP_BRIDGE_ENABLED_KEY, false),
    allowUrlToken: readBoolPref(MCP_ALLOW_URL_TOKEN_KEY, false),
  };
}

function writePortPref(port: number): boolean {
  try {
    localStorage.setItem(MCP_HTTP_PORT_KEY, String(port));
    return true;
  } catch {
    return false;
  }
}

function clearLegacyDeletePreference(): void {
  try {
    localStorage.removeItem(LEGACY_MCP_ALLOW_DELETE_KEY);
  } catch {
    // localStorage can be unavailable in restricted preview contexts.
  }
}

const initialState: McpBridgeSnapshot = {
  initialized: false,
  runtime: null,
  runtimeError: null,
  bridge: null,
  http: null,
  prefs: readPrefs(),
  httpTestResult: null,
  pending: null,
  httpPending: null,
  error: null,
  httpError: null,
  statusError: null,
  warning: null,
  notice: null,
  statusStale: false,
};

let snapshot = initialState;
let initPromise: Promise<void> | null = null;
let actionEpoch = 0;
let statusRefreshPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(next: McpBridgeSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function update(patch: Partial<McpBridgeSnapshot>): void {
  emit({ ...snapshot, ...patch });
}

export function subscribeMcpBridge(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getMcpBridgeSnapshot(): McpBridgeSnapshot {
  return snapshot;
}

export function useMcpBridgeController(): McpBridgeSnapshot {
  return useSyncExternalStore(subscribeMcpBridge, getMcpBridgeSnapshot);
}

/**
 * What the permission switches show: what the running server enforces, or what
 * the next start will ask for. While the server is off, Rust's status only has
 * its own defaults or what the last run used.
 */
export function mcpPermissions({ http, bridge, prefs }: McpBridgeSnapshot): McpPermissions {
  if (http?.running) {
    return {
      allowRead: http.allowRead,
      allowWrite: http.allowWrite,
      allowUrlToken: http.allowUrlToken,
    };
  }
  return {
    allowRead: prefs.allowRead,
    allowWrite: prefs.allowWrite || bridge?.running === true,
    allowUrlToken: prefs.allowUrlToken,
  };
}

/** The reason in a rejected call. Tauri rejects with a string, not an `Error`. */
export function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

async function fetchRuntimeInfo(): Promise<McpRuntimeInfo> {
  return invoke<McpRuntimeInfo>('mcp_get_runtime_info');
}

async function fetchBridgeStatus(): Promise<McpBridgeStatus> {
  return invoke<McpBridgeStatus>('mcp_bridge_status');
}

async function fetchHttpStatus(): Promise<McpHttpStatus> {
  return invoke<McpHttpStatus>('mcp_http_status');
}

async function bestEffortBridgeStatus(): Promise<McpBridgeStatus | null> {
  try {
    return await fetchBridgeStatus();
  } catch {
    return snapshot.bridge;
  }
}

async function bestEffortHttpStatus(): Promise<McpHttpStatus | null> {
  try {
    return await fetchHttpStatus();
  } catch {
    return snapshot.http;
  }
}

async function initialize(): Promise<void> {
  clearLegacyDeletePreference();
  const wantedHttp = readBoolPref(MCP_HTTP_ENABLED_KEY, false);
  const { prefs } = snapshot;

  // Both Rust Channels must exist before either server can forward its first request.
  await Promise.all([ensureMcpBridgeHandler(), ensureMcpHttpHandler()]);

  let runtime: McpRuntimeInfo | null = null;
  let runtimeError: string | null = null;
  let error: string | null = null;
  let httpError: string | null = null;
  let warning: string | null = null;

  try {
    runtime = await fetchRuntimeInfo();
  } catch (err) {
    runtimeError = errorMessage(err);
  }
  // An open tab reads these again and says so while they cannot be read.
  let bridge = await bestEffortBridgeStatus();
  let http = await bestEffortHttpStatus();

  if (wantedHttp) {
    update({ httpPending: 'start' });
    try {
      http = await invoke<McpHttpStatus>('mcp_http_start', { ...prefs });
    } catch (err) {
      httpError = `Could not start the local MCP HTTP server: ${errorMessage(err)}`;
      if (!writeBoolPref(MCP_HTTP_ENABLED_KEY, false)) {
        warning = 'The MCP HTTP server is off, but myOKR could not update your saved preference.';
      }
      http = (await bestEffortHttpStatus()) ?? http;
    }
    bridge = (await bestEffortBridgeStatus()) ?? bridge;
  } else if (prefs.allowWrite && !http?.running) {
    // While a server runs, its own switch for edits opens and closes the write bridge.
    try {
      bridge = await invoke<McpBridgeStatus>('mcp_bridge_start');
    } catch (err) {
      bridge = (await bestEffortBridgeStatus()) ?? bridge;
      http = (await bestEffortHttpStatus()) ?? http;
      // Rust refuses while a server keeps edits off. The page may not know yet that one runs.
      if (http && !http.running) error = `Could not start the local write bridge: ${errorMessage(err)}`;
    }
  }

  emit({
    ...snapshot,
    initialized: true,
    runtime,
    runtimeError,
    bridge,
    http,
    httpTestResult: null,
    pending: null,
    httpPending: null,
    error,
    httpError,
    warning,
    notice: null,
    statusStale: false,
  });
}

/** Runs once per app session; StrictMode and late Settings mounts share it. */
export function initMcpBridgeController(): Promise<void> {
  if (!initPromise) initPromise = initialize();
  return initPromise;
}

export async function refreshMcpRuntimeInfo(): Promise<void> {
  try {
    const runtime = await fetchRuntimeInfo();
    update({ runtime, runtimeError: null });
  } catch (err) {
    update({ runtimeError: errorMessage(err) });
  }
}

function sameBridgeStatus(a: McpBridgeStatus | null, b: McpBridgeStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.running === b.running &&
    a.port === b.port &&
    a.deleteEnabled === b.deleteEnabled &&
    a.lastRequestEpochMs === b.lastRequestEpochMs &&
    a.bridgePath === b.bridgePath
  );
}

function sameHttpStatus(a: McpHttpStatus | null, b: McpHttpStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.running === b.running &&
    a.port === b.port &&
    a.allowRead === b.allowRead &&
    a.allowWrite === b.allowWrite &&
    a.allowUrlToken === b.allowUrlToken &&
    a.tokenConfigured === b.tokenConfigured &&
    a.tokenPersisted === b.tokenPersisted &&
    a.lastRequestEpochMs === b.lastRequestEpochMs &&
    a.sidecarAvailable === b.sidecarAvailable &&
    a.serverError === b.serverError
  );
}

/** Polling seam used by the mounted Settings tab; no overlapping requests. */
export async function refreshMcpBridgeStatus(): Promise<void> {
  if (statusRefreshPromise) return statusRefreshPromise;
  if (!snapshot.initialized || snapshot.pending || snapshot.httpPending) return;
  const epoch = actionEpoch;
  statusRefreshPromise = (async () => {
    try {
      const [bridge, http] = await Promise.all([fetchBridgeStatus(), fetchHttpStatus()]);
      if (epoch !== actionEpoch || snapshot.pending || snapshot.httpPending) return;
      if (
        sameBridgeStatus(snapshot.bridge, bridge) &&
        sameHttpStatus(snapshot.http, http) &&
        snapshot.statusStale === false &&
        snapshot.statusError === null
      ) {
        return;
      }
      update({ bridge, http, statusStale: false, statusError: null });
    } catch (err) {
      if (epoch !== actionEpoch || snapshot.pending || snapshot.httpPending) return;
      const nextStatusError = snapshot.bridge && snapshot.http
        ? snapshot.statusError
        : `Could not read local MCP status: ${errorMessage(err)}`;
      if (snapshot.statusStale === true && snapshot.statusError === nextStatusError) {
        return;
      }
      update({ statusStale: true, statusError: nextStatusError });
    } finally {
      statusRefreshPromise = null;
    }
  })();
  return statusRefreshPromise;
}

export function setHttpPortPreference(port: number): boolean {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    update({ httpError: 'Port must be between 1024 and 65535.' });
    return false;
  }
  const saved = writePortPref(port);
  // An alert stays until the next start: taking it away while the user is pressing a
  // switch below would move that switch from under the pointer.
  update({
    prefs: { ...snapshot.prefs, port },
    httpTestResult: null,
    ...(saved ? {} : { warning: 'Port updated for this session, but myOKR could not save it.' }),
  });
  return true;
}

export async function setHttpServerEnabled(enabled: boolean): Promise<boolean> {
  if (!snapshot.initialized) await initMcpBridgeController();
  if (snapshot.httpPending || snapshot.pending) return false;

  const port = snapshot.prefs.port;
  const permissions = mcpPermissions(snapshot);

  actionEpoch += 1;
  update({
    httpPending: enabled ? 'start' : 'stop',
    httpError: null,
    httpTestResult: null,
    error: null,
    notice: null,
    warning: null,
  });

  // Saved first: a page that reloads while this waits acts on what was saved.
  const saved = writeBoolPref(MCP_HTTP_ENABLED_KEY, enabled);
  try {
    const http = enabled
      ? await invoke<McpHttpStatus>('mcp_http_start', { port, ...permissions })
      : await invoke<McpHttpStatus>('mcp_http_stop');
    const bridge = await bestEffortBridgeStatus();
    update({
      http,
      bridge,
      httpPending: null,
      statusStale: false,
      statusError: null,
      warning: saved ? null : 'The change applied, but myOKR could not save it for the next launch.',
    });
    return true;
  } catch (err) {
    const http = await bestEffortHttpStatus();
    const bridge = await bestEffortBridgeStatus();
    writeBoolPref(MCP_HTTP_ENABLED_KEY, http?.running === true);
    update({
      http,
      bridge,
      httpPending: null,
      httpError: `Could not ${enabled ? 'start' : 'stop'} the local MCP server: ${errorMessage(err)}`,
    });
    return false;
  }
}

export async function setHttpPermissions(patch: Partial<McpPermissions>): Promise<boolean> {
  if (!snapshot.initialized) await initMcpBridgeController();
  if (snapshot.httpPending || snapshot.pending) return false;

  const permissions = { ...mcpPermissions(snapshot), ...patch };

  actionEpoch += 1;
  update({ httpPending: 'perms', httpError: null, error: null, notice: null, warning: null });

  try {
    const http = await invoke<McpHttpStatus>('mcp_http_set_permissions', { ...permissions });
    const bridge = await bestEffortBridgeStatus();
    const ok1 = writeBoolPref(MCP_ALLOW_READ_KEY, permissions.allowRead);
    const ok2 = writeBoolPref(MCP_BRIDGE_ENABLED_KEY, permissions.allowWrite);
    const ok3 = writeBoolPref(MCP_ALLOW_URL_TOKEN_KEY, permissions.allowUrlToken);
    update({
      http,
      bridge,
      prefs: { ...snapshot.prefs, ...permissions },
      httpPending: null,
      warning: ok1 && ok2 && ok3 ? null : 'The change applied, but myOKR could not save it for the next launch.',
    });
    return true;
  } catch (err) {
    const http = await bestEffortHttpStatus();
    const bridge = await bestEffortBridgeStatus();
    update({
      http,
      bridge,
      httpPending: null,
      httpError: `Could not update MCP permissions: ${errorMessage(err)}`,
    });
    return false;
  }
}

export async function setWriteBridgeEnabled(enabled: boolean): Promise<boolean> {
  if (!snapshot.initialized) await initMcpBridgeController();
  if (snapshot.http?.running) {
    return setHttpPermissions({ allowWrite: enabled });
  }
  if (snapshot.pending) return false;
  const prefs = { ...snapshot.prefs, allowWrite: enabled };
  if (!!snapshot.bridge?.running === enabled) {
    const saved = writeBoolPref(MCP_BRIDGE_ENABLED_KEY, enabled);
    update({
      prefs,
      error: null,
      warning: saved ? null : 'myOKR could not save this preference for the next launch.',
    });
    return true;
  }

  const pending: McpBridgePending = enabled ? 'start' : 'stop';
  actionEpoch += 1;
  update({ pending, error: null, notice: null, warning: null });

  try {
    const bridge = await invoke<McpBridgeStatus>(
      enabled ? 'mcp_bridge_start' : 'mcp_bridge_stop',
    );
    const saved = writeBoolPref(MCP_BRIDGE_ENABLED_KEY, enabled);
    update({
      bridge,
      prefs,
      pending: null,
      statusStale: false,
      statusError: null,
      warning: saved ? null : 'The change applied, but myOKR could not save it for the next launch.',
    });
    return true;
  } catch (err) {
    const bridge = await bestEffortBridgeStatus();
    if (enabled && !bridge?.running) writeBoolPref(MCP_BRIDGE_ENABLED_KEY, false);
    update({
      bridge,
      pending: null,
      statusError: bridge ? null : snapshot.statusError,
      error: `Could not ${enabled ? 'start' : 'stop'} the local write bridge: ${errorMessage(err)}`,
    });
    return false;
  }
}

export async function setMcpDeleteEnabled(enabled: boolean): Promise<boolean> {
  if (snapshot.pending || snapshot.httpPending || !snapshot.bridge?.running) return false;
  actionEpoch += 1;
  update({ pending: 'delete', error: null, notice: null });
  try {
    const bridge = await invoke<McpBridgeStatus>('mcp_set_delete_enabled', { enabled });
    update({ bridge, pending: null, statusError: null });
    return true;
  } catch (err) {
    const bridge = await bestEffortBridgeStatus();
    update({
      bridge,
      pending: null,
      statusError: bridge ? null : snapshot.statusError,
      error: `Could not change delete access: ${errorMessage(err)}`,
    });
    return false;
  }
}

export async function fetchHttpToken(): Promise<string> {
  return invoke<string>('mcp_http_get_token');
}

export async function rotateHttpToken(): Promise<boolean> {
  if (snapshot.httpPending) return false;
  actionEpoch += 1;
  update({ httpPending: 'rotate', httpError: null, notice: null, warning: null, httpTestResult: null });
  try {
    const http = await invoke<McpHttpStatus>('mcp_http_rotate_token');
    update({
      http,
      httpPending: null,
      ...(http.tokenPersisted
        ? { notice: 'Token rotated. Update any AI client using the previous token.' }
        : { warning: 'Token rotated for this session only. If your OS keychain holds an earlier token, it works again the next time myOKR starts with the keychain available. Rotate again then.' }),
    });
    return true;
  } catch (err) {
    update({
      httpPending: null,
      httpError: `Could not rotate the HTTP access token: ${errorMessage(err)}`,
    });
    return false;
  }
}

export async function rotateMcpToken(): Promise<boolean> {
  return rotateHttpToken();
}

export async function testHttpConnection(): Promise<McpHttpTestResult> {
  actionEpoch += 1;
  update({ httpPending: 'test', httpError: null, notice: null, httpTestResult: null });
  try {
    const res = await invoke<McpHttpTestResult>('mcp_http_test_connection');
    update({ httpPending: null, httpTestResult: res });
    return res;
  } catch (err) {
    const fail: McpHttpTestResult = {
      ok: false,
      toolCount: null,
      latencyMs: 0,
      error: errorMessage(err),
    };
    update({ httpPending: null, httpTestResult: fail });
    return fail;
  }
}

export { STATUS_POLL_MS };
