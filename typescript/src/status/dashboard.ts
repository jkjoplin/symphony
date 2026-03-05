/**
 * Status Surface — terminal dashboard + optional HTTP server.
 */

import * as http from 'node:http';
import type { OrchestratorState, RunningEntry, RetryEntry } from '../orchestrator/state.js';

// ── Terminal Dashboard ──────────────────────────────────────────────

export function renderDashboard(state: OrchestratorState): string {
  const lines: string[] = [];
  const now = Date.now();

  // Header
  lines.push('\x1b[2J\x1b[H'); // Clear screen, cursor to top
  lines.push('\x1b[1m══════════════════════════════════════════════════════════\x1b[0m');
  lines.push('\x1b[1m  Symphony Orchestrator\x1b[0m');
  lines.push('\x1b[1m══════════════════════════════════════════════════════════\x1b[0m');
  lines.push('');

  // Summary
  const runningCount = state.running.size;
  const retryCount = state.retryAttempts.size;
  const totals = state.codexTotals;

  lines.push(`  \x1b[36mRunning:\x1b[0m ${runningCount}/${state.maxConcurrentAgents}    \x1b[33mRetrying:\x1b[0m ${retryCount}    \x1b[32mCompleted:\x1b[0m ${state.completed.size}`);
  lines.push(`  \x1b[36mPoll:\x1b[0m ${(state.pollIntervalMs / 1000).toFixed(0)}s    \x1b[36mAgent:\x1b[0m ${state.agentKind}`);

  // Token totals
  const runtime = computeAggregateRuntime(state, now);
  lines.push(`  \x1b[36mTokens:\x1b[0m in=${totals.inputTokens} out=${totals.outputTokens} total=${totals.totalTokens}`);
  lines.push(`  \x1b[36mRuntime:\x1b[0m ${formatDuration(runtime)}`);
  lines.push('');

  // Running sessions
  if (runningCount > 0) {
    lines.push('  \x1b[1m─── Running ─────────────────────────────────────────────\x1b[0m');
    for (const [issueId, entry] of state.running) {
      const elapsed = now - entry.startedAt;
      const sessionId = entry.sessionId || 'starting...';
      const lastEvent = entry.lastEvent || '-';
      const turnCount = entry.turnCount || 0;
      lines.push(`  \x1b[32m●\x1b[0m ${entry.identifier} (${entry.issue?.state || '?'})`);
      lines.push(`    session=${sessionId} turns=${turnCount} elapsed=${formatDuration(elapsed)}`);
      lines.push(`    last_event=${lastEvent} tokens=${entry.totalTokens || 0}`);
      if (entry.lastMessage) {
        lines.push(`    msg: ${entry.lastMessage.slice(0, 80)}`);
      }
    }
    lines.push('');
  }

  // Retry queue
  if (retryCount > 0) {
    lines.push('  \x1b[1m─── Retry Queue ─────────────────────────────────────────\x1b[0m');
    for (const [issueId, entry] of state.retryAttempts) {
      const dueIn = Math.max(0, entry.dueAtMs - now);
      lines.push(`  \x1b[33m◌\x1b[0m ${entry.identifier} attempt=${entry.attempt} due_in=${formatDuration(dueIn)}`);
      if (entry.error) {
        lines.push(`    error: ${entry.error.slice(0, 80)}`);
      }
    }
    lines.push('');
  }

  // Next poll
  if (state.nextPollDueAtMs) {
    const pollIn = Math.max(0, state.nextPollDueAtMs - now);
    lines.push(`  Next poll in ${formatDuration(pollIn)}`);
  } else if (state.pollCheckInProgress) {
    lines.push('  \x1b[33mPolling...\x1b[0m');
  }

  lines.push('\x1b[1m══════════════════════════════════════════════════════════\x1b[0m');

  return lines.join('\n');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remainS = s % 60;
  if (m < 60) return `${m}m${remainS}s`;
  const h = Math.floor(m / 60);
  const remainM = m % 60;
  return `${h}h${remainM}m`;
}

function computeAggregateRuntime(state: OrchestratorState, now: number): number {
  let total = state.codexTotals.secondsRunning * 1000;
  for (const [, entry] of state.running) {
    total += now - entry.startedAt;
  }
  return total;
}

// ── JSON API State Snapshot ─────────────────────────────────────────

