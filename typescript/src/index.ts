#!/usr/bin/env node

/**
 * Symphony — AI agent orchestration service.
 * Entry point: reads WORKFLOW.md, starts the orchestrator.
 */

import * as path from 'node:path';
import { loadWorkflow } from './workflow/index.js';
import { buildConfig, validateDispatchConfig } from './config/index.js';
import { Orchestrator } from './orchestrator/index.js';
import { logger, setLogLevel, initLogFile } from './logger/index.js';

function printUsage(): void {
  console.log(`
Symphony — AI Agent Orchestration Service

Usage:
  symphony [path/to/WORKFLOW.md] [options]

Options:
  --port <number>      Start HTTP dashboard/API server on this port
  --logs-root <path>   Directory for log files (default: ./log)
  --log-level <level>  Log level: debug, info, warn, error (default: info)
  --help, -h           Show this help message

Examples:
  symphony                          # Use ./WORKFLOW.md
  symphony ./my-workflow.md         # Explicit workflow path
  symphony WORKFLOW.md --port 4040  # With HTTP dashboard
`);
}

function parseArgs(argv: string[]): {
  workflowPath: string;
  port?: number;
  logsRoot: string;
  logLevel: string;
  help: boolean;
} {
  const args = argv.slice(2);
  let workflowPath = './WORKFLOW.md';
  let port: number | undefined;
  let logsRoot = './log';
  let logLevel = 'info';
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }

    if (arg === '--port' && i + 1 < args.length) {
      port = parseInt(args[++i], 10);
      continue;
    }

    if (arg === '--logs-root' && i + 1 < args.length) {
      logsRoot = args[++i];
      continue;
    }

    if (arg === '--log-level' && i + 1 < args.length) {
      logLevel = args[++i];
      continue;
    }

    // Positional argument = workflow path
    if (!arg.startsWith('-')) {
      workflowPath = arg;
    }
  }

  return { workflowPath, port, logsRoot, logLevel, help };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv);

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  // Set log level
  setLogLevel(opts.logLevel as 'debug' | 'info' | 'warn' | 'error');

  // Init log file
  try {
    initLogFile(opts.logsRoot);
  } catch (err) {
    console.error(`Warning: Could not initialize log file: ${err}`);
  }

  // Load workflow
  let workflow;
  try {
    workflow = loadWorkflow(opts.workflowPath);
    logger.info(`Loaded workflow from ${workflow.filePath}`);
  } catch (err) {
    console.error(`Error: ${err}`);
    process.exit(1);
  }

  // Build config
  const config = buildConfig(workflow, { port: opts.port });

  // Validate
  const validationError = validateDispatchConfig(config);
  if (validationError) {
    console.error(`Configuration error: ${validationError}`);
    process.exit(1);
  }

  // Create and start orchestrator
  const orchestrator = new Orchestrator(workflow, config, { port: opts.port });

  // Graceful shutdown
  const shutdown = async () => {
    logger.info('Shutting down...');
    await orchestrator.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await orchestrator.start();
  } catch (err) {
    console.error(`Startup failed: ${err}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Fatal error: ${err}`);
  process.exit(1);
});
