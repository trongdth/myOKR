import {
  BridgeHttpError,
  BridgeUnavailableError,
  callBridgeReadFocus,
  callBridgeWrite,
} from './bridge-client';
import { McpHostError, type McpToolHost } from './host';
import { LoaderError, clearLoaderCache, loadMyOkrState } from './loader';

export function createNodeMcpHost(): McpToolHost {
  return {
    async loadState() {
      try {
        return await loadMyOkrState();
      } catch (err) {
        if (err instanceof LoaderError) {
          throw new McpHostError(err.message, { code: 'LOADER_ERROR' });
        }
        throw err;
      }
    },

    async readLiveFocus() {
      try {
        return await callBridgeReadFocus();
      } catch (err) {
        const recoverable = err instanceof BridgeUnavailableError
          || (err instanceof BridgeHttpError && (err.status === 503 || err.code === 'WEBVIEW_NOT_READY'));
        if (recoverable) return null;
        if (err instanceof BridgeHttpError) {
          throw new McpHostError(err.message, { status: err.status, code: err.code });
        }
        throw err;
      }
    },

    async executeWrite(op, params, idempotencyKey) {
      try {
        return await callBridgeWrite(op, params, idempotencyKey);
      } catch (err) {
        if (err instanceof BridgeUnavailableError) {
          throw new McpHostError(err.message, { code: 'BRIDGE_UNAVAILABLE' });
        }
        if (err instanceof BridgeHttpError) {
          throw new McpHostError(err.message, { status: err.status, code: err.code });
        }
        throw err;
      }
    },

    clearReadCache() {
      clearLoaderCache();
    },
  };
}
