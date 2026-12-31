import { z } from 'zod';

import { HUMAN_WRITER_RE, normalizeSessionId, WORKSTREAM_ACCESS } from '../core/types.js';

export const sessionKindSchema = z.enum(['task', 'agent', 'orchestrator', 'session']);
export const sessionStatusSchema = z.enum(['idle', 'pending', 'running']);

export const artifactSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string().optional(),
  kind: z.string(),
  provider: z.string().optional(),
});

export const discoveredPeerSchema = z.object({
  sessionId: z.string(),
  access: z.enum(WORKSTREAM_ACCESS).optional(),
  kind: sessionKindSchema,
  title: z.string(),
  status: sessionStatusSchema,
  workstreamId: z.string().optional(),
  relationship: z.enum([
    'owner',
    'orchestrator',
    'sibling_agent',
    'own_agent',
    'workstream_orchestrator',
    'foreign_agent',
    'running_session',
    'session',
  ]),
  canMessage: z.boolean(),
  archived: z.boolean(),
  preview: z.string().optional(),
  attention: z.string().optional(),
  needsActionCount: z.number().optional(),
  artifacts: z.array(artifactSchema),
  artifactCount: z.number(),
  updatedAt: z.string(),
});

export const sessionIdInput = z
  .string()
  .trim()
  .min(1)
  .transform(normalizeSessionId)
  .describe('Session UUID or Factory session URL.');

/** A prompt a session is blocked on, as the `--external` tools return it. */
export const requestSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('permission'),
    requestId: z.string(),
    actions: z.array(
      z.object({
        tool: z.string(),
        input: z.record(z.unknown()),
        details: z.object({ type: z.string() }).passthrough(),
      })
    ),
    options: z.array(z.object({ label: z.string(), value: z.string() })),
  }),
  z.object({
    type: z.literal('ask-user'),
    requestId: z.string(),
    questions: z.array(
      z.object({
        index: z.number(),
        topic: z.string(),
        question: z.string(),
        context: z.string().optional(),
        options: z.array(z.string()),
        optionDescriptions: z.array(z.string()).optional(),
        multiSelect: z.boolean().optional(),
      })
    ),
  }),
]);

/** What a session has produced: the links it touched, PRs first, with what it did to each, and its cumulative credits when Factory reports them. */
export const sessionOutcomeShape = {
  artifacts: z.array(artifactSchema.extend({ action: z.string().optional() })),
  artifactCount: z.number(),
  factoryCredits: z.number().optional(),
};

const writerId = z.union([z.string().uuid(), z.string().regex(HUMAN_WRITER_RE)]);
export const boardCursor = z.record(writerId, z.number().int().nonnegative());

export function extractOptionalCallerSessionId(
  extra: { _meta?: Record<string, unknown> } | undefined
): string | undefined {
  const meta = extra?._meta;
  return meta && typeof meta.assemblySessionId === 'string' && meta.assemblySessionId.trim()
    ? meta.assemblySessionId.trim()
    : undefined;
}

export function extractCallerSessionId(
  extra: { _meta?: Record<string, unknown> } | undefined
): string {
  const resolved = extractOptionalCallerSessionId(extra);
  if (!resolved) {
    throw new Error(
      'Unable to identify calling session: MCP request did not include _meta.assemblySessionId.'
    );
  }
  return resolved;
}

export function structuredResult<T extends Record<string, unknown>>(data: T, text?: string) {
  return {
    structuredContent: data,
    content: [{ type: 'text' as const, text: text ?? JSON.stringify(data) }],
  };
}

export function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: message }],
  };
}
