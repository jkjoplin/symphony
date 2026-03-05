# Symphony — TypeScript Implementation

A TypeScript/Node.js implementation of the Symphony AI agent orchestration service. Watches a Linear project board and autonomously dispatches coding agents (Claude Code or Codex) on issues.

## How it differs from the Elixir implementation

- **Multi-agent adapter pattern** — supports Claude Code (primary) and Codex via a pluggable adapter interface, not locked to one agent
- **TypeScript/Node.js** — familiar ecosystem, easy to extend and deploy
- **Same WORKFLOW.md format** — fully compatible with Elixir workflows; just add `agent.kind: claude` to use Claude Code
- **Native `fetch`** — uses Node 20+ built-in fetch, no HTTP library dependencies

## Prerequisites

- **Node.js 20+** (uses native `fetch`, `fs.watch`, modern ES features)
- **Claude Code CLI** (`claude`) — for the Claude adapter
- **Codex CLI** (`codex`) — for the Codex adapter
- **Linear API key** — set `LINEAR_API_KEY` env var or configure in WORKFLOW.md

## Quick start

```bash
cd typescript/
npm install
npm run build

# Set your Linear API key
export LINEAR_API_KEY="lin_api_..."

# Run with a workflow file
node dist/index.js /path/to/WORKFLOW.md

# With HTTP dashboard
node dist/index.js /path/to/WORKFLOW.md --port 4040
```

## CLI

```
symphony [path/to/WORKFLOW.md] [options]

Options:
  --port <number>      HTTP dashboard/API server port
  --logs-root <path>   Log file directory (default: ./log)
  --log-level <level>  debug | info | warn | error (default: info)
  --help, -h           Show help
```

If no workflow path is given, defaults to `./WORKFLOW.md`.

## WORKFLOW.md format

The workflow file uses YAML front matter + a Markdown prompt body. Compatible with the Elixir implementation.

```yaml
---
tracker:
  kind: linear                    # Required. Currently only "linear" supported.
  project_slug: "my-project"      # Required. Linear project slugId.
  api_key: $LINEAR_API_KEY        # Optional. Defaults to LINEAR_API_KEY env var.
  active_states:                  # Default: [Todo, In Progress]
    - Todo
    - In Progress
    - Merging
    - Rework
  terminal_states:                # Default: [Closed, Cancelled, Canceled, Duplicate, Done]
    - Done
    - Canceled
    - Duplicate

polling:
  interval_ms: 10000             # Default: 30000 (30s)

workspace:
  root: ~/symphony-workspaces/myproject  # Default: <tmpdir>/symphony_workspaces

hooks:
  after_create: |                 # Runs once when workspace is first created
    git clone git@github.com:user/repo.git .
  before_run: |                   # Runs before each agent attempt
    git pull origin main
  after_run: |                    # Runs after each attempt (failure ignored)
    echo "done"
  before_remove: |                # Runs before workspace deletion (failure ignored)
    echo "cleaning up"
  timeout_ms: 60000              # Hook timeout. Default: 60000 (60s)

agent:
  kind: claude                    # "claude" | "codex". Default: "codex"
  max_concurrent_agents: 5        # Default: 10
  max_turns: 30                   # Default: 20
  max_retry_backoff_ms: 300000    # Default: 300000 (5 min)
  max_concurrent_agents_by_state: # Optional per-state limits
    todo: 2
    in progress: 5

# Claude Code adapter config
claude:
  command: claude                 # Path to claude CLI. Default: "claude"
  model: claude-opus-4-6             # Optional model override
  approval_policy: never          # Default: "never"

# Codex adapter config (compatible with Elixir implementation)
codex:
  command: codex app-server       # Default: "codex app-server"
  approval_policy: never          # Default: "never"
  thread_sandbox: workspace-write
  turn_sandbox_policy:
    type: workspaceWrite
  turn_timeout_ms: 3600000       # Default: 3600000 (1 hour)
  read_timeout_ms: 5000          # Default: 5000 (5s)
  stall_timeout_ms: 300000       # Default: 300000 (5 min)

# Optional HTTP server (can also use --port CLI flag)
server:
  port: 4040
---

Your workflow prompt template goes here...

You are working on Linear ticket `{{ issue.identifier }}`

{% if attempt %}
This is retry attempt #{{ attempt }}.
{% endif %}

Issue: {{ issue.title }}
State: {{ issue.state }}
Description:
{{ issue.description }}
```

### Template variables

