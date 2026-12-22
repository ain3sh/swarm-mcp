import { describe, expect, it } from 'vitest';

import { classifySession } from '../core/identity.js';
import { authorize } from '../core/policy.js';
import type { SessionIdentity, SwarmPolicyConfig } from '../core/types.js';
import { buildStandardFixture, IDS } from './fixture.js';

const DEFAULT_CFG: SwarmPolicyConfig = { enableBoards: false };
const BOARDS_CFG: SwarmPolicyConfig = { enableBoards: true };

function idOf(gw: ReturnType<typeof buildStandardFixture>, sessionId: string): SessionIdentity {
  return classifySession(gw.sessions.get(sessionId)!);
}

describe('authorize policy rules', () => {
  const gw = buildStandardFixture();
  const wsA = idOf(gw, IDS.wsA);
  const agentA1 = idOf(gw, IDS.agentA1);
  const agentA2 = idOf(gw, IDS.agentA2);
  const agentArchived = idOf(gw, IDS.agentAArchived);
  const taskA1 = idOf(gw, IDS.taskOfA1);
  const wsB = idOf(gw, IDS.wsB);
  const agentB1 = idOf(gw, IDS.agentB1);
  const plainRunning = idOf(gw, IDS.plainRunning);
  const plainIdle = idOf(gw, IDS.plainIdle);
  const taskPlain = idOf(gw, IDS.taskOfPlain);

  it('denies self-send and messaging archived peers', () => {
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: agentA1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: agentArchived }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentArchived }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('Task subagents: NO messaging (neither sender nor target)', () => {
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: agentA1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: wsA }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(taskPlain, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG).allowed).toBe(false);

    // Nobody can message Task subagents either
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: taskA1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'dm', peer: taskA1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: taskPlain }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('SpawnAgent: constrained strictly to own workstream (own orchestrator + non-archived siblings)', () => {
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: wsA }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: agentA2 }, DEFAULT_CFG)).toEqual({ allowed: true });

    expect(authorize(agentA1, 'post', { kind: 'dm', peer: wsB }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: agentB1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: plainIdle }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('Orchestrator: own agents, any other workstream orchestrator, and any plain session (never foreign SpawnAgents)', () => {
    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentA1 }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentA2 }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: wsB }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: plainIdle }, DEFAULT_CFG)).toEqual({ allowed: true });

    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentB1 }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('Plain regular session: same reach as orchestrator — any workstream orchestrator or plain session, never SpawnAgent children', () => {
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: wsA }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: wsB }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: plainIdle }, DEFAULT_CFG)).toEqual({ allowed: true });

    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: agentA1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: agentB1 }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('Boards (ws:* and ch:*): disabled by default, properly scoped when enabled', () => {
    expect(authorize(wsA, 'post', { kind: 'ws', workstreamId: IDS.wsA }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'ch', slug: 'deploys' }, DEFAULT_CFG).allowed).toBe(false);

    expect(authorize(taskA1, 'read', { kind: 'ws', workstreamId: IDS.wsA }, BOARDS_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'ws', workstreamId: IDS.wsA }, BOARDS_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'ws', workstreamId: IDS.wsA }, BOARDS_CFG)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'read', { kind: 'ws', workstreamId: IDS.wsB }, BOARDS_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'read', { kind: 'ws', workstreamId: IDS.wsB }, BOARDS_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'ch', slug: 'deploys' }, BOARDS_CFG)).toEqual({ allowed: true });
    expect(authorize(plainRunning, 'post', { kind: 'ch', slug: 'deploys' }, BOARDS_CFG)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'post', { kind: 'ch', slug: 'deploys' }, BOARDS_CFG).allowed).toBe(false);
  });
});
