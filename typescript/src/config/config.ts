/**
 * Config Layer — typed getters, defaults, env var indirection.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import type { WorkflowDefinition } from '../workflow/index.js';

export interface TrackerConfig {
  kind: string;
  endpoint: string;
  apiKey: string;
  projectSlug: string;
  activeStates: string[];
  terminalStates: string[];
}

export interface PollingConfig {
  intervalMs: number;
}

export interface WorkspaceConfig {
  root: string;
}

export interface HooksConfig {
  afterCreate: string | null;
  beforeRun: string | null;
  afterRun: string | null;
  beforeRemove: string | null;
  timeoutMs: number;
}

export interface AgentGlobalConfig {
  kind: string;
  maxConcurrentAgents: number;
  maxTurns: number;
  maxRetryBackoffMs: number;
  maxConcurrentAgentsByState: Record<string, number>;
}

export interface CodexConfig {
  command: string;
  approvalPolicy: string;
  threadSandbox: string;
  turnSandboxPolicy: Record<string, unknown>;
  turnTimeoutMs: number;
  readTimeoutMs: number;
  stallTimeoutMs: number;
}

export interface ClaudeConfig {
  command: string;
  model: string | null;
  approvalPolicy: string;
  maxTurns: number;
}

export interface ServerConfig {
  port: number | null;
}

export interface SymphonyConfig {
  tracker: TrackerConfig;
  polling: PollingConfig;
  workspace: WorkspaceConfig;
  hooks: HooksConfig;
  agent: AgentGlobalConfig;
  codex: CodexConfig;
  claude: ClaudeConfig;
  server: ServerConfig;
}

const DEFAULT_ACTIVE_STATES = ['Todo', 'In Progress'];
const DEFAULT_TERMINAL_STATES = ['Closed', 'Cancelled', 'Canceled', 'Duplicate', 'Done'];

function resolveEnvVar(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.startsWith('$')) {
    const envName = value.slice(1);
    return process.env[envName] || '';
  }
  return value;
}

function expandPath(value: unknown): string {
  if (typeof value !== 'string') return '';
  let result = value;
  if (result.startsWith('~')) {
    result = path.join(os.homedir(), result.slice(1));
  }
  if (result.startsWith('$')) {
    const envName = result.slice(1);
    const envVal = process.env[envName];
    if (envVal) result = envVal;
  }
  return result;
}

function parseStatesList(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter(Boolean);
  return null;
}

function toInt(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Math.floor(value);
  if (typeof value === 'string') {
    const n = parseInt(value, 10);
    return isNaN(n) ? fallback : n;
  }
  return fallback;
}

function getObj(config: Record<string, unknown>, key: string): Record<string, unknown> {
  const val = config[key];
  if (val && typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>;
  return {};
}

export function buildConfig(workflow: WorkflowDefinition, cliOverrides?: { port?: number }): SymphonyConfig {
  const c = workflow.config;
  const trackerRaw = getObj(c, 'tracker');
  const pollingRaw = getObj(c, 'polling');
  const workspaceRaw = getObj(c, 'workspace');
  const hooksRaw = getObj(c, 'hooks');
  const agentRaw = getObj(c, 'agent');
  const codexRaw = getObj(c, 'codex');
  const claudeRaw = getObj(c, 'claude');
  const serverRaw = getObj(c, 'server');

  // Tracker
  const trackerKind = (trackerRaw.kind as string) || '';
  let apiKey = resolveEnvVar(trackerRaw.api_key);
  if (!apiKey && trackerKind === 'linear') {
    apiKey = process.env['LINEAR_API_KEY'] || '';
  }

  const tracker: TrackerConfig = {
    kind: trackerKind,
    endpoint: (trackerRaw.endpoint as string) || (trackerKind === 'linear' ? 'https://api.linear.app/graphql' : ''),
    apiKey,
    projectSlug: (trackerRaw.project_slug as string) || '',
    activeStates: parseStatesList(trackerRaw.active_states) || DEFAULT_ACTIVE_STATES,
    terminalStates: parseStatesList(trackerRaw.terminal_states) || DEFAULT_TERMINAL_STATES,
  };

  // Polling
  const polling: PollingConfig = {
    intervalMs: toInt(pollingRaw.interval_ms, 30000),
  };

  // Workspace
  const wsRoot = workspaceRaw.root
    ? expandPath(workspaceRaw.root)
    : path.join(os.tmpdir(), 'symphony_workspaces');
  const workspace: WorkspaceConfig = { root: wsRoot };

  // Hooks
  const hookTimeoutMs = toInt(hooksRaw.timeout_ms, 60000);
  const hooks: HooksConfig = {
    afterCreate: typeof hooksRaw.after_create === 'string' ? hooksRaw.after_create : null,
    beforeRun: typeof hooksRaw.before_run === 'string' ? hooksRaw.before_run : null,
    afterRun: typeof hooksRaw.after_run === 'string' ? hooksRaw.after_run : null,
    beforeRemove: typeof hooksRaw.before_remove === 'string' ? hooksRaw.before_remove : null,
    timeoutMs: hookTimeoutMs > 0 ? hookTimeoutMs : 60000,
  };

  // Agent
  const agentKind = (agentRaw.kind as string) || 'codex';
  const byStateRaw = (agentRaw.max_concurrent_agents_by_state || {}) as Record<string, unknown>;
  const byState: Record<string, number> = {};
  for (const [k, v] of Object.entries(byStateRaw)) {
    const n = toInt(v, 0);
    if (n > 0) byState[k.trim().toLowerCase()] = n;
  }

  const agent: AgentGlobalConfig = {
    kind: agentKind,
    maxConcurrentAgents: toInt(agentRaw.max_concurrent_agents, 10),
    maxTurns: toInt(agentRaw.max_turns, 20),
    maxRetryBackoffMs: toInt(agentRaw.max_retry_backoff_ms, 300000),
    maxConcurrentAgentsByState: byState,
  };

  // Codex
  const codex: CodexConfig = {
    command: (codexRaw.command as string) || 'codex app-server',
    approvalPolicy: (codexRaw.approval_policy as string) || 'never',
    threadSandbox: (codexRaw.thread_sandbox as string) || 'workspace-write',
    turnSandboxPolicy: (codexRaw.turn_sandbox_policy as Record<string, unknown>) || { type: 'workspaceWrite' },
    turnTimeoutMs: toInt(codexRaw.turn_timeout_ms, 3600000),
    readTimeoutMs: toInt(codexRaw.read_timeout_ms, 5000),
    stallTimeoutMs: toInt(codexRaw.stall_timeout_ms, 300000),
  };

  // Claude
  const claude: ClaudeConfig = {
    command: (claudeRaw.command as string) || 'claude',
    model: (claudeRaw.model as string) || null,
    approvalPolicy: (claudeRaw.approval_policy as string) || 'never',
    maxTurns: toInt(claudeRaw.max_turns, agent.maxTurns),
  };

  // Server
  const cliPort = cliOverrides?.port;
  const serverPort = cliPort !== undefined ? cliPort : (serverRaw.port != null ? toInt(serverRaw.port, 0) : null);
  const server: ServerConfig = { port: typeof serverPort === 'number' ? serverPort : null };

  return { tracker, polling, workspace, hooks, agent, codex, claude, server };
}

export type ValidationError =
  | 'missing_tracker_kind'
  | 'unsupported_tracker_kind'
  | 'missing_tracker_api_key'
  | 'missing_tracker_project_slug'
  | 'missing_agent_command';

export function validateDispatchConfig(config: SymphonyConfig): ValidationError | null {
  if (!config.tracker.kind) return 'missing_tracker_kind';
  if (config.tracker.kind !== 'linear') return 'unsupported_tracker_kind';
  if (!config.tracker.apiKey) return 'missing_tracker_api_key';
  if (!config.tracker.projectSlug) return 'missing_tracker_project_slug';
  const agentKind = config.agent.kind;
  if (agentKind === 'codex' && !config.codex.command) return 'missing_agent_command';
  if (agentKind === 'claude' && !config.claude.command) return 'missing_agent_command';
  return null;
}
