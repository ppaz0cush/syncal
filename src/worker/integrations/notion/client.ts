import { z } from 'zod';
import type { IntegrationContext } from '../../platform/definitions';
import type { IntegrationErrorKind } from '../../platform/errors';
import { HttpClient, type HttpRequest } from '../../platform/http';

const DEFAULT_BASE_URL = 'https://api.notion.com';
const API_VERSION = '2026-12-01';
const PAGE_SIZE = 100;
const MAX_DATA_SOURCES = 1000;
/** Every page has exactly one title property, and its id is always "title". */
const TITLE_ID = 'title';

export interface NotionDataSourceSummary {
  id: string;
  name: string;
  url: string | null;
}

/** Property ids are always the decoded form. Notion sends them URL-encoded. */
export interface NotionProperty {
  id: string;
  name: string;
  type: string;
  /** Option names of select, multi_select and status properties. */
  options: string[];
  rollupFunction: string | null;
}

export interface NotionDataSource extends NotionDataSourceSummary {
  inTrash: boolean;
  properties: NotionProperty[];
}

export interface NotionValue {
  type: string;
  /** Content of the field named like the type. Read it with the helpers in values.ts. */
  data: unknown;
}

export interface NotionPage {
  id: string;
  url: string;
  /** By property id. Contains the title and the requested properties only. */
  properties: Map<string, NotionValue>;
}

export interface NotionQuery {
  /** Properties to return in addition to the title. */
  propertyIds: string[];
  filter?: Record<string, unknown>;
  sorts?: Record<string, unknown>[];
  /** Stop after this many pages. */
  limit: number;
}

const richTextSchema = z.array(z.looseObject({ plain_text: z.string().catch('') })).catch([]);

const listSchema = z.looseObject({
  results: z.array(z.looseObject({ object: z.string().optional() })),
  has_more: z.boolean().catch(false),
  next_cursor: z.string().nullable().catch(null),
  request_status: z.looseObject({ type: z.string() }).optional().catch(undefined),
});

const userSchema = z.looseObject({
  name: z.string().nullish().catch(null),
  bot: z.looseObject({ workspace_name: z.string().nullish().catch(null) }).optional().catch(undefined),
});

const dataSourceSchema = z.looseObject({
  id: z.string().min(1),
  title: richTextSchema,
  url: z.string().nullish().catch(null),
  in_trash: z.boolean().catch(false),
});

const propertySchema = z.looseObject({ id: z.string().min(1), type: z.string() });
const optionsSchema = z.looseObject({ options: z.array(z.looseObject({ name: z.string() })) });
const rollupSchema = z.looseObject({ function: z.string() });

const pageSchema = z.looseObject({
  id: z.string().min(1),
  url: z.string().min(1),
  properties: z.record(z.string(), propertySchema),
});

const errorSchema = z.looseObject({
  code: z.string().optional().catch(undefined),
  additional_data: z.looseObject({ rate_limit_reason: z.string().optional().catch(undefined) }).optional().catch(undefined),
});

/** Refines the HTTP status with Notion's documented error codes. */
function classify(status: number, body: unknown): IntegrationErrorKind | null {
  const error = errorSchema.safeParse(body).data;
  // Waiting does not lift this block, so it must not be treated as a rate limit.
  if (error?.additional_data?.rate_limit_reason === 'public_api_request_blocked') return 'permission';
  if (error?.code === 'unauthorized') return 'auth';
  if (error?.code === 'restricted_resource') return 'permission';
  // A conflict with a concurrent edit: temporary, and every request of this client is a read.
  if (status === 409) return 'unavailable';
  return null;
}

