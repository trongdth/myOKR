import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  PlugZap,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import ConfirmModal from './ConfirmModal';
import { Select } from './shared/Select';
import { copyTextToClipboard } from '../lib/clipboard';
import {
  DEFAULT_MCP_HTTP_PORT,
  fetchHttpToken,
  refreshMcpBridgeStatus,
  refreshMcpRuntimeInfo,
  rotateHttpToken,
  setHttpPermissions,
  setHttpPortPreference,
  setHttpServerEnabled,
  setMcpDeleteEnabled,
  setWriteBridgeEnabled,
  STATUS_POLL_MS,
  testHttpConnection,
  useMcpBridgeController,
} from '../lib/mcp-bridge-controller';
import {
  buildEndpointUrl,
  buildHttpMcpSnippet,
  buildStdioMcpSnippet,
  getMcpSetupPresets,
  TOKEN_PLACEHOLDER,
  type McpConfigFormat,
  type McpSetupMode,
  type McpSetupPresetId,
} from '../lib/mcp-setup-config';

function formatLastRequest(epochMs: number): string {
  const date = new Date(epochMs);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  if (sameDay) return `Last request at ${time}`;
  return `Last request on ${date.toLocaleDateString()} at ${time}`;
}

function serverStatus(
  runtimeError: string | null,
  available: boolean | undefined,
): 'checking' | 'missing' | 'error' | 'ready' {
  if (runtimeError) return 'error';
  if (available === undefined) return 'checking';
  return available ? 'ready' : 'missing';
}

type CopyTarget = 'config' | 'secondary' | 'url' | 'token' | null;

