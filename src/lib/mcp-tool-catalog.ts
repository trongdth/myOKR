// Pure ES2020 catalog of myOKR MCP tools and built-in prompts.
// Intentionally free of DOM, Node, React, Zod, and @modelcontextprotocol/sdk imports
// so Settings > AI & MCP renders live capabilities without breaking lazy loading.
// Parity with live tools/list and prompts/list is enforced by tools-parity.test.ts
// and tests/mcp-inapp-engine.spec.ts.

export type McpToolDomain = 'focus' | 'plan' | 'analytics';
export type McpToolAccess = 'read' | 'write' | 'delete';
export type McpServerPhase =
  | 'checking'
  | 'unknown'
  | 'starting'
  | 'stopping'
  | 'running'
  | 'stopped';
export type McpDeleteGateState = 'enabled' | 'disabled' | 'unknown';
export type McpPermissionState = 'permitted' | 'denied' | 'unknown';
export type McpToolRuntimeState =
  | 'active'
  | 'blocked'
  | 'ready'
  | 'off'
  | 'starting'
  | 'stopping'
  | 'unknown';

export interface McpToolAvailabilityInput {
  serverPhase: McpServerPhase;
  allowRead: boolean;
  allowWrite: boolean;
  deleteState: McpDeleteGateState;
}

export interface McpToolDomainMeta {
  id: McpToolDomain;
  label: string;
}

export interface McpToolCatalogEntry {
  name: string;
  title: string;
  domain: McpToolDomain;
  access: McpToolAccess;
  summary: string;
  note?: string;
  requiresDeleteForSubActions?: boolean;
}

export interface McpPromptCatalogEntry {
  name: string;
  title: string;
  summary: string;
  access: 'read';
}

export interface McpAccessCountSummary {
  total: number;
  permitted: number;
  active: number;
  unknown: boolean;
}

export interface McpCatalogSummary {
  totalTools: number;
  permittedTools: number;
  activeTools: number;
  hasUnknownDeleteCount: boolean;
  totalPrompts: number;
  permittedPrompts: number;
  activePrompts: number;
  byAccess: Record<McpToolAccess, McpAccessCountSummary>;
}

export const MCP_TOOL_DOMAINS: readonly McpToolDomainMeta[] = [
  { id: 'focus', label: 'Focus & habits' },
  { id: 'plan', label: 'Plan & OKRs' },
  { id: 'analytics', label: 'Progress & weekly review' },
];

