import { z } from 'zod';
import type { ListRequest } from './client';
import type { Permission } from './parts';

export type ResourceKind =
  'worker' | 'pages' | 'd1' | 'kv' | 'r2' | 'do' | 'queue' | 'vectorize' | 'hyperdrive' | 'workflow' | 'ai';

/** What a Worker or a Pages project is connected to. Queues are the exception: their `id` is the name of the queue. */
export interface Binding {
  kind: ResourceKind;
  id: string;
}

const id = z.string().min(1);
const text = z.string().nullish().catch(null);
const instant = z
  .string()
  .transform((value) => Date.parse(value))
  .pipe(z.number());

/** The analytics name a bucket of a jurisdiction like this. */
function bucketId(name: string, jurisdiction: string | null | undefined): string {
  return jurisdiction && jurisdiction !== 'default' ? `${jurisdiction}_${name}` : name;
}

function binding(kind: ResourceKind, bound: string | null | undefined): Binding[] {
  return bound ? [{ kind, id: bound }] : [];
}

/**
 * Only the resources in the settings of a Worker. The settings also contain its variables in plain text, and those of
 * other apps can be secrets, so nothing else may be kept, returned or logged.
 */
export const settingsSchema = z.object({
  bindings: z
    .array(
      z
        .object({
          type: z.string(),
          database_id: text,
          namespace_id: text,
          bucket_name: text,
          jurisdiction: text,
          queue_name: text,
          index_name: text,
          workflow_name: text,
          id: text,
        })
        .transform((bound): Binding[] => {
          switch (bound.type) {
            case 'd1':
              return binding('d1', bound.database_id ?? bound.id);
            case 'kv_namespace':
              return binding('kv', bound.namespace_id);
            case 'r2_bucket':
              return binding('r2', bound.bucket_name && bucketId(bound.bucket_name, bound.jurisdiction));
            case 'durable_object_namespace':
              return binding('do', bound.namespace_id);
            case 'queue':
              return binding('queue', bound.queue_name);
            case 'vectorize':
              return binding('vectorize', bound.index_name);
            case 'hyperdrive':
              return binding('hyperdrive', bound.id);
            case 'workflow':
              return binding('workflow', bound.workflow_name);
            default:
              return [];
          }
        }),
    )
    .nullish()
    .transform((bindings) => bindings?.flat() ?? []),
});

export const schedulesSchema = z.object({ schedules: z.array(z.unknown()).nullish() });

const bindingsByName = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z
    .record(z.string(), z.object(shape).nullable())
    .nullish()
    .transform((entries) => Object.values(entries ?? {}).filter((entry) => entry !== null));

/** The same for a Pages project, whose configuration contains its variables as well. */
const pagesConfigSchema = z
  .object({
    d1_databases: bindingsByName({ id: text }),
    kv_namespaces: bindingsByName({ namespace_id: text }),
    r2_buckets: bindingsByName({ name: text, jurisdiction: text }),
    durable_object_namespaces: bindingsByName({ namespace_id: text }),
    queue_producers: bindingsByName({ name: text }),
    vectorize_bindings: bindingsByName({ index_name: text }),
    hyperdrive_bindings: bindingsByName({ id: text }),
  })
  .nullish()
  .transform((config): Binding[] =>
    config
      ? [
          ...config.d1_databases.flatMap((bound) => binding('d1', bound.id)),
          ...config.kv_namespaces.flatMap((bound) => binding('kv', bound.namespace_id)),
          ...config.r2_buckets.flatMap(({ name, jurisdiction }) => binding('r2', name && bucketId(name, jurisdiction))),
          ...config.durable_object_namespaces.flatMap((bound) => binding('do', bound.namespace_id)),
          ...config.queue_producers.flatMap((bound) => binding('queue', bound.name)),
          ...config.vectorize_bindings.flatMap((bound) => binding('vectorize', bound.index_name)),
          ...config.hyperdrive_bindings.flatMap((bound) => binding('hyperdrive', bound.id)),
        ]
      : [],
  );

function list<Item extends z.ZodType>(permission: Permission, path: string, pageSize: number | null, item: Item) {
  return { permission, path, pageSize, item } satisfies ListRequest<Item> & { permission: Permission };
}

/** Every list that the report reads. There is none of R2 buckets: reading it may count as a Class A operation. */
export const LISTS = {
  scripts: list('Workers Scripts', 'workers/scripts', null, z.object({ id })),
  durableObjects: list(
    'Workers Scripts',
    'workers/durable_objects/namespaces',
    100,
    z.object({ id, script: text, class: text }),
  ),
  workflows: list('Workers Scripts', 'workflows', 100, z.object({ name: id, script_name: text })),
  projects: list(
    'Cloudflare Pages',
    'pages/projects',
    10,
    z.object({
      name: id,
      production_script_name: text,
      preview_script_name: text,
      latest_deployment: z.object({ created_on: instant }).nullish(),
      deployment_configs: z.object({ production: pagesConfigSchema, preview: pagesConfigSchema }).nullish(),
    }),
  ),
  databases: list('D1', 'd1/database', 100, z.object({ uuid: id, name: text, file_size: z.number().nullish() })),
  kvNamespaces: list('Workers KV Storage', 'storage/kv/namespaces', 100, z.object({ id, title: text })),
  queues: list(
    'Queues',
    'queues',
    100,
    z.object({
      queue_id: id,
      queue_name: id,
      consumers: z.array(z.object({ script_name: text })).nullish().catch(null),
      producers: z.array(z.object({ script: text })).nullish().catch(null),
    }),
  ),
  indexes: list('Vectorize', 'vectorize/v2/indexes', null, z.object({ name: id })),
  hyperdrives: list('Hyperdrive', 'hyperdrive/configs', 100, z.object({ id, name: text })),
  subscriptions: list(
    'Billing',
    'subscriptions',
    50,
    z.object({
      rate_plan: z.object({ id: text }).nullish(),
      state: text,
      current_period_start: instant.nullish().catch(null),
      current_period_end: instant.nullish().catch(null),
    }),
  ),
};

export type ListName = keyof typeof LISTS;
export type ListItem<Name extends ListName> = z.infer<(typeof LISTS)[Name]['item']>;

/** Newest first. */
export const deploymentsOf = (project: string) =>
  list(
    'Cloudflare Pages',
    `pages/projects/${encodeURIComponent(project)}/deployments`,
    25,
    z.object({ created_on: instant, is_skipped: z.boolean().nullish() }),
  );
