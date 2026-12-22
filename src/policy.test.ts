import { describe, expect, it } from 'vitest';

import { classifySession } from './identity.js';
import { authorize } from './policy.js';
import { buildStandardFixture, IDS } from './test-helpers.js';
import type { SessionIdentity, SwarmPolicyConfig } from './types.js';

const DEFAULT_CFG: SwarmPolicyConfig = {
  allowRunningSessions: false,
  allowPlainSessions: false,
  enableBoards: false,
};

function idOf(gw: ReturnType<typeof buildStandardFixture>, sessionId: string): SessionIdentity {
  return classifySession(gw.sessions.get(sessionId)!);
}

describe('authorize policy rules (Rules 0, 1, 2 + boards)', () => {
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

  it('Rule 0: Task subagent can ONLY talk to its owner', () => {
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: agentA1 }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: wsA }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: agentA2 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: wsB }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(taskA1, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(taskPlain, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG)).toEqual({ allowed: true });
  });

  it('Rule 1: SpawnAgent talks to own orchestrator, non-archived sibling SpawnAgents, and own Tasks', () => {
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: wsA }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: agentA2 }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: taskA1 }, DEFAULT_CFG)).toEqual({ allowed: true });

    expect(authorize(agentA1, 'post', { kind: 'dm', peer: wsB }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: agentB1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'dm', peer: taskPlain }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('Rule 2: Orchestrator talks to own agents and other workstream orchestrators (not other agents or idle sessions)', () => {
    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentA1 }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentA2 }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: wsB }, DEFAULT_CFG)).toEqual({ allowed: true });

    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentB1 }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'dm', peer: plainRunning }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'dm', peer: plainIdle }, DEFAULT_CFG).allowed).toBe(false);
  });

  it('Rule 2 extension: allowRunningSessions allows orchestrator -> standalone running session only (not foreign workstream agents or tasks)', () => {
    const cfg: SwarmPolicyConfig = { ...DEFAULT_CFG, allowRunningSessions: true };
    expect(authorize(wsA, 'post', { kind: 'dm', peer: plainRunning }, cfg)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'dm', peer: plainIdle }, cfg).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'dm', peer: agentB1 }, cfg).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'dm', peer: taskPlain }, cfg).allowed).toBe(false);
  });

  it('Plain sessions: own Task only by default; arbitrary non-foreign-task peers when allowPlainSessions=true', () => {
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: taskPlain }, DEFAULT_CFG)).toEqual({ allowed: true });
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: wsA }, DEFAULT_CFG).allowed).toBe(false);

    const cfg: SwarmPolicyConfig = { ...DEFAULT_CFG, allowPlainSessions: true };
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: wsA }, cfg)).toEqual({ allowed: true });
    expect(authorize(plainRunning, 'post', { kind: 'dm', peer: taskA1 }, cfg).allowed).toBe(false);
  });

  it('Boards (ws:* and ch:*): disabled by default, properly scoped when enabled', () => {
    expect(authorize(wsA, 'post', { kind: 'ws', workstreamId: IDS.wsA }, DEFAULT_CFG).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'ch', slug: 'deploys' }, DEFAULT_CFG).allowed).toBe(false);

    const boardsOn: SwarmPolicyConfig = { ...DEFAULT_CFG, enableBoards: true };
    expect(authorize(taskA1, 'read', { kind: 'ws', workstreamId: IDS.wsA }, boardsOn).allowed).toBe(false);
    expect(authorize(agentA1, 'post', { kind: 'ws', workstreamId: IDS.wsA }, boardsOn)).toEqual({ allowed: true });
    expect(authorize(wsA, 'post', { kind: 'ws', workstreamId: IDS.wsA }, boardsOn)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'read', { kind: 'ws', workstreamId: IDS.wsB }, boardsOn).allowed).toBe(false);
    expect(authorize(wsA, 'read', { kind: 'ws', workstreamId: IDS.wsB }, boardsOn).allowed).toBe(false);
    expect(authorize(wsA, 'post', { kind: 'ch', slug: 'deploys' }, boardsOn)).toEqual({ allowed: true });
    expect(authorize(agentA1, 'post', { kind: 'ch', slug: 'deploys' }, boardsOn).allowed).toBe(false);
  });
});
