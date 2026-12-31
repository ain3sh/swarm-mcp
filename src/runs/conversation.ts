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
    message.content.some((block) => block.type === 'text') &&
    !message.content.some((block) => block.type === 'tool_result')
  );
}

export function textOf(message: RawMessage): string {
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text?.trim() ? [block.text.trim()] : []))
    .join('\n');
}

/**
 * Whether an assistant row can be read as Droid's answer. Factory's public reads carry no
 * end-of-turn field, so this is every sign they do carry that a row is something else: hidden,
 * empty, still streaming, a tool call, commentary before more work, an error, or cut short.
 * Their projection turns a progress note of a model without phase labels into plain text, so a
 * turn that ends on one still passes; a terminal-turn field from Factory would replace this test.
 */
export function isFinalAnswer(message: RawMessage): boolean {
  return (
    isVisible(message) &&
    textOf(message) !== '' &&
    message.isStreaming !== true &&
    !message.content.some((block) => block.type === 'tool_use' || block.isStreaming === true) &&
    message.openaiPhase !== 'commentary' &&
    message.isError !== true &&
    message.endedEarly !== true
  );
}
