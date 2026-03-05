/**
 * Agent Runner — base interfaces for agent adapters.
 */

export type AgentEventType =
  | 'session_started'
  | 'startup_failed'
  | 'turn_completed'
  | 'turn_failed'
  | 'turn_cancelled'
  | 'turn_ended_with_error'
  | 'turn_input_required'
  | 'approval_auto_approved'
  | 'unsupported_tool_call'
  | 'tool_call_completed'
  | 'tool_call_failed'
  | 'notification'
  | 'other_message'
  | 'malformed';

export interface AgentEvent {
  event: AgentEventType;
  timestamp: Date;
  sessionId?: string;
  threadId?: string;
  turnId?: string;
  pid?: string;
  usage?: TokenUsage;
  payload?: unknown;
  message?: string;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface SessionMetrics {
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  startedAt: Date;
}

export interface AgentConfig {
  workspace: string;
  issueIdentifier: string;
  issueTitle: string;
}

export interface AgentSession {
  /** Send a turn prompt and stream events back. */
  runTurn(prompt: string, issue: { identifier: string; title: string }): Promise<AgentEvent[]>;
  /** Gracefully stop the session. */
  stop(): Promise<void>;
  /** Get session identifiers. */
  getSessionId(): string | null;
  getThreadId(): string | null;
  /** Get PID of subprocess. */
  getPid(): string | null;
}

export interface AgentAdapter {
  name: string;
  startSession(config: AgentConfig): Promise<AgentSession>;
}
