/**
 * Linear GraphQL adapter — fetches/normalizes issues.
 */

import type { TrackerConfig } from '../config/index.js';
import { logger } from '../logger/index.js';
import type { Issue, BlockerRef } from './issue.js';

const NETWORK_TIMEOUT_MS = 30000;
const PAGE_SIZE = 50;

interface GraphQLResponse {
  data?: Record<string, unknown>;
  errors?: Array<{ message: string }>;
}

async function graphql(
  config: TrackerConfig,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<GraphQLResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);

  try {
    const resp = await fetch(config.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: config.apiKey,
      },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      throw new Error(`linear_api_status: HTTP ${resp.status}`);
    }

    const json = (await resp.json()) as GraphQLResponse;
    if (json.errors?.length) {
      throw new Error(`linear_graphql_errors: ${json.errors.map((e) => e.message).join('; ')}`);
    }

    return json;
  } finally {
    clearTimeout(timeout);
  }
}

const CANDIDATE_ISSUES_QUERY = `
query CandidateIssues($projectSlug: String!, $states: [String!]!, $after: String) {
  issues(
    first: ${PAGE_SIZE}
    after: $after
    filter: {
      project: { slugId: { eq: $projectSlug } }
      state: { name: { in: $states } }
    }
  ) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      id
      identifier
      title
      description
      priority
      url
      branchName
      createdAt
      updatedAt
      state { name }
      labels { nodes { name } }
      relations(first: 50) {
        nodes {
          type
          relatedIssue {
            id
            identifier
            state { name }
          }
        }
      }
    }
  }
}
`;

const ISSUES_BY_IDS_QUERY = `
query IssuesByIds($ids: [ID!]!) {
  issues(filter: { id: { in: $ids } }) {
    nodes {
      id
      identifier
      title
      description
      priority
      url
      branchName
      createdAt
      updatedAt
      state { name }
      labels { nodes { name } }
      relations(first: 50) {
        nodes {
          type
          relatedIssue {
            id
            identifier
            state { name }
          }
        }
      }
    }
  }
}
`;

const ISSUES_BY_STATES_QUERY = `
query IssuesByStates($projectSlug: String!, $states: [String!]!, $after: String) {
  issues(
    first: ${PAGE_SIZE}
    after: $after
    filter: {
      project: { slugId: { eq: $projectSlug } }
      state: { name: { in: $states } }
    }
  ) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      id
      identifier
      state { name }
    }
  }
}
`;

function normalizeIssue(node: Record<string, unknown>): Issue {
  const stateObj = node.state as Record<string, unknown> | null;
  const labelsObj = node.labels as { nodes?: Array<{ name: string }> } | null;
  const relationsObj = node.relations as { nodes?: Array<Record<string, unknown>> } | null;

  // Extract blockers from inverse relations where type is "blocks"
  const blockedBy: BlockerRef[] = [];
  if (relationsObj?.nodes) {
    for (const rel of relationsObj.nodes) {
      if (rel.type === 'blocks') {
        const related = rel.relatedIssue as Record<string, unknown> | null;
        if (related) {
          const relState = related.state as { name?: string } | null;
          blockedBy.push({
            id: (related.id as string) || null,
            identifier: (related.identifier as string) || null,
            state: relState?.name || null,
          });
        }
      }
    }
  }

  return {
    id: node.id as string,
    identifier: node.identifier as string,
    title: node.title as string,
    description: (node.description as string) || null,
    priority: typeof node.priority === 'number' ? node.priority : null,
    state: stateObj?.name as string || '',
    branchName: (node.branchName as string) || null,
    url: (node.url as string) || null,
    labels: (labelsObj?.nodes || []).map((l) => l.name.toLowerCase()),
    blockedBy,
    createdAt: node.createdAt ? new Date(node.createdAt as string) : null,
    updatedAt: node.updatedAt ? new Date(node.updatedAt as string) : null,
  };
}

export async function fetchCandidateIssues(config: TrackerConfig): Promise<Issue[]> {
  const allIssues: Issue[] = [];
  let after: string | null = null;

  while (true) {
    const variables: Record<string, unknown> = {
      projectSlug: config.projectSlug,
      states: config.activeStates,
    };
    if (after) variables.after = after;

    const result = await graphql(config, CANDIDATE_ISSUES_QUERY, variables);
    const issuesData = (result.data as Record<string, unknown>)?.issues as Record<string, unknown>;
    const nodes = (issuesData?.nodes || []) as Array<Record<string, unknown>>;
    const pageInfo = issuesData?.pageInfo as { hasNextPage: boolean; endCursor: string | null };

    for (const node of nodes) {
      allIssues.push(normalizeIssue(node));
    }

    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }

  return allIssues;
}

export async function fetchIssueStatesByIds(
  config: TrackerConfig,
  ids: string[],
): Promise<Issue[]> {
  if (ids.length === 0) return [];

  const result = await graphql(config, ISSUES_BY_IDS_QUERY, { ids });
  const issuesData = (result.data as Record<string, unknown>)?.issues as Record<string, unknown>;
  const nodes = (issuesData?.nodes || []) as Array<Record<string, unknown>>;

  return nodes.filter((n) => n && n.id).map(normalizeIssue);
}

export async function fetchIssuesByStates(
  config: TrackerConfig,
  states: string[],
): Promise<Issue[]> {
  if (states.length === 0) return [];

  const allIssues: Issue[] = [];
  let after: string | null = null;

  while (true) {
    const variables: Record<string, unknown> = {
      projectSlug: config.projectSlug,
      states,
    };
    if (after) variables.after = after;

    const result = await graphql(config, ISSUES_BY_STATES_QUERY, variables);
    const issuesData = (result.data as Record<string, unknown>)?.issues as Record<string, unknown>;
    const nodes = (issuesData?.nodes || []) as Array<Record<string, unknown>>;
    const pageInfo = issuesData?.pageInfo as { hasNextPage: boolean; endCursor: string | null };

    for (const node of nodes) {
      const stateObj = node.state as { name?: string } | null;
      allIssues.push({
        id: node.id as string,
        identifier: node.identifier as string,
        title: '',
        description: null,
        priority: null,
        state: stateObj?.name || '',
        branchName: null,
        url: null,
        labels: [],
        blockedBy: [],
        createdAt: null,
        updatedAt: null,
      });
    }

    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }

  return allIssues;
}

/**
 * Execute a raw GraphQL query against Linear (for the linear_graphql tool extension).
 */
export async function executeRawGraphQL(
  config: TrackerConfig,
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ success: boolean; data?: unknown; errors?: unknown }> {
  try {
    const result = await graphql(config, query, variables || {});
    if (result.errors?.length) {
      return { success: false, data: result.data, errors: result.errors };
    }
    return { success: true, data: result.data };
  } catch (err) {
    return { success: false, errors: String(err) };
  }
}
