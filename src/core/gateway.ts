import {
  ContextApiError,
  createContextDocument,
  createContextSpace,
  getContextDocumentByPath,
  listContextDocuments,
  listContextSpaces,
  updateContextDocument,
} from '@factory/droid-sdk';
import {
  DEFAULT_BASE_URL,
  createFactoryClient,
  getMessage,
  getMessages,
  getSession,
  listChildSessions,
  listHomeWorkstreams,
  listSessions,
  listWorkstreams,
  postMessage,
  searchSessions,
} from '@factory/droid-sdk/api';
import { z } from 'zod';

import type { SessionArtifact, SessionStatus } from './types.js';

export interface RawSessionTag {
  name: string;
  metadata?: Record<string, string>;
}

export interface RawSession {
  sessionId: string;
  parent_session_id?: string;
  title?: string;
  status: SessionStatus;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  computerId?: string;
  archived?: boolean;
  archivedAt?: number;
  sessionSettings?: {
    model?: string;
    reasoningEffort?: string;
    interactionMode?: string;
    autonomyLevel?: string;
    archivedAt?: number | null;
    tags?: RawSessionTag[];
  };
  tags?: RawSessionTag[];
  artifacts?: SessionArtifact[];
}

export interface RawChildSession {
  sessionId: string;
  title?: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  tags?: RawSessionTag[];
  artifacts?: SessionArtifact[];
  attention?: { kind?: string } | null;
  archivedAt?: number | null;
  computerId?: string | null;
  computerDeleted?: boolean;
}

export interface RawHomeWorkstream {
  sessionId: string;
  title?: string;
  status: SessionStatus;
  attention?: { kind?: string } | null;
  needsActionCount?: number;
  preview?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RawMessageContentBlock {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
}

export interface RawMessage {
  id: string;
  role: string;
  content: RawMessageContentBlock[];
  createdAt?: number;
  updatedAt?: number;
  seq?: number;
  sender?: { kind: string; sessionId?: string; title?: string };
  author?: { name?: string; email?: string; userId?: string };
  modelId?: string;
  visibility?: string;
  isUserVisible?: boolean;
  isError?: boolean;
}

export interface RawSearchHit {
  messageId: string;
  snippet: string;
}

export interface RawSearchSessionResult {
  sessionId: string;
  title?: string;
  updatedAt: number;
  hits: RawSearchHit[];
}

export interface PostMessageParams {
  sessionId: string;
  text: string;
  sender?:
    | { kind: 'orchestrator'; sessionId: string }
    | { kind: 'agent'; title: string; sessionId: string };
  idempotencyKey?: string;
  computerId?: string;
}

export interface PostMessageOutput {
  messageId: string;
  status: SessionStatus;
  recipientDroidStatus?: SessionStatus;
}

export interface ContextSpaceInfo {
  id: string;
  name: string;
}

export interface ContextDoc {
  id: string;
  path: string;
  version: string;
  body: string;
}

export interface ContextDocMeta {
  id: string;
  path: string;
  version: string;
}

/**
 * Single boundary between swarm-mcp and Factory Cloud (via @factory/droid-sdk).
 * All SDK/API calls go through here so every module is testable without network I/O.
 */
export interface FactoryGateway {
  getSession(sessionId: string): Promise<RawSession | null>;
  listSessions(params?: {
    limit?: number;
    cursor?: string;
    sessionIds?: string[];
    excludeSubagents?: boolean;
    updatedAfter?: number;
    updatedBefore?: number;
  }): Promise<{ sessions: RawSession[]; nextCursor?: string; hasMore: boolean }>;
  listWorkstreams(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ sessions: RawSession[]; nextCursor?: string; hasMore: boolean }>;
  listHomeWorkstreams(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ workstreams: RawHomeWorkstream[]; nextCursor?: string; hasMore: boolean }>;
  listChildSessions(
    sessionId: string,
    params?: {
      includeArtifacts?: boolean;
      includeAttention?: boolean;
      includeArchived?: boolean;
    }
  ): Promise<RawChildSession[]>;
  getMessages(
    sessionId: string,
    params?: { limit?: number; cursor?: string; role?: 'user' | 'assistant' | 'tool' }
  ): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }>;
  getMessage(sessionId: string, messageId: string): Promise<RawMessage | null>;
  postMessage(params: PostMessageParams): Promise<PostMessageOutput>;
  searchSessions(params: {
    query: string;
    limit?: number;
    updatedAfter?: number;
    updatedBefore?: number;
  }): Promise<{ sessions: RawSearchSessionResult[] }>;