function decodeId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export function plainText(richText: unknown): string {
  return richTextSchema
    .parse(richText)
    .map((part) => part.plain_text)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function toSummary(source: z.infer<typeof dataSourceSchema>): NotionDataSourceSummary {
  return { id: source.id, name: plainText(source.title) || 'Untitled', url: source.url ?? null };
}

/** Notion API client. Read-only by design: it must never contain a method that changes anything in Notion. */
export class NotionClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;

  constructor(
    private readonly token: string,
    ctx: Pick<IntegrationContext, 'env' | 'budget' | 'onError'>,
  ) {
    this.baseUrl = `${ctx.env.NOTION_API_BASE ?? DEFAULT_BASE_URL}/v1`;
    this.http = new HttpClient({ service: 'Notion', budget: ctx.budget, classify, onError: ctx.onError });
  }

  /** Confirms the token and returns the name of its workspace. */
  async identify(): Promise<{ workspace: string | null }> {
    const user = await this.read(userSchema, 'GET', '/users/me');
    return { workspace: user.bot?.workspace_name || user.name || null };
  }

  /** Every data source shared with the integration, most recently edited first. */
  async searchDataSources(limit = MAX_DATA_SOURCES): Promise<NotionDataSourceSummary[]> {
    const { results } = await this.list(
      '/search',
      {
        filter: { property: 'object', value: 'data_source' },
        sort: { timestamp: 'last_edited_time', direction: 'descending' },
      },
      limit,
    );
    const found = new Map<string, NotionDataSourceSummary>();
    for (const result of results) {
      if (result.object !== 'data_source') continue;
      const source = this.parse(dataSourceSchema, result);
      if (!source.in_trash) found.set(source.id, toSummary(source));
    }
    return [...found.values()];
  }

  async getDataSource(id: string): Promise<NotionDataSource> {
    const schema = dataSourceSchema.extend({ properties: z.record(z.string(), propertySchema) });
    const source = await this.read(schema, 'GET', `/data_sources/${encodeURIComponent(id)}`);
    return {
      ...toSummary(source),
      inTrash: source.in_trash,
      properties: Object.entries(source.properties).map(([name, property]) => ({
        id: decodeId(property.id),
        name,
        type: property.type,
        options: optionsSchema.safeParse(property[property.type]).data?.options.map((option) => option.name) ?? [],
        rollupFunction:
          property.type === 'rollup' ? (rollupSchema.safeParse(property.rollup).data?.function ?? null) : null,
      })),
    };
  }

  /** Pages of a data source without those in the trash. `truncated` tells that there are more than were returned. */
  async queryPages(dataSourceId: string, query: NotionQuery): Promise<{ pages: NotionPage[]; truncated: boolean }> {
    // On this API version only the title is returned unless properties are requested explicitly.
    const selection = [...new Set([TITLE_ID, ...query.propertyIds])]
      .map((id) => `filter_properties=${encodeURIComponent(id)}`)
      .join('&');
    const { results, truncated } = await this.list(
      `/data_sources/${encodeURIComponent(dataSourceId)}/query?${selection}`,
      { ...(query.filter ? { filter: query.filter } : {}), ...(query.sorts ? { sorts: query.sorts } : {}) },
      query.limit,
    );
    // Entries that move while the pages are being read can show up twice.
    const pages = new Map<string, NotionPage>();
    for (const result of results) {
      if (result.object !== 'page') continue;
      const page = this.parse(pageSchema, result);
      pages.set(page.id, {
        id: page.id,
        url: page.url,
        properties: new Map(
          Object.values(page.properties).map((property) => [
            decodeId(property.id),
            { type: property.type, data: property[property.type] },
          ]),
        ),
      });
    }
    return { pages: [...pages.values()], truncated };
  }

  private async list(path: string, body: Record<string, unknown>, limit: number) {
    const results: z.infer<typeof listSchema>['results'] = [];
    let truncated = false;
    let cursor: string | null = null;
    do {
      const page: z.infer<typeof listSchema> = await this.read(listSchema, 'POST', path, {
        ...body,
        page_size: Math.min(PAGE_SIZE, limit - results.length),
        ...(cursor === null ? {} : { start_cursor: cursor }),
      });
      results.push(...page.results);
      truncated ||= page.request_status?.type === 'incomplete';
      if (page.has_more && page.next_cursor === null) throw this.http.badResponse();
      cursor = page.has_more ? page.next_cursor : null;
    } while (cursor !== null && results.length < limit);
    return { results, truncated: truncated || cursor !== null };
  }

  private async read<Schema extends z.ZodType>(
    schema: Schema,
    method: HttpRequest['method'] & ('GET' | 'POST'),
    path: string,
    json?: unknown,
  ): Promise<z.infer<Schema>> {
    const { body } = await this.http.request({
      method,
      url: `${this.baseUrl}${path}`,
      headers: { Authorization: `Bearer ${this.token}`, 'Notion-Version': API_VERSION },
      json,
      // Searching and querying use POST, but only read.
      idempotent: true,
    });
    return this.parse(schema, body);
  }

  private parse<Schema extends z.ZodType>(schema: Schema, value: unknown): z.infer<Schema> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw this.http.badResponse();
    return parsed.data;
  }
}
