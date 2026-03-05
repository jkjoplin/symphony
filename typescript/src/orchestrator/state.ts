/**
 * Orchestrator Runtime State.
 */

import type { Issue } from '../tracker/index.js';

export interface RunningEntry {
  identifier: string;
  issue: Issue | null;
  workspacePath: string;
  sessionId: string | null;
  pid: string | null;
  lastEvent: string | null;
  lastEventAt: number | null;
  lastMessage: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastReportedInputTokens: number;
  lastReportedOutputTokens: number;
  lastReportedTotalTokens: number;
  turnCount: number;
  retryAttempt: number | null;
  startedAt: number;
  stopFn: (() => Promise<void>) | null;
}

export interface RetryEntry {
  identifier: string;
  attempt: number;
  dueAtMs: number;
  timer: NodeJS.Timeout;
  error: string | null;
}

export interface CodexTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  secondsRunning: number;
}

export interface OrchestratorState {
  pollIntervalMs: number;
  maxConcurrentAgents: number;
  agentKind: string;
  running: Map<string, RunningEntry>;
  completed: Set<string>;
  claimed: Set<string>;
  retryAttempts: Map<string, RetryEntry>;
  codexTotals: CodexTotals;
  codexRateLimits: unknown;
  nextPollDueAtMs: number | null;
  pollCheckInProgress: boolean;
}

export function createInitialState(
  pollIntervalMs: number,
  maxConcurrentAgents: number,
  agentKind: string,
): OrchestratorState {
  return {
    pollIntervalMs,
    maxConcurrentAgents,
    agentKind,
    running: new Map(),
    completed: new Set(),
    claimed: new Set(),
    retryAttempts: new Map(),
    codexTotals: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      secondsRunning: 0,
    },
    codexRateLimits: null,
    nextPollDueAtMs: null,
    pollCheckInProgress: false,
  };
}
