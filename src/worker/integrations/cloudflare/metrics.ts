import type { UsageItem } from '../../../shared/usage';
import type { Row } from './analytics';
import type { AccountData, Lists } from './collect';
import type { MetricId } from './limits';
import { bothParts, failure, mapPart, type Part } from './parts';
import { readR2 } from './r2';
import {
  countOf,
  directory,
  latest,
  sumOf,
  total,
  totalOf,
  unlisted,
  type Directory,
  type Reading,
} from './readings';

const MS_PER_MINUTE = 60_000;
/** Incoming WebSocket messages that count as one request. */
const MESSAGES_PER_REQUEST = 20;

/** What was used of every limit. Null leaves the limit out of the report. */
export function readMetrics({
  lists,
  analytics,
  deployments,
  cronTriggers,
}: AccountData): Record<MetricId, Part<Reading> | null> {
  const workers = directory('worker', 'Worker', lists.scripts, ({ id }) => [id, id]);
  const projects = directory('pages', 'Pages project', lists.projects, ({ name }) => [name, name]);
  const databases = directory('d1', 'database', lists.databases, ({ uuid, name }) => [uuid, name]);
  const namespaces = directory('kv', 'namespace', lists.kvNamespaces, ({ id, title }) => [id, title]);
  const objects = directory('do', 'namespace', lists.durableObjects, (entry) => [
    entry.id,
    entry.class && entry.script ? `${entry.class} (${entry.script})` : (entry.class ?? entry.script),
  ]);
  const queues = directory('queue', 'queue', lists.queues, (queue) => [queue.queue_id, queue.queue_name]);
  const workflows = directory('workflow', 'workflow', lists.workflows, ({ name }) => [name, name]);
  const hyperdrives = directory('hyperdrive', 'configuration', lists.hyperdrives, ({ id, name }) => [id, name]);
  const indexes = directory('vectorize', 'index', lists.indexes, ({ name }) => [name, name]);

  const d1 = (used: (row: Row<'d1'>) => number) =>
    totalOf(analytics.d1, (row) => databases.item(row.dimensions.databaseId, used(row)));
  const kv = (action: string) =>
    totalOf(analytics.kvOperations, ({ dimensions, sum }) =>
      namespaces.item(dimensions.namespaceId, dimensions.actionType === action ? sum.requests : 0),
    );
  const activity = (used: (row: Row<'durableObjectsActivity'>) => number) =>
    totalOf(analytics.durableObjectsActivity, (row) => objects.item(row.dimensions.namespaceId, used(row)));

  return {
    'workers.requests': bothParts(analytics.workers, analytics.pages, (workerRows, pagesRows) =>
      total(requestsByApp(workerRows, pagesRows, lists.projects, workers, projects)),
    ),
    'workers.scripts': countOf(lists.scripts),
    'workers.cron-triggers': totalOf(cronTriggers, ({ script, count }) => workers.item(script, count)),
    'workers.build-minutes': mapPart(analytics.builds, (rows) => sumOf(rows.map(({ sum }) => sum.buildMinutes))),

    'pages.builds': totalOf(deployments, ({ project, count }) => projects.item(project, count)),
    'pages.projects': countOf(lists.projects),

    'd1.rows-read': d1(({ sum }) => sum.rowsRead),
    'd1.rows-written': d1(({ sum }) => sum.rowsWritten),
    'd1.storage': databaseSizes(lists.databases, databases),
    'd1.databases': countOf(lists.databases),

    'kv.reads': kv('read'),
    'kv.writes': kv('write'),
    'kv.deletes': kv('delete'),
    'kv.lists': kv('list'),
    'kv.storage': stored(
      analytics.kvStorage,
      namespaces,
      ({ dimensions }) => dimensions.namespaceId,
      ({ max }) => max.byteCount,
    ),
    'kv.namespaces': countOf(lists.kvNamespaces),

    'durable-objects.requests': bothParts(
      analytics.durableObjects,
      activity(({ sum }) => Math.ceil(sum.inboundWebsocketMsgCount / MESSAGES_PER_REQUEST)),
      (rows, messages) =>
        total([
          ...rows.map(({ dimensions, sum }) => objects.item(dimensions.namespaceId, sum.requests)),
          ...messages.items,
        ]),
    ),
    'durable-objects.duration': activity(({ sum }) => sum.duration),
    'durable-objects.rows-read': activity(({ sum }) => sum.rowsRead),
    'durable-objects.rows-written': activity(({ sum }) => sum.rowsWritten),
    'durable-objects.storage': stored(
      analytics.durableObjectsStorage,
      objects,
      ({ dimensions }) => dimensions.namespaceId,
      ({ max }) => max.storedBytes,
    ),

    ...readR2(analytics),

    'queues.operations': totalOf(analytics.queues, ({ dimensions, sum }) =>
      queues.item(dimensions.queueId, sum.billableOperations),
    ),
    'queues.queues': countOf(lists.queues),

    'workers-ai.neurons': totalOf(analytics.ai, ({ dimensions, sum }) =>
      unlisted('ai', dimensions.modelId, sum.totalNeurons, 'Unknown model'),
    ),

    'workflows.steps': totalOf(analytics.workflows, ({ dimensions, sum }) =>
      workflows.item(dimensions.workflowName, sum.stepCount),
    ),

    'hyperdrive.queries': totalOf(analytics.hyperdrive, ({ dimensions, count }) =>
      hyperdrives.item(dimensions.configId, count),
    ),

    'vectorize.queried': bothParts(analytics.vectorizeQueries, analytics.vectorizeStorage, (queries, storage) => {
      const queried = queries.filter(({ sum }) => sum.queriedVectorDimensions > 0);
      const names = new Set(queried.map(({ dimensions }) => dimensions.indexName));
      return total([
        ...queried.map(({ dimensions, sum }) => indexes.item(dimensions.indexName, sum.queriedVectorDimensions)),
        ...latest(storage, ({ dimensions }) => dimensions.indexName)
          .filter(({ dimensions }) => names.has(dimensions.indexName))
          .map(({ dimensions, max }) => indexes.item(dimensions.indexName, max.storedVectorDimensions)),
      ]);
    }),
    'vectorize.stored': stored(
      analytics.vectorizeStorage,
      indexes,
      ({ dimensions }) => dimensions.indexName,
      ({ max }) => max.storedVectorDimensions,
    ),
    'vectorize.indexes': countOf(lists.indexes),

    'browser-run.time': mapPart(analytics.browser, (rows) =>
      sumOf(rows.map(({ sum }) => sum.totalSessionDurationMs / MS_PER_MINUTE)),
    ),
  };
}

