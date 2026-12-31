import type { RunGateway } from '../core/gateway.js';
import type { RunTarget } from '../core/types.js';

export type Target = {
  name: string;
  target: Exclude<RunTarget, { kind: 'session' }>;
  /** Only a `ready` environment or an `active` computer can start a run. */
  status?: string;
  /** What a run there has checked out: an environment's active build, a computer's cloned directories. */
  repositories?: string[];
};

export type ListTargetsOutput = {
  targets: Target[];
  /** Targets that matched; more than `targets` holds when the page was cut. */
  total: number;
};

const MAX_TARGETS = 20;

/**
 * Environments (the default first) and then the caller's computers, newest first as Factory lists them.
 * Every whitespace-separated term of `query` must appear in a target's name or one of its repositories.
 */
export async function listTargets(
  gateway: Pick<RunGateway, 'listEnvironments' | 'listComputers'>,
  query = ''
): Promise<ListTargetsOutput> {
  const [environments, computers] = await Promise.all([gateway.listEnvironments(), gateway.listComputers()]);
  const all: Target[] = [
    ...environments
      .toSorted((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false))
      .map(({ id, name, status, repositories }): Target => ({
        name,
        target: { kind: 'environment', environmentId: id },
        status,
        repositories,
      })),
    ...computers.map(({ id, name, status, clonedRepoDirectories }): Target => ({
      name,
      target: { kind: 'computer', computerId: id },
      ...(status !== undefined && { status }),
      ...(clonedRepoDirectories?.length && { repositories: clonedRepoDirectories }),
    })),
  ];
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matched = all.filter(({ name, repositories = [] }) => {
    const text = [name, ...repositories].join('\n').toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  return { targets: matched.slice(0, MAX_TARGETS), total: matched.length };
}