export const MCP_TOOL_CATALOG: readonly McpToolCatalogEntry[] = [
  // Focus & habits (7: 2 read, 4 write, 1 delete)
  {
    name: 'focus_get_day_plan',
    title: 'Get Focus Day Plan',
    domain: 'focus',
    access: 'read',
    summary:
      'Returns the NOW task, Up Next queue, daily Pomodoro budget, active cycle, One change commitment, and last week review status.',
  },
  {
    name: 'focus_list_habits',
    title: 'List Focus Habits',
    domain: 'focus',
    access: 'read',
    summary:
      'Lists habits with streaks, the Monday to Sunday tick matrix, rolling consistency stats, and linked habit key results.',
  },
  {
    name: 'focus_update_day_plan',
    title: 'Update Focus Day Plan',
    domain: 'focus',
    access: 'write',
    summary:
      'Reorders, pins, adds, or skips tasks in today\'s manual Day plan queue while respecting any running focus task by default.',
    note:
      'Resetting today\'s manual plan (action "reset_auto") also requires Allow AI to delete items and confirmation.',
    requiresDeleteForSubActions: true,
  },
  {
    name: 'focus_create_habit',
    title: 'Create Habit',
    domain: 'focus',
    access: 'write',
    summary: 'Creates a new daily habit to track in Focus.',
  },
  {
    name: 'focus_update_habit',
    title: 'Update Habit',
    domain: 'focus',
    access: 'write',
    summary: 'Updates a habit\'s name or lifecycle status (want to form, in progress, or formed).',
  },
  {
    name: 'focus_set_habit_tick',
    title: 'Set Habit Tick',
    domain: 'focus',
    access: 'write',
    summary: 'Marks or clears a habit completion tick for today or a past date (rejects future dates).',
  },
  {
    name: 'focus_delete_habit',
    title: 'Delete Habit',
    domain: 'focus',
    access: 'delete',
    summary:
      'Deletes a habit and converts linked habit key results back to manual mode while keeping their recorded tick count.',
  },

  // Plan & OKRs (16: 4 read, 8 write, 4 delete)
  {
    name: 'plan_list_tasks',
    title: 'List Plan Tasks',
    domain: 'plan',
    access: 'read',
    summary:
      'Lists active, done, or all tasks with cycle, bucket, Eisenhower priority, key result, and search filters plus Notes previews.',
  },
  {
    name: 'plan_get_task',
    title: 'Get Task Detail',
    domain: 'plan',
    access: 'read',
    summary:
      'Returns full details for one task, including Markdown notes, checklist todos, comments, and linked OKR metadata.',
  },
  {
    name: 'plan_list_cycles',
    title: 'List OKR Cycles',
    domain: 'plan',
    access: 'read',
    summary:
      'Lists OKR cycles newest-first with exclusive week spans, objective and key result counts, and current cycle flags.',
  },
  {
    name: 'plan_list_objectives',
    title: 'List Cycle Objectives & Key Results',
    domain: 'plan',
    access: 'read',
    summary:
      'Lists objectives and nested key results for a cycle with derived progress values, pace status, confidence, and open task counts.',
  },
  {
    name: 'plan_create_task',
    title: 'Create Plan Task',
    domain: 'plan',
    access: 'write',
    summary:
      'Creates a task with optional bucket, Eisenhower category, due date, Pomodoro estimate, key result link, notes, and checklist todos.',
  },
  {
    name: 'plan_update_task',
    title: 'Update Plan Task',
    domain: 'plan',
    access: 'write',
    summary:
      'Updates task fields, notes, completion state, checklist todos, and comments in place with optional concurrency checks.',
    note:
      'Removing checklist items or comments also requires Allow AI to delete items and confirmation.',
    requiresDeleteForSubActions: true,
  },
  {
    name: 'plan_delete_task',
    title: 'Delete Plan Task',
    domain: 'plan',
    access: 'delete',
    summary:
      'Deletes a task that has no logged Pomodoro focus history (refuses tasks with completed pomodoros or session history references).',
  },
  {
    name: 'plan_create_cycle',
    title: 'Ensure OKR Cycle for Month',
    domain: 'plan',
    access: 'write',
    summary: 'Creates an OKR cycle for a month and year, or returns the existing cycle if one already exists.',
  },
  {
    name: 'plan_clone_cycle',
    title: 'Clone Cycle Objectives & Key Results',
    domain: 'plan',
    access: 'write',
    summary: 'Copies objectives and key results from a source cycle into an empty target month and year.',
  },
  {
    name: 'plan_delete_cycle',
    title: 'Delete Empty OKR Cycle',
    domain: 'plan',
    access: 'delete',
    summary:
      'Deletes an empty future OKR cycle that is not today\'s active Day plan cycle and has no weekly reviews.',
  },
  {
    name: 'plan_create_objective',
    title: 'Create Objective',
    domain: 'plan',
    access: 'write',
    summary: 'Creates a new Objective inside an existing OKR cycle with optional description and reward.',
  },
  {
    name: 'plan_update_objective',
    title: 'Update Objective',
    domain: 'plan',
    access: 'write',
    summary: 'Updates an Objective\'s title, description, or reward (or clears description and reward).',
  },
  {
    name: 'plan_delete_objective',
    title: 'Delete Objective',
    domain: 'plan',
    access: 'delete',
    summary:
      'Deletes an Objective (optionally cascading its child key results) and clears task links to removed key results.',
  },
  {
    name: 'plan_create_key_result',
    title: 'Create Key Result',
    domain: 'plan',
    access: 'write',
    summary:
      'Creates a Key Result under an Objective with tracking mode, target value, unit, optional habit link, and confidence.',
  },
  {
    name: 'plan_update_key_result',
    title: 'Update Key Result',
    domain: 'plan',
    access: 'write',
    summary:
      'Updates a Key Result\'s title, target, manual current value, tracking mode, habit link, or confidence (blocks manual edits on derived KRs).',
  },
  {
    name: 'plan_delete_key_result',
    title: 'Delete Key Result',
    domain: 'plan',
    access: 'delete',
    summary: 'Deletes a Key Result and clears task links that referenced it.',
  },

  // Progress & weekly review (7: 4 read, 2 write, 1 delete)
  {
    name: 'analytics_get_focus_summary',
    title: 'Get Focus Summary Analytics',
    domain: 'analytics',
    access: 'read',
    summary:
      'Returns today\'s focus vs budget, streak, rolling 1 to 90 day metrics, best time to focus windows, and objective focus breakdown.',
  },
  {
    name: 'analytics_get_cycle_pace',
    title: 'Get Cycle Pace & Trajectory',
    domain: 'analytics',
    access: 'read',
    summary:
      'Returns cycle pace marker, rollup progress, projected landing, worst-objective callout, unlinked sessions, and trajectory data.',
  },
  {
    name: 'analytics_list_weekly_reviews',
    title: 'List Weekly Reviews by Cycle',
    domain: 'analytics',
    access: 'read',
    summary:
      'Lists weekly review status across cycles (reviewed, draft, or none) with scored KR counts and One change commitments.',
  },
  {
    name: 'analytics_get_week_review_context',
    title: 'Get Weekly Review Context',
    domain: 'analytics',
    access: 'read',
    summary:
      'Returns Week at a glance, KR moves, unlinked sessions, at-risk streaks, suggested reflection prompts, and any existing draft or review.',
  },
  {
    name: 'analytics_save_review_draft',
    title: 'Save Weekly Review Draft',
    domain: 'analytics',
    access: 'write',
    summary:
      'Saves or merges entries and reflection answers into a draft weekly review (never finishes a review or overwrites a completed one).',
  },
  {
    name: 'analytics_delete_review_draft',
    title: 'Delete Weekly Review Draft',
    domain: 'analytics',
    access: 'delete',
    summary: 'Deletes an unfinished draft weekly review for a given Monday week start (completed reviews are protected).',
  },
  {
    name: 'analytics_link_unlinked_tasks',
    title: 'Link Unlinked Tasks to Key Results',
    domain: 'analytics',
    access: 'write',
    summary:
      'Links tasks that do not yet have a valid key result inside the target cycle without reassigning already-linked tasks.',
  },
];

