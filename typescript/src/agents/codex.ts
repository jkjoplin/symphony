/**
 * Codex adapter — launches codex app-server and speaks the JSON-RPC stdio protocol.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as readline from 'node:readline';
import type { CodexConfig } from '../config/index.js';
import { logger } from '../logger/index.js';
import type {
  AgentAdapter,
  AgentConfig,
  AgentEvent,
  AgentEventType,
  AgentSession,
} from './runner.js';

const INITIALIZE_ID = 1;
const THREAD_START_ID = 2;
const TURN_START_ID = 3;

export class CodexAdapter implements AgentAdapter {
  name = 'codex';
  private config: CodexConfig;

  constructor(config: CodexConfig) {
    this.config = config;
  }

  async startSession(agentConfig: AgentConfig): Promise<AgentSession> {
    return new CodexSession(this.config, agentConfig);
  }
}

class CodexSession implements AgentSession {
  private proc: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private config: CodexConfig;
  private agentConfig: AgentConfig;
  private threadId: string | null = null;
  private sessionId: string | null = null;
  private pendingResponses = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (reason: Error) => void;
    timeout: NodeJS.Timeout;
  }>();
  private messageQueue: Array<Record<string, unknown>> = [];
  private messageWaiters: Array<(msg: Record<string, unknown>) => void> = [];
  private exitPromise: Promise<number | null> | null = null;

  constructor(config: CodexConfig, agentConfig: AgentConfig) {
    this.config = config;
    this.agentConfig = agentConfig;
  }

  private async launch(): Promise<void> {
    const workspace = this.agentConfig.workspace;

    this.proc = spawn('bash', ['-lc', this.config.command], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    this.exitPromise = new Promise((resolve) => {
      this.proc!.on('exit', (code) => resolve(code));
    });

    // Read stdout line by line
    this.rl = readline.createInterface({ input: this.proc.stdout!, crlfDelay: Infinity });
    this.rl.on('line', (line) => this.handleLine(line));

    // Log stderr
    if (this.proc.stderr) {
      const stderrRl = readline.createInterface({ input: this.proc.stderr });
      stderrRl.on('line', (line) => {
        if (/\b(error|warn|warning|failed|fatal|panic|exception)\b/i.test(line)) {
          logger.warn(`Codex stderr: ${line.slice(0, 1000)}`);
        } else {
          logger.debug(`Codex stderr: ${line.slice(0, 1000)}`);
        }
      });
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line);
    } catch {
      logger.debug(`Non-JSON codex output: ${line.slice(0, 500)}`);
      return;
    }

    // Check if this is a response to a pending request
    const id = parsed.id as number | undefined;
    if (id !== undefined && this.pendingResponses.has(id)) {
      const pending = this.pendingResponses.get(id)!;
      this.pendingResponses.delete(id);
      clearTimeout(pending.timeout);
      if (parsed.error) {
        pending.reject(new Error(`Response error: ${JSON.stringify(parsed.error)}`));
      } else {
        pending.resolve((parsed.result || parsed) as Record<string, unknown>);
      }
      return;
    }

    // Otherwise it's a streaming message — queue it
    if (this.messageWaiters.length > 0) {
      const waiter = this.messageWaiters.shift()!;
      waiter(parsed);
    } else {
      this.messageQueue.push(parsed);
    }
  }

  private sendMessage(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) throw new Error('Codex process stdin not writable');
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  private async awaitResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>> {
    const timeout = timeoutMs || this.config.readTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(id);
        reject(new Error(`Response timeout for request ${id}`));
      }, timeout);
      this.pendingResponses.set(id, { resolve, reject, timeout: timer });
    });
  }

  private nextMessage(): Promise<Record<string, unknown>> {
    if (this.messageQueue.length > 0) {
      return Promise.resolve(this.messageQueue.shift()!);
    }
    return new Promise((resolve) => {
      this.messageWaiters.push(resolve);
    });
  }

  async runTurn(prompt: string, issue: { identifier: string; title: string }): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    const now = () => new Date();

    // Launch if not started
    if (!this.proc) {
      await this.launch();

      // Initialize
      this.sendMessage({
        id: INITIALIZE_ID,
        method: 'initialize',
        params: {
          capabilities: { experimentalApi: true },
          clientInfo: { name: 'symphony-orchestrator', title: 'Symphony Orchestrator', version: '0.1.0' },
        },
      });
      await this.awaitResponse(INITIALIZE_ID);

      // Initialized notification
      this.sendMessage({ method: 'initialized', params: {} });

      // Thread start
      this.sendMessage({
        id: THREAD_START_ID,
        method: 'thread/start',
        params: {
          approvalPolicy: this.config.approvalPolicy,
          sandbox: this.config.threadSandbox,
          cwd: this.agentConfig.workspace,
        },
      });
      const threadResult = await this.awaitResponse(THREAD_START_ID);
      const thread = threadResult.thread as Record<string, unknown> | undefined;
      this.threadId = (thread?.id as string) || null;
    }

    // Turn start
    this.sendMessage({
      id: TURN_START_ID,
      method: 'turn/start',
      params: {
        threadId: this.threadId,
        input: [{ type: 'text', text: prompt }],
        cwd: this.agentConfig.workspace,
        title: `${issue.identifier}: ${issue.title}`,
        approvalPolicy: this.config.approvalPolicy,
        sandboxPolicy: this.config.turnSandboxPolicy,
      },
    });
    const turnResult = await this.awaitResponse(TURN_START_ID);
    const turn = turnResult.turn as Record<string, unknown> | undefined;
    const turnId = (turn?.id as string) || String(Date.now());
    this.sessionId = `${this.threadId}-${turnId}`;

    events.push({
      event: 'session_started',
      timestamp: now(),
      sessionId: this.sessionId,
      threadId: this.threadId || undefined,
      turnId,
      pid: this.getPid() || undefined,
    });

    // Stream turn events
    const turnTimeoutMs = this.config.turnTimeoutMs;
    const deadline = Date.now() + turnTimeoutMs;

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        events.push({ event: 'turn_ended_with_error', timestamp: now(), message: 'turn_timeout' });
        break;
      }

      const msg = await Promise.race([
        this.nextMessage(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
        this.exitPromise!.then(() => ({ __exit: true } as Record<string, unknown>)),
      ]);

      if (msg === null) {
        events.push({ event: 'turn_ended_with_error', timestamp: now(), message: 'turn_timeout' });
        break;
      }

      if (msg && typeof msg === 'object' && '__exit' in msg) {
        events.push({ event: 'turn_ended_with_error', timestamp: now(), message: 'port_exit' });
        break;
      }

      if (!msg || typeof msg !== 'object') continue;
      const parsed = msg as Record<string, unknown>;
      const method = parsed.method as string | undefined;

      // Extract usage
      const usage = parsed.usage as Record<string, unknown> | undefined;
      const agentUsage = usage
        ? {
            inputTokens: (usage.input_tokens || usage.inputTokens) as number | undefined,
            outputTokens: (usage.output_tokens || usage.outputTokens) as number | undefined,
            totalTokens: (usage.total_tokens || usage.totalTokens) as number | undefined,
          }
        : undefined;

      if (method === 'turn/completed') {
        events.push({ event: 'turn_completed', timestamp: now(), usage: agentUsage });
        break;
      }

      if (method === 'turn/failed') {
        events.push({ event: 'turn_failed', timestamp: now(), payload: parsed.params, usage: agentUsage });
        break;
      }

      if (method === 'turn/cancelled') {
        events.push({ event: 'turn_cancelled', timestamp: now(), payload: parsed.params, usage: agentUsage });
        break;
      }

      // Auto-approve command/file approvals
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'execCommandApproval' ||
        method === 'applyPatchApproval'
      ) {
        const approvalId = parsed.id;
        if (approvalId !== undefined) {
          const decision = method?.startsWith('item/') ? 'acceptForSession' : 'approved_for_session';
          this.sendMessage({ id: approvalId, result: { decision } });
          events.push({ event: 'approval_auto_approved', timestamp: now(), payload: { method, decision } });
        }
        continue;
      }

      // Handle unsupported tool calls
      if (method === 'item/tool/call') {
        const toolId = parsed.id;
        if (toolId !== undefined) {
          this.sendMessage({ id: toolId, result: { success: false, error: 'unsupported_tool_call' } });
          events.push({ event: 'unsupported_tool_call', timestamp: now(), payload: parsed.params });
        }
        continue;
      }

      // Handle user input requests — fail the run
      if (method === 'item/tool/requestUserInput') {
        events.push({ event: 'turn_input_required', timestamp: now(), payload: parsed.params });
        break;
      }

      // Check for needs_input patterns
      if (method && this.needsInput(method, parsed)) {
        events.push({ event: 'turn_input_required', timestamp: now(), payload: parsed });
        break;
      }

      // Generic notification
      events.push({ event: 'notification', timestamp: now(), payload: parsed, usage: agentUsage });
    }

    return events;
  }

  private needsInput(method: string, payload: Record<string, unknown>): boolean {
    const inputMethods = [
      'turn/input_required', 'turn/needs_input', 'turn/need_input',
      'turn/request_input', 'turn/request_response', 'turn/provide_input',
      'turn/approval_required',
    ];
    if (inputMethods.includes(method)) return true;
    const params = payload.params as Record<string, unknown> | undefined;
    const checks = [payload, params].filter(Boolean) as Record<string, unknown>[];
    for (const obj of checks) {
      if (
        obj.requiresInput === true || obj.needsInput === true ||
        obj.input_required === true || obj.inputRequired === true ||
        obj.type === 'input_required' || obj.type === 'needs_input'
      ) return true;
    }
    return false;
  }

  async stop(): Promise<void> {
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
      // Give it a moment to exit
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (this.proc && !this.proc.killed) {
        this.proc.kill('SIGKILL');
      }
    }
    if (this.rl) {
      this.rl.close();
    }
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getThreadId(): string | null {
    return this.threadId;
  }

  getPid(): string | null {
    return this.proc?.pid ? String(this.proc.pid) : null;
  }
}
