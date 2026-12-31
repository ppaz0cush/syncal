import { z } from 'zod';
import type { IntegrationContext } from '../../platform/definitions';
import { IntegrationError, type IntegrationErrorKind } from '../../platform/errors';
import { HttpClient, type HttpRequest } from '../../platform/http';

const SERVICE = 'Cloudflare';
const DEFAULT_BASE_URL = 'https://api.cloudflare.com';
const MAX_PARALLEL_REQUESTS = 6;
/** Protects the request budget. No list of a personal account is that long. */
const MAX_PAGES = 10;

export interface CloudflareAccount {
  id: string;
  name: string;
}

/** Schemas of this integration use `z.object`, which drops everything they do not name. */
export interface ListRequest<Item extends z.ZodType> {
  /** Below /accounts/<id>/. */
  path: string;
  item: Item;
  /** Null when Cloudflare returns the whole list at once. */
  pageSize: number | null;
}

const resultSchema = <Result extends z.ZodType>(result: Result) => z.object({ success: z.literal(true), result });

const pageSchema = resultSchema(z.array(z.unknown()).nullable()).extend({
  result_info: z
    .object({ total_count: z.number().optional().catch(undefined), per_page: z.number().optional().catch(undefined) })
    .nullish()
    .catch(null),
});

const graphqlErrorSchema = z.object({ extensions: z.object({ code: z.string() }).optional().catch(undefined) });
const graphqlSchema = z.object({
  data: z.object({ viewer: z.object({ accounts: z.array(z.unknown()) }) }).nullish(),
  errors: z.array(graphqlErrorSchema).nullish(),
});

const errorSchema = z.object({
  errors: z.array(z.object({ code: z.number().optional().catch(undefined), message: z.string().catch('') })),
});

/** Runs at most `limit` tasks at the same time and starts them in the order in which they were added. */
function limiter(limit: number) {
  const waiting: (() => void)[] = [];
  let free = limit;
  return async <Result>(task: () => Promise<Result>): Promise<Result> => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

/** Cloudflare API client. Read-only by design: it must never contain a method that changes anything in Cloudflare. */
export class CloudflareClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly limited = limiter(MAX_PARALLEL_REQUESTS);
  private tokenAccepted = false;

  constructor(
    private readonly token: string,
    ctx: Pick<IntegrationContext, 'env' | 'budget' | 'onError'>,
  ) {
    this.baseUrl = `${ctx.env.CLOUDFLARE_API_BASE ?? DEFAULT_BASE_URL}/client/v4`;
    this.http = new HttpClient({
      service: SERVICE,
      budget: ctx.budget,
      classify: (status, body) => this.classify(status, body),
      onError: ctx.onError,
    });
  }

  /** The account of the token. Call this first: it is also what tells a rejected token from a missing permission. */
  async findAccount(): Promise<CloudflareAccount> {
    const schema = resultSchema(z.array(z.object({ id: z.string().min(1), name: z.string().catch('') })));
    const { result } = await this.read(schema, 'GET', '/accounts').catch((error: unknown) => {
      throw error instanceof IntegrationError && error.kind === 'permission' ? noAccount() : error;
    });
    this.tokenAccepted = true;
    const [account, ...others] = result;
    if (!account) throw noAccount();
    if (others.length > 0) {
      const message = 'The token can read several Cloudflare accounts. Create a token that is limited to one account.';
      throw new IntegrationError(SERVICE, 'permission', 'not_applied', message);
    }
    return { id: account.id, name: account.name || 'Cloudflare' };
  }

  async get<Result extends z.ZodType>(account: CloudflareAccount, path: string, result: Result) {
    const response = await this.read(resultSchema(z.unknown()), 'GET', accountPath(account, path));
    return this.http.parse(result, response.result);
  }

  /**
   * A complete list, or an error, because a part of it would look like less usage. With `isEnd`, the list only has to
   * be complete up to the first item for which it returns true.
   */
  async list<Item extends z.ZodType>(
    account: CloudflareAccount,
    { path, item, pageSize }: ListRequest<Item>,
    isEnd: (item: z.infer<Item>) => boolean = () => false,
  ): Promise<z.infer<Item>[]> {
    const items: z.infer<Item>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = pageSize === null ? '' : `?page=${page}&per_page=${pageSize}`;
      const { result, result_info } = await this.read(pageSchema, 'GET', accountPath(account, path) + query);
      const received = this.http.parse(z.array(item), result ?? []);
      items.push(...received);
      const { total_count: total, per_page: usedSize = pageSize } = result_info ?? {};
      const isComplete =
        total === undefined ? usedSize === null || received.length < usedSize : items.length >= total;
      if (isComplete || received.some(isEnd)) return items;
      if (pageSize === null || received.length === 0) throw this.http.badResponse();
    }
    const message = 'Cloudflare has too many entries to read all of them.';
    throw new IntegrationError(SERVICE, 'bad_response', 'not_applied', message);
  }

  /** Runs a query for the fields of one account in the GraphQL analytics. */
  async query<Fields extends z.ZodType>(account: CloudflareAccount, fields: string, schema: Fields) {
    const query = `{ viewer { accounts(filter: { accountTag: ${JSON.stringify(account.id)} }) { ${fields} } } }`;
    const { data, errors } = await this.read(graphqlSchema, 'POST', '/graphql', { query });
    // Errors arrive with status 200, and what else is in such an answer cannot be relied on.
    if (errors?.length) {
      const denied = errors.some(({ extensions }) => extensions?.code === 'authz');
      const message = 'Cloudflare did not report these numbers. Try again later.';
      throw new IntegrationError(SERVICE, denied ? 'permission' : 'bad_response', 'not_applied', message);
    }
    return this.http.parse(schema, data?.viewer.accounts[0]);
  }

  private read<Schema extends z.ZodType>(
    schema: Schema,
    method: HttpRequest['method'] & ('GET' | 'POST'),
    path: string,
    json?: unknown,
  ): Promise<z.infer<Schema>> {
    return this.limited(async () => {
      const { body } = await this.http.request({
        method,
        url: `${this.baseUrl}${path}`,
        headers: { Authorization: `Bearer ${this.token}` },
        json,
        // The GraphQL analytics use POST, but have nothing that changes data.
        idempotent: true,
      });
      return this.http.parse(schema, body);
    });
  }

  /** Cloudflare uses the same status codes for tokens that do not work and for tokens that lack a permission. */
  private classify(status: number, body: unknown): IntegrationErrorKind | null {
    // The token has just worked, so it lacks a permission. The connection must not be marked as rejected for that.
    if (this.tokenAccepted) return status === 401 ? 'permission' : null;
    const errors = errorSchema.safeParse(body).data?.errors ?? [];
    const isInvalid = errors.some(
      // 6003: not even the format of a token. 9109: also used for other reasons, so only the text tells them apart.
      ({ code, message }) => code === 6003 || (code === 9109 && /invalid access token/i.test(message)),
    );
    return isInvalid ? 'auth' : null;
  }
}

function accountPath(account: CloudflareAccount, path: string): string {
  return `/accounts/${encodeURIComponent(account.id)}/${path}`;
}

function noAccount(): IntegrationError {
  const message = 'Cloudflare shows no account for this token. It needs the permission "Account Settings Read".';
  return new IntegrationError(SERVICE, 'permission', 'not_applied', message);
}