export const MCP_PROMPT_CATALOG: readonly McpPromptCatalogEntry[] = [
  {
    name: 'weekly-review-coach',
    title: 'Weekly Review Coach',
    summary:
      'Guides you through Week at a glance, scoring key results, and drafting a One change commitment using live review context and cycle pace.',
    access: 'read',
  },
  {
    name: 'plan-my-day',
    title: 'Plan My Day',
    summary:
      'Builds a realistic NOW task and Up Next sequence within today\'s remaining Pomodoro budget using your Day plan, pace, and habits.',
    access: 'read',
  },
  {
    name: 'diagnose-behind-pace',
    title: 'Diagnose Behind-Pace Objectives',
    summary:
      'Explains why the lagging objective or key result trails the cycle pace marker and suggests concrete next tasks to recover.',
    access: 'read',
  },
];

/**
 * Mirrors Rust's permission enforcement in `mcp_http.rs`:
 * - Read tools and `prompts/get` check `allowRead`.
 * - Write tools check `allowWrite`.
 * - Delete tools short-circuit to denied whenever `allowWrite` is false,
 *   otherwise depend on the write bridge's session-only delete gate.
 */
export function getAccessPermissionState(
  access: McpToolAccess,
  input: Pick<McpToolAvailabilityInput, 'allowRead' | 'allowWrite' | 'deleteState'>,
): McpPermissionState {
  if (access === 'read') return input.allowRead ? 'permitted' : 'denied';
  if (access === 'write') return input.allowWrite ? 'permitted' : 'denied';
  if (!input.allowWrite) return 'denied';
  if (input.deleteState === 'unknown') return 'unknown';
  return input.deleteState === 'enabled' ? 'permitted' : 'denied';
}

export function getToolRuntimeState(
  access: McpToolAccess,
  input: McpToolAvailabilityInput,
): McpToolRuntimeState {
  if (input.serverPhase === 'checking' || input.serverPhase === 'unknown') return 'unknown';
  if (input.serverPhase === 'starting') return 'starting';
  if (input.serverPhase === 'stopping') return 'stopping';

  const perm = getAccessPermissionState(access, input);
  if (perm === 'unknown') return 'unknown';
  if (input.serverPhase === 'running') {
    return perm === 'permitted' ? 'active' : 'blocked';
  }
  return perm === 'permitted' ? 'ready' : 'off';
}

export function getToolStateLabel(state: McpToolRuntimeState): string {
  if (state === 'active') return 'Active';
  if (state === 'blocked' || state === 'off') return 'Off';
  if (state === 'ready') return 'On start';
  if (state === 'starting') return 'Starting';
  if (state === 'stopping') return 'Stopping';
  return 'Unknown';
}