  // Factory Context Spaces (cloud-hosted storage for message boards & pub/sub)
  listContextSpaces(): Promise<ContextSpaceInfo[]>;
  createContextSpace(name: string, accessScope: 'organization' | 'members'): Promise<ContextSpaceInfo>;
  listContextDocuments(spaceId: string, pathPrefix?: string): Promise<ContextDocMeta[]>;
  getContextDocumentByPath(spaceId: string, docPath: string): Promise<ContextDoc | null>;
  createContextDocument(spaceId: string, docPath: string, body: string): Promise<ContextDocMeta>;
  updateContextDocument(
    spaceId: string,
    documentId: string,
    expectedVersion: string,
    body: string
  ): Promise<ContextDoc>;
}

const problemSchema = z.object({ detail: z.string(), code: z.string().optional() });

type FactoryProblem = z.infer<typeof problemSchema>;

/** Factory answered an SDK operation with an HTTP error. */
export class FactoryApiError extends Error {
  override readonly name = 'FactoryApiError';
  readonly code: string | undefined;

  constructor(
    op: string,
    readonly status: number,
    problem: FactoryProblem
  ) {
    super(`Factory API ${op} failed (${problem.code ? `${status} ${problem.code}` : status}): ${problem.detail}`);
    this.code = problem.code;
  }
}

type V0Result<T> = ({ data: T; error: undefined } | { data: undefined; error: {} }) & {
  response?: Response;
};

/** Returns a v0 operation's body, or throws Factory's refusal as a FactoryApiError. */
async function v0<T>(op: string, call: Promise<V0Result<T>>): Promise<T> {
  const res = await call;
  if (res.error === undefined) return res.data;
  // No response means the request never reached Factory, so there is no verdict to type.
  if (res.response === undefined) throw res.error;
  const problem = problemSchema.safeParse(res.error);
  throw new FactoryApiError(op, res.response.status, problem.data ?? { detail: JSON.stringify(res.error) });
}

/** Returns a Context Spaces operation's result, or throws Factory's refusal as a FactoryApiError. */
async function context<T>(op: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (!(err instanceof ContextApiError)) throw err;
    throw new FactoryApiError(op, err.status, { detail: err.message, code: err.code });
  }
}

/** Resolves Factory's 404 for `call` as null. */
async function orAbsent<T>(call: Promise<T>): Promise<T | null> {
  try {
    return await call;
  } catch (err) {
    if (err instanceof FactoryApiError && err.status === 404) return null;
    throw err;
  }
}

function normalizeArtifacts(raw: unknown): SessionArtifact[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionArtifact[] = [];
  for (const item of raw) {
    if (typeof item === 'object' && item !== null && 'url' in item && 'kind' in item) {
      const rec = item as Record<string, unknown>;
      out.push({
        id: typeof rec.id === 'string' ? rec.id : String(rec.url),
        url: String(rec.url),
        kind: String(rec.kind),
        ...(typeof rec.title === 'string' && rec.title ? { title: rec.title } : {}),
        ...(typeof rec.provider === 'string' && rec.provider ? { provider: rec.provider } : {}),
      });
    }
  }
  return out;
}

