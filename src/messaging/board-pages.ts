import { HUMAN_WRITER_RE, type BoardCursor, type BoardRecord } from '../core/types.js';
import type { AgentWindow, BoardPage } from './board-store.js';

export interface BrowsePage extends Omit<BoardPage, 'cursor'> {
  spaceId: string;
  cursor: BoardCursor;
  snapshot: NonNullable<AgentWindow['snapshot']>;
}

export interface ListedChannel {
  channel: string;
  topic?: string;
  spaceId: string;
}

type View = BrowsePage | { channels: ListedChannel[]; limit: number };

export function projectChannel({ channel, topic }: ListedChannel) {
  return { channel, ...(topic && { topic }) };
}

export function project(row: BoardRecord) {
  return {
    id: row.id,
    from: row.senderLabel,
    ...(!HUMAN_WRITER_RE.test(row.senderId) && { sender: row.senderId }),
    at: row.createdAt,
    kind: row.kind,
    ...(row.threadId && { thread_id: row.threadId }),
    ...(row.kind === 'label' ? { target: row.targetId, label: row.label } : { body: row.body }),
  };
}

// Count exactly the serialized envelope, including the continuation only when
// needed. An oversized first item travels alone, never as a truncated record.
export function pageSize<T>(rows: T[], limit: number, key: 'messages' | 'channels', next: string | undefined, render: (row: T) => unknown = row => row) {
  const empty = { [key]: [] };
  const base = JSON.stringify(empty).length;
  const continued = JSON.stringify({ ...empty, ...(next ? { next_cursor: next } : { more: true }) }).length;
  let size = 0;
  for (let i = 0; i < Math.min(rows.length, limit); i++) {
    size += JSON.stringify(render(rows[i]!)).length + (i ? 1 : 0);
    if (i && size + (i + 1 < rows.length ? continued : base) > 16_000) return i;
  }
  return Math.min(rows.length, limit);
}

export class Bookmarks {
  private readonly saved = new Map<string, { callerId: string; view: View; expires: number }>();

  get(callerId: string, cursor: string) {
    const entry = this.saved.get(cursor);
    if (!entry || entry.callerId !== callerId || entry.expires <= Date.now()) {
      throw new Error('Invalid or expired bookmark. Start this view again without cursor.');
    }
    return entry.view;
  }

  save(callerId: string, view: View, cursor: string) {
    if (this.saved.size >= 256) this.saved.delete(this.saved.keys().next().value!);
    this.saved.set(cursor, { callerId, view, expires: Date.now() + 15 * 60_000 });
    return { next_cursor: cursor };
  }
}