export function getToolStateReason(
  access: McpToolAccess,
  input: McpToolAvailabilityInput,
  kind: 'tool' | 'prompt' = 'tool',
): string {
  const item = kind === 'prompt' ? 'prompt' : 'tool';
  if (input.serverPhase === 'checking') {
    return 'Checking local MCP server status.';
  }
  if (input.serverPhase === 'unknown') {
    return 'Local MCP server status is unavailable right now.';
  }
  if (input.serverPhase === 'starting') {
    const perm = getAccessPermissionState(access, input);
    if (perm === 'permitted') return `Starting local MCP server; this ${item} will be active once ready.`;
    if (perm === 'unknown') return 'Starting local MCP server; delete permission status is unavailable.';
    return `Starting local MCP server; this ${item} stays off under your current permissions.`;
  }
  if (input.serverPhase === 'stopping') {
    return 'Stopping local MCP server.';
  }

  const perm = getAccessPermissionState(access, input);
  if (perm === 'unknown') {
    return 'Could not read write bridge status to verify whether delete access is enabled.';
  }

  if (input.serverPhase === 'running') {
    if (perm === 'permitted') {
      return `Active now. Connected clients can call this ${item}.`;
    }
    if (access === 'read') return 'Off: turn on Allow AI reads to enable.';
    if (access === 'write') return 'Off: turn on Allow AI edits (write bridge) to enable.';
    if (!input.allowWrite) {
      return 'Off: turn on Allow AI edits (write bridge), then Allow AI to delete items.';
    }
    return 'Off: turn on Allow AI to delete items to enable.';
  }

  if (perm === 'permitted') {
    return `Will turn on when you start the local MCP server.`;
  }
  if (access === 'read') return 'Off: turn on Allow AI reads, then start the local MCP server.';
  if (access === 'write') {
    return 'Off: turn on Allow AI edits (write bridge), then start the local MCP server.';
  }
  if (!input.allowWrite) {
    return 'Off: turn on Allow AI edits (write bridge), start the server, then turn on Allow AI to delete items.';
  }
  return 'Off: start the local MCP server, then turn on Allow AI to delete items.';
}

export function summarizeMcpCatalog(input: McpToolAvailabilityInput): McpCatalogSummary {
  const byAccess: Record<McpToolAccess, McpAccessCountSummary> = {
    read: { total: 0, permitted: 0, active: 0, unknown: false },
    write: { total: 0, permitted: 0, active: 0, unknown: false },
    delete: { total: 0, permitted: 0, active: 0, unknown: false },
  };

  for (let i = 0; i < MCP_TOOL_CATALOG.length; i++) {
    const tool = MCP_TOOL_CATALOG[i];
    const bucket = byAccess[tool.access];
    bucket.total += 1;
    const perm = getAccessPermissionState(tool.access, input);
    if (perm === 'permitted') {
      bucket.permitted += 1;
      if (input.serverPhase === 'running') bucket.active += 1;
    } else if (perm === 'unknown') {
      bucket.unknown = true;
    }
  }

  const readPerm = getAccessPermissionState('read', input);
  const totalPrompts = MCP_PROMPT_CATALOG.length;
  const permittedPrompts = readPerm === 'permitted' ? totalPrompts : 0;
  const activePrompts = input.serverPhase === 'running' ? permittedPrompts : 0;

  return {
    totalTools: MCP_TOOL_CATALOG.length,
    permittedTools: byAccess.read.permitted + byAccess.write.permitted + byAccess.delete.permitted,
    activeTools: byAccess.read.active + byAccess.write.active + byAccess.delete.active,
    hasUnknownDeleteCount: byAccess.delete.unknown,
    totalPrompts,
    permittedPrompts,
    activePrompts,
    byAccess,
  };
}

export const MCP_TOOLS_BY_DOMAIN: Readonly<Record<McpToolDomain, readonly McpToolCatalogEntry[]>> = {
  focus: MCP_TOOL_CATALOG.filter((tool) => tool.domain === 'focus'),
  plan: MCP_TOOL_CATALOG.filter((tool) => tool.domain === 'plan'),
  analytics: MCP_TOOL_CATALOG.filter((tool) => tool.domain === 'analytics'),
};

const SEARCH_TEXT_CACHE = new WeakMap<object, string>();

function buildSearchText(entry: { name: string; title: string; summary: string; note?: string }): string {
  return `${entry.name}\n${entry.title}\n${entry.summary}\n${entry.note ?? ''}`.toLowerCase();
}

// Cache only immutable static catalog entries; ad-hoc objects compute directly so mutations stay fresh.
for (let i = 0; i < MCP_TOOL_CATALOG.length; i++) {
  SEARCH_TEXT_CACHE.set(MCP_TOOL_CATALOG[i], buildSearchText(MCP_TOOL_CATALOG[i]));
}
for (let i = 0; i < MCP_PROMPT_CATALOG.length; i++) {
  SEARCH_TEXT_CACHE.set(MCP_PROMPT_CATALOG[i], buildSearchText(MCP_PROMPT_CATALOG[i]));
}

export function matchesCatalogQuery(
  entry: { name: string; title: string; summary: string; note?: string },
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  const text = SEARCH_TEXT_CACHE.get(entry) ?? buildSearchText(entry);
  return text.indexOf(normalizedQuery) !== -1;
}
