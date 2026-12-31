import {
  ContextApiError,
  createContextDocument,
  getContextDocumentByPath,
  listContextDocuments,
  listContextSpaces,
  updateContextDocument,
} from '@factory/droid-sdk';
import {
  DEFAULT_BASE_URL,
  answerSessionElicitation,
  type AnswerSessionElicitationRequestBody,
  type AnswerSessionElicitationResponse,
  createFactoryClient,
  executeDroidTurn,
  type ExecuteDroidTurnResponse,
  getMessage,
  getMessages,
  getSession,
  getWhoami,
  interruptSession,
  type InterruptSessionResponse,
  listChildSessions,
  listComputers,
  type ListComputersResponse,
  listEnvironments,
  type ListEnvironmentsResponse,
  listHomeWorkstreams,
  type ListHomeWorkstreamsResponse,
  listSessionElicitations,
  type ListSessionElicitationsResponse,
  listSessions,
  listWorkstreams,
  postMessage,
  searchSessions,
  type PostMessageRequestBody,
} from '@factory/droid-sdk/api';
import { z } from 'zod';

import type {
  RequestResponse,
  RunTarget,
  SessionArtifact,
  SessionRequest,
  SessionStatus,
  WorkstreamAccess,
} from './types.js';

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
  access: WorkstreamAccess;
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
  isStreaming?: boolean;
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
  hiddenFromUserViews?: boolean;
  systemNotice?: boolean;
  isError?: boolean;
  endedEarly?: boolean;
  isStreaming?: boolean;
  openaiPhase?: string | null;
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

export interface PostMessageParams extends PostMessageRequestBody {
  sessionId: string;
  idempotencyKey?: string;
}

export interface PostMessageOutput {
  messageId: string;
  status: SessionStatus;
  recipientDroidStatus?: SessionStatus;
}

export interface RawEnvironment {
  id: string;
  name: string;
  status: string;
  isDefault?: boolean;
  repositories: string[];
}

export interface RawComputer {
  id: string;
  name: string;
  status?: string;
  clonedRepoDirectories?: string[];
}

export interface ExecuteDroidTurnParams {
  target: RunTarget;
  prompt: string;
}

/** A link the session touched and, when Factory reports it, what the session did to it (`create`, `view`, `merge`, …). */
export type RunArtifact = SessionArtifact & { action?: string };

/** What a run reads of its session: whether it is working, when that last changed, and what it has produced. */
export interface RunSession {
  sessionId: string;
  status: SessionStatus;
  updatedAt: number;
  /** Credits the session and its subagents consumed; absent when Factory does not report usage. */
  factoryCredits?: number;
  artifacts: RunArtifact[];
}

export interface ContextSpaceInfo {
  id: string;
  name: string;
  accessScope: 'organization' | 'members';
}

export interface ContextDoc {
  id: string;
  path: string;
  version: string;
  body: string;
}

export interface ContextDocMeta {
  createdAt: string;
  body?: string;
  id: string;
  path: string;
  version: string;
}

/**
 * Single boundary between swarm-mcp and Factory Cloud (via @factory/droid-sdk).
 * All SDK/API calls go through here so every module is testable without network I/O.
 */
export interface FactoryGateway {
  getWhoami(): Promise<{ principalKind?: string; userId: string }>;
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
  listContextDocuments(spaceId: string, pathPrefix?: string, include?: 'body'): Promise<ContextDocMeta[]>;
  getContextDocumentByPath(spaceId: string, docPath: string): Promise<ContextDoc | null>;
  createContextDocument(spaceId: string, docPath: string, body: string): Promise<ContextDocMeta>;
  updateContextDocument(
    spaceId: string,
    documentId: string,
    expectedVersion: string,
    body: string
  ): Promise<ContextDoc>;
}

/**
 * What the `--external` server needs from Factory to start runs and follow them. The same adapter
 * serves it; a host that implements `FactoryGateway` for the swarm server owes none of it.
 */
export interface RunGateway {
  getRunSession(sessionId: string, signal?: AbortSignal): Promise<RunSession | null>;
  getMessages(
    sessionId: string,
    params?: { limit?: number; cursor?: string; signal?: AbortSignal }
  ): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }>;
  listEnvironments(): Promise<RawEnvironment[]>;
  listComputers(): Promise<RawComputer[]>;
  executeDroidTurn(params: ExecuteDroidTurnParams): Promise<{ sessionId: string; messageId: string }>;
  listSessionElicitations(sessionId: string, signal?: AbortSignal): Promise<SessionRequest[]>;
  answerSessionElicitation(
    sessionId: string,
    requestId: string,
    response: RequestResponse
  ): Promise<{ requestId: string; selectedOption?: string }>;
  interruptSession(sessionId: string): Promise<{ status: SessionStatus }>;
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

