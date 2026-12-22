import type {
  PolicyAction,
  PolicyDecision,
  PolicyTarget,
  SessionIdentity,
  SwarmPolicyConfig,
} from './types.js';

function deny(reason: string): PolicyDecision {
  return { allowed: false, reason };
}

const ALLOW: PolicyDecision = { allowed: true };

/**
 * Canonical authorization rules:
 *   Rule 0: A Task subagent can ONLY talk to its owner (`parentSessionId`).
 *   Rule 1: A SpawnAgent can talk to its orchestrator and other non-archived SpawnAgents
 *           in the same workstream (plus its own workstream board `ws:<id>` when boards are on).
 *   Rule 2: An Orchestrator can talk to its own agents, any other workstream's orchestrator,
 *           and optionally (`allowRunningSessions`) any other running session (plus its own
 *           `ws:<id>` board and cross-workstream `ch:*` topic boards when boards are on).
 */
export function authorize(
  caller: SessionIdentity,
  action: PolicyAction,
  target: PolicyTarget,
  config: SwarmPolicyConfig
): PolicyDecision {
  if (target.kind === 'dm') {
    const peer = target.peer;

    if (caller.sessionId === peer.sessionId) {
      return deny('Cannot message yourself.');
    }

    if (peer.archived) {
      return deny(`Recipient "${peer.title}" (${peer.sessionId}) is archived.`);
    }

    // Rule 0: Task subagent -> owner only.
    if (caller.kind === 'task') {
      if (caller.parentSessionId && peer.sessionId === caller.parentSessionId) {
        return ALLOW;
      }
      return deny(
        `Rule 0: Task subagents can only talk to their owner session (${caller.parentSessionId ?? 'unknown'}).`
      );
    }

    // Rule 1: SpawnAgent -> own orchestrator or non-archived sibling SpawnAgent in same workstream.
    if (caller.kind === 'agent') {
      if (!caller.workstreamId) {
        return deny('SpawnAgent is missing a workstreamId (mission-v2 tag).');
      }
      if (peer.sessionId === caller.workstreamId) {
        return ALLOW;
      }
      if (peer.kind === 'agent' && peer.workstreamId === caller.workstreamId) {
        return ALLOW;
      }
      if (peer.kind === 'task' && peer.parentSessionId === caller.sessionId) {
        return ALLOW;
      }
      return deny(
        `Rule 1: SpawnAgent can only talk to its orchestrator (${caller.workstreamId}) or non-archived SpawnAgents in the same workstream.`
      );
    }

    // Rule 2: Orchestrator -> own agents, any other workstream's orchestrator, or (optionally) any running session.
    if (caller.kind === 'orchestrator') {
      const ownWorkstreamId = caller.workstreamId ?? caller.sessionId;
      if (peer.kind === 'agent' && peer.workstreamId === ownWorkstreamId) {
        return ALLOW;
      }
      if (peer.kind === 'orchestrator') {
        return ALLOW;
      }
      if (peer.kind === 'task' && peer.parentSessionId === caller.sessionId) {
        return ALLOW;
      }
      if (config.allowRunningSessions && peer.kind === 'session' && peer.status === 'running') {
        return ALLOW;
      }
      return deny(
        config.allowRunningSessions
          ? `Rule 2: Orchestrator can only talk to its own agents, another workstream orchestrator, or a running session (target "${peer.title}" is ${peer.kind}, status=${peer.status}).`
          : `Rule 2: Orchestrator can only talk to its own agents or another workstream orchestrator (target "${peer.title}" is ${peer.kind}; set SWARM_ALLOW_RUNNING_SESSIONS=1 to allow running sessions).`
      );
    }

    // Plain standalone session.
    if (config.allowPlainSessions) {
      if (peer.kind === 'task' && peer.parentSessionId !== caller.sessionId) {
        return deny('Cannot message a Task subagent owned by another session.');
      }
      return ALLOW;
    }
    if (peer.kind === 'task' && peer.parentSessionId === caller.sessionId) {
      return ALLOW;
    }
    return deny(
      'Standalone sessions cannot message workstreams or other sessions by default (set SWARM_ALLOW_PLAIN_SESSIONS=1 to opt in).'
    );
  }

  // Board / channel primitives (`ws:*` and `ch:*`).
  if (!config.enableBoards) {
    return deny(
      'Message boards (ws:* / ch:*) are disabled in this configuration (set SWARM_BOARDS=1 to enable).'
    );
  }

  if (caller.kind === 'task') {
    return deny('Rule 0: Task subagents cannot access message boards; communicate only with your owner.');
  }

  if (target.kind === 'ws') {
    const callerWs = caller.kind === 'orchestrator'
      ? (caller.workstreamId ?? caller.sessionId)
      : caller.workstreamId;
    if (callerWs && callerWs.toLowerCase() === target.workstreamId.toLowerCase()) {
      return ALLOW;
    }
    return deny(
      `Workstream board ws:${target.workstreamId} is only accessible to members of that workstream.`
    );
  }

  // Named topic / pub-sub channels (`ch:*`): orchestrators (and opted-in plain sessions) can coordinate across workstreams.
  if (caller.kind === 'orchestrator') {
    return ALLOW;
  }
  if (caller.kind === 'session' && config.allowPlainSessions) {
    return ALLOW;
  }
  return deny(
    `Topic channel ch:${target.slug} requires an orchestrator session (action="${action}").`
  );
}