export function buildStateSnapshot(state: OrchestratorState): Record<string, unknown> {
  const now = Date.now();
  const runtime = computeAggregateRuntime(state, now);

  const running = Array.from(state.running.entries()).map(([id, entry]) => ({
    issue_id: id,
    issue_identifier: entry.identifier,
    state: entry.issue?.state || null,
    session_id: entry.sessionId,
    turn_count: entry.turnCount || 0,
    last_event: entry.lastEvent,
    last_message: entry.lastMessage || '',
    started_at: new Date(entry.startedAt).toISOString(),
    last_event_at: entry.lastEventAt ? new Date(entry.lastEventAt).toISOString() : null,
    tokens: {
      input_tokens: entry.inputTokens || 0,
      output_tokens: entry.outputTokens || 0,
      total_tokens: entry.totalTokens || 0,
    },
  }));

  const retrying = Array.from(state.retryAttempts.entries()).map(([id, entry]) => ({
    issue_id: id,
    issue_identifier: entry.identifier,
    attempt: entry.attempt,
    due_at: new Date(entry.dueAtMs).toISOString(),
    error: entry.error || null,
  }));

  return {
    generated_at: new Date().toISOString(),
    counts: {
      running: running.length,
      retrying: retrying.length,
    },
    running,
    retrying,
    codex_totals: {
      input_tokens: state.codexTotals.inputTokens,
      output_tokens: state.codexTotals.outputTokens,
      total_tokens: state.codexTotals.totalTokens,
      seconds_running: runtime / 1000,
    },
    rate_limits: state.codexRateLimits,
  };
}

// ── HTTP Server ─────────────────────────────────────────────────────

export function startHttpServer(
  port: number,
  getState: () => OrchestratorState,
): http.Server {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/') {
      // HTML dashboard
      const state = getState();
      const snapshot = buildStateSnapshot(state);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(renderHtmlDashboard(snapshot));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/state') {
      const state = getState();
      const snapshot = buildStateSnapshot(state);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(snapshot, null, 2));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/refresh') {
      // Signal refresh — the orchestrator poll loop handles this
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        queued: true,
        coalesced: false,
        requested_at: new Date().toISOString(),
        operations: ['poll', 'reconcile'],
      }));
      return;
    }

    // Issue-specific endpoint
    const issueMatch = url.pathname.match(/^\/api\/v1\/([A-Za-z0-9._-]+)$/);
    if (req.method === 'GET' && issueMatch) {
      const identifier = issueMatch[1];
      const state = getState();
      const issueDetail = buildIssueDetail(state, identifier);
      if (issueDetail) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(issueDetail, null, 2));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'issue_not_found', message: `Issue ${identifier} not found` } }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }));
  });

  server.listen(port, '127.0.0.1', () => {
    // Logged by caller
  });

  return server;
}

function buildIssueDetail(state: OrchestratorState, identifier: string): Record<string, unknown> | null {
  // Search running
  for (const [id, entry] of state.running) {
    if (entry.identifier === identifier) {
      return {
        issue_identifier: entry.identifier,
        issue_id: id,
        status: 'running',
        workspace: { path: entry.workspacePath },
        running: {
          session_id: entry.sessionId,
          turn_count: entry.turnCount || 0,
          state: entry.issue?.state || null,
          started_at: new Date(entry.startedAt).toISOString(),
          last_event: entry.lastEvent,
          last_message: entry.lastMessage || '',
          tokens: {
            input_tokens: entry.inputTokens || 0,
            output_tokens: entry.outputTokens || 0,
            total_tokens: entry.totalTokens || 0,
          },
        },
        retry: null,
      };
    }
  }

  // Search retry queue
  for (const [id, entry] of state.retryAttempts) {
    if (entry.identifier === identifier) {
      return {
        issue_identifier: entry.identifier,
        issue_id: id,
        status: 'retrying',
        retry: {
          attempt: entry.attempt,
          due_at: new Date(entry.dueAtMs).toISOString(),
          error: entry.error || null,
        },
        running: null,
      };
    }
  }

  return null;
}

function renderHtmlDashboard(snapshot: Record<string, unknown>): string {
  return `<!DOCTYPE html>
<html><head><title>Symphony Dashboard</title>
<meta http-equiv="refresh" content="5">
<style>
  body { font-family: monospace; background: #1a1a2e; color: #e0e0e0; padding: 20px; }
  h1 { color: #16213e; background: #0f3460; padding: 10px; border-radius: 4px; color: #e94560; }
  .card { background: #16213e; padding: 15px; margin: 10px 0; border-radius: 4px; }
  .running { border-left: 3px solid #00ff88; }
  .retrying { border-left: 3px solid #ffaa00; }
  .label { color: #888; }
  .value { color: #fff; }
  pre { white-space: pre-wrap; }
</style>
</head><body>
<h1>Symphony Orchestrator</h1>
<pre>${JSON.stringify(snapshot, null, 2)}</pre>
</body></html>`;
}
