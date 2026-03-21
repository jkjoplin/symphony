/**
 * Claude Code adapter — launches claude CLI with --output-format stream-json.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as readline from 'node:readline';
import type { ClaudeConfig } from '../config/index.js';
import { logger } from '../logger/index.js';
import type {
  AgentAdapter,
  AgentConfig,
  AgentEvent,
  AgentSession,
  TokenUsage,
} from './runner.js';

export class ClaudeAdapter implements AgentAdapter {
  name = 'claude';
  private config: ClaudeConfig;

  constructor(config: ClaudeConfig) {
    this.config = config;
  }

  async startSession(agentConfig: AgentConfig): Promise<AgentSession> {
    return new ClaudeSession(this.config, agentConfig);
  }
}

class ClaudeSession implements AgentSession {
  private proc: ChildProcess | null = null;
  private config: ClaudeConfig;
  private agentConfig: AgentConfig;
  private sessionId: string | null = null;
  private conversationId: string | null = null;

  constructor(config: ClaudeConfig, agentConfig: AgentConfig) {
    this.config = config;
    this.agentConfig = agentConfig;
  }

  async runTurn(prompt: string, issue: { identifier: string; title: string }): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    const now = () => new Date();

    // Build claude CLI args
    const args: string[] = [
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'bypassPermissions',
    ];

    // Add model if specified
    if (this.config.model) {
      args.push('--model', this.config.model);
    }

    // Continue conversation if we have one
    if (this.conversationId) {
      args.push('--continue', this.conversationId);
    }

    // Pass the prompt via --print (non-interactive mode with prompt as argument)
    args.push('--print', prompt);

    const cmd = this.config.command;
    logger.info(`Launching claude: ${cmd} ${args.join(' ').slice(0, 200)}...`);

    this.proc = spawn(cmd, args, {
      cwd: this.agentConfig.workspace,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    const exitPromise = new Promise<number | null>((resolve) => {
      this.proc!.on('exit', (code) => resolve(code));
    });

    const rl = readline.createInterface({ input: this.proc.stdout!, crlfDelay: Infinity });

    // Log stderr
    if (this.proc.stderr) {
      const stderrRl = readline.createInterface({ input: this.proc.stderr });
      stderrRl.on('line', (line) => {
        logger.debug(`Claude stderr: ${line.slice(0, 1000)}`);
      });
    }

    events.push({
      event: 'session_started',
      timestamp: now(),
      pid: this.getPid() || undefined,
    });

    // Process streaming JSON events from claude CLI
    let lastUsage: TokenUsage | undefined;

    const linePromise = new Promise<void>((resolve) => {
      rl.on('line', (line) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line);
        } catch {
          logger.debug(`Non-JSON claude output: ${line.slice(0, 500)}`);
          return;
        }

        const type = parsed.type as string | undefined;

        // Extract session/conversation ID
        if (parsed.session_id) {
          this.sessionId = parsed.session_id as string;
        }
        if (parsed.conversation_id) {
          this.conversationId = parsed.conversation_id as string;
        }

        // Extract usage
        if (parsed.usage) {
          const u = parsed.usage as Record<string, unknown>;
          lastUsage = {
            inputTokens: (u.input_tokens || u.inputTokens) as number | undefined,
            outputTokens: (u.output_tokens || u.outputTokens) as number | undefined,
            totalTokens: undefined,
          };
          if (lastUsage.inputTokens && lastUsage.outputTokens) {
            lastUsage.totalTokens = lastUsage.inputTokens + lastUsage.outputTokens;
          }
        }

        // Map claude streaming events to our event types
        switch (type) {
          case 'system':
            // System init message — may contain session info
            if (parsed.session_id) {
              this.sessionId = parsed.session_id as string;
            }
            break;

          case 'assistant':
            // Assistant message chunk or complete
            events.push({
              event: 'notification',
              timestamp: now(),
              payload: parsed,
              usage: lastUsage,
              message: (parsed.content as string)?.slice(0, 200),
            });
            break;

          case 'tool_use':
            events.push({
              event: 'notification',
              timestamp: now(),
              payload: parsed,
              message: `tool: ${parsed.name || 'unknown'}`,
            });
            break;

          case 'tool_result':
            events.push({
              event: 'notification',
              timestamp: now(),
              payload: parsed,
              message: `tool_result: ${(parsed.content as string)?.slice(0, 100) || ''}`,
            });
            break;

          case 'error':
            events.push({
              event: 'turn_failed',
              timestamp: now(),
              payload: parsed,
              message: (parsed.error as Record<string, unknown>)?.message as string || 'unknown error',
            });
            break;

          case 'result':
            // Final result message
            events.push({
              event: 'turn_completed',
              timestamp: now(),
              usage: lastUsage,
              payload: parsed,
              sessionId: this.sessionId || undefined,
            });
            // Capture conversation ID for continuation
            if (parsed.conversation_id) {
              this.conversationId = parsed.conversation_id as string;
            }
            if (parsed.session_id) {
              this.sessionId = parsed.session_id as string;
            }
            break;

          default:
            events.push({
              event: 'notification',
              timestamp: now(),
              payload: parsed,
              usage: lastUsage,
            });
        }
      });

      rl.on('close', resolve);
    });

    // Wait for process to finish
    const [exitCode] = await Promise.all([exitPromise, linePromise]);

    rl.close();

    // If we didn't get a turn_completed or turn_failed, emit one
    const hasTerminal = events.some(
      (e) => e.event === 'turn_completed' || e.event === 'turn_failed' || e.event === 'turn_cancelled',
    );

    if (!hasTerminal) {
      if (exitCode === 0) {
        events.push({ event: 'turn_completed', timestamp: now(), usage: lastUsage });
      } else {
        events.push({
          event: 'turn_failed',
          timestamp: now(),
          message: `claude exited with code ${exitCode}`,
        });
      }
    }

    this.proc = null;
    return events;
  }

  async stop(): Promise<void> {
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (this.proc && !this.proc.killed) {
        this.proc.kill('SIGKILL');
      }
    }
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getThreadId(): string | null {
    return this.conversationId;
  }

  getPid(): string | null {
    return this.proc?.pid ? String(this.proc.pid) : null;
  }
}
