/**
 * Structured logging with context fields.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export interface LogContext {
  issue_id?: string;
  issue_identifier?: string;
  session_id?: string;
  [key: string]: unknown;
}

let currentLevel: LogLevel = 'info';
let logStream: fs.WriteStream | null = null;

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function initLogFile(logsRoot: string, filename = 'symphony.log'): void {
  fs.mkdirSync(logsRoot, { recursive: true });
  logStream = fs.createWriteStream(path.join(logsRoot, filename), { flags: 'a' });
}

function formatEntry(level: LogLevel, message: string, ctx?: LogContext): string {
  const ts = new Date().toISOString();
  let line = `${ts} [${level.toUpperCase()}] ${message}`;
  if (ctx) {
    const pairs = Object.entries(ctx)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    if (pairs) line += ` ${pairs}`;
  }
  return line;
}

function emit(level: LogLevel, message: string, ctx?: LogContext): void {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[currentLevel]) return;
  const line = formatEntry(level, message, ctx);

  // stderr for human-visible output
  if (level === 'error' || level === 'warn') {
    process.stderr.write(line + '\n');
  }

  // log file
  if (logStream) {
    logStream.write(line + '\n');
  }
}

export const logger = {
  debug: (msg: string, ctx?: LogContext) => emit('debug', msg, ctx),
  info: (msg: string, ctx?: LogContext) => emit('info', msg, ctx),
  warn: (msg: string, ctx?: LogContext) => emit('warn', msg, ctx),
  error: (msg: string, ctx?: LogContext) => emit('error', msg, ctx),
};