- `{{ issue.identifier }}` — e.g. `ABC-123`
- `{{ issue.title }}` — issue title
- `{{ issue.description }}` — issue description
- `{{ issue.state }}` — current tracker state
- `{{ issue.priority }}` — priority (1-4, null)
- `{{ issue.url }}` — Linear issue URL
- `{{ issue.labels }}` — comma-separated labels
- `{{ issue.branch_name }}` — suggested branch name
- `{{ attempt }}` — retry/continuation attempt number (null on first run)

## Agent adapters

### Claude Code (`agent.kind: claude`)

Launches the `claude` CLI with `--output-format stream-json` and processes streaming JSON events. Each turn spawns a new `claude` process. Continuation turns use `--continue` with the conversation ID from the previous turn.

**Requirements:**
- Claude Code CLI installed and authenticated
- Configure with the `claude:` section in WORKFLOW.md

### Codex (`agent.kind: codex`)

Launches `codex app-server` and communicates via the JSON-RPC stdio protocol (same protocol as the Elixir implementation).

**Requirements:**
- Codex CLI installed
- Configure with the `codex:` section in WORKFLOW.md

### Adding a new adapter

Implement the `AgentAdapter` interface in `src/agents/`:

```typescript
interface AgentAdapter {
  name: string;
  startSession(config: AgentConfig): Promise<AgentSession>;
}

interface AgentSession {
  runTurn(prompt: string, issue: { identifier: string; title: string }): Promise<AgentEvent[]>;
  stop(): Promise<void>;
  getSessionId(): string | null;
  getThreadId(): string | null;
  getPid(): string | null;
}
```

Register in `src/agents/index.ts`.

## Dashboard

### Terminal

When running in a TTY, Symphony displays a live terminal dashboard with:
- Running session count, retry queue, completed count
- Per-session details (issue, state, turn count, elapsed time, tokens)
- Retry queue with backoff timers
- Aggregate token usage and runtime

### HTTP (optional)

Enable with `--port <number>` or `server.port` in WORKFLOW.md.

- `GET /` — HTML dashboard (auto-refreshes every 5s)
- `GET /api/v1/state` — JSON state snapshot
- `GET /api/v1/<issue-identifier>` — Issue-specific details
- `POST /api/v1/refresh` — Trigger immediate poll cycle

## Architecture

```
src/
├── workflow/       # WORKFLOW.md loader (gray-matter)
├── config/         # Typed config with defaults, env var resolution
├── tracker/        # Linear GraphQL client
├── orchestrator/   # Poll loop, dispatch, concurrency, retries, reconciliation
├── workspace/      # Per-issue workspace lifecycle + hooks
├── agents/         # Agent adapter pattern
│   ├── runner.ts   # Adapter interface
│   ├── claude.ts   # Claude Code adapter
│   ├── codex.ts    # Codex adapter
│   └── index.ts    # Adapter registry
├── prompt/         # Template rendering
├── logger/         # Structured logging
├── status/         # Terminal dashboard + HTTP server
└── index.ts        # CLI entry point
```

## Key behaviors (per SPEC.md)

1. Polls Linear on configurable cadence
2. Dispatches issues in active states (respects concurrency limits)
3. Deterministic per-issue workspaces with lifecycle hooks
4. Stops active runs when issues move to terminal states
5. Exponential backoff on transient failures
6. Restart recovery from filesystem + Linear state (no DB needed)
7. Structured logs to file + stderr
8. Terminal dashboard + optional HTTP status surface
9. Dynamic WORKFLOW.md reload without restart

## Design decisions

- **No persistent DB** — state is derived from Linear + filesystem on restart, matching the spec's intentional in-memory design.
- **Strict template rendering** — unknown variables throw errors rather than silently producing empty strings.
- **Auto-approve policy** — both Claude and Codex adapters auto-approve command execution and file changes when `approval_policy: never` (high-trust environment posture matching the Elixir reference).
- **User input = hard failure** — if an agent requests user input, the turn fails immediately (non-interactive session).
- **gray-matter** is the only runtime dependency — everything else uses Node.js built-ins.

## Trust and safety

This implementation targets **trusted environments** with a high-trust configuration:
- Command and file-change approvals are auto-approved
- Workspaces are isolated per-issue under a configurable root
- Workspace path validation prevents directory traversal
- Hooks are trusted configuration (from WORKFLOW.md, which is version-controlled)
- API tokens support `$VAR` indirection to avoid plaintext secrets in workflow files
