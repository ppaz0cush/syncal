import type { UsageApp } from '../../../shared/usage';
import type { AccountData } from './collect';
import { keyOf } from './readings';
import type { Binding } from './resources';

/** Every Worker and every Pages project with what belongs to it. Null when neither of them could be listed. */
export function findApps({ lists, bindings }: Pick<AccountData, 'lists' | 'bindings'>): UsageApp[] | null {
  if (!lists.scripts.ok && !lists.projects.ok) return null;
  const queues = lists.queues.ok ? lists.queues.data : [];
  const workflows = lists.workflows.ok ? lists.workflows.data : [];
  const durableObjects = lists.durableObjects.ok ? lists.durableObjects.data : [];

  const queueIds = new Map(queues.map((queue) => [queue.queue_name, queue.queue_id]));
  const keysOf = (bound: Binding[]) =>
    bound.flatMap(({ kind, id }) => {
      if (kind !== 'queue') return [keyOf(kind, id)];
      const queueId = queueIds.get(id);
      return queueId === undefined ? [] : [keyOf('queue', queueId)];
    });
  const app = (key: string, name: string, resources: string[]) => ({
    key,
    name,
    resources: [...new Set([key, ...resources])],
  });

  const workers = bindings.map(({ script, bindings: bound }) =>
    app(keyOf('worker', script), script, [
      ...durableObjects.filter((entry) => entry.script === script).map(({ id }) => keyOf('do', id)),
      ...workflows.filter((entry) => entry.script_name === script).map(({ name }) => keyOf('workflow', name)),
      ...queues
        .filter(
          ({ consumers, producers }) =>
            consumers?.some((consumer) => consumer.script_name === script) ||
            producers?.some((producer) => producer.script === script),
        )
        .map((queue) => keyOf('queue', queue.queue_id)),
      ...(bound.ok ? keysOf(bound.data) : []),
    ]),
  );
  const projects = (lists.projects.ok ? lists.projects.data : []).map(({ name, deployment_configs: configs }) =>
    app(keyOf('pages', name), name, keysOf([...(configs?.production ?? []), ...(configs?.preview ?? [])])),
  );
  return [...workers, ...projects];
}

/** Why apps are missing or shown without everything they use. Empty when nothing is missing. */
export function missingInApps({ lists, bindings }: Pick<AccountData, 'lists' | 'bindings'>): string[] {
  const parts = [
    lists.scripts,
    lists.projects,
    lists.durableObjects,
    lists.workflows,
    lists.queues,
    ...bindings.map((entry) => entry.bindings),
  ];
  return [...new Set(parts.flatMap((part) => (part.ok ? [] : [part.problem])))];
}
