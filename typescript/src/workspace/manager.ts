/**
 * Workspace Manager — per-issue dirs, lifecycle hooks.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import type { HooksConfig, WorkspaceConfig } from '../config/index.js';
import { logger } from '../logger/index.js';

export interface Workspace {
  path: string;
  workspaceKey: string;
  createdNow: boolean;
}

/**
 * Sanitize issue identifier to a safe workspace directory name.
 * Only [A-Za-z0-9._-] allowed; everything else becomes '_'.
 */
export function sanitizeWorkspaceKey(identifier: string): string {
  return identifier.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Create or reuse a workspace for an issue.
 */
export function createForIssue(
  identifier: string,
  wsConfig: WorkspaceConfig,
  hooksConfig: HooksConfig,
): Workspace {
  const workspaceKey = sanitizeWorkspaceKey(identifier);
  const wsRoot = path.resolve(wsConfig.root);
  const wsPath = path.join(wsRoot, workspaceKey);

  // Safety: ensure workspace path is under root
  const normalizedRoot = path.resolve(wsRoot) + path.sep;
  const normalizedWs = path.resolve(wsPath);
  if (!normalizedWs.startsWith(normalizedRoot.slice(0, -1))) {
    throw new Error(`Workspace path ${normalizedWs} is outside workspace root ${wsRoot}`);
  }

  let createdNow = false;
  if (!fs.existsSync(wsPath)) {
    fs.mkdirSync(wsPath, { recursive: true });
    createdNow = true;
  } else if (!fs.statSync(wsPath).isDirectory()) {
    // Remove non-directory and recreate
    fs.rmSync(wsPath);
    fs.mkdirSync(wsPath, { recursive: true });
    createdNow = true;
  }

  const workspace: Workspace = { path: wsPath, workspaceKey, createdNow };

  if (createdNow && hooksConfig.afterCreate) {
    try {
      runHook('after_create', hooksConfig.afterCreate, wsPath, hooksConfig.timeoutMs);
    } catch (err) {
      // after_create failure is fatal to workspace creation — remove partial workspace
      try {
        fs.rmSync(wsPath, { recursive: true, force: true });
      } catch { /* ignore cleanup errors */ }
      throw err;
    }
  }

  return workspace;
}

/**
 * Run a hook script in the workspace directory.
 */
export function runHook(
  hookName: string,
  script: string,
  workspacePath: string,
  timeoutMs: number,
): void {
  logger.info(`Running hook ${hookName}`, { issue_identifier: path.basename(workspacePath) });
  try {
    execSync(`bash -lc ${JSON.stringify(script)}`, {
      cwd: workspacePath,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
  } catch (err) {
    throw new Error(`Hook ${hookName} failed: ${err}`);
  }
}

/**
 * Run before_run hook. Failure aborts the current attempt.
 */
export function runBeforeRunHook(
  workspacePath: string,
  hooksConfig: HooksConfig,
): void {
  if (hooksConfig.beforeRun) {
    runHook('before_run', hooksConfig.beforeRun, workspacePath, hooksConfig.timeoutMs);
  }
}

/**
 * Run after_run hook. Failure is logged and ignored.
 */
export function runAfterRunHook(
  workspacePath: string,
  hooksConfig: HooksConfig,
): void {
  if (hooksConfig.afterRun) {
    try {
      runHook('after_run', hooksConfig.afterRun, workspacePath, hooksConfig.timeoutMs);
    } catch (err) {
      logger.warn(`after_run hook failed (ignored): ${err}`);
    }
  }
}

/**
 * Run before_remove hook and delete workspace.
 */
export function removeWorkspace(
  workspacePath: string,
  hooksConfig: HooksConfig,
): void {
  if (fs.existsSync(workspacePath)) {
    if (hooksConfig.beforeRemove) {
      try {
        runHook('before_remove', hooksConfig.beforeRemove, workspacePath, hooksConfig.timeoutMs);
      } catch (err) {
        logger.warn(`before_remove hook failed (ignored): ${err}`);
      }
    }
    try {
      fs.rmSync(workspacePath, { recursive: true, force: true });
      logger.info(`Removed workspace ${workspacePath}`);
    } catch (err) {
      logger.warn(`Failed to remove workspace ${workspacePath}: ${err}`);
    }
  }
}
