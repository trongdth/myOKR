import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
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

export interface McpToolsCatalogProps {
  serverPhase: McpServerPhase;
  allowRead: boolean;
  allowWrite: boolean;
  deleteState: McpDeleteGateState;
  statusStale: boolean;
}

type CatalogFilter = 'all' | 'available' | McpToolAccess | 'prompts';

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

function stateDotVisible(state: McpToolRuntimeState): boolean {
  return state === 'active';
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

export default function McpToolsCatalog({
  serverPhase,
  allowRead,
  allowWrite,
  deleteState,
  statusStale,
}: McpToolsCatalogProps) {
  const [filter, setFilter] = useState<CatalogFilter>('all');
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const hasInteractedRef = useRef(false);

  const availability: McpToolAvailabilityInput = useMemo(
    () => ({ serverPhase, allowRead, allowWrite, deleteState }),
    [serverPhase, allowRead, allowWrite, deleteState],
  );

  const summary = useMemo(() => summarizeMcpCatalog(availability), [availability]);

  // Keep the availability pill visible across transient `stopping` transitions
  // so running -> stopping -> stopped stays on the same rows with zero 10->30->10 flash.
  const hasAvailabilityPill =
    serverPhase === 'running' ||
    serverPhase === 'stopped' ||
    serverPhase === 'starting' ||
    serverPhase === 'stopping';

  useEffect(() => {
    if (!hasAvailabilityPill && filter === 'available') {
      setFilter('all');
    }
  }, [hasAvailabilityPill, filter]);

  const activeFilter: CatalogFilter =
    !hasAvailabilityPill && filter === 'available' ? 'all' : filter;

  const normalizedQuery = query.trim().toLowerCase();
  const hasQuery = normalizedQuery.length > 0;
  const unknownSuffix = summary.hasUnknownDeleteCount ? '+' : '';

  const filteredTools = useMemo(() => {
    if (activeFilter === 'prompts') return [];
    return MCP_TOOL_CATALOG.filter((tool) => {
      if (activeFilter === 'read' || activeFilter === 'write' || activeFilter === 'delete') {
        if (tool.access !== activeFilter) return false;
      } else if (activeFilter === 'available') {
        if (getAccessPermissionState(tool.access, availability) !== 'permitted') return false;
      }
      return matchesCatalogQuery(tool, normalizedQuery);
    });
  }, [activeFilter, availability, normalizedQuery]);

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

  const groupedTools = useMemo(() => {
    const byDomain = new Map<McpToolDomain, McpToolCatalogEntry[]>();
    for (const domain of MCP_TOOL_DOMAINS) {
      byDomain.set(domain.id, []);
    }
    for (const tool of filteredTools) {
      byDomain.get(tool.domain)?.push(tool);
    }
    return MCP_TOOL_DOMAINS
      .map((meta) => {
        const items = byDomain.get(meta.id) ?? [];
        const domainAll = MCP_TOOL_CATALOG.filter((t) => t.domain === meta.id);
        let domainActive = 0;
        let domainUnknown = false;
        for (const t of domainAll) {
          const perm = getAccessPermissionState(t.access, availability);
          if (perm === 'permitted' && serverPhase === 'running') domainActive += 1;
          else if (perm === 'unknown') domainUnknown = true;
        }
        return {
          meta,
          items,
          totalInDomain: domainAll.length,
          activeInDomain: domainActive,
          hasUnknownInDomain: domainUnknown,
        };
      })
      .filter((group) => group.items.length > 0);
  }, [filteredTools, availability, serverPhase]);

  const crossFilterMatchCount = useMemo(() => {
    if (!hasQuery) return 0;
    const toolMatches = MCP_TOOL_CATALOG.filter((t) => matchesCatalogQuery(t, normalizedQuery)).length;
    const promptMatches = MCP_PROMPT_CATALOG.filter((p) => matchesCatalogQuery(p, normalizedQuery)).length;
    return toolMatches + promptMatches;
  }, [hasQuery, normalizedQuery]);

  const totalVisible = filteredTools.length + filteredPrompts.length;

  const badgeText = useMemo(() => {
    if (serverPhase === 'running') {
      return `${summary.activeTools}${unknownSuffix} / ${summary.totalTools} tools · ${summary.activePrompts} / ${summary.totalPrompts} prompts active`;
    }
    if (serverPhase === 'starting') {
      return `Starting · ${summary.permittedTools}${unknownSuffix} / ${summary.totalTools} tools`;
    }
    if (serverPhase === 'stopping') {
      return 'Stopping...';
    }
    return `${summary.totalTools} tools · ${summary.totalPrompts} prompts`;
  }, [serverPhase, summary, unknownSuffix]);

  const badgeActive =
    serverPhase === 'running' && (summary.activeTools > 0 || summary.activePrompts > 0);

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
      notes.push('Turn on Run local MCP server above to serve these tools to connected AI clients.');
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
    if (!hasInteractedRef.current) return '';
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
      return `Showing ${filteredTools.length} ${pluralize(filteredTools.length, 'tool', 'tools')} and ${filteredPrompts.length} ${pluralize(filteredPrompts.length, 'prompt', 'prompts')}`;
    }
    return `Showing ${filteredTools.length} of ${summary.totalTools} ${pluralize(summary.totalTools, 'tool', 'tools')}`;
  }, [
    hasQuery,
    activeFilter,
    totalVisible,
    crossFilterMatchCount,
    filteredPrompts.length,
    filteredTools.length,
    summary.totalPrompts,
    summary.totalTools,
  ]);

  const handleSelectFilter = (next: CatalogFilter) => {
    hasInteractedRef.current = true;
    setFilter(next);
  };

  const handleSearchChange = (value: string) => {
    hasInteractedRef.current = true;
    setQuery(value);
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && query.length > 0 && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      hasInteractedRef.current = true;
      setQuery('');
    }
  };

  const handleClearQuery = () => {
    hasInteractedRef.current = true;
    setQuery('');
    searchInputRef.current?.focus();
  };

  const handleShowAllTools = () => {
    hasInteractedRef.current = true;
    setFilter('all');
    searchInputRef.current?.focus();
  };

  const handleResetFilters = () => {
    hasInteractedRef.current = true;
    setFilter('all');
    setQuery('');
    searchInputRef.current?.focus();
  };

  const renderStatePill = (access: McpToolAccess, kind: 'tool' | 'prompt') => {
    const runtimeState = getToolRuntimeState(access, availability);
    const label = getToolStateLabel(runtimeState);
    const reason = getToolStateReason(access, availability, kind);
    return (
      <span
        className={`mcp-tool-state ${stateBadgeClass(runtimeState)}`}
        title={reason}
      >
        {stateDotVisible(runtimeState) && (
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
        <div className="mcp-tool-main">
          <div className="mcp-tool-head">
            <span className="mcp-tool-title">{tool.title}</span>
            <code className="mcp-tool-name">{tool.name}</code>
          </div>
          <p className="mcp-tool-summary">{tool.summary}</p>
          {tool.note && <p className="mcp-tool-note">{tool.note}</p>}
        </div>
        <div className="mcp-tool-meta">
          <span className={`mcp-access-badge is-${tool.access}`}>
            {ACCESS_LABEL[tool.access]}
          </span>
          {renderStatePill(tool.access, 'tool')}
        </div>
      </li>
    );
  };

  const renderPromptRow = (prompt: McpPromptCatalogEntry) => {
    const runtimeState = getToolRuntimeState(prompt.access, availability);
    const dimmed = runtimeState === 'blocked' || runtimeState === 'off';
    return (
      <li key={prompt.name} className={`mcp-tool-row${dimmed ? ' is-dimmed' : ''}`}>
        <div className="mcp-tool-main">
          <div className="mcp-tool-head">
            <span className="mcp-tool-title">{prompt.title}</span>
            <code className="mcp-tool-name">{prompt.name}</code>
          </div>
          <p className="mcp-tool-summary">{prompt.summary}</p>
        </div>
        <div className="mcp-tool-meta">
          <span className="mcp-access-badge is-read">Read</span>
          {renderStatePill(prompt.access, 'prompt')}
        </div>
      </li>
    );
  };

  const availabilityPillLabel =
    serverPhase === 'running'
      ? `Active (${summary.activeTools}${unknownSuffix})`
      : serverPhase === 'stopping'
        ? 'Stopping'
        : `On start (${summary.permittedTools}${unknownSuffix})`;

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
        <span className={`mcp-tools-count-badge${badgeActive ? ' is-active' : ''}`}>
          {badgeActive && <span className="mcp-tool-state-dot" aria-hidden="true" />}
          {badgeText}
        </span>
      </div>

      <div className="mcp-tools-intro">
        <p className="settings-card-intro">
          All {summary.totalTools} tools and {summary.totalPrompts} prompts are listed to connected
          clients over HTTP URL and the bundled stdio proxy; myOKR enforces your Read, Write, and
          Delete switches live on every call.
        </p>
        {secondaryNotes.map((note) => (
          <p key={note} className="settings-row-desc">
            {note}
          </p>
        ))}
      </div>

      <div className="mcp-tools-toolbar">
        <div
          className="mcp-tools-filter-pills"
          role="group"
          aria-label="Filter by access level"
        >
          <button
            type="button"
            className={`mcp-tools-filter-pill${activeFilter === 'all' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'all'}
            onClick={() => handleSelectFilter('all')}
          >
            All ({summary.totalTools})
          </button>
          {hasAvailabilityPill && (
            <button
              type="button"
              className={`mcp-tools-filter-pill${activeFilter === 'available' ? ' is-active' : ''}`}
              aria-pressed={activeFilter === 'available'}
              onClick={() => handleSelectFilter('available')}
            >
              {availabilityPillLabel}
            </button>
          )}
          <button
            type="button"
            className={`mcp-tools-filter-pill${activeFilter === 'read' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'read'}
            onClick={() => handleSelectFilter('read')}
          >
            Read ({summary.byAccess.read.total})
          </button>
          <button
            type="button"
            className={`mcp-tools-filter-pill${activeFilter === 'write' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'write'}
            onClick={() => handleSelectFilter('write')}
          >
            Write ({summary.byAccess.write.total})
          </button>
          <button
            type="button"
            className={`mcp-tools-filter-pill${activeFilter === 'delete' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'delete'}
            onClick={() => handleSelectFilter('delete')}
          >
            Delete ({summary.byAccess.delete.total})
          </button>
          <button
            type="button"
            className={`mcp-tools-filter-pill${activeFilter === 'prompts' ? ' is-active' : ''}`}
            aria-pressed={activeFilter === 'prompts'}
            onClick={() => handleSelectFilter('prompts')}
          >
            Prompts ({summary.totalPrompts})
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
            placeholder="Filter by tool name or purpose..."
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
                bridge) above to activate tools.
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
                {serverPhase === 'starting'
                  ? 'No tools are permitted for this start. Turn on Allow AI reads or Allow AI edits (write bridge) above.'
                  : 'No tools are enabled for the next start. Turn on Allow AI reads or Allow AI edits (write bridge) above.'}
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
                <span className="mcp-tools-group-title">
                  <DomainIcon domain={group.meta.id} />
                  {group.meta.label}
                </span>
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
                <span className="mcp-tools-group-title">
                  <MessageSquareText size={14} aria-hidden="true" />
                  Built-in prompts
                </span>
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
