import { z } from 'zod';

export const sessionKindSchema = z.enum(['task', 'agent', 'orchestrator', 'session']);
export const sessionStatusSchema = z.enum(['idle', 'pending', 'running']);

export const messageReachSchema = z
  .union([z.boolean(), z.literal('unverified')])
  .describe(
    'true: send_message will deliver. false: swarm policy refuses it. "unverified": a session you do not own; send_message posts and returns Factory\'s verdict.'
  );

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
  canMessage: messageReachSchema,
  archived: z.boolean(),
  preview: z.string().optional(),
  attention: z.string().optional(),
  needsActionCount: z.number().optional(),
  artifacts: z.array(artifactSchema),
  artifactCount: z.number(),
  updatedAt: z.string(),
});

export const subscriptionSchema = z.object({
  channelId: z.string(),
  threadId: z.string(),
  sessionId: z.string(),
  delivery: z.enum(['passive', 'wake']),
  cursorSeq: z.number(),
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
