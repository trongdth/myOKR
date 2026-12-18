import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ensureMcpBridgeHandler } from './mcp-write-handler';
import type { McpLaunchSpec } from './mcp-setup-config';

export const MCP_BRIDGE_ENABLED_KEY = 'myokr_mcp_bridge_enabled';
const LEGACY_MCP_ALLOW_DELETE_KEY = 'myokr_mcp_allow_delete';
const STATUS_POLL_MS = 2_000;

export interface McpRuntimeInfo {
  platform: string;
  available: boolean;
  unavailableReason: string | null;
  serverPath: string;
  dataPath: string;
  launch: McpLaunchSpec | null;
}

export interface McpBridgeStatus {
  running: boolean;
  port: number | null;
  deleteEnabled: boolean;
  lastRequestEpochMs: number;
  bridgePath: string | null;
}

export type McpBridgePending = 'start' | 'stop' | 'delete' | 'rotate' | null;

export interface McpBridgeSnapshot {
  initialized: boolean;
  runtime: McpRuntimeInfo | null;
  runtimeError: string | null;
  bridge: McpBridgeStatus | null;
  pending: McpBridgePending;
  error: string | null;
  statusError: string | null;
  warning: string | null;
  notice: string | null;
  statusStale: boolean;
}

const initialState: McpBridgeSnapshot = {
  initialized: false,
  runtime: null,
  runtimeError: null,
  bridge: null,
  pending: null,
  error: null,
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

function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function readEnabledPreference(): boolean {
  try {
    return localStorage.getItem(MCP_BRIDGE_ENABLED_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeEnabledPreference(enabled: boolean): boolean {
  try {
    localStorage.setItem(MCP_BRIDGE_ENABLED_KEY, enabled ? 'true' : 'false');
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

async function fetchRuntimeInfo(): Promise<McpRuntimeInfo> {
  return invoke<McpRuntimeInfo>('mcp_get_runtime_info');
}

async function fetchBridgeStatus(): Promise<McpBridgeStatus> {
  return invoke<McpBridgeStatus>('mcp_bridge_status');
}

async function bestEffortStatus(): Promise<McpBridgeStatus | null> {
  try {
    return await fetchBridgeStatus();
  } catch {
    return snapshot.bridge;
  }
}

async function initialize(): Promise<void> {
  clearLegacyDeletePreference();
  const wantedEnabled = readEnabledPreference();

  // The Rust Channel must exist before a bridge can forward its first request.
  await ensureMcpBridgeHandler();

  let runtime: McpRuntimeInfo | null = null;
  let runtimeError: string | null = null;
  let bridge: McpBridgeStatus | null = null;
  let error: string | null = null;
  let statusError: string | null = null;
  let warning: string | null = null;

  try {
    runtime = await fetchRuntimeInfo();
  } catch (err) {
    runtimeError = errorMessage(err);
  }
  try {
    bridge = await fetchBridgeStatus();
  } catch (err) {
    statusError = `Could not read local MCP status: ${errorMessage(err)}`;
  }

  if (wantedEnabled) {
    try {
      bridge = await invoke<McpBridgeStatus>('mcp_bridge_start');
      statusError = null;
    } catch (err) {
      error = `Could not start the local write bridge: ${errorMessage(err)}`;
      if (!writeEnabledPreference(false)) {
        warning = 'The write bridge is off, but myOKR could not update your saved preference.';
      }
      const refreshed = await bestEffortStatus();
      if (refreshed) {
        bridge = refreshed;
        statusError = null;
      }
    }
  }

  emit({
    ...snapshot,
    initialized: true,
    runtime,
    runtimeError,
    bridge,
    pending: null,
    error,
    statusError,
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

/** Polling seam used by the mounted Settings tab; no overlapping requests. */
export async function refreshMcpBridgeStatus(): Promise<void> {
  if (statusRefreshPromise) return statusRefreshPromise;
  if (!snapshot.initialized || snapshot.pending) return;
  const epoch = actionEpoch;
  statusRefreshPromise = (async () => {
    try {
      const bridge = await fetchBridgeStatus();
      if (epoch !== actionEpoch || snapshot.pending) return;
      update({ bridge, statusStale: false, statusError: null });
    } catch (err) {
      if (epoch !== actionEpoch || snapshot.pending) return;
      update({
        statusStale: true,
        statusError: snapshot.bridge
          ? snapshot.statusError
          : `Could not read local MCP status: ${errorMessage(err)}`,
      });
    } finally {
      statusRefreshPromise = null;
    }
  })();
  return statusRefreshPromise;
}

export async function setWriteBridgeEnabled(enabled: boolean): Promise<boolean> {
  if (!snapshot.initialized) await initMcpBridgeController();
  if (snapshot.pending) return false;
  if (!!snapshot.bridge?.running === enabled) {
    if (!writeEnabledPreference(enabled)) {
      update({ warning: 'myOKR could not save this preference for the next launch.' });
    }
    return true;
  }

  const pending: McpBridgePending = enabled ? 'start' : 'stop';
  actionEpoch += 1;
  update({ pending, error: null, notice: null, warning: null });

  try {
    const bridge = await invoke<McpBridgeStatus>(
      enabled ? 'mcp_bridge_start' : 'mcp_bridge_stop',
    );
    const saved = writeEnabledPreference(enabled);
    update({
      bridge,
      pending: null,
      statusStale: false,
      statusError: null,
      warning: saved ? null : 'The change applied, but myOKR could not save it for the next launch.',
    });
    return true;
  } catch (err) {
    const bridge = await bestEffortStatus();
    if (enabled && !bridge?.running) writeEnabledPreference(false);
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
  if (snapshot.pending || !snapshot.bridge?.running) return false;
  actionEpoch += 1;
  update({ pending: 'delete', error: null, notice: null });
  try {
    const bridge = await invoke<McpBridgeStatus>('mcp_set_delete_enabled', { enabled });
    update({ bridge, pending: null, statusError: null });
    return true;
  } catch (err) {
    const bridge = await bestEffortStatus();
    update({
      bridge,
      pending: null,
      statusError: bridge ? null : snapshot.statusError,
      error: `Could not change delete access: ${errorMessage(err)}`,
    });
    return false;
  }
}

export async function rotateMcpToken(): Promise<boolean> {
  if (snapshot.pending || !snapshot.bridge?.running) return false;
  actionEpoch += 1;
  update({ pending: 'rotate', error: null, notice: null });
  try {
    const bridge = await invoke<McpBridgeStatus>('mcp_rotate_token');
    update({
      bridge,
      pending: null,
      statusError: null,
      notice: 'Token rotated. New requests will use the new token.',
    });
    return true;
  } catch (err) {
    update({
      pending: null,
      error: `Could not rotate the token: ${errorMessage(err)}`,
    });
    return false;
  }
}

export { STATUS_POLL_MS };
