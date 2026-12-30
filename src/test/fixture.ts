import { randomUUID } from 'node:crypto';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import {
  FactoryApiError,
  type ContextDoc,
  type ContextDocMeta,
  type ContextSpaceInfo,
  type ExecuteDroidTurnParams,
  type FactoryGateway,
  type PostMessageOutput,
  type PostMessageParams,
  type RawChildSession,
  type RawComputer,
  type RawEnvironment,
  type RawHomeWorkstream,
  type RawMessage,
  type RawSearchSessionResult,
  type RawSession,
} from '../core/gateway.js';
import type { RequestResponse, SessionRequest } from '../core/types.js';
import { createExternalMcpServer } from '../mcp/external.js';
import { createSwarmMcpServer } from '../mcp/server.js';
import type { Clock } from '../runs/runs.js';

export const IDS = {
  wsA: '11111111-1111-4111-8111-111111111111',
  agentA1: '11111111-1111-4111-8111-1111111111a1',
  agentA2: '11111111-1111-4111-8111-1111111111a2',
  agentAArchived: '11111111-1111-4111-8111-1111111111a9',
  taskOfA1: '11111111-1111-4111-8111-1111111111b1',
  wsB: '22222222-2222-4222-8222-222222222222',
  agentB1: '22222222-2222-4222-8222-2222222222b1',
  plainRunning: '33333333-3333-4333-8333-333333333331',
  plainIdle: '33333333-3333-4333-8333-333333333332',
  taskOfPlain: '33333333-3333-4333-8333-333333333333',
} as const;

export function makeSession(overrides: Partial<RawSession> & { sessionId: string }): RawSession {
  const now = Date.now();
  return {
    title: 'Untitled',
    status: 'idle',
    messageCount: 0,
    createdAt: now - 60_000,
    updatedAt: now,
    archived: false,
    artifacts: [],
    ...overrides,
  };
}

export function makeOrchestrator(
  sessionId: string,
  title: string,
  opts?: Partial<RawSession> & { spaceId?: string }
): RawSession {
  const { spaceId, ...rest } = opts ?? {};
  return makeSession({
    sessionId,
    title,
    status: 'running',
    tags: [
      {
        name: 'mission-v2',
        metadata: {
          kind: 'orchestrator',
          missionId: sessionId,
          ...(spaceId ? { spaceId } : {}),
        },
      },
    ],
    ...rest,
  });
}

export function makeAgent(
  sessionId: string,
  workstreamId: string,
  title: string,
  opts?: Partial<RawSession> & { spaceId?: string }
): RawSession {
  const { spaceId, ...rest } = opts ?? {};
  return makeSession({
    sessionId,
    title,
    status: 'running',
    tags: [
      {
        name: 'mission-v2',
        metadata: {
          kind: 'agent',
          missionId: workstreamId,
          ...(spaceId ? { spaceId } : {}),
        },
      },
    ],
    ...rest,
  });
}

export function makeTask(
  sessionId: string,
  parentSessionId: string,
  title: string,
  opts?: Partial<RawSession>
): RawSession {
  return makeSession({
    sessionId,
    parent_session_id: parentSessionId,
    title,
    status: 'running',
    ...opts,
  });
}

interface StoredDoc extends ContextDoc {
  createdAt: string;
  spaceId: string;
}

export class FakeFactoryGateway implements FactoryGateway {
  readonly sessions = new Map<string, RawSession>();
  readonly children = new Map<string, RawChildSession[]>();
  readonly homeWorkstreams = new Map<string, RawHomeWorkstream>();
  readonly transcripts = new Map<string, RawMessage[]>();
  readonly postedMessages: PostMessageParams[] = [];

  readonly environments: RawEnvironment[] = [];
  readonly computers: RawComputer[] = [];
  readonly elicitations = new Map<string, SessionRequest[]>();
  readonly launched: ExecuteDroidTurnParams[] = [];
  readonly answered: Array<{ sessionId: string; requestId: string; response: RequestResponse }> = [];
  readonly interrupted: string[] = [];
  /** Factory's verdict on a launch. Replace it to refuse, stall or drop one. */
  launch: (params: ExecuteDroidTurnParams) => Promise<{ sessionId: string; messageId: string }> =
    async (params) => this.accept(params);
  readonly spaces = new Map<string, ContextSpaceInfo>();
  readonly docs = new Map<string, StoredDoc>();
  private versionCounter = 1;
  private clockMs = Date.now();
  injectNextUpdateConflicts = 0;