/** The same links as `normalizeArtifacts`, each with the action Factory recorded for it. */
function normalizeRunArtifacts(raw: unknown): RunArtifact[] {
  const actions = new Map<string, string>();
  for (const item of Array.isArray(raw) ? raw : []) {
    const rec = item as { id?: unknown; url?: unknown; action?: unknown } | null;
    if (typeof rec?.action === 'string') actions.set(typeof rec.id === 'string' ? rec.id : String(rec.url), rec.action);
  }
  return normalizeArtifacts(raw).map((artifact) => {
    const action = actions.get(artifact.id);
    return action ? { ...artifact, action } : artifact;
  });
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

/**
 * Factory's base-host contract: an HTTP(S) origin with an optional path prefix and no credentials,
 * query or fragment. Trailing slashes are stripped so route paths append cleanly.
 */
const baseHostSchema = z.string().trim().transform((value, context) => {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be an HTTP(S) host without credentials, a query, or a fragment' });
    return z.NEVER;
  }
  return value.replace(/\/+$/, '');
});

const contextHostSchema = z.object({ premBaseHostV2: baseHostSchema });

type Principal = Awaited<ReturnType<FactoryGateway['getWhoami']>> & { contextBaseUrl: string };

export class SdkFactoryGateway implements FactoryGateway, RunGateway {
  private readonly client: ReturnType<typeof createFactoryClient>;
  private readonly apiKey: string;
  private principal: Promise<Principal> | undefined;

  constructor(options: { apiKey: string }) {
    this.apiKey = options.apiKey;
    this.client = createFactoryClient({
      apiKey: options.apiKey,
      baseUrl: DEFAULT_BASE_URL,
    });
  }

  /** One whoami lookup per process: shared while in flight, forgotten if it fails. */
  getWhoami(): Promise<Principal> {
    return (this.principal ??= this.discover().catch((err: unknown) => {
      this.principal = undefined;
      throw err;
    }));
  }

  /** The hosted API does not serve `/api/context`; whoami names the organization's host that does. */
  private async discover(): Promise<Principal> {
    const actor = await v0('getWhoami', getWhoami({
      client: this.client,
      headers: { 'X-Factory-Whoami-Extended': 'true' },
    }));
    if (!actor) throw new Error('Missing authenticated principal.');
    const host = contextHostSchema.safeParse(actor);
    if (!host.success) throw new Error('Factory named no usable Context Spaces host for this organization.');
    return { ...actor, contextBaseUrl: host.data.premBaseHostV2 };
  }