function normalizeRawSession(raw: Record<string, unknown>): RawSession {
  const settings = raw.sessionSettings as RawSession['sessionSettings'] | undefined;
  const archivedFromSettings =
    settings?.archivedAt !== undefined && settings.archivedAt !== null;
  const archived =
    typeof raw.archived === 'boolean'
      ? raw.archived
      : typeof raw.archivedAt === 'number'
        ? true
        : archivedFromSettings;
  const archivedAt =
    typeof raw.archivedAt === 'number'
      ? raw.archivedAt
      : typeof settings?.archivedAt === 'number'
        ? settings.archivedAt
        : undefined;
  return {
    sessionId: String(raw.sessionId),
    ...(typeof raw.parent_session_id === 'string' ? { parent_session_id: raw.parent_session_id } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    status: (raw.status as SessionStatus) ?? 'idle',
    messageCount: typeof raw.messageCount === 'number' ? raw.messageCount : 0,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    ...(typeof raw.completedAt === 'number' ? { completedAt: raw.completedAt } : {}),
    ...(typeof raw.computerId === 'string' ? { computerId: raw.computerId } : {}),
    archived,
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(settings ? { sessionSettings: settings } : {}),
    ...(Array.isArray(raw.tags) ? { tags: raw.tags as RawSessionTag[] } : {}),
    artifacts: normalizeArtifacts(raw.artifacts),
  };
}

export class SdkFactoryGateway implements FactoryGateway {
  private readonly client: ReturnType<typeof createFactoryClient>;
  private readonly apiKey: string;

  constructor(options: { apiKey: string }) {
    this.apiKey = options.apiKey;
    this.client = createFactoryClient({
      apiKey: options.apiKey,
      baseUrl: DEFAULT_BASE_URL,
    });
  }

  private contextOpts(): { apiKey: string; baseUrl: string } {
    return {
      apiKey: this.apiKey,
      baseUrl: DEFAULT_BASE_URL,
    };
  }

  async getSession(sessionId: string): Promise<RawSession | null> {
    const res = await orAbsent(v0('getSession', getSession({ client: this.client, path: { sessionId } })));
    if (res === null) return null;
    return normalizeRawSession(res as unknown as Record<string, unknown>);
  }

  async listSessions(params?: {
    limit?: number;
    cursor?: string;
    sessionIds?: string[];
    excludeSubagents?: boolean;
    updatedAfter?: number;
    updatedBefore?: number;
  }): Promise<{ sessions: RawSession[]; nextCursor?: string; hasMore: boolean }> {
    const res = await v0('listSessions', listSessions({
      client: this.client,
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
        ...(params?.sessionIds && params.sessionIds.length > 0
          ? { sessionIds: params.sessionIds.join(',') }
          : {}),
        ...(params?.excludeSubagents !== undefined
          ? { excludeSubagents: params.excludeSubagents }
          : {}),
        ...(params?.updatedAfter !== undefined ? { updatedAfter: String(params.updatedAfter) } : {}),
        ...(params?.updatedBefore !== undefined ? { updatedBefore: String(params.updatedBefore) } : {}),
      },
    }));
    const data = res as unknown as {
      sessions?: Record<string, unknown>[];
      pagination?: { hasMore?: boolean; nextCursor?: string | null };
    };
    return {
      sessions: (data.sessions ?? []).map(normalizeRawSession),
      ...(data.pagination?.nextCursor ? { nextCursor: data.pagination.nextCursor } : {}),
      hasMore: Boolean(data.pagination?.hasMore),
    };
  }

  async listWorkstreams(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ sessions: RawSession[]; nextCursor?: string; hasMore: boolean }> {
    const res = await v0('listWorkstreams', listWorkstreams({
      client: this.client,
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
      },
    }));
    const data = res as unknown as {
      sessions?: Record<string, unknown>[];
      pagination?: { hasMore?: boolean; nextCursor?: string | null };
    };
    return {
      sessions: (data.sessions ?? []).map(normalizeRawSession),
      ...(data.pagination?.nextCursor ? { nextCursor: data.pagination.nextCursor } : {}),
      hasMore: Boolean(data.pagination?.hasMore),
    };
  }

  async listHomeWorkstreams(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ workstreams: RawHomeWorkstream[]; nextCursor?: string; hasMore: boolean }> {
    const res = await v0('listHomeWorkstreams', listHomeWorkstreams({
      client: this.client,
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
      },
    }));
    const data = res as unknown as {
      workstreams?: Array<Record<string, unknown>>;
      pagination?: { hasMore?: boolean; nextCursor?: string | null };
    };
    const workstreams: RawHomeWorkstream[] = (data.workstreams ?? []).map((item) => {
      const rawStatus = item.status;
      const status: SessionStatus =
        rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'idle'
          ? rawStatus
          : 'idle';
      const rawPreview = item.preview;
      const preview =
        typeof rawPreview === 'string'
          ? rawPreview
          : typeof rawPreview === 'object' &&
              rawPreview !== null &&
              'text' in rawPreview &&
              typeof (rawPreview as { text: unknown }).text === 'string'
            ? (rawPreview as { text: string }).text
            : null;
      return {
        sessionId: String(item.sessionId),
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        status,
        ...(item.attention !== undefined
          ? { attention: item.attention as { kind?: string } | null }
          : {}),
        ...(typeof item.needsActionCount === 'number'
          ? { needsActionCount: item.needsActionCount }
          : {}),
        preview,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
      };
    });
    return {
      workstreams,
      ...(data.pagination?.nextCursor ? { nextCursor: data.pagination.nextCursor } : {}),
      hasMore: Boolean(data.pagination?.hasMore),
    };
  }

  async listChildSessions(
    sessionId: string,
    params?: {
      includeArtifacts?: boolean;
      includeAttention?: boolean;
      includeArchived?: boolean;
    }
  ): Promise<RawChildSession[]> {
    const res = await orAbsent(v0('listChildSessions', listChildSessions({
      client: this.client,
      path: { sessionId },
      query: {
        ...(params?.includeArtifacts !== undefined
          ? { includeArtifacts: params.includeArtifacts }
          : {}),
        ...(params?.includeAttention !== undefined
          ? { includeAttention: params.includeAttention }
          : {}),
        ...(params?.includeArchived !== undefined
          ? { includeArchived: params.includeArchived }
          : {}),
      },
    })));
    const data = res as unknown as { sessions?: Record<string, unknown>[] } | null;
    return (data?.sessions ?? []).map((item) => ({
      sessionId: String(item.sessionId),
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      status: (item.status as SessionStatus) ?? 'idle',
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
      ...(Array.isArray(item.tags) ? { tags: item.tags as RawSessionTag[] } : {}),
      artifacts: normalizeArtifacts(item.artifacts),
      ...(item.attention !== undefined
        ? { attention: item.attention as { kind?: string } | null }
        : {}),
      ...(typeof item.archivedAt === 'number' || item.archivedAt === null
        ? { archivedAt: item.archivedAt as number | null }
        : {}),
      ...(typeof item.computerId === 'string' || item.computerId === null
        ? { computerId: item.computerId as string | null }
        : {}),
      ...(typeof item.computerDeleted === 'boolean'
        ? { computerDeleted: item.computerDeleted }
        : {}),
    }));
  }

  async getMessages(
    sessionId: string,
    params?: { limit?: number; cursor?: string; role?: 'user' | 'assistant' | 'tool' }
  ): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }> {
    const res = await v0('getMessages', getMessages({
      client: this.client,
      path: { sessionId },
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
        ...(params?.role !== undefined ? { role: params.role } : {}),
      },
    }));
    const data = res as unknown as {
      messages?: RawMessage[];
      pagination?: { hasMore?: boolean; nextCursor?: string | null };
    };
    return {
      messages: data.messages ?? [],
      ...(data.pagination?.nextCursor ? { nextCursor: data.pagination.nextCursor } : {}),
      hasMore: Boolean(data.pagination?.hasMore),
    };
  }

  async getMessage(sessionId: string, messageId: string): Promise<RawMessage | null> {
    const res = await orAbsent(
      v0('getMessage', getMessage({ client: this.client, path: { sessionId, messageId } }))
    );
    if (res === null) return null;
    const data = res as unknown as { message?: RawMessage } | RawMessage;
    return 'message' in data && data.message ? data.message : (data as RawMessage);
  }

  async postMessage(params: PostMessageParams): Promise<PostMessageOutput> {
    const res = await v0('postMessage', postMessage({
      client: this.client,
      path: { sessionId: params.sessionId },
      headers: {
        ...(params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : {}),
      },
      body: {
        text: params.text,
        ...(params.computerId ? { computerId: params.computerId } : {}),
        ...(params.sender ? { sender: params.sender } : {}),
      },
    }));
    const data = res as unknown as {
      messageId: string;
      status: SessionStatus;
      recipientDroidStatus?: SessionStatus;
    };
    return {
      messageId: data.messageId,
      status: data.status,
      ...(data.recipientDroidStatus ? { recipientDroidStatus: data.recipientDroidStatus } : {}),
    };
  }

  async searchSessions(params: {
    query: string;
    limit?: number;
    updatedAfter?: number;
    updatedBefore?: number;
  }): Promise<{ sessions: RawSearchSessionResult[] }> {
    const res = await v0('searchSessions', searchSessions({
      client: this.client,
      body: {
        query: params.query,
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.updatedAfter !== undefined ? { updatedAfter: params.updatedAfter } : {}),
        ...(params.updatedBefore !== undefined ? { updatedBefore: params.updatedBefore } : {}),
      },
    }));
    const data = res as unknown as { sessions?: RawSearchSessionResult[] };
    return { sessions: data.sessions ?? [] };
  }

  async listContextSpaces(): Promise<ContextSpaceInfo[]> {
    const spaces: ContextSpaceInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await context(
        'listContextSpaces',
        listContextSpaces({ ...this.contextOpts(), limit: 100, ...(cursor ? { cursor } : {}) })
      );
      for (const item of res.items) {
        spaces.push({ id: item.id, name: item.name });
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return spaces;
  }

  async createContextSpace(
    name: string,
    accessScope: 'organization' | 'members'
  ): Promise<ContextSpaceInfo> {
    const res = await context(
      'createContextSpace',
      createContextSpace({ ...this.contextOpts(), name, accessScope })
    );
    return { id: res.id, name: res.name };
  }

  async listContextDocuments(spaceId: string, pathPrefix?: string): Promise<ContextDocMeta[]> {
    const docs: ContextDocMeta[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await context(
        'listContextDocuments',
        listContextDocuments({
          ...this.contextOpts(),
          spaceId,
          limit: 100,
          ...(pathPrefix ? { pathPrefix } : {}),
          ...(cursor ? { cursor } : {}),
        })
      );
      for (const item of res.items) {
        docs.push({ id: item.id, path: item.path, version: item.version });
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return docs;
  }

  async getContextDocumentByPath(spaceId: string, docPath: string): Promise<ContextDoc | null> {
    const res = await orAbsent(
      context(
        'getContextDocumentByPath',
        getContextDocumentByPath({ ...this.contextOpts(), spaceId, path: docPath })
      )
    );
    if (res === null) return null;
    return { id: res.id, path: res.path, version: res.version, body: res.body };
  }

  async createContextDocument(
    spaceId: string,
    docPath: string,
    body: string
  ): Promise<ContextDocMeta> {
    const res = await context(
      'createContextDocument',
      createContextDocument({ ...this.contextOpts(), spaceId, path: docPath, body })
    );
    return { id: res.id, path: res.path, version: res.version };
  }

  async updateContextDocument(
    spaceId: string,
    documentId: string,
    expectedVersion: string,
    body: string
  ): Promise<ContextDoc> {
    const res = await context(
      'updateContextDocument',
      updateContextDocument({
        ...this.contextOpts(),
        spaceId,
        documentId,
        expectedVersion,
        body,
        merge: 'strict',
      })
    );
    return { id: res.id, path: res.path, version: res.version, body: res.body };
  }
}