  private nextTimestamp(): number {
    this.clockMs = Math.max(Date.now(), this.clockMs + 1);
    return this.clockMs;
  }

  addSession(
    session: RawSession,
    homePreview?: { preview?: string; attention?: string; needsActionCount?: number }
  ): void {
    this.sessions.set(session.sessionId, session);
    const missionTag = session.tags?.find((t) => t.name === 'mission-v2')?.metadata;
    if (missionTag?.kind === 'agent' && missionTag.missionId) {
      const list = this.children.get(missionTag.missionId) ?? [];
      list.push({
        sessionId: session.sessionId,
        ...(session.title ? { title: session.title } : {}),
        status: session.status,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.tags ? { tags: session.tags } : {}),
        ...(session.artifacts ? { artifacts: session.artifacts } : {}),
        ...(session.archivedAt !== undefined ? { archivedAt: session.archivedAt } : {}),
      });
      this.children.set(missionTag.missionId, list);
    } else if (session.parent_session_id) {
      const list = this.children.get(session.parent_session_id) ?? [];
      list.push({
        sessionId: session.sessionId,
        ...(session.title ? { title: session.title } : {}),
        status: session.status,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.artifacts ? { artifacts: session.artifacts } : {}),
        ...(session.archivedAt !== undefined ? { archivedAt: session.archivedAt } : {}),
      });
      this.children.set(session.parent_session_id, list);
    } else if (missionTag?.kind === 'orchestrator') {
      this.homeWorkstreams.set(session.sessionId, {
        sessionId: session.sessionId,
        access: 'owner',
        ...(session.title ? { title: session.title } : {}),
        status: session.status,
        ...(homePreview?.preview ? { preview: homePreview.preview } : {}),
        ...(homePreview?.attention ? { attention: { kind: homePreview.attention } } : {}),
        ...(homePreview?.needsActionCount !== undefined
          ? { needsActionCount: homePreview.needsActionCount }
          : {}),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      });
    }
  }

  addMessage(sessionId: string, msg: RawMessage): void {
    const list = this.transcripts.get(sessionId) ?? [];
    list.push({
      ...msg,
      seq: msg.seq ?? list.length,
      createdAt: msg.createdAt ?? Date.now() + list.length,
    });
    this.transcripts.set(sessionId, list);
    const s = this.sessions.get(sessionId);
    if (s) s.messageCount = list.length;
  }

  async getWhoami(): ReturnType<FactoryGateway['getWhoami']> { return { principalKind: 'human', userId: IDS.wsA }; }

  async getSession(sessionId: string): Promise<RawSession | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async listSessions(params?: {
    limit?: number;
    cursor?: string;
    sessionIds?: string[];
    excludeSubagents?: boolean;
    updatedAfter?: number;
    updatedBefore?: number;
  }): Promise<{ sessions: RawSession[]; nextCursor?: string; hasMore: boolean }> {
    let list = [...this.sessions.values()];
    if (params?.sessionIds && params.sessionIds.length > 0) {
      const set = new Set(params.sessionIds);
      list = list.filter((s) => set.has(s.sessionId));
    }
    if (params?.excludeSubagents) {
      list = list.filter((s) => !s.parent_session_id);
    }
    if (params?.updatedAfter !== undefined) {
      list = list.filter((s) => s.updatedAt >= params.updatedAfter!);
    }
    if (params?.updatedBefore !== undefined) {
      list = list.filter((s) => s.updatedAt <= params.updatedBefore!);
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    const limit = params?.limit ?? 50;
    return { sessions: list.slice(0, limit), hasMore: list.length > limit };
  }

  async listWorkstreams(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ sessions: RawSession[]; nextCursor?: string; hasMore: boolean }> {
    const list = [...this.sessions.values()]
      .filter((s) => s.tags?.some((t) => t.name === 'mission-v2' && t.metadata?.kind === 'orchestrator'))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const limit = params?.limit ?? 50;
    return { sessions: list.slice(0, limit), hasMore: list.length > limit };
  }

  async listHomeWorkstreams(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ workstreams: RawHomeWorkstream[]; nextCursor?: string; hasMore: boolean }> {
    const list = [...this.homeWorkstreams.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const limit = params?.limit ?? 50;
    return { workstreams: list.slice(0, limit), hasMore: list.length > limit };
  }

  async listChildSessions(
    sessionId: string,
    params?: {
      includeArtifacts?: boolean;
      includeAttention?: boolean;
      includeArchived?: boolean;
    }
  ): Promise<RawChildSession[]> {
    const list = this.children.get(sessionId) ?? [];
    if (params?.includeArchived) return [...list];
    return list.filter((c) => typeof c.archivedAt !== 'number' && !c.computerDeleted);
  }

  async getMessages(
    sessionId: string,
    params?: { limit?: number; cursor?: string; role?: 'user' | 'assistant' | 'tool' }
  ): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }> {
    let list = [...(this.transcripts.get(sessionId) ?? [])];
    if (params?.role) {
      list = list.filter((m) => m.role === params.role);
    }
    const offset = params?.cursor ? Number(params.cursor) : 0;
    const limit = params?.limit ?? 50;
    const slice = list.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < list.length;
    return {
      messages: slice,
      ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
      hasMore,
    };
  }

  async getMessage(sessionId: string, messageId: string): Promise<RawMessage | null> {
    const list = this.transcripts.get(sessionId) ?? [];
    return list.find((m) => m.id === messageId) ?? null;
  }

  async postMessage(params: PostMessageParams): Promise<PostMessageOutput> {
    this.postedMessages.push(params);
    const target = this.sessions.get(params.sessionId);
    const messageId = `msg_${randomUUID().slice(0, 8)}`;
    this.addMessage(params.sessionId, {
      id: messageId,
      role: 'user',
      content: [{ type: 'text', text: params.text }],
      ...(params.sender ? { sender: params.sender } : {}),
      createdAt: this.nextTimestamp(),
    });
    return {
      messageId,
      status: target?.status ?? 'pending',
      recipientDroidStatus: target?.status ?? 'pending',
    };
  }

  async searchSessions(params: {
    query: string;
    limit?: number;
    updatedAfter?: number;
    updatedBefore?: number;
  }): Promise<{ sessions: RawSearchSessionResult[] }> {
    const q = params.query.trim().toLowerCase();
    const results: RawSearchSessionResult[] = [];
    for (const session of this.sessions.values()) {
      if (params.updatedAfter !== undefined && session.updatedAt < params.updatedAfter) continue;
      if (params.updatedBefore !== undefined && session.updatedAt > params.updatedBefore) continue;
      const msgs = this.transcripts.get(session.sessionId) ?? [];
      const hits: Array<{ messageId: string; snippet: string }> = [];
      for (const m of msgs) {
        const text = m.content
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text!)
          .join(' ');
        if (text.toLowerCase().includes(q)) {
          hits.push({ messageId: m.id, snippet: text });
        }
      }
      if (hits.length > 0 || (session.title?.toLowerCase().includes(q) ?? false)) {
        results.push({
          sessionId: session.sessionId,
          ...(session.title ? { title: session.title } : {}),
          updatedAt: session.updatedAt,
          hits,
        });
      }
    }
    const limit = params.limit ?? 20;
    return { sessions: results.slice(0, limit) };
  }

  /** Accepts a launch as Factory does: a new running session, or a follow-up in the target session. */
  accept({ target, prompt }: ExecuteDroidTurnParams): { sessionId: string; messageId: string } {
    const sessionId = target.kind === 'session' ? target.sessionId : randomUUID();
    const session = this.sessions.get(sessionId);
    if (session) session.status = 'running';
    else if (target.kind === 'session') {
      throw new FactoryApiError('executeDroidTurn', 404, { detail: 'Session does not exist.' });
    } else this.addSession(makeSession({ sessionId, title: prompt.slice(0, 40), status: 'running' }));
    const messageId = `msg_${randomUUID().slice(0, 8)}`;
    this.addMessage(sessionId, {
      id: messageId,
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      createdAt: this.nextTimestamp(),
    });
    return { sessionId, messageId };
  }

  async listEnvironments(): Promise<RawEnvironment[]> {
    return [...this.environments];
  }

  async listComputers(): Promise<RawComputer[]> {
    return [...this.computers];
  }

  async executeDroidTurn(params: ExecuteDroidTurnParams): Promise<{ sessionId: string; messageId: string }> {
    this.launched.push(params);
    return this.launch(params);
  }

  private requireSession(op: string, sessionId: string): RawSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new FactoryApiError(op, 404, { detail: 'Session does not exist.' });
    return session;
  }

  async listSessionElicitations(sessionId: string): Promise<SessionRequest[]> {
    this.requireSession('listSessionElicitations', sessionId);
    return [...(this.elicitations.get(sessionId) ?? [])];
  }

  async answerSessionElicitation(
    sessionId: string,
    requestId: string,
    response: RequestResponse
  ): Promise<{ requestId: string; selectedOption?: string }> {
    this.requireSession('answerSessionElicitation', sessionId);
    const pending = this.elicitations.get(sessionId) ?? [];
    if (!pending.some((request) => request.requestId === requestId)) {
      throw new FactoryApiError('answerSessionElicitation', 409, {
        detail: 'This prompt is not pending.',
        code: 'prompt_not_pending',
      });
    }
    this.elicitations.set(sessionId, pending.filter((request) => request.requestId !== requestId));
    this.answered.push({ sessionId, requestId, response });
    return { requestId, ...('selectedOption' in response && { selectedOption: response.selectedOption }) };
  }

  async interruptSession(sessionId: string): Promise<{ status: RawSession['status'] }> {
    const session = this.requireSession('interruptSession', sessionId);
    this.interrupted.push(sessionId);
    session.status = 'idle';
    return { status: session.status };
  }

  async listContextSpaces(): Promise<ContextSpaceInfo[]> {
    return [...this.spaces.values()];
  }

  async listContextDocuments(spaceId: string, pathPrefix?: string, include?: 'body'): Promise<ContextDocMeta[]> {
    const out: ContextDocMeta[] = [];
    for (const doc of this.docs.values()) {
      if (doc.spaceId !== spaceId) continue;
      if (pathPrefix && !doc.path.startsWith(pathPrefix)) continue;
      const { id, path, version, createdAt, body } = doc;
      out.push({ id, path, version, createdAt, ...(include && { body }) });
    }
    return out;
  }

  async getContextDocumentByPath(spaceId: string, docPath: string): Promise<ContextDoc | null> {
    const doc = this.docs.get(`${spaceId}::${docPath}`);
    return doc ? { id: doc.id, path: doc.path, version: doc.version, body: doc.body } : null;
  }

  async createContextDocument(
    spaceId: string,
    docPath: string,
    body: string
  ): Promise<ContextDocMeta> {
    const key = `${spaceId}::${docPath}`;
    if (this.docs.has(key)) {
      throw new FactoryApiError('createContextDocument', 409, { detail: 'Document already exists.' });
    }
    const doc: StoredDoc = {
      createdAt: new Date(this.nextTimestamp()).toISOString(),
      id: `doc_${randomUUID().slice(0, 8)}`,
      spaceId,
      path: docPath,
      version: `v${this.versionCounter++}`,
      body,
    };
    this.docs.set(key, doc);
    return { id: doc.id, path: doc.path, version: doc.version, createdAt: doc.createdAt };
  }

  async updateContextDocument(
    spaceId: string,
    documentId: string,
    expectedVersion: string,
    body: string
  ): Promise<ContextDoc> {
    if (this.injectNextUpdateConflicts > 0) {
      this.injectNextUpdateConflicts -= 1;
      throw new FactoryApiError('updateContextDocument', 409, { detail: 'Version conflict.' });
    }
    for (const [key, doc] of this.docs.entries()) {
      if (doc.spaceId === spaceId && doc.id === documentId) {
        if (doc.version !== expectedVersion) {
          throw new FactoryApiError('updateContextDocument', 409, { detail: 'Version mismatch.' });
        }
        const updated: StoredDoc = {
          ...doc,
          version: `v${this.versionCounter++}`,
          body,
        };
        this.docs.set(key, updated);
        return { id: updated.id, path: updated.path, version: updated.version, body: updated.body };
      }
    }
    throw new Error(`Document ${documentId} not found`);
  }
}

