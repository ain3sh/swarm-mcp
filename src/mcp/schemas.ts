import { z } from 'zod';

import { HUMAN_WRITER_RE, LABELS, POST_KINDS, RECORD_KINDS, WORKSTREAM_ACCESS } from '../core/types.js';

export const sessionKindSchema = z.enum(['task', 'agent', 'orchestrator', 'session']);
export const sessionStatusSchema = z.enum(['idle', 'pending', 'running']);

export const artifactSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string().optional(),
  kind: z.string(),
  provider: z.string().optional(),
});

export const deliveryReceiptSchema = z.union([
  z.object({
    messageId: z.string(),
    recipientId: z.string(),
    status: z.literal('delivered'),
    droidMessageId: z.string(),
    recipientStatus: sessionStatusSchema.optional(),
    attemptedAt: z.string(),
  }),
  z.object({
    messageId: z.string(),
    recipientId: z.string(),
    status: z.literal('failed'),
    error: z.string(),
    attemptedAt: z.string(),
  }),
]);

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

const writerId = z.union([z.string().uuid(), z.string().regex(HUMAN_WRITER_RE)]);
export const boardCursor = z.record(writerId, z.number().int().nonnegative());

const recordFields = z.object({
  id: z.string().uuid(),
  senderId: writerId,
  senderLabel: z.string(),
  localSeq: z.number().int().positive(),
  createdAt: z.string().datetime(),
  threadId: z.string().uuid().optional(),
});

export const boardRecord = z.discriminatedUnion('kind', [
  recordFields.extend({
    kind: z.enum(POST_KINDS),
    topic: z.string().optional(),
    body: z.string(),
    expectReply: z.boolean(),
  }),
  recordFields.extend({
    kind: z.literal('label'),
    targetId: z.string().uuid(),
    label: z.enum(LABELS),
  }),
]);

export const subscriptionSchema = z.object({
  delivery: z.enum(['passive', 'wake']),
  cursors: z.record(z.enum([...RECORD_KINDS, 'all']), boardCursor),
  threadId: z.union([z.literal(''), z.string().uuid()]),
  channelId: z.string(),
  sessionId: z.string().uuid(),
  updatedAt: z.string(),
});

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
