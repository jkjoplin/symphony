/**
 * Workflow Loader — reads WORKFLOW.md YAML front matter + prompt body.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import matter from 'gray-matter';

export interface WorkflowDefinition {
  config: Record<string, unknown>;
  promptTemplate: string;
  filePath: string;
}

export type WorkflowError =
  | { code: 'missing_workflow_file'; path: string }
  | { code: 'workflow_parse_error'; message: string }
  | { code: 'workflow_front_matter_not_a_map'; path: string };

export function loadWorkflow(filePath: string): WorkflowDefinition {
  const resolved = path.resolve(filePath);

  if (!fs.existsSync(resolved)) {
    throw makeWorkflowError({ code: 'missing_workflow_file', path: resolved });
  }

  let raw: string;
  try {
    raw = fs.readFileSync(resolved, 'utf-8');
  } catch (err) {
    throw makeWorkflowError({
      code: 'workflow_parse_error',
      message: `Failed to read ${resolved}: ${err}`,
    });
  }

  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(raw);
  } catch (err) {
    throw makeWorkflowError({
      code: 'workflow_parse_error',
      message: `YAML parse error in ${resolved}: ${err}`,
    });
  }

  const config = parsed.data;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw makeWorkflowError({ code: 'workflow_front_matter_not_a_map', path: resolved });
  }

  const promptTemplate = parsed.content.trim();

  return { config: config as Record<string, unknown>, promptTemplate, filePath: resolved };
}

function makeWorkflowError(err: WorkflowError): Error {
  const error = new Error(`[${err.code}] ${'message' in err ? err.message : err.path}`);
  (error as any).workflowError = err;
  return error;
}

/**
 * Watch a workflow file for changes and invoke the callback on modification.
 */
export function watchWorkflow(
  filePath: string,
  onChange: (workflow: WorkflowDefinition | null, error: Error | null) => void,
): fs.FSWatcher {
  const resolved = path.resolve(filePath);
  let debounce: NodeJS.Timeout | null = null;

  return fs.watch(resolved, () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      try {
        const workflow = loadWorkflow(resolved);
        onChange(workflow, null);
      } catch (err) {
        onChange(null, err as Error);
      }
    }, 100);
  });
}