export function buildStandardFixture(): FakeFactoryGateway {
  const gw = new FakeFactoryGateway();
  gw.spaces.set('space_ws_a', { id: 'space_ws_a', name: 'Workstream A Space', accessScope: 'members' });
  gw.addSession(
    makeOrchestrator(IDS.wsA, 'Auth Refactor Workstream', {
      spaceId: 'space_ws_a',
      sessionSettings: { model: 'claude-opus-4' },
    }),
    { preview: 'Coordinating OAuth token refresh and session cleanup', attention: 'waiting_for_review', needsActionCount: 1 }
  );
  gw.addSession(
    makeAgent(IDS.agentA1, IDS.wsA, 'Backend OAuth Worker', {
      spaceId: 'space_ws_a',
      sessionSettings: { model: 'claude-sonnet-4' },
      artifacts: [
        { id: 'pr-101', url: 'https://github.com/org/repo/pull/101', title: 'Fix token lock timeout', kind: 'github_pr' },
      ],
    })
  );
  gw.addSession(
    makeAgent(IDS.agentA2, IDS.wsA, 'Frontend Login Worker', {
      spaceId: 'space_ws_a',
      status: 'idle',
      sessionSettings: { model: 'gpt-5' },
    })
  );
  gw.addSession(
    makeAgent(IDS.agentAArchived, IDS.wsA, 'Archived Old Worker', {
      spaceId: 'space_ws_a',
      archived: true,
      archivedAt: Date.now() - 1000,
    })
  );
  gw.addSession(makeTask(IDS.taskOfA1, IDS.agentA1, 'Explore OAuth tests'));

  gw.addSession(
    makeOrchestrator(IDS.wsB, 'Billing Pipeline Workstream', {
      sessionSettings: { model: 'claude-opus-4' },
    }),
    { preview: 'Migrating Stripe webhooks' }
  );
  gw.addSession(makeAgent(IDS.agentB1, IDS.wsB, 'Stripe Webhook Worker'));

  gw.addSession(makeSession({ sessionId: IDS.plainRunning, title: 'Live Debug Session', status: 'running' }));
  gw.addSession(makeSession({ sessionId: IDS.plainIdle, title: 'Old Scratch Session', status: 'idle' }));
  gw.addSession(makeTask(IDS.taskOfPlain, IDS.plainRunning, 'Subagent grep'));
  return gw;
}

