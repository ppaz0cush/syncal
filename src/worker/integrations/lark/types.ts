import type { LarkBrand } from '../../../shared/mcp/lark';
import { AppError } from '../../platform/errors';

/** Lark brand: Lark international (larksuite.com) or Feishu (feishu.cn). */
export type Brand = LarkBrand;

/** Identity used for an Open API call: the connected user (user_access_token) or the app bot (tenant_access_token). */
type Identity = 'user' | 'bot';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

export interface LarkRequest {
  method: HttpMethod;
  /** Open API path, must start with `/open-apis/`, e.g. `/open-apis/im/v1/messages`. Path params must already be URL-encoded (use `encodeURIComponent`). */
  path: string;
  query?: Record<string, QueryValue>;
  /** JSON request body. */
  body?: unknown;
  /** Defaults to `user`. */
  identity?: Identity;
}

/** Standard Lark Open API envelope (`code` is always 0 here; non-zero codes throw {@link LarkError}). */
export interface LarkResponse<T = any> {
  code: number;
  msg: string;
  data: T;
  logId?: string;
}

export interface PaginateOptions {
  /** Key of the array inside `data` holding page items. Default `items`. */
  itemsKey?: string;
  /** Page size sent as `page_size` (query for GET, also query for POST unless `pageSizeInBody`). */
  pageSize?: number;
  /** Stop after this many pages (default 5, hard cap 20). */
  maxPages?: number;
  /** Stop once this many items were collected. */
  maxItems?: number;
  /** Start from this page token. */
  pageToken?: string;
}

export interface PageResult<T> {
  items: T[];
  hasMore: boolean;
  /** Token to continue from when `hasMore` is true. */
  pageToken?: string;
}

/** Profile of the connected Lark user, cached from the authorization step. */
export interface LarkUserProfile {
  openId: string;
  name: string;
  email?: string;
  avatarUrl?: string;
  tenantKey?: string;
}

/**
 * Lark Open API client bound to the owner's connection. Tools only use this interface,
 * never raw tokens. Implementations handle token refresh, retries and error mapping.
 */
export interface LarkApi {
  readonly brand: Brand;
  /** e.g. `https://open.larksuite.com` */
  readonly openBase: string;
  /** Web host used for building document/user links, e.g. `https://www.larksuite.com`. */
  readonly webBase: string;
  /** Performs a JSON Open API call. Throws {@link LarkError} for HTTP errors and non-zero `code`. */
  request<T = any>(req: LarkRequest): Promise<LarkResponse<T>>;
  /** Follows `has_more` / `page_token` pagination and concatenates `data[itemsKey]`. */
  paginate<T = any>(req: LarkRequest, opts?: PaginateOptions): Promise<PageResult<T>>;
  /** The connected user. */
  me(): Promise<LarkUserProfile>;
}

/** The app or the user lacks a permission, so Lark has certainly done nothing. */
const PERMISSION_CODES = new Set([99991672, 99991676, 99991679]);

/**
 * A failed call. The message contains text from Lark, which an AI model needs to correct its call. So it goes to the AI app
 * only, and is never logged, stored or shown elsewhere.
 */
export class LarkError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly logId?: string;
  /** Scopes Lark reported as missing (from `permission_violations`). */
  readonly missingScopes: string[];
  /** What the model or the user can do about it. */
  hint?: string;
  /** unknown: Lark may have applied the call, so a write must not be repeated before somebody has looked. */
  readonly outcome: 'not_applied' | 'unknown';

  constructor(
    message: string,
    options: {
      code?: number;
      httpStatus?: number;
      logId?: string;
      missingScopes?: string[];
      hint?: string;
      outcome?: 'not_applied' | 'unknown';
    } = {},
  ) {
    super(message);
    this.name = 'LarkError';
    this.code = options.code ?? -1;
    this.httpStatus = options.httpStatus ?? 0;
    this.logId = options.logId;
    this.missingScopes = options.missingScopes ?? [];
    this.hint = options.hint;
    this.outcome = options.outcome ?? 'not_applied';
  }

  get lacksPermission(): boolean {
    return PERMISSION_CODES.has(this.code);
  }
}

/** The owner has to connect or reauthorize Lark first. */
export class LarkNotConnectedError extends AppError {
  constructor(message: string) {
    super('lark_not_connected', message, 409);
  }
}
