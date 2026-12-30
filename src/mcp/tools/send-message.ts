import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { SwarmMessagingService } from '../../messaging/service.js';
import {
  errorResult,
  extractCallerSessionId,
  sessionKindSchema,
  sessionStatusSchema,
  structuredResult,
} from '../schemas.js';

export function registerSendMessageTool(server: McpServer, messaging: SwarmMessagingService): void {
  server.registerTool(
    'send_message',
    {
      title: 'Send Swarm Message',
      description: 'DM a session UUID or Factory session URL. Check canMessage first.',
      inputSchema: z.object({
        to: z.string().trim().min(1),
        body: z.string().min(1).max(32_000),
        attachments: z.array(z.string()).min(1).optional()
          .describe('Absolute local paths to images, PDFs or UTF-8 text. No base64.'),
      }).strict(),
      outputSchema: z.object({
        droidMessageId: z.string(),
        recipientId: z.string(),
        recipientTitle: z.string(),
        recipientKind: sessionKindSchema,
        recipientStatus: sessionStatusSchema.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ to, body, attachments }, extra) => {
      try {
        return structuredResult(await messaging.sendMessage({
          callerId: extractCallerSessionId(extra), to, body, ...(attachments && { attachments }),
        }));
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