/** An MCP client connected to `server` in memory. */
export async function connectInMemory(server: McpServer, clientName: string) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => Promise.all([client.close(), server.close()]) };
}

/** A real server over the standard fixture, with an MCP client connected to it in memory. */
export async function connectTestClient() {
  const gw = buildStandardFixture();
  const runtime = createSwarmMcpServer({
    config: { apiKey: 'fk-test' },
    gateway: gw,
  });
  return { ...(await connectInMemory(runtime.server, 'test-droid')), gw, boardStore: runtime.boardStore };
}

/** The `--external` server over an empty fake gateway, with an MCP client connected to it in memory. */
export async function connectExternalClient(options: { gateway?: FakeFactoryGateway; clock?: Clock } = {}) {
  const gw = options.gateway ?? new FakeFactoryGateway();
  const { server } = createExternalMcpServer({
    config: { apiKey: 'fk-test' },
    gateway: gw,
    ...(options.clock && { clock: options.clock }),
  });
  return { ...(await connectInMemory(server, 'test-host')), gw };
}

/** A clock tests move by hand: `sleep` advances it at once, then runs `onSleep` so a test can change the world mid-wait. */
export class FakeClock implements Clock {
  private ms = Date.now();
  readonly slept: number[] = [];
  onSleep: () => void | Promise<void> = () => {};

  now = (): number => this.ms;

  sleep = async (ms: number): Promise<void> => {
    this.slept.push(ms);
    this.ms += ms;
    await this.onSleep();
  };

  advance(ms: number): void {
    this.ms += ms;
  }
}

/** A promise a test settles by hand. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