/** What the resources that still exist store now. */
function stored<Entry extends { dimensions: { date: string } }>(
  part: Part<Entry[]>,
  resources: Directory,
  idOf: (row: Entry) => string,
  used: (row: Entry) => number,
): Part<Reading> {
  return mapPart(part, (rows) =>
    total(
      latest(rows, idOf)
        .filter((row) => resources.mayExist(idOf(row)))
        .map((row) => resources.item(idOf(row), used(row))),
    ),
  );
}

function databaseSizes(list: Lists['databases'], databases: Directory): Part<Reading> {
  if (list.ok && list.data.some(({ file_size: size }) => typeof size !== 'number')) {
    return failure('bad_response', 'Cloudflare did not report the size of every database.');
  }
  return totalOf(list, ({ uuid, file_size: size }) => databases.item(uuid, size ?? 0));
}

/** The functions of a Pages project run as Workers with names of their own, one for production and one for previews. */
function requestsByApp(
  workerRows: Row<'workers'>[],
  pagesRows: Row<'pages'>[],
  list: Lists['projects'],
  workers: Directory,
  projects: Directory,
): UsageItem[] {
  const projectOf = new Map<string, string>();
  for (const project of list.ok ? list.data : []) {
    for (const script of [project.production_script_name, project.preview_script_name]) {
      if (script) projectOf.set(script, project.name);
    }
  }
  const counted = new Set(pagesRows.map(({ dimensions }) => dimensions.scriptName).filter(Boolean));
  return [
    ...pagesRows.map(({ dimensions: { scriptName }, sum }) =>
      projects.item(projectOf.get(scriptName) ?? scriptName, sum.requests),
    ),
    // A script that shows up in both datasets has the same requests in both.
    ...workerRows
      .filter(({ dimensions }) => !counted.has(dimensions.scriptName))
      .map(({ dimensions: { scriptName }, sum }) => {
        const project = projectOf.get(scriptName);
        return project ? projects.item(project, sum.requests) : workers.item(scriptName, sum.requests);
      }),
  ];
}
