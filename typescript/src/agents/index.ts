/**
 * Agent adapter registry — picks the right adapter from workflow config.
 */

export type { AgentAdapter, AgentSession, AgentEvent, AgentEventType, AgentConfig, TokenUsage, SessionMetrics } from './runner.js';
export { ClaudeAdapter } from './claude.js';
export { CodexAdapter } from './codex.js';

import type { SymphonyConfig } from '../config/index.js';
import type { AgentAdapter } from './runner.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';

/**
 * Create the appropriate agent adapter based on config.
 */
export function createAdapter(config: SymphonyConfig): AgentAdapter {
  const kind = config.agent.kind;

  switch (kind) {
    case 'claude':
      return new ClaudeAdapter(config.claude);

    case 'codex':
      return new CodexAdapter(config.codex);

    default:
      throw new Error(`Unsupported agent kind: ${kind}. Supported: claude, codex`);
  }
}
