import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react';
import ConfirmModal from './ConfirmModal';
import { Select } from './shared/Select';
import { copyTextToClipboard } from '../lib/clipboard';
import {
  refreshMcpBridgeStatus,
  refreshMcpRuntimeInfo,
  rotateMcpToken,
  setMcpDeleteEnabled,
  setWriteBridgeEnabled,
  STATUS_POLL_MS,
  useMcpBridgeController,
} from '../lib/mcp-bridge-controller';
import {
  buildMyokrConfigEntry,
  getMcpSetupPresets,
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

function serverStatus(runtimeError: string | null, available: boolean | undefined): 'checking' | 'missing' | 'error' | 'ready' {
  if (runtimeError) return 'error';
  if (available === undefined) return 'checking';
  return available ? 'ready' : 'missing';
}

export default function McpSettingsApp() {
  const state = useMcpBridgeController();
  const [presetId, setPresetId] = useState<McpSetupPresetId>('claude-desktop');
  const [copyResult, setCopyResult] = useState<'idle' | 'copied' | 'error'>('idle');
  const [copyError, setCopyError] = useState<string | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const copyTimer = useRef<number | null>(null);

  const platform = state.runtime?.platform ?? null;
  const presets = useMemo(() => getMcpSetupPresets(platform), [platform]);
  const preset = presets.find((item) => item.id === presetId) ?? presets[0];
  const launch = state.runtime?.available ? state.runtime.launch : null;
  const configEntry = useMemo(
    () => (launch ? buildMyokrConfigEntry(launch) : ''),
    [launch],
  );
  const running = state.bridge?.running === true;
  const status = serverStatus(state.runtimeError, state.runtime?.available);
  const pending = state.pending !== null;
  const controlDisabled = !state.initialized || pending || !state.bridge;

  useEffect(() => {
    void refreshMcpRuntimeInfo();
  }, []);

  useEffect(() => {
    if (!running) return;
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
  }, [running]);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const handleCopy = async () => {
    if (!launch) return;
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    try {
      await copyTextToClipboard(configEntry);
      setCopyResult('copied');
      setCopyError(null);
      copyTimer.current = window.setTimeout(() => {
        setCopyResult('idle');
        copyTimer.current = null;
      }, 2_000);
    } catch (err) {
      setCopyResult('error');
      setCopyError(err instanceof Error ? err.message : 'Could not write to the clipboard.');
    }
  };

  const runtimeBadgeText =
    status === 'ready'
      ? 'Server available'
      : status === 'missing'
        ? 'Server not found'
        : status === 'error'
          ? 'Status unavailable'
          : 'Checking';

  const bridgeStatusText =
    state.pending === 'start'
      ? 'Starting write bridge'
      : state.pending === 'stop'
        ? 'Stopping write bridge'
        : running
          ? 'Write bridge listening'
          : 'Write bridge off';

  return (
    <div className="settings-grid-body mcp-settings">
      <div className="settings-col-main">
        {state.error && (
          <div className="settings-error-banner" role="alert">
            {state.error}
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
        {state.notice && (
          <div className="mcp-notice" role="status">
            {state.notice}
          </div>
        )}

        <section className="settings-panel-card" aria-labelledby="mcp-server-heading">
          <div className="panel-header-row">
            <h2 id="mcp-server-heading" className="panel-eyebrow">Local MCP server</h2>
            <span className={`mcp-runtime-badge is-${status}`}>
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
                The bundled MCP server is missing from this installation. Reinstall myOKR to
                restore it. Already configured AI clients will reconnect after the server is back.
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
              Connect Claude Desktop, Cursor, Antigravity or another MCP client to your local
              myOKR data. AI clients can read your goals and reviews even when myOKR is closed.
            </p>
          )}

          <div className="mcp-bridge-state" aria-live="polite">
            <span className={`mcp-bridge-dot${running ? ' is-on' : ''}`} aria-hidden="true" />
            <div className="mcp-bridge-copy">
              <span className="settings-row-title">{bridgeStatusText}</span>
              {running && (
                <span className="settings-row-desc">
                  {state.bridge?.lastRequestEpochMs
                    ? formatLastRequest(state.bridge.lastRequestEpochMs)
                    : 'Waiting for a request'}
                  {state.statusStale ? ' · Status may be stale' : ''}
                </span>
              )}
              {!running && state.initialized && (
                <span className="settings-row-desc">
                  AI clients can read from disk. Editing goals, reviews and plans needs the write
                  bridge.
                </span>
              )}
            </div>
          </div>

          <div className="settings-switch-list">
            <div className="settings-switch-row">
              <div className="settings-switch-copy">
                <span className="settings-row-title">Allow AI edits (local write bridge)</span>
                <span className="settings-row-desc">
                  When off, AI clients can read goals and reviews but cannot create or edit data.
                  Enabling it remembers the choice for the next launch.
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Allow AI edits (local write bridge)"
                aria-checked={running}
                className={`toggle-switch${running ? ' on' : ''}`}
                disabled={controlDisabled}
                onClick={() => { void setWriteBridgeEnabled(!running); }}
              />
            </div>

            <div className={`settings-switch-row mcp-delete-row${running ? '' : ' is-disabled'}`}>
              <div className="settings-switch-copy">
                <span className="settings-row-title">Allow AI to delete items</span>
                <span className="settings-row-desc">
                  {running
                    ? 'Deletes still need explicit confirmation from the AI client. This resets to off every time the bridge starts.'
                    : 'Turn on the write bridge to choose this. Delete access is never kept between sessions.'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Allow AI to delete items"
                aria-checked={running && state.bridge?.deleteEnabled === true}
                className={`toggle-switch${running && state.bridge?.deleteEnabled ? ' on' : ''}`}
                disabled={!running || pending}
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

          <div className="mcp-preset-row">
            <span className="mcp-preset-label">AI client</span>
            <div>
              <Select<McpSetupPresetId>
                options={presets.map((item) => ({ value: item.id, label: item.label }))}
                value={preset.id}
                onChange={setPresetId}
                ariaLabel="AI client preset"
              />
            </div>
          </div>

          <div className="mcp-preset-copy">
            <p className="settings-row-desc">{preset.instructions}</p>
            {preset.configLocation && (
              <p className="settings-row-desc">
                Common config location: <code className="mcp-path">{preset.configLocation}</code>
              </p>
            )}
          </div>

          {launch ? (
            <div className="mcp-config-block">
              <div className="mcp-config-head">
                <span className="mcp-config-caption">Add this entry inside <code>mcpServers</code></span>
                <button
                  type="button"
                  className="btn settings-primary-btn mcp-copy-btn"
                  onClick={() => { void handleCopy(); }}
                >
                  {copyResult === 'copied' ? (
                    <Check size={16} aria-hidden="true" />
                  ) : (
                    <Copy size={16} aria-hidden="true" />
                  )}
                  {copyResult === 'copied' ? 'Copied' : 'Copy config'}
                </button>
              </div>
              <pre className="mcp-config-preview" aria-label="myOKR MCP config entry">
                <code>{configEntry}</code>
              </pre>
              <p className="mcp-copy-help" aria-live="polite">
                {copyResult === 'error'
                  ? (copyError ?? 'Could not copy the config.')
                  : copyResult === 'copied'
                    ? 'Copied. Paste it into your client config, keeping any existing servers.'
                    : 'Keep your existing servers. If myokr is already present, replace only that entry.'}
              </p>
            </div>
          ) : (
            <div className="mcp-config-unavailable">
              Config is unavailable until the bundled MCP server is present.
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
            Each bridge session uses a random token kept in a private local file. It is never
            shown here, copied into client config, or synced to Dropbox.
          </p>
          <p className="settings-row-desc">
            Rotating it changes the token for new requests without editing your client config.
          </p>
          <button
            type="button"
            className="btn btn-ghost mcp-rotate-btn"
            disabled={!running || pending}
            onClick={() => setRotateOpen(true)}
          >
            <RotateCcw size={16} aria-hidden="true" /> Rotate token
          </button>
          <p className="mcp-card-footnote">
            {running
              ? 'Available while the write bridge is on.'
              : 'Turn on the write bridge to rotate the token.'}
          </p>
        </section>

        <section className="settings-panel-card" aria-labelledby="mcp-access-heading">
          <h2 id="mcp-access-heading" className="panel-eyebrow">How access works</h2>
          <ol className="mcp-access-list">
            <li>Read-only tools read your local myOKR data directly. They work with the bridge off and while myOKR is closed.</li>
            <li>Edits go through the running myOKR app only while the write bridge is on.</li>
            <li>Delete access is a separate choice you make again in every session.</li>
            <li>myOKR only gives you config to copy. It never changes another app's files.</li>
          </ol>
        </section>
      </div>

      <ConfirmModal
        isOpen={rotateOpen}
        onClose={() => setRotateOpen(false)}
        onConfirm={() => { void rotateMcpToken(); }}
        title="Rotate access token?"
        message={
          <>
            New requests will need the new token. AI clients read the current token from the
            local file and may retry automatically. Requests already in progress may still
            finish with the old token.
          </>
        }
        confirmText="Rotate token"
        cancelText="Cancel"
        danger={false}
      />
    </div>
  );
}