  private async contextOpts(): Promise<{ apiKey: string; baseUrl: string }> {
    return { apiKey: this.apiKey, baseUrl: (await this.getWhoami()).contextBaseUrl };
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
    const data = await v0<ListHomeWorkstreamsResponse>('listHomeWorkstreams', listHomeWorkstreams({
      client: this.client,
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
      },
    }));
    const workstreams = data.workstreams.map((item): RawHomeWorkstream => ({
      sessionId: item.sessionId,
      access: item.access === 'owner' ? 'owner' : 'member',
      title: item.title,
      status: item.status === 'running' ? 'running' : item.status === 'pending' ? 'pending' : 'idle',
      ...(item.attention !== undefined ? { attention: item.attention } : {}),
      ...(item.needsActionCount !== null ? { needsActionCount: item.needsActionCount } : {}),
      preview: typeof item.preview === 'string' ? item.preview : item.preview?.text ?? null,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));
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
    params?: { limit?: number; cursor?: string; role?: 'user' | 'assistant' | 'tool'; signal?: AbortSignal }
  ): Promise<{ messages: RawMessage[]; nextCursor?: string; hasMore: boolean }> {
    const res = await v0('getMessages', getMessages({
      client: this.client,
      path: { sessionId },
      ...(params?.signal ? { signal: params.signal } : {}),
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

  async postMessage({ sessionId, idempotencyKey, ...body }: PostMessageParams): Promise<PostMessageOutput> {
    const res = await v0('postMessage', postMessage({
      client: this.client,
      path: { sessionId },
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
      body,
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

  async getRunSession(sessionId: string, signal?: AbortSignal): Promise<RunSession | null> {
    const res = await orAbsent(
      v0('getSession', getSession({ client: this.client, path: { sessionId }, ...(signal && { signal }) }))
    );
    if (res === null) return null;
    const raw = res as unknown as Record<string, unknown>;
    return {
      sessionId,
      // No default: a status Factory did not send must never read as `idle`.
      status: raw.status as SessionStatus,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      ...(typeof raw.factoryCredits === 'number' && { factoryCredits: raw.factoryCredits }),
      artifacts: normalizeRunArtifacts(raw.artifacts),
    };
  }

  async listEnvironments(): Promise<RawEnvironment[]> {
    const data = await v0<ListEnvironmentsResponse>('listEnvironments', listEnvironments({ client: this.client }));
    return data.environments.map((environment) => {
      // A run launches from the active build: its repositories, an empty list included, and its source.
      const repositories = environment.activeRepositories ?? environment.repositories;
      const source = environment.activeSource ?? environment.source;
      return {
        id: environment.id,
        name: environment.name,
        status: environment.status === 'ready' && source.unavailable ? 'unavailable' : environment.status,
        ...(environment.isDefault !== undefined && { isDefault: environment.isDefault }),
        repositories: repositories.map(({ url }) => url),
      };
    });
  }

  async listComputers(): Promise<RawComputer[]> {
    const data = await v0<ListComputersResponse>('listComputers', listComputers({ client: this.client }));
    return data.computers.map(({ id, name, status, clonedRepoDirectories }) => ({
      id,
      name,
      ...(status !== undefined && { status }),
      ...(clonedRepoDirectories && { clonedRepoDirectories }),
    }));
  }

  async executeDroidTurn(body: ExecuteDroidTurnParams): Promise<{ sessionId: string; messageId: string }> {
    const { sessionId, messageId } = await v0<ExecuteDroidTurnResponse>('executeDroidTurn', executeDroidTurn({
      client: this.client,
      body,
    }));
    return { sessionId, messageId };
  }

  async listSessionElicitations(sessionId: string, signal?: AbortSignal): Promise<SessionRequest[]> {
    const data = await v0<ListSessionElicitationsResponse>(
      'listSessionElicitations',
      listSessionElicitations({ client: this.client, path: { sessionId }, ...(signal && { signal }) })
    );
    return data.elicitations.map((item): SessionRequest =>
      item.type === 'permission'
        ? {
            type: item.type,
            requestId: item.requestId,
            actions: item.toolUses.map(({ toolUse, details }) => ({ tool: toolUse.name, input: toolUse.input, details })),
            options: item.options.map(({ label, value }) => ({ label, value })),
          }
        : {
            type: item.type,
            requestId: item.requestId,
            questions: item.questions.map(({ index, topic, question, context, options, optionDescriptions, multiSelect }) => ({
              index,
              topic,
              question,
              ...(context !== undefined && { context }),
              options,
              ...(optionDescriptions !== undefined && { optionDescriptions }),
              ...(multiSelect !== undefined && { multiSelect }),
            })),
          }
    );
  }

  async answerSessionElicitation(
    sessionId: string,
    requestId: string,
    response: RequestResponse
  ): Promise<{ requestId: string; selectedOption?: string }> {
    const data = await v0<AnswerSessionElicitationResponse>('answerSessionElicitation', answerSessionElicitation({
      client: this.client,
      path: { sessionId, requestId },
      // Factory, not this client, knows which options the prompt offers.
      body: response as AnswerSessionElicitationRequestBody,
    }));
    return {
      requestId: data.requestId,
      ...(data.selectedOption !== undefined && { selectedOption: data.selectedOption }),
    };
  }

  async interruptSession(sessionId: string): Promise<{ status: SessionStatus }> {
    const data = await v0<InterruptSessionResponse>(
      'interruptSession',
      interruptSession({ client: this.client, path: { sessionId } })
    );
    return { status: data.status as SessionStatus };
  }

  async listContextSpaces(): Promise<ContextSpaceInfo[]> {
    const spaces: ContextSpaceInfo[] = [];
    let cursor: string | undefined;
    do {
      const res = await context(
        'listContextSpaces',
        listContextSpaces({ ...(await this.contextOpts()), limit: 100, ...(cursor ? { cursor } : {}) })
      );
      spaces.push(...res.items);
      cursor = res.nextCursor ?? undefined;
    } while (cursor);
    return spaces;
  }

  async listContextDocuments(spaceId: string, pathPrefix?: string, include?: 'body'): Promise<ContextDocMeta[]> {
    const docs: ContextDocMeta[] = [];
    let cursor: string | undefined;
    do {
      const res = await context(
        'listContextDocuments',
        listContextDocuments({
          ...(await this.contextOpts()),
          spaceId,
          limit: 100,
          ...(pathPrefix ? { pathPrefix } : {}),
          ...(include && { include }),
          ...(cursor ? { cursor } : {}),
        })
      );
      if (res.omittedItems) throw new Error(`Incomplete document listing in space ${spaceId}.`);
      for (const item of res.items) {
        const { id, path, version, createdAt, body } = item;
        docs.push({ id, path, version, createdAt, ...(body !== undefined && { body }) });
      }
      cursor = res.nextCursor ?? undefined;
    } while (cursor);
    return docs;
  }

  async getContextDocumentByPath(spaceId: string, docPath: string): Promise<ContextDoc | null> {
    const res = await orAbsent(
      context(
        'getContextDocumentByPath',
        getContextDocumentByPath({ ...(await this.contextOpts()), spaceId, path: docPath })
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
      createContextDocument({ ...(await this.contextOpts()), spaceId, path: docPath, body })
    );
    return { id: res.id, path: res.path, version: res.version, createdAt: res.createdAt };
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
        ...(await this.contextOpts()),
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