export default function McpSettingsApp() {
  const state = useMcpBridgeController();
  const [setupMode, setSetupMode] = useState<McpSetupMode>('http');
  const [presetId, setPresetId] = useState<McpSetupPresetId>('antigravity');
  const [configFormat, setConfigFormat] = useState<McpConfigFormat>('full');
  const [portDraft, setPortDraft] = useState<string>(String(state.httpPortPref || DEFAULT_MCP_HTTP_PORT));
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [copyTarget, setCopyTarget] = useState<CopyTarget>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const copyTimer = useRef<number | null>(null);

  const platform = state.runtime?.platform ?? null;
  const presets = useMemo(() => getMcpSetupPresets(platform), [platform]);
  const preset = presets.find((item) => item.id === presetId) ?? presets[0];
  const launch = state.runtime?.available ? state.runtime.launch : null;
  const runtimeStatus = serverStatus(state.runtimeError, state.runtime?.available);

  const httpRunning = state.http?.running === true;
  const bridgeRunning = state.bridge?.running === true;
  const allowRead = state.http?.allowRead ?? true;
  const allowWrite = httpRunning ? state.http?.allowWrite === true : bridgeRunning || (state.http?.allowWrite ?? false);
  const allowUrlToken = state.http?.allowUrlToken === true;
  const activePort = state.http?.port ?? state.httpPortPref ?? DEFAULT_MCP_HTTP_PORT;
  const activeUrl = state.http?.url ?? `http://127.0.0.1:${activePort}/mcp`;
  const lastActivityMs = Math.max(
    state.http?.lastRequestEpochMs ?? 0,
    state.bridge?.lastRequestEpochMs ?? 0,
  );
  const busy = state.pending !== null || state.httpPending !== null;
  const controlDisabled = !state.initialized || busy || !state.http;

  useEffect(() => {
    setPortDraft(String(activePort));
  }, [activePort]);

  useEffect(() => {
    void refreshMcpRuntimeInfo();
  }, []);

  useEffect(() => {
    if (!httpRunning && !bridgeRunning) return;
    let cancelled = false;
    let timer: number | null = null;

    const tick = async () => {
      if (cancelled) return;
      if (document.visibilityState !== 'hidden') {
        await refreshMcpBridgeStatus();
      }
      if (!cancelled) timer = window.setTimeout(tick, STATUS_POLL_MS);
    };

    const handleVisibility = () => {
      if (!cancelled && document.visibilityState === 'visible') {
        void refreshMcpBridgeStatus();
      }
    };

    void refreshMcpBridgeStatus();
    timer = window.setTimeout(tick, STATUS_POLL_MS);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [httpRunning, bridgeRunning]);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const previewSnippet = useMemo(() => {
    if (setupMode === 'stdio') {
      return launch ? buildStdioMcpSnippet(launch, configFormat) : null;
    }
    return buildHttpMcpSnippet(preset.id, {
      url: activeUrl,
      token: TOKEN_PLACEHOLDER,
      useUrlToken: allowUrlToken,
      format: configFormat,
    });
  }, [setupMode, launch, configFormat, preset.id, activeUrl, allowUrlToken]);

  const markCopied = (target: Exclude<CopyTarget, null>) => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    setCopyTarget(target);
    setCopyError(null);
    copyTimer.current = window.setTimeout(() => {
      setCopyTarget(null);
      copyTimer.current = null;
    }, 2_000);
  };

  const handleCopyWithToken = async (target: 'config' | 'secondary' | 'url' | 'token') => {
    try {
      setTokenError(null);
      if (target === 'token') {
        const token = await fetchHttpToken();
        await copyTextToClipboard(token);
        markCopied('token');
        return;
      }
      if (setupMode === 'stdio') {
        if (!launch) return;
        const snippet = buildStdioMcpSnippet(launch, configFormat);
        await copyTextToClipboard(snippet.content);
        markCopied('config');
        return;
      }
      const token = await fetchHttpToken();
      if (target === 'url') {
        await copyTextToClipboard(buildEndpointUrl(activeUrl, token, allowUrlToken));
        markCopied('url');
        return;
      }
      const realSnippet = buildHttpMcpSnippet(preset.id, {
        url: activeUrl,
        token,
        useUrlToken: allowUrlToken,
        format: configFormat,
      });
      if (target === 'secondary' && realSnippet.secondaryContent) {
        await copyTextToClipboard(realSnippet.secondaryContent);
        markCopied('secondary');
        return;
      }
      await copyTextToClipboard(realSnippet.content);
      markCopied('config');
    } catch (err) {
      setCopyTarget(null);
      setCopyError(err instanceof Error ? err.message : 'Could not write to the clipboard.');
    }
  };

  const handleToggleReveal = async () => {
    if (revealedToken !== null) {
      setRevealedToken(null);
      return;
    }
    try {
      const token = await fetchHttpToken();
      setRevealedToken(token);
      setTokenError(null);
    } catch (err) {
      setTokenError(err instanceof Error ? err.message : 'Could not read the access token.');
    }
  };

  const handleRotateConfirm = async () => {
    setRevealedToken(null);
    await rotateHttpToken();
  };

  const handlePortBlur = () => {
    const parsed = Number(portDraft.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setPortDraft(String(activePort));
      return;
    }
    if (parsed !== state.httpPortPref) {
      setHttpPortPreference(parsed);
    }
  };

  const runtimeBadgeText =
    runtimeStatus === 'ready'
      ? 'Server available'
      : runtimeStatus === 'missing'
        ? 'Stdio proxy missing'
        : runtimeStatus === 'error'
          ? 'Status unavailable'
          : 'Checking';

  const statusHeading =
    state.httpPending === 'start'
      ? 'Starting local MCP server'
      : state.httpPending === 'stop'
        ? 'Stopping local MCP server'
        : httpRunning
          ? `Listening on ${activeUrl}`
          : 'Local MCP server stopped';

  const showStdioHintForHttp = setupMode === 'http' && preset.prefersStdio;

  return (
    <div className="settings-grid-body mcp-settings">
      <div className="settings-col-main">
        {state.error && (
          <div className="settings-error-banner" role="alert">
            {state.error}
          </div>
        )}
        {state.httpError && (
          <div className="settings-error-banner" role="alert">
            {state.httpError}
          </div>
        )}
        {state.statusError && (
          <div className="settings-error-banner mcp-status-error" role="alert">
            <span>{state.statusError}</span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => { void refreshMcpBridgeStatus(); }}
            >
              <RefreshCw size={16} aria-hidden="true" /> Try again
            </button>
          </div>
        )}
        {state.warning && (
          <div className="mcp-warning-banner" role="status">
            {state.warning}
          </div>
        )}
        {state.http && !state.http.tokenPersisted && state.http.tokenConfigured && (
          <div className="mcp-warning-banner" role="status">
            OS keychain unavailable. Your HTTP access token is temporary for this session and will reset on the next launch.
          </div>
        )}
        {state.notice && (
          <div className="mcp-notice" role="status">
            {state.notice}
          </div>
        )}

        <section className="settings-panel-card" aria-labelledby="mcp-server-heading">
          <div className="panel-header-row">
            <h2 id="mcp-server-heading" className="panel-eyebrow">Local MCP server</h2>
            <span className={`mcp-runtime-badge is-${runtimeStatus}`}>
              <span className="mcp-runtime-dot" aria-hidden="true" />
              {runtimeBadgeText}
            </span>
          </div>

          {!state.initialized ? (
            <p className="settings-card-intro">Checking local MCP availability...</p>
          ) : state.runtimeError ? (
            <div className="mcp-inline-error">
              <p>myOKR could not inspect its local MCP runtime. {state.runtimeError}</p>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => { void refreshMcpRuntimeInfo(); }}
              >
                <RefreshCw size={16} aria-hidden="true" /> Check again
              </button>
            </div>
          ) : !state.runtime?.available ? (
            <div className="mcp-inline-error">
              <p>
                The HTTP MCP server is built in and ready. The bundled stdio proxy for Claude
                Desktop is missing from this installation; reinstall myOKR to restore it.
              </p>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => { void refreshMcpRuntimeInfo(); }}
              >
                <RefreshCw size={16} aria-hidden="true" /> Check again
              </button>
            </div>
          ) : (
            <p className="settings-card-intro">
              Run a local Streamable HTTP MCP server on 127.0.0.1 for Antigravity, Cursor,
              Claude Code and Codex, or use the bundled stdio proxy for Claude Desktop.
            </p>
          )}

          <div className="mcp-bridge-state" aria-live="polite">
            <span className={`mcp-bridge-dot${httpRunning ? ' is-on' : ''}`} aria-hidden="true" />
            <div className="mcp-bridge-copy">
              <span className="settings-row-title">{statusHeading}</span>
              {httpRunning ? (
                <span className="settings-row-desc">
                  {lastActivityMs ? formatLastRequest(lastActivityMs) : 'Waiting for a request'}
                  {state.statusStale ? ' · Status may be stale' : ''}
                </span>
              ) : (
                <span className="settings-row-desc">
                  Turn on the server to accept connections at {activeUrl}.
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-ghost mcp-test-btn"
              disabled={!httpRunning || busy}
              onClick={() => { void testHttpConnection(); }}
            >
              <PlugZap size={15} aria-hidden="true" />
              {state.httpPending === 'test' ? 'Testing...' : 'Test connection'}
            </button>
          </div>

          {state.httpTestResult && (
            <div
              className={state.httpTestResult.ok ? 'mcp-notice' : 'settings-error-banner'}
              role={state.httpTestResult.ok ? 'status' : 'alert'}
            >
              {state.httpTestResult.ok
                ? `Connection OK. ${state.httpTestResult.toolCount ?? 0} tools ready (${state.httpTestResult.latencyMs} ms).`
                : `Connection failed: ${state.httpTestResult.error ?? 'Unknown error.'}`}
            </div>
          )}

          <div className="mcp-port-row">
            <label htmlFor="mcp-http-port" className="mcp-preset-label">Local port</label>
            <input
              id="mcp-http-port"
              type="number"
              min={1024}
              max={65535}
              className="settings-text-input mcp-port-input"
              value={portDraft}
              disabled={httpRunning || busy}
              onChange={(e) => setPortDraft(e.target.value)}
              onBlur={handlePortBlur}
            />
            <span className="settings-row-desc">
              {httpRunning ? 'Stop the server to change the port.' : 'Default is 47821.'}
            </span>
          </div>

          <div className="settings-switch-list">
            <div className="settings-switch-row">
              <div className="settings-switch-copy">
                <span className="settings-row-title">Run local MCP server</span>
                <span className="settings-row-desc">
                  Accepts Streamable HTTP MCP requests on 127.0.0.1 only. Remembers this choice
                  for the next launch.
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Run local MCP server"
                aria-checked={httpRunning}
                className={`toggle-switch${httpRunning ? ' on' : ''}`}
                disabled={controlDisabled}
                onClick={() => { void setHttpServerEnabled(!httpRunning); }}
              />
            </div>

            <div className="settings-switch-row">
              <div className="settings-switch-copy">
                <span className="settings-row-title">Allow AI reads</span>
                <span className="settings-row-desc">
                  Lets connected clients read cycles, objectives, tasks, habits and weekly
                  reviews.
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Allow AI reads"
                aria-checked={allowRead}
                className={`toggle-switch${allowRead ? ' on' : ''}`}
                disabled={controlDisabled}
                onClick={() => { void setHttpPermissions({ allowRead: !allowRead }); }}
              />
            </div>

            <div className="settings-switch-row">
              <div className="settings-switch-copy">
                <span className="settings-row-title">Allow AI edits (write bridge)</span>
                <span className="settings-row-desc">
                  Starts the internal desktop write bridge so AI clients can create and update
                  goals, plans, habits and review drafts.
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Allow AI edits (write bridge)"
                aria-checked={allowWrite}
                className={`toggle-switch${allowWrite ? ' on' : ''}`}
                disabled={controlDisabled}
                onClick={() => { void setWriteBridgeEnabled(!allowWrite); }}
              />
            </div>

            <div className={`settings-switch-row mcp-delete-row${bridgeRunning ? '' : ' is-disabled'}`}>
              <div className="settings-switch-copy">
                <span className="settings-row-title">Allow AI to delete items</span>
                <span className="settings-row-desc">
                  {bridgeRunning
                    ? 'Deletes still need explicit confirmation from the AI client. Resets to off every time writes stop or restart.'
                    : 'Turn on AI edits to choose this. Delete access is never saved between sessions.'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Allow AI to delete items"
                aria-checked={bridgeRunning && state.bridge?.deleteEnabled === true}
                className={`toggle-switch${bridgeRunning && state.bridge?.deleteEnabled ? ' on' : ''}`}
                disabled={!bridgeRunning || busy}
                onClick={() => { void setMcpDeleteEnabled(!(state.bridge?.deleteEnabled === true)); }}
              />
            </div>
          </div>
        </section>

        <section className="settings-panel-card" aria-labelledby="mcp-client-setup-heading">
          <div className="panel-header-row">
            <h2 id="mcp-client-setup-heading" className="panel-eyebrow">Client setup</h2>
            <span className="settings-autosave-hint">Copy only. myOKR never edits other apps.</span>
          </div>

          <div className="mcp-segmented-bar" role="tablist" aria-label="Connection mode">
            <button
              type="button"
              role="tab"
              aria-selected={setupMode === 'http'}
              className={`mcp-segment-btn${setupMode === 'http' ? ' is-active' : ''}`}
              onClick={() => setSetupMode('http')}
            >
              HTTP URL (recommended)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={setupMode === 'stdio'}
              className={`mcp-segment-btn${setupMode === 'stdio' ? ' is-active' : ''}`}
              onClick={() => setSetupMode('stdio')}
            >
              Stdio proxy (Claude Desktop)
            </button>
          </div>

          <div className="mcp-preset-row">
            <span className="mcp-preset-label">AI client</span>
            <div>
              <Select<McpSetupPresetId>
                options={presets.map((item) => ({ value: item.id, label: item.label }))}
                value={preset.id}
                onChange={(nextId) => {
                  setPresetId(nextId);
                  if (nextId === 'claude-desktop') {
                    setSetupMode('stdio');
                  }
                }}
                ariaLabel="AI client preset"
              />
            </div>
          </div>

          <div className="mcp-preset-copy">
            <p className="settings-row-desc">
              {setupMode === 'http' ? preset.httpInstructions : preset.instructions}
            </p>
            {(setupMode === 'http' ? preset.httpConfigLocation : preset.configLocation) && (
              <p className="settings-row-desc">
                Config location:{' '}
                <code className="mcp-path">
                  {setupMode === 'http' ? preset.httpConfigLocation : preset.configLocation}
                </code>
              </p>
            )}
            {showStdioHintForHttp && (
              <button
                type="button"
                className="btn btn-ghost mcp-inline-link-btn"
                onClick={() => setSetupMode('stdio')}
              >
                Switch to Stdio proxy for Claude Desktop
              </button>
            )}
          </div>

          {setupMode === 'http' && (
            <div className="settings-switch-row mcp-url-token-row">
              <div className="settings-switch-copy">
                <span className="settings-row-title">Allow token in URL query</span>
                <span className="settings-row-desc">
                  Off by default. Turn on only for clients that cannot send custom HTTP
                  Authorization headers.
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Allow token in URL query"
                aria-checked={allowUrlToken}
                className={`toggle-switch${allowUrlToken ? ' on' : ''}`}
                disabled={controlDisabled}
                onClick={() => { void setHttpPermissions({ allowUrlToken: !allowUrlToken }); }}
              />
            </div>
          )}

          {preset.id !== 'codex' && (
            <div className="mcp-format-row">
              <span className="mcp-config-caption">Format</span>
              <div className="mcp-format-pills">
                <button
                  type="button"
                  className={`mcp-format-pill${configFormat === 'full' ? ' is-active' : ''}`}
                  onClick={() => setConfigFormat('full')}
                >
                  Full config
                </button>
                <button
                  type="button"
                  className={`mcp-format-pill${configFormat === 'entry' ? ' is-active' : ''}`}
                  onClick={() => setConfigFormat('entry')}
                >
                  Entry only
                </button>
              </div>
            </div>
          )}

          {previewSnippet ? (
            <div className="mcp-config-block">
              <div className="mcp-config-head">
                <span className="mcp-config-caption">{previewSnippet.caption}</span>
                <div className="mcp-copy-actions">
                  {setupMode === 'http' && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => { void handleCopyWithToken('url'); }}
                    >
                      {copyTarget === 'url' ? (
                        <Check size={15} aria-hidden="true" />
                      ) : (
                        <Copy size={15} aria-hidden="true" />
                      )}
                      {copyTarget === 'url' ? 'Copied URL' : 'Copy URL'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn settings-primary-btn mcp-copy-btn"
                    onClick={() => { void handleCopyWithToken('config'); }}
                  >
                    {copyTarget === 'config' ? (
                      <Check size={16} aria-hidden="true" />
                    ) : (
                      <Copy size={16} aria-hidden="true" />
                    )}
                    {copyTarget === 'config' ? 'Copied' : 'Copy config'}
                  </button>
                </div>
              </div>
              <pre className="mcp-config-preview" aria-label="myOKR MCP config preview">
                <code>{previewSnippet.content}</code>
              </pre>
              {previewSnippet.secondaryContent && (
                <>
                  <div className="mcp-config-head">
                    <span className="mcp-config-caption">{previewSnippet.secondaryCaption}</span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => { void handleCopyWithToken('secondary'); }}
                    >
                      {copyTarget === 'secondary' ? (
                        <Check size={15} aria-hidden="true" />
                      ) : (
                        <Copy size={15} aria-hidden="true" />
                      )}
                      {copyTarget === 'secondary' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="mcp-config-preview" aria-label="myOKR MCP secondary snippet">
                    <code>{previewSnippet.secondaryContent}</code>
                  </pre>
                </>
              )}
              <p className="mcp-copy-help" aria-live="polite">
                {copyError
                  ? copyError
                  : copyTarget === 'config' || copyTarget === 'secondary'
                    ? 'Copied with your active access token.'
                    : copyTarget === 'url'
                      ? 'Copied endpoint URL.'
                      : setupMode === 'http'
                        ? 'Preview hides your real token. Clicking Copy config inserts the active token automatically.'
                        : 'Stdio proxy config contains no access token. Keep myOKR running (open or in the menu bar / tray) with Run local MCP server turned on.'}
              </p>
            </div>
          ) : (
            <div className="mcp-config-unavailable">
              Stdio proxy config is unavailable until the bundled myokr-mcp-stdio helper is present.
            </div>
          )}
        </section>
      </div>

      <div className="settings-col-rail">
        <section className="settings-panel-card" aria-labelledby="mcp-token-heading">
          <div className="panel-header-row">
            <h2 id="mcp-token-heading" className="panel-eyebrow">Access token</h2>
            <span className="mcp-local-badge">
              <ShieldCheck size={16} aria-hidden="true" /> Local only
            </span>
          </div>
          <p className="settings-row-desc">
            Protects your local HTTP MCP server. Stored in your OS keychain (never synced to
            Dropbox or Automerge).
          </p>
          <div className="mcp-token-box">
            <code className="mcp-token-value">
              {revealedToken ?? '••••••••••••••••••••••••••••••••'}
            </code>
          </div>
          {tokenError && <p className="settings-row-desc">{tokenError}</p>}
          <div className="mcp-token-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={!state.initialized}
              onClick={() => { void handleToggleReveal(); }}
            >
              {revealedToken ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
              {revealedToken ? 'Hide' : 'Reveal'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={!state.initialized}
              onClick={() => { void handleCopyWithToken('token'); }}
            >
              {copyTarget === 'token' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              {copyTarget === 'token' ? 'Copied' : 'Copy token'}
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost mcp-rotate-btn"
            disabled={!state.initialized || busy}
            onClick={() => setRotateOpen(true)}
          >
            <RotateCcw size={16} aria-hidden="true" /> Rotate token
          </button>
          <p className="mcp-card-footnote">
            Rotating takes effect immediately without restarting the server. Clients using the
            old token will need the updated config.
          </p>
        </section>

        <section className="settings-panel-card" aria-labelledby="mcp-access-heading">
          <h2 id="mcp-access-heading" className="panel-eyebrow">How access works</h2>
          <ol className="mcp-access-list">
            <li>HTTP URL mode serves all 30 MCP tools at {activeUrl} while myOKR is open or running in the menu bar.</li>
            <li>Read, write and delete permissions are enforced independently in real time.</li>
            <li>Delete access always resets to off whenever writes stop or myOKR restarts.</li>
            <li>Claude Desktop connects over stdio via the bundled proxy with no Node.js or token in config.</li>
          </ol>
        </section>
      </div>

      <ConfirmModal
        isOpen={rotateOpen}
        onClose={() => setRotateOpen(false)}
        onConfirm={() => { void handleRotateConfirm(); }}
        title="Rotate access token?"
        message={
          <>
            The previous token will stop working immediately for HTTP MCP requests. Copy the
            updated config or token into each connected AI client after rotating.
          </>
        }
        confirmText="Rotate token"
        cancelText="Cancel"
        danger={false}
      />
    </div>
  );
}
