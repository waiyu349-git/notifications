import type { DashboardSummary } from '../src/types/domain.ts';

/**
 * Persisted Queries allowlist enforced at the GraphQL BFF.
 * Prevents arbitrary ad-hoc query-cost abuse while cutting round trips for composed views.
 */
export const PERSISTED_QUERIES: Record<string, { name: string; maxDepth: number }> = {
  'sha256:dashboard_summary_v1': {
    name: 'DashboardSummary',
    maxDepth: 2,
  },
  'sha256:profile_entitlements_v1': {
    name: 'ProfileEntitlements',
    maxDepth: 2,
  },
};

export interface GraphQLRequest {
  persistedQueryHash?: string;
  query?: string;
  variables?: Record<string, unknown>;
}

export interface GraphQLContext {
  getDashboardSummary: () => DashboardSummary;
}

export function executePersistedGraphQL(
  body: GraphQLRequest,
  ctx: GraphQLContext,
): { status: number; payload: unknown } {
  const hash = body.persistedQueryHash;
  if (!hash || !PERSISTED_QUERIES[hash]) {
    return {
      status: 400,
      payload: {
        errors: [
          {
            message:
              'Only allowlisted Persisted Queries are accepted by the BFF (query-cost guard).',
            extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' },
          },
        ],
      },
    };
  }

  if (hash === 'sha256:dashboard_summary_v1') {
    return {
      status: 200,
      payload: {
        data: {
          dashboardSummary: ctx.getDashboardSummary(),
        },
      },
    };
  }

  if (hash === 'sha256:profile_entitlements_v1') {
    const summary = ctx.getDashboardSummary();
    return {
      status: 200,
      payload: {
        data: {
          profile: {
            ...summary.user,
            features: ['sse-realtime', 'chat-moderation', 'leaderboard-live'],
          },
        },
      },
    };
  }

  return { status: 404, payload: { errors: [{ message: 'Unknown persisted query' }] } };
}
