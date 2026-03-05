/**
 * Orchestrator — poll loop, dispatch, concurrency, retries, reconciliation.
 */

import * as path from 'node:path';
import type { SymphonyConfig } from '../config/index.js';
import { validateDispatchConfig, buildConfig } from '../config/index.js';
import type { WorkflowDefinition } from '../workflow/index.js';
import { loadWorkflow, watchWorkflow } from '../workflow/index.js';
import type { Issue } from '../tracker/index.js';
import { fetchCandidateIssues, fetchIssueStatesByIds, fetchIssuesByStates } from '../tracker/index.js';
import { createForIssue, runBeforeRunHook, runAfterRunHook, removeWorkspace, sanitizeWorkspaceKey } from '../workspace/index.js';
import { createAdapter, ClaudeAdapter, CodexAdapter } from '../agents/index.js';
import type { AgentAdapter, AgentSession, AgentEvent } from '../agents/index.js';
import { buildPrompt, buildContinuationPrompt } from '../prompt/index.js';
import { renderDashboard, startHttpServer } from '../status/index.js';
import { logger } from '../logger/index.js';
import type { OrchestratorState, RunningEntry, RetryEntry } from './state.js';
import { createInitialState } from './state.js';

const CONTINUATION_RETRY_DELAY_MS = 1000;
const FAILURE_RETRY_BASE_MS = 10000;

export class Orchestrator {
  private state: OrchestratorState;
  private config: SymphonyConfig;
  private workflow: WorkflowDefinition;
  private adapter: AgentAdapter;
  private tickTimer: NodeJS.Timeout | null = null;
  private dashboardInterval: NodeJS.Timeout | null = null;
  private watcher: ReturnType<typeof watchWorkflow> | null = null;
  private cliOverrides: { port?: number };
  private stopped = false;

  constructor(workflow: WorkflowDefinition, config: SymphonyConfig, cliOverrides: { port?: number } = {}) {
    this.workflow = workflow;
    this.config = config;
    this.cliOverrides = cliOverrides;
    this.adapter = createAdapter(config);
    this.state = createInitialState(
      config.polling.intervalMs,
      config.agent.maxConcurrentAgents,
      config.agent.kind,
    );
  }

