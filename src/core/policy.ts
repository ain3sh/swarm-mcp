import type {
  MessageReach,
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
 * Canonical messaging authorization rules:
 *   - Task subagent: NO messaging (neither sender nor recipient).
 *   - SpawnAgent (`agent`): constrained to intra-workstream (own orchestrator,
 *     non-archived sibling SpawnAgents in same workstream, and own `ws:<id>` board).
 *   - Orchestrator: own non-archived SpawnAgents, any other workstream orchestrator,
 *     and any non-archived plain session (never another workstream's SpawnAgent children
 *     or Task subagents); plus own `ws:<id>` and `ch:*` boards when enabled.
 *   - Plain regular session (`session`): same cross-session reach as an orchestrator —
 *     can message any workstream orchestrator and any non-archived plain session, but
 *     never a workstream's SpawnAgent children or Task subagents; plus `ch:*` boards.
 */
export function authorize(
  caller: SessionIdentity,
  action: PolicyAction,
  target: PolicyTarget,
  config: SwarmPolicyConfig
): PolicyDecision {
  if (caller.kind === 'task') {
    return deny('Task subagents cannot use swarm messaging.');
  }

  if (target.kind === 'dm') {
    const peer = target.peer;

    if (caller.sessionId === peer.sessionId) {
      return deny('Cannot message yourself.');
    }

    if (peer.archived) {
      return deny(`Recipient "${peer.title}" (${peer.sessionId}) is archived.`);
    }

    if (peer.kind === 'task') {
      return deny('Cannot message Task subagents.');
    }

    // SpawnAgent -> own orchestrator or non-archived sibling SpawnAgent in same workstream.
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
      return deny(
        `SpawnAgent messaging is constrained to its workstream (${caller.workstreamId}): message your orchestrator or a non-archived sibling SpawnAgent.`
      );
    }

    // Orchestrator -> own agents, any other workstream orchestrator, or any plain session.
    if (caller.kind === 'orchestrator') {
      const ownWorkstreamId = caller.workstreamId ?? caller.sessionId;
      if (peer.kind === 'agent' && peer.workstreamId === ownWorkstreamId) {
        return ALLOW;
      }
      if (peer.kind === 'orchestrator' || peer.kind === 'session') {
        return ALLOW;
      }
      return deny(
        `Cannot message SpawnAgent "${peer.title}" directly; message its workstream orchestrator (${peer.workstreamId ?? 'unknown'}) instead.`
      );
    }

    // Plain regular session -> any workstream orchestrator or any other plain session (never SpawnAgent children).
    if (peer.kind === 'orchestrator' || peer.kind === 'session') {
      return ALLOW;
    }
    return deny(
      `Plain sessions cannot message SpawnAgent "${peer.title}" directly; message its workstream orchestrator (${peer.workstreamId ?? 'unknown'}) instead.`
    );
  }

  // Board / channel primitives (`ws:*` and `ch:*`).
  if (!config.enableBoards) {
    return deny(
      'Message boards (ws:* / ch:*) are disabled in this configuration (set SWARM_BOARDS=1 to enable).'
    );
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

  // Named topic / pub-sub channels (`ch:*`): orchestrators and plain sessions (not intra-workstream SpawnAgents).
  if (caller.kind === 'orchestrator' || caller.kind === 'session') {
    return ALLOW;
  }
  return deny(
    `Topic channel ch:${target.slug} is not accessible to SpawnAgent children (action="${action}"); use your workstream board ws:${caller.workstreamId ?? 'unknown'}.`
  );
}

/** The `canMessage` that `discover` and `search_sessions` report for a peer. */
export function messageReach(
  caller: SessionIdentity,
  peer: SessionIdentity,
  config: SwarmPolicyConfig
): MessageReach {
  if (!authorize(caller, 'post', { kind: 'dm', peer }, config).allowed) return false;
  return peer.verified ? true : 'unverified';
}
