import type { RawMessage } from '../core/gateway.js';

/** False for rows Factory keeps from people: reminders only the model reads, and rows its own views hide. */
export function isVisible(message: RawMessage): boolean {
  return message.visibility !== 'llm_only' && message.hiddenFromUserViews !== true && message.isUserVisible !== false;
}

/**
 * A request the model answers. The user role also stores tool results, reminders only the model
 * sees, and notices only the person sees; none of those starts a turn.
 */
export function isPrompt(message: RawMessage): boolean {
  return (
    message.role === 'user' &&
    isVisible(message) &&
    (message.visibility === undefined || message.visibility === 'both') &&
    message.systemNotice !== true &&
    message.content.some((block) => block.type === 'text' || block.type === 'image') &&
    !message.content.some((block) => block.type === 'tool_result')
  );
}

/** Something Droid said to the person: a visible assistant row that is not a notice Factory stores under that role. */
export function isReply(message: RawMessage): boolean {
  return message.role === 'assistant' && isVisible(message) && message.systemNotice !== true;
}

export function textOf(message: RawMessage): string {
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text?.trim() ? [block.text.trim()] : []))
    .join('\n');
}

export type Ending =
  | { state: 'failed'; reason: string }
  | { state: 'stopped'; reason: string }
  | { state: 'complete'; answer: string };

/**
 * How a turn ended, read from its newest assistant row, or nothing when that row does not say.
 * Whether the row is a reply is asked first, so no text of a hidden row or a notice is returned,
 * whatever else the row is marked as.
 */
export function endingOf(last: RawMessage): Ending | undefined {
  if (!isReply(last)) return undefined;
  const text = textOf(last);
  if (last.isError) return { state: 'failed', reason: text || 'Droid ended this reply with an error.' };
  if (last.endedEarly) return { state: 'stopped', reason: 'Droid was stopped before it finished this reply.' };
  return isFinalAnswer(last) ? { state: 'complete', answer: text } : undefined;
}

/**
 * Whether a reply can be read as Droid's answer. Factory's public reads carry no end-of-turn
 * field, so this is every sign they do carry that a reply is something else: empty, still
 * streaming, a tool call, or commentary before more work. Their projection turns a progress note
 * of a model without phase labels into plain text, so a turn that ends on one still passes; a
 * terminal-turn field from Factory would replace this test.
 */
function isFinalAnswer(reply: RawMessage): boolean {
  return (
    textOf(reply) !== '' &&
    reply.isStreaming !== true &&
    !reply.content.some((block) => block.type === 'tool_use' || block.isStreaming === true) &&
    reply.openaiPhase !== 'commentary'
  );
}