  async start(): Promise<void> {
    logger.info('Symphony orchestrator starting...');

    // Validate config
    const validationError = validateDispatchConfig(this.config);
    if (validationError) {
      logger.error(`Config validation failed: ${validationError}`);
      throw new Error(`Startup validation failed: ${validationError}`);
    }

    // Startup terminal workspace cleanup
    await this.startupTerminalCleanup();

    // Watch workflow for changes
    this.watcher = watchWorkflow(this.workflow.filePath, (newWorkflow, error) => {
      if (error) {
        logger.warn(`Workflow reload failed (keeping last good config): ${error.message}`);
        return;
      }
      if (newWorkflow) {
        logger.info('Workflow reloaded successfully');
        this.workflow = newWorkflow;
        try {
          this.config = buildConfig(newWorkflow, this.cliOverrides);
          this.adapter = createAdapter(this.config);
          this.state.pollIntervalMs = this.config.polling.intervalMs;
          this.state.maxConcurrentAgents = this.config.agent.maxConcurrentAgents;
          this.state.agentKind = this.config.agent.kind;
        } catch (err) {
          logger.warn(`Config rebuild failed after reload: ${err}`);
        }
      }
    });

    // Start HTTP server if configured
    if (this.config.server.port !== null) {
      const port = this.config.server.port;
      const server = startHttpServer(port, () => this.state);
      logger.info(`HTTP server listening on http://127.0.0.1:${port}`);
    }

    // Start terminal dashboard
    if (process.stdout.isTTY) {
      this.dashboardInterval = setInterval(() => {
        process.stdout.write(renderDashboard(this.state));
      }, 2000);
    }

    // Schedule first tick immediately
    this.scheduleTick(0);

    logger.info('Symphony orchestrator started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    if (this.dashboardInterval) clearInterval(this.dashboardInterval);
    if (this.watcher) this.watcher.close();

    // Stop all running sessions
    for (const [issueId, entry] of this.state.running) {
      logger.info(`Stopping session for ${entry.identifier}`);
      if (entry.stopFn) {
        try { await entry.stopFn(); } catch { /* ignore */ }
      }
    }

    // Cancel all retry timers
    for (const [, entry] of this.state.retryAttempts) {
      clearTimeout(entry.timer);
    }

    logger.info('Symphony orchestrator stopped');
  }

  getState(): OrchestratorState {
    return this.state;
  }

  // ── Tick / Poll Loop ──────────────────────────────────────────────

  private scheduleTick(delayMs: number): void {
    if (this.stopped) return;
    this.state.nextPollDueAtMs = Date.now() + delayMs;
    this.tickTimer = setTimeout(() => this.onTick(), delayMs);
  }

  private async onTick(): Promise<void> {
    if (this.stopped) return;

    this.state.pollCheckInProgress = true;
    this.state.nextPollDueAtMs = null;

    try {
      // Reconcile
      await this.reconcileRunningIssues();

      // Validate
      const validationError = validateDispatchConfig(this.config);
      if (validationError) {
        logger.error(`Dispatch validation failed: ${validationError}`);
        this.scheduleTick(this.state.pollIntervalMs);
        this.state.pollCheckInProgress = false;
        return;
      }

      // Fetch candidates
      let issues: Issue[];
      try {
        issues = await fetchCandidateIssues(this.config.tracker);
      } catch (err) {
        logger.error(`Tracker fetch failed: ${err}`);
        this.scheduleTick(this.state.pollIntervalMs);
        this.state.pollCheckInProgress = false;
        return;
      }

      // Sort and dispatch
      const sorted = this.sortForDispatch(issues);
      for (const issue of sorted) {
        if (this.availableSlots() <= 0) break;
        if (this.shouldDispatch(issue)) {
          this.dispatchIssue(issue, null);
        }
      }
    } catch (err) {
      logger.error(`Tick error: ${err}`);
    }

    this.state.pollCheckInProgress = false;
    this.scheduleTick(this.state.pollIntervalMs);
  }

  // ── Dispatch ──────────────────────────────────────────────────────

  private availableSlots(): number {
    return Math.max(this.state.maxConcurrentAgents - this.state.running.size, 0);
  }

  private availableSlotsForState(stateName: string): number {
    const normalized = stateName.trim().toLowerCase();
    const limit = this.config.agent.maxConcurrentAgentsByState[normalized];
    if (limit === undefined) return this.availableSlots();

    let countInState = 0;
    for (const [, entry] of this.state.running) {
      if (entry.issue?.state?.trim().toLowerCase() === normalized) {
        countInState++;
      }
    }
    return Math.min(Math.max(limit - countInState, 0), this.availableSlots());
  }

  private shouldDispatch(issue: Issue): boolean {
    if (!issue.id || !issue.identifier || !issue.title || !issue.state) return false;

    const normalizedState = issue.state.trim().toLowerCase();
    const activeNormalized = this.config.tracker.activeStates.map((s) => s.trim().toLowerCase());
    const terminalNormalized = this.config.tracker.terminalStates.map((s) => s.trim().toLowerCase());

    if (!activeNormalized.includes(normalizedState)) return false;
    if (terminalNormalized.includes(normalizedState)) return false;
    if (this.state.running.has(issue.id)) return false;
    if (this.state.claimed.has(issue.id)) return false;

    // Per-state concurrency check
    if (this.availableSlotsForState(issue.state) <= 0) return false;

    // Blocker rule for Todo
    if (normalizedState === 'todo' && issue.blockedBy.length > 0) {
      const hasNonTerminalBlocker = issue.blockedBy.some((b) => {
        if (!b.state) return true; // Unknown state counts as non-terminal
        return !terminalNormalized.includes(b.state.trim().toLowerCase());
      });
      if (hasNonTerminalBlocker) return false;
    }

    return true;
  }

  private sortForDispatch(issues: Issue[]): Issue[] {
    return [...issues].sort((a, b) => {
      // Priority ascending (1-4 preferred, null last)
      const pa = a.priority ?? 999;
      const pb = b.priority ?? 999;
      if (pa !== pb) return pa - pb;

      // Created at oldest first
      const ca = a.createdAt?.getTime() ?? Infinity;
      const cb = b.createdAt?.getTime() ?? Infinity;
      if (ca !== cb) return ca - cb;

      // Identifier tiebreaker
      return a.identifier.localeCompare(b.identifier);
    });
  }

  private dispatchIssue(issue: Issue, attempt: number | null): void {
    const ctx = { issue_id: issue.id, issue_identifier: issue.identifier };
    logger.info(`Dispatching issue`, ctx);

    this.state.claimed.add(issue.id);

    // Remove from retry queue
    const existingRetry = this.state.retryAttempts.get(issue.id);
    if (existingRetry) {
      clearTimeout(existingRetry.timer);
      this.state.retryAttempts.delete(issue.id);
    }

    const wsPath = path.join(path.resolve(this.config.workspace.root), sanitizeWorkspaceKey(issue.identifier));

    const entry: RunningEntry = {
      identifier: issue.identifier,
      issue,
      workspacePath: wsPath,
      sessionId: null,
      pid: null,
      lastEvent: null,
      lastEventAt: null,
      lastMessage: null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      lastReportedInputTokens: 0,
      lastReportedOutputTokens: 0,
      lastReportedTotalTokens: 0,
      turnCount: 0,
      retryAttempt: attempt,
      startedAt: Date.now(),
      stopFn: null,
    };

    this.state.running.set(issue.id, entry);

    // Run the worker asynchronously
    this.runWorker(issue, attempt).catch(() => {});
  }

  /** Return the appropriate adapter for an issue, honouring agent:* labels. */
  private adapterForIssue(issue: Issue): AgentAdapter {
    const agentLabel = issue.labels.find((l) => l.startsWith('agent:'));
    if (!agentLabel) return this.adapter; // default from WORKFLOW.md

    switch (agentLabel) {
      case 'agent:claude':
        return new ClaudeAdapter(this.config.claude);
      case 'agent:codex':
        return new CodexAdapter(this.config.codex);
      default:
        logger.warn(`Unknown agent label "${agentLabel}" on ${issue.identifier} — using default`);
        return this.adapter;
    }
  }

  // ── Worker ────────────────────────────────────────────────────────

  private async runWorker(issue: Issue, attempt: number | null): Promise<void> {
    const ctx = { issue_id: issue.id, issue_identifier: issue.identifier };

    let session: AgentSession | null = null;

    try {
      // Create/reuse workspace
      const workspace = createForIssue(issue.identifier, this.config.workspace, this.config.hooks);

      // Before run hook
      runBeforeRunHook(workspace.path, this.config.hooks);

      // Start agent session — honour per-issue agent:* labels
      const issueAdapter = this.adapterForIssue(issue);
      if (issueAdapter !== this.adapter) {
        logger.info(`Using per-issue adapter "${issueAdapter.name}" for ${issue.identifier}`, ctx);
      }
      session = await issueAdapter.startSession({
        workspace: workspace.path,
        issueIdentifier: issue.identifier,
        issueTitle: issue.title,
      });

      // Store stop function
      const runningEntry = this.state.running.get(issue.id);
      if (runningEntry) {
        runningEntry.stopFn = () => session!.stop();
        runningEntry.workspacePath = workspace.path;
      }

      const maxTurns = this.config.agent.maxTurns;
      let currentIssue = issue;
      let turnNumber = 1;

      while (turnNumber <= maxTurns) {
        // Build prompt
        let prompt: string;
        if (turnNumber === 1) {
          prompt = buildPrompt(this.workflow.promptTemplate, currentIssue, attempt);
        } else {
          prompt = buildContinuationPrompt(turnNumber, maxTurns);
        }

        // Run turn
        const events = await session.runTurn(prompt, {
          identifier: currentIssue.identifier,
          title: currentIssue.title,
        });

        // Process events
        for (const event of events) {
          this.handleAgentEvent(issue.id, event);
        }

        // Update turn count
        const entry = this.state.running.get(issue.id);
        if (entry) {
          entry.turnCount = turnNumber;
          entry.sessionId = session.getSessionId();
          entry.pid = session.getPid();
        }

        // Check if turn failed
        const failed = events.some(
          (e) => e.event === 'turn_failed' || e.event === 'turn_cancelled' || e.event === 'turn_input_required' || e.event === 'turn_ended_with_error',
        );
        if (failed) {
          const failEvent = events.find(
            (e) => e.event === 'turn_failed' || e.event === 'turn_cancelled' || e.event === 'turn_input_required' || e.event === 'turn_ended_with_error',
          );
          throw new Error(`Agent turn failed: ${failEvent?.event} - ${failEvent?.message || ''}`);
        }

        // Check if issue is still active
        try {
          const refreshed = await fetchIssueStatesByIds(this.config.tracker, [issue.id]);
          if (refreshed.length > 0) {
            currentIssue = refreshed[0];
            const normalizedState = currentIssue.state.trim().toLowerCase();
            const activeNormalized = this.config.tracker.activeStates.map((s) => s.trim().toLowerCase());
            if (!activeNormalized.includes(normalizedState)) {
              logger.info(`Issue no longer in active state after turn ${turnNumber}`, ctx);
              break;
            }
          }
        } catch (err) {
          logger.warn(`Failed to refresh issue state after turn: ${err}`, ctx);
          throw new Error(`Issue state refresh failed: ${err}`);
        }

        if (turnNumber >= maxTurns) {
          logger.info(`Reached max_turns (${maxTurns}) with issue still active`, ctx);
          break;
        }

        turnNumber++;
      }

      // Normal exit
      await session.stop();
      session = null;
      runAfterRunHook(workspace.path, this.config.hooks);

      this.onWorkerExit(issue.id, 'normal');
    } catch (err) {
      logger.error(`Worker failed for ${issue.identifier}: ${err}`, ctx);
      if (session) {
        try { await session.stop(); } catch { /* ignore */ }
      }
      try {
        const wsPath = path.join(path.resolve(this.config.workspace.root), sanitizeWorkspaceKey(issue.identifier));
        runAfterRunHook(wsPath, this.config.hooks);
      } catch { /* ignore */ }

      this.onWorkerExit(issue.id, 'error', String(err));
    }
  }

  private handleAgentEvent(issueId: string, event: AgentEvent): void {
    const entry = this.state.running.get(issueId);
    if (!entry) return;

    entry.lastEvent = event.event;
    entry.lastEventAt = event.timestamp.getTime();

    if (event.sessionId) entry.sessionId = event.sessionId;
    if (event.pid) entry.pid = event.pid;
    if (event.message) entry.lastMessage = event.message;

    // Token accounting — prefer absolute totals
    if (event.usage) {
      const u = event.usage;
      if (u.inputTokens !== undefined && u.inputTokens > entry.lastReportedInputTokens) {
        const delta = u.inputTokens - entry.lastReportedInputTokens;
        entry.inputTokens += delta;
        this.state.codexTotals.inputTokens += delta;
        entry.lastReportedInputTokens = u.inputTokens;
      }
      if (u.outputTokens !== undefined && u.outputTokens > entry.lastReportedOutputTokens) {
        const delta = u.outputTokens - entry.lastReportedOutputTokens;
        entry.outputTokens += delta;
        this.state.codexTotals.outputTokens += delta;
        entry.lastReportedOutputTokens = u.outputTokens;
      }
      if (u.totalTokens !== undefined && u.totalTokens > entry.lastReportedTotalTokens) {
        const delta = u.totalTokens - entry.lastReportedTotalTokens;
        entry.totalTokens += delta;
        this.state.codexTotals.totalTokens += delta;
        entry.lastReportedTotalTokens = u.totalTokens;
      }
    }
  }

  private onWorkerExit(issueId: string, reason: 'normal' | 'error', error?: string): void {
    const entry = this.state.running.get(issueId);
    if (!entry) return;

    // Record runtime
    const elapsedMs = Date.now() - entry.startedAt;
    this.state.codexTotals.secondsRunning += elapsedMs / 1000;

    this.state.running.delete(issueId);

    if (reason === 'normal') {
      this.state.completed.add(issueId);
      // Schedule continuation retry
      this.scheduleRetry(issueId, 1, entry.identifier, null);
    } else {
      const nextAttempt = (entry.retryAttempt || 0) + 1;
      this.scheduleRetry(issueId, nextAttempt, entry.identifier, error || 'unknown error');
    }
  }

  // ── Retry ─────────────────────────────────────────────────────────

  private scheduleRetry(
    issueId: string,
    attempt: number,
    identifier: string,
    error: string | null,
  ): void {
    // Cancel existing retry
    const existing = this.state.retryAttempts.get(issueId);
    if (existing) {
      clearTimeout(existing.timer);
    }

    // Calculate delay
    let delayMs: number;
    if (error === null) {
      // Continuation retry
      delayMs = CONTINUATION_RETRY_DELAY_MS;
    } else {
      // Failure retry with exponential backoff
      delayMs = Math.min(
        FAILURE_RETRY_BASE_MS * Math.pow(2, attempt - 1),
        this.config.agent.maxRetryBackoffMs,
      );
    }

    const dueAtMs = Date.now() + delayMs;

    const timer = setTimeout(() => this.onRetryTimer(issueId), delayMs);

    this.state.retryAttempts.set(issueId, {
      identifier,
      attempt,
      dueAtMs,
      timer,
      error,
    });

    logger.info(
      `Scheduled retry for ${identifier} attempt=${attempt} delay=${delayMs}ms`,
      { issue_id: issueId, issue_identifier: identifier },
    );
  }

  private async onRetryTimer(issueId: string): Promise<void> {
    const retryEntry = this.state.retryAttempts.get(issueId);
    if (!retryEntry) return;
    this.state.retryAttempts.delete(issueId);

    try {
      const candidates = await fetchCandidateIssues(this.config.tracker);
      const issue = candidates.find((i) => i.id === issueId);

      if (!issue) {
        // No longer a candidate — release claim
        this.state.claimed.delete(issueId);
        logger.info(`Retry: issue ${retryEntry.identifier} no longer a candidate, releasing claim`);
        return;
      }

      if (this.availableSlots() <= 0) {
        // No slots — requeue
        this.scheduleRetry(issueId, retryEntry.attempt + 1, issue.identifier, 'no available orchestrator slots');
        return;
      }

      // Dispatch
      this.dispatchIssue(issue, retryEntry.attempt);
    } catch (err) {
      logger.error(`Retry poll failed for ${retryEntry.identifier}: ${err}`);
      this.scheduleRetry(issueId, retryEntry.attempt + 1, retryEntry.identifier, `retry poll failed: ${err}`);
    }
  }

  // ── Reconciliation ────────────────────────────────────────────────

  private async reconcileRunningIssues(): Promise<void> {
    // Part A: Stall detection
    if (this.config.codex.stallTimeoutMs > 0) {
      const now = Date.now();
      for (const [issueId, entry] of this.state.running) {
        const lastActivity = entry.lastEventAt || entry.startedAt;
        const elapsed = now - lastActivity;

        if (elapsed > this.config.codex.stallTimeoutMs) {
          logger.warn(`Stall detected for ${entry.identifier}, killing and retrying`, {
            issue_id: issueId,
            issue_identifier: entry.identifier,
          });
          await this.terminateRunningIssue(issueId, false);
        }
      }
    }

    // Part B: Tracker state refresh
    const runningIds = Array.from(this.state.running.keys());
    if (runningIds.length === 0) return;

    let refreshed: Issue[];
    try {
      refreshed = await fetchIssueStatesByIds(this.config.tracker, runningIds);
    } catch (err) {
      logger.warn(`Reconciliation state refresh failed: ${err}`);
      return;
    }

    const refreshedById = new Map(refreshed.map((i) => [i.id, i]));
    const terminalNormalized = this.config.tracker.terminalStates.map((s) => s.trim().toLowerCase());
    const activeNormalized = this.config.tracker.activeStates.map((s) => s.trim().toLowerCase());

    for (const [issueId, entry] of Array.from(this.state.running.entries())) {
      const refreshedIssue = refreshedById.get(issueId);
      if (!refreshedIssue) continue;

      const normalizedState = refreshedIssue.state.trim().toLowerCase();

      if (terminalNormalized.includes(normalizedState)) {
        logger.info(`Issue ${entry.identifier} is now terminal (${refreshedIssue.state}), stopping and cleaning workspace`);
        await this.terminateRunningIssue(issueId, true);
      } else if (activeNormalized.includes(normalizedState)) {
        entry.issue = refreshedIssue;
      } else {
        logger.info(`Issue ${entry.identifier} is no longer active (${refreshedIssue.state}), stopping without cleanup`);
        await this.terminateRunningIssue(issueId, false);
      }
    }
  }

  private async terminateRunningIssue(issueId: string, cleanupWorkspace: boolean): Promise<void> {
    const entry = this.state.running.get(issueId);
    if (!entry) return;

    // Stop session
    if (entry.stopFn) {
      try { await entry.stopFn(); } catch { /* ignore */ }
    }

    // Record runtime
    const elapsedMs = Date.now() - entry.startedAt;
    this.state.codexTotals.secondsRunning += elapsedMs / 1000;

    this.state.running.delete(issueId);
    this.state.claimed.delete(issueId);

    // Cancel retry
    const retry = this.state.retryAttempts.get(issueId);
    if (retry) {
      clearTimeout(retry.timer);
      this.state.retryAttempts.delete(issueId);
    }

    // Cleanup workspace
    if (cleanupWorkspace && entry.workspacePath) {
      removeWorkspace(entry.workspacePath, this.config.hooks);
    }
  }

  // ── Startup Cleanup ───────────────────────────────────────────────

  private async startupTerminalCleanup(): Promise<void> {
    try {
      const terminalIssues = await fetchIssuesByStates(
        this.config.tracker,
        this.config.tracker.terminalStates,
      );

      for (const issue of terminalIssues) {
        const wsKey = sanitizeWorkspaceKey(issue.identifier);
        const wsPath = path.join(path.resolve(this.config.workspace.root), wsKey);
        removeWorkspace(wsPath, this.config.hooks);
      }

      logger.info(`Startup cleanup: checked ${terminalIssues.length} terminal issues`);
    } catch (err) {
      logger.warn(`Startup terminal cleanup failed (continuing): ${err}`);
    }
  }
}
