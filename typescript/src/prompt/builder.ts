/**
 * Prompt Builder — renders WORKFLOW.md template with issue data.
 *
 * Uses a simple Liquid-compatible template engine ({{ var }} and {% if/for %}).
 * For strict variable checking, unknown variables cause an error.
 */

import type { Issue } from '../tracker/index.js';

/**
 * Render the workflow prompt template with issue context.
 * Supports {{ issue.field }}, {{ attempt }}, {% if %}, {% for %}.
 */
export function buildPrompt(
  template: string,
  issue: Issue,
  attempt: number | null,
): string {
  if (!template.trim()) {
    return 'You are working on an issue from Linear.';
  }

  // Build context
  const context: Record<string, unknown> = {
    issue: {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description || '',
      priority: issue.priority,
      state: issue.state,
      branch_name: issue.branchName || '',
      url: issue.url || '',
      labels: issue.labels.join(', '),
      blocked_by: issue.blockedBy,
      created_at: issue.createdAt?.toISOString() || '',
      updated_at: issue.updatedAt?.toISOString() || '',
    },
    attempt,
  };

  return renderTemplate(template, context);
}

/**
 * Build a continuation prompt for subsequent turns on the same thread.
 */
export function buildContinuationPrompt(turnNumber: number, maxTurns: number): string {
  return `Continuation guidance:

- The previous turn completed normally, but the Linear issue is still in an active state.
- This is continuation turn #${turnNumber} of ${maxTurns} for the current agent run.
- Resume from the current workspace and workpad state instead of restarting from scratch.
- The original task instructions and prior turn context are already present in this thread, so do not restate them before acting.
- Focus on the remaining ticket work and do not end the turn while the issue stays active unless you are truly blocked.`;
}

/**
 * Simple Liquid-compatible template renderer.
 * Supports: {{ var }}, {{ obj.field }}, {% if var %}, {% endif %},
 * {% for item in array %}, {% endfor %}.
 */
function renderTemplate(template: string, context: Record<string, unknown>): string {
  let result = template;

  // Process {% if var %} ... {% endif %} blocks
  result = processConditionals(result, context);

  // Process {% for item in collection %} ... {% endfor %}
  result = processForLoops(result, context);

  // Process {{ variable }} interpolations
  result = result.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, expr: string) => {
    const value = resolveValue(expr.trim(), context);
    if (value === undefined) {
      throw new Error(`template_render_error: Unknown variable "${expr.trim()}"`);
    }
    if (value === null) return '';
    return String(value);
  });

  return result;
}

function processConditionals(template: string, context: Record<string, unknown>): string {
  // Handle {% if var %} ... {% else %} ... {% endif %}
  const ifRegex = /\{%[-\s]*if\s+(.+?)\s*[-]?%\}([\s\S]*?)\{%[-\s]*endif\s*[-]?%\}/g;

  return template.replace(ifRegex, (_, condition: string, body: string) => {
    const value = resolveValue(condition.trim(), context);
    const isTruthy = value !== null && value !== undefined && value !== false && value !== '' && value !== 0;

    // Check for else
    const elseParts = body.split(/\{%[-\s]*else\s*[-]?%\}/);
    if (isTruthy) {
      return elseParts[0] || '';
    } else {
      return elseParts[1] || '';
    }
  });
}

function processForLoops(template: string, context: Record<string, unknown>): string {
  const forRegex = /\{%[-\s]*for\s+(\w+)\s+in\s+(\S+)\s*[-]?%\}([\s\S]*?)\{%[-\s]*endfor\s*[-]?%\}/g;

  return template.replace(forRegex, (_, itemName: string, collectionExpr: string, body: string) => {
    const collection = resolveValue(collectionExpr.trim(), context);
    if (!Array.isArray(collection)) return '';

    return collection
      .map((item) => {
        const loopContext = { ...context, [itemName]: item };
        return renderTemplate(body, loopContext);
      })
      .join('');
  });
}

function resolveValue(expr: string, context: Record<string, unknown>): unknown {
  const parts = expr.split('.');
  let current: unknown = context;

  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }

  return current;
}
