import { memo, useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import {
  BarChart3,
  Clock,
  ListTodo,
  MessageSquareText,
  Search,
  X,
} from 'lucide-react';
import {
  getAccessPermissionState,
  getToolRuntimeState,
  getToolStateLabel,
  getToolStateReason,
  matchesCatalogQuery,
  MCP_PROMPT_CATALOG,
  MCP_TOOL_CATALOG,
  MCP_TOOL_DOMAINS,
  MCP_TOOLS_BY_DOMAIN,
  summarizeMcpCatalog,
  type McpDeleteGateState,
  type McpPromptCatalogEntry,
  type McpServerPhase,
  type McpToolAccess,
  type McpToolAvailabilityInput,
  type McpToolCatalogEntry,
  type McpToolDomain,
  type McpToolRuntimeState,
} from '../../lib/mcp-tool-catalog';

export type CatalogFilter = 'all' | 'available' | McpToolAccess | 'prompts';

export interface McpToolsCatalogProps {
  serverPhase: McpServerPhase;
  allowRead: boolean;
  allowWrite: boolean;
  deleteState: McpDeleteGateState;
  statusStale: boolean;
  filter: CatalogFilter;
  onFilterChange: (next: CatalogFilter) => void;
  query: string;
  onQueryChange: (next: string) => void;
  onManagePermissions?: () => void;
}

const ACCESS_LABEL: Record<McpToolAccess, string> = {
  read: 'Read',
  write: 'Write',
  delete: 'Delete',
};

function DomainIcon({ domain }: { domain: McpToolDomain }) {
  if (domain === 'focus') return <Clock size={14} aria-hidden="true" />;
  if (domain === 'plan') return <ListTodo size={14} aria-hidden="true" />;
  return <BarChart3 size={14} aria-hidden="true" />;
}

function stateBadgeClass(state: McpToolRuntimeState): string {
  if (state === 'active') return 'is-active';
  if (state === 'blocked') return 'is-blocked';
  if (state === 'ready') return 'is-ready';
  if (state === 'off') return 'is-off';
  if (state === 'starting' || state === 'stopping') return 'is-pending';
  return 'is-unknown';
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

function McpToolsCatalogInner({
  serverPhase,
  allowRead,
  allowWrite,
  deleteState,
  statusStale,
  filter,
  onFilterChange,
  query,
  onQueryChange,
  onManagePermissions,
}: McpToolsCatalogProps) {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const hasInteractedRef = useRef(false);

  const availability: McpToolAvailabilityInput = useMemo(
    () => ({ serverPhase, allowRead, allowWrite, deleteState }),
    [serverPhase, allowRead, allowWrite, deleteState],
  );

  const summary = useMemo(() => summarizeMcpCatalog(availability), [availability]);

  // Keep the availability tab visible across transient `stopping` transitions
  // so running -> stopping -> stopped stays on the same rows with zero 10->30->10 flash.
  const hasAvailabilityTab =
    serverPhase === 'running' ||
    serverPhase === 'stopped' ||
    serverPhase === 'starting' ||
    serverPhase === 'stopping';

  useEffect(() => {
    if (!hasAvailabilityTab && filter === 'available') {
      onFilterChange('all');
    }
  }, [hasAvailabilityTab, filter, onFilterChange]);

  const activeFilter: CatalogFilter =
    !hasAvailabilityTab && filter === 'available' ? 'all' : filter;

  const normalizedQuery = query.trim().toLowerCase();
  const hasQuery = normalizedQuery.length > 0;
  const unknownSuffix = summary.hasUnknownDeleteCount ? '+' : '';

  const groupedTools = useMemo(() => {
    if (activeFilter === 'prompts') return [];
    const groups: Array<{
      meta: (typeof MCP_TOOL_DOMAINS)[number];
      items: McpToolCatalogEntry[];
      totalInDomain: number;
      activeInDomain: number;
      hasUnknownInDomain: boolean;
    }> = [];

    for (let d = 0; d < MCP_TOOL_DOMAINS.length; d++) {
      const meta = MCP_TOOL_DOMAINS[d];
      const domainAll = MCP_TOOLS_BY_DOMAIN[meta.id];
      const items: McpToolCatalogEntry[] = [];
      let activeInDomain = 0;
      let hasUnknownInDomain = false;

      for (let i = 0; i < domainAll.length; i++) {
        const tool = domainAll[i];
        const perm = getAccessPermissionState(tool.access, availability);
        if (perm === 'permitted' && serverPhase === 'running') activeInDomain += 1;
        else if (perm === 'unknown') hasUnknownInDomain = true;

        if (activeFilter === 'read' || activeFilter === 'write' || activeFilter === 'delete') {
          if (tool.access !== activeFilter) continue;
        } else if (activeFilter === 'available') {
          if (perm !== 'permitted') continue;
        }
        if (!matchesCatalogQuery(tool, normalizedQuery)) continue;
        items.push(tool);
      }

      if (items.length > 0) {
        groups.push({
          meta,
          items,
          totalInDomain: domainAll.length,
          activeInDomain,
          hasUnknownInDomain,
        });
      }
    }
    return groups;
  }, [activeFilter, availability, normalizedQuery, serverPhase]);

  const filteredToolCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < groupedTools.length; i++) count += groupedTools[i].items.length;
    return count;
  }, [groupedTools]);

  const filteredPrompts = useMemo(() => {
    const includePrompts =
      activeFilter === 'prompts' ||
      (hasQuery && (activeFilter === 'all' || activeFilter === 'available'));
    if (!includePrompts) return [];
    return MCP_PROMPT_CATALOG.filter((prompt) => {
      if (activeFilter === 'available' && !allowRead) return false;
      return matchesCatalogQuery(prompt, normalizedQuery);
    });
  }, [activeFilter, hasQuery, allowRead, normalizedQuery]);

  const crossFilterMatchCount = useMemo(() => {
    if (!hasQuery) return 0;
    let count = 0;
    for (let i = 0; i < MCP_TOOL_CATALOG.length; i++) {
      if (matchesCatalogQuery(MCP_TOOL_CATALOG[i], normalizedQuery)) count += 1;
    }
    for (let i = 0; i < MCP_PROMPT_CATALOG.length; i++) {
      if (matchesCatalogQuery(MCP_PROMPT_CATALOG[i], normalizedQuery)) count += 1;
    }
    return count;
  }, [hasQuery, normalizedQuery]);

  const totalVisible = filteredToolCount + filteredPrompts.length;

  const isNarrowFilterOrSearch =
    hasQuery || (activeFilter !== 'all' && activeFilter !== 'available');

  const secondaryNotes = useMemo(() => {
    const notes: string[] = [];
    if (serverPhase === 'checking') {
      notes.push('Checking local MCP server status.');
    } else if (serverPhase === 'unknown') {
      notes.push('Local MCP server status is unavailable right now.');
    } else if (serverPhase === 'starting') {
      notes.push('Starting local MCP server with your selected permissions.');
    } else if (serverPhase === 'stopping') {
      notes.push('Stopping local MCP server.');
    } else if (serverPhase === 'stopped') {
      notes.push('Turn on Run local MCP server in Setup to serve these tools to connected AI clients.');
    }
    if (serverPhase === 'running' && !allowRead && allowWrite) {
      notes.push('Reads are off: active write tools return minimal ok/id receipts without returning stored data.');
    }
    if (summary.hasUnknownDeleteCount) {
      notes.push('Could not read write bridge status; delete tools are marked Unknown.');
    }
    if (statusStale) {
      notes.push('Status may be stale; counts reflect the last known server response.');
    }
    return notes;
  }, [statusStale, serverPhase, allowRead, allowWrite, summary.hasUnknownDeleteCount]);

  // Announce filter/search count changes politely without chattering on 2s status polls.
  const liveAnnouncement = useMemo(() => {
    if (!hasInteractedRef.current && !hasQuery && activeFilter === 'all') return '';
    if (!hasQuery && activeFilter === 'all') {
      return `Showing all ${summary.totalTools} tools`;
    }
    if (hasQuery && totalVisible === 0 && crossFilterMatchCount > 0 && activeFilter !== 'all') {
      return `No matches in this filter; ${crossFilterMatchCount} matching ${pluralize(crossFilterMatchCount, 'item', 'items')} found in other filters`;
    }
    if (activeFilter === 'prompts') {
      return `Showing ${filteredPrompts.length} of ${summary.totalPrompts} ${pluralize(summary.totalPrompts, 'prompt', 'prompts')}`;
    }
    if (hasQuery && filteredPrompts.length > 0) {
      return `Showing ${filteredToolCount} ${pluralize(filteredToolCount, 'tool', 'tools')} and ${filteredPrompts.length} ${pluralize(filteredPrompts.length, 'prompt', 'prompts')}`;
    }
    return `Showing ${filteredToolCount} of ${summary.totalTools} ${pluralize(summary.totalTools, 'tool', 'tools')}`;
  }, [
    hasQuery,
    activeFilter,
    totalVisible,
    crossFilterMatchCount,
    filteredPrompts.length,
    filteredToolCount,
    summary.totalPrompts,
    summary.totalTools,
  ]);

  const handleSelectFilter = (next: CatalogFilter) => {
    hasInteractedRef.current = true;
    onFilterChange(next);
  };

  const handleSearchChange = (value: string) => {
    hasInteractedRef.current = true;
    onQueryChange(value);
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && query.length > 0 && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      hasInteractedRef.current = true;
      onQueryChange('');
    }
  };

  const handleClearQuery = () => {
    hasInteractedRef.current = true;
    onQueryChange('');
    searchInputRef.current?.focus();
  };

  const handleShowAllTools = () => {
    hasInteractedRef.current = true;
    onFilterChange('all');
    searchInputRef.current?.focus();
  };

  const handleResetFilters = () => {
    hasInteractedRef.current = true;
    onFilterChange('all');
    onQueryChange('');
    searchInputRef.current?.focus();
  };

  const renderStateCell = (access: McpToolAccess, kind: 'tool' | 'prompt') => {
    const runtimeState = getToolRuntimeState(access, availability);
    const label = getToolStateLabel(runtimeState);
    const reason = getToolStateReason(access, availability, kind);
    return (
      <span
        className={`mcp-tool-state ${stateBadgeClass(runtimeState)}`}
        title={reason}
      >
        {runtimeState === 'active' && (
          <span className="mcp-tool-state-dot" aria-hidden="true" />
        )}
        {label}
        <span className="mcp-sr-only">: {reason}</span>
      </span>
    );
  };

  const renderToolRow = (tool: McpToolCatalogEntry) => {
    const runtimeState = getToolRuntimeState(tool.access, availability);
    const dimmed = runtimeState === 'blocked' || runtimeState === 'off';
    return (
      <li key={tool.name} className={`mcp-tool-row${dimmed ? ' is-dimmed' : ''}`}>
        <div className="mcp-tool-id-col">
          <span className="mcp-tool-title">{tool.title}</span>
          <code className="mcp-tool-name">{tool.name}</code>
        </div>
        <div className="mcp-tool-desc-col">
          <p className="mcp-tool-summary">{tool.summary}</p>
          {tool.note && <p className="mcp-tool-note">{tool.note}</p>}
        </div>
        <div className="mcp-tool-meta">
          <span className={`mcp-access-label is-${tool.access}`}>
            {ACCESS_LABEL[tool.access]}
          </span>
          {renderStateCell(tool.access, 'tool')}
        </div>
      </li>
    );
  };

  const renderPromptRow = (prompt: McpPromptCatalogEntry) => {
    const runtimeState = getToolRuntimeState(prompt.access, availability);
    const dimmed = runtimeState === 'blocked' || runtimeState === 'off';
    return (
      <li key={prompt.name} className={`mcp-tool-row${dimmed ? ' is-dimmed' : ''}`}>
        <div className="mcp-tool-id-col">
          <span className="mcp-tool-title">{prompt.title}</span>
          <code className="mcp-tool-name">{prompt.name}</code>
        </div>
        <div className="mcp-tool-desc-col">
          <p className="mcp-tool-summary">{prompt.summary}</p>
        </div>
        <div className="mcp-tool-meta">
          <span className="mcp-access-label is-read">Read</span>
          {renderStateCell(prompt.access, 'prompt')}
        </div>
      </li>
    );
  };

  const availabilityLabel =
    serverPhase === 'running'
      ? 'Active'
      : serverPhase === 'stopping'
        ? 'Stopping'
        : 'On start';
  const availabilityCount =
    serverPhase === 'running'
      ? `${summary.activeTools}${unknownSuffix}`
      : serverPhase === 'stopping'
        ? null
        : `${summary.permittedTools}${unknownSuffix}`;

  return (
    <section
      id="mcp-tools-catalog"
      className="settings-panel-card mcp-tools-card"
      aria-labelledby="mcp-tools-heading"
    >
      <div className="panel-header-row mcp-tools-header">
        <h2 id="mcp-tools-heading" tabIndex={-1} className="panel-eyebrow mcp-tools-heading">
          Supported MCP tools &amp; prompts
        </h2>
        {onManagePermissions && (
          <button
            type="button"
            className="mcp-link-action"
            onClick={onManagePermissions}
          >
            Manage permissions
          </button>
        )}
      </div>

      <div className="mcp-tools-intro">
        <p className="settings-card-intro">
          All {summary.totalTools} tools and {summary.totalPrompts} prompts are listed to connected
          clients; myOKR enforces your Read, Write, and Delete switches live on every call.
        </p>
        {secondaryNotes.map((note) => (
          <p key={note} className="settings-row-desc">
            {note}
          </p>
        ))}
      </div>

      <div className="mcp-tools-toolbar">
        <div
          className="mcp-tools-tabs"
          role="group"
          aria-label="Filter by access level"
        >
          <button
            type="button"
            className={`mcp-tools-tab${activeFilter === 'all' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'all'}
            onClick={() => handleSelectFilter('all')}
          >
            <span>All</span>{' '}
            <span className="mcp-tools-tab-count">{summary.totalTools}</span>
          </button>
          {hasAvailabilityTab && (
            <button
              type="button"
              className={`mcp-tools-tab${activeFilter === 'available' ? ' is-active' : ''}`}
              aria-pressed={activeFilter === 'available'}
              onClick={() => handleSelectFilter('available')}
            >
              <span>{availabilityLabel}</span>
              {availabilityCount !== null && (
                <>
                  {' '}
                  <span className="mcp-tools-tab-count">{availabilityCount}</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className={`mcp-tools-tab${activeFilter === 'read' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'read'}
            onClick={() => handleSelectFilter('read')}
          >
            <span>Read</span>{' '}
            <span className="mcp-tools-tab-count">{summary.byAccess.read.total}</span>
          </button>
          <button
            type="button"
            className={`mcp-tools-tab${activeFilter === 'write' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'write'}
            onClick={() => handleSelectFilter('write')}
          >
            <span>Write</span>{' '}
            <span className="mcp-tools-tab-count">{summary.byAccess.write.total}</span>
          </button>
          <button
            type="button"
            className={`mcp-tools-tab${activeFilter === 'delete' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'delete'}
            onClick={() => handleSelectFilter('delete')}
          >
            <span>Delete</span>{' '}
            <span className="mcp-tools-tab-count">{summary.byAccess.delete.total}</span>
          </button>
          <button
            type="button"
            className={`mcp-tools-tab${activeFilter === 'prompts' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'prompts'}
            onClick={() => handleSelectFilter('prompts')}
          >
            <span>Prompts</span>{' '}
            <span className="mcp-tools-tab-count">{summary.totalPrompts}</span>
          </button>
        </div>

        <div className="mcp-tools-search">
          <Search size={14} className="mcp-tools-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            autoComplete="off"
            spellCheck={false}
            className="mcp-tools-search-input"
            aria-label="Filter MCP tools and prompts"
            placeholder="Filter by name or purpose..."
            value={query}
            onChange={(e) => handleSearchChange(e.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="mcp-tools-search-clear"
              aria-label="Clear tool filter"
              onClick={handleClearQuery}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <span className="mcp-sr-only" aria-live="polite">
        {liveAnnouncement}
      </span>

      {activeFilter === 'available' && summary.hasUnknownDeleteCount && (
        <p className="mcp-tools-unknown-note">
          {summary.byAccess.delete.total} delete tools are not included in this view while write
          bridge status is unavailable.
        </p>
      )}

      {totalVisible === 0 ? (
        <div className="mcp-tools-empty">
          {hasQuery ? (
            <>
              <p className="settings-row-desc">
                No{' '}
                {activeFilter === 'prompts'
                  ? 'prompts'
                  : activeFilter === 'all' || activeFilter === 'available'
                    ? 'tools or prompts'
                    : 'tools'}{' '}
                match &ldquo;{query.trim()}&rdquo;.
                {activeFilter !== 'all' && crossFilterMatchCount > 0 && (
                  <>
                    {' '}
                    {crossFilterMatchCount} matching{' '}
                    {pluralize(crossFilterMatchCount, 'item', 'items')} found in other filters.
                  </>
                )}
              </p>
              {activeFilter !== 'all' && crossFilterMatchCount > 0 ? (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={handleShowAllTools}
                >
                  Search all tools &amp; prompts
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={handleResetFilters}
                >
                  Reset filters
                </button>
              )}
            </>
          ) : activeFilter === 'available' && serverPhase === 'running' ? (
            <>
              <p className="settings-row-desc">
                No tools are active right now. Turn on Allow AI reads or Allow AI edits (write
                bridge) in Setup to activate tools.
              </p>
              <button
                type="button"
                className="btn-ghost"
                onClick={handleShowAllTools}
              >
                Show all tools
              </button>
            </>
          ) : (
            <>
              <p className="settings-row-desc">
                {serverPhase === 'stopping'
                  ? 'Stopping local MCP server.'
                  : serverPhase === 'starting'
                    ? 'No tools are permitted for this start. Turn on Allow AI reads or Allow AI edits (write bridge) in Setup.'
                    : 'No tools are enabled for the next start. Turn on Allow AI reads or Allow AI edits (write bridge) in Setup.'}
              </p>
              <button
                type="button"
                className="btn-ghost"
                onClick={handleShowAllTools}
              >
                Show all tools
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="mcp-tools-list">
          {groupedTools.map((group) => (
            <div key={group.meta.id} className="mcp-tools-group">
              <div className="mcp-tools-group-header">
                <h3 className="mcp-tools-group-title">
                  <DomainIcon domain={group.meta.id} />
                  {group.meta.label}
                </h3>
                <span className="mcp-tools-group-count">
                  {serverPhase === 'running' && !isNarrowFilterOrSearch
                    ? `${group.activeInDomain}${group.hasUnknownInDomain ? '+' : ''}/${group.totalInDomain} active`
                    : `${group.items.length} of ${group.totalInDomain}`}
                </span>
              </div>
              <ul className="mcp-tools-rows" aria-label={group.meta.label}>
                {group.items.map(renderToolRow)}
              </ul>
            </div>
          ))}

          {filteredPrompts.length > 0 && (
            <div className="mcp-tools-group">
              <div className="mcp-tools-group-header">
                <h3 className="mcp-tools-group-title">
                  <MessageSquareText size={14} aria-hidden="true" />
                  Built-in prompts
                </h3>
                <span className="mcp-tools-group-count">
                  {serverPhase === 'running' && !isNarrowFilterOrSearch
                    ? `${summary.activePrompts}/${summary.totalPrompts} active`
                    : `${filteredPrompts.length} of ${summary.totalPrompts}`}
                </span>
              </div>
              <ul className="mcp-tools-rows" aria-label="Built-in prompts">
                {filteredPrompts.map(renderPromptRow)}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default memo(McpToolsCatalogInner);
