import type { AppState } from '../../src/lib/domain-types';

export interface LoadedStateResult {
  exists: boolean;
  dataPath: string;
  state: Readonly<AppState>;
  fromCache: boolean;
  message?: string;
}

export class McpHostError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, opts?: { status?: number; code?: string }) {
    super(message);
    this.name = 'McpHostError';
    this.status = opts?.status;
    this.code = opts?.code;
  }
}

export interface McpToolHost {
  loadState(): Promise<LoadedStateResult>;
  /**
   * Returns live Day plan state when the desktop app can serve it directly,
   * or `null` when the caller should fall back to `loadState()` disk ranking.
   */
  readLiveFocus(): Promise<unknown | null>;
  executeWrite(op: string, params: unknown, idempotencyKey: string): Promise<unknown>;
  clearReadCache?(): void;
}
