import { LarkError, type LarkApi } from '../../../integrations/lark/types';
import type { McpTool, McpToolResult as ToolResult } from '../../../platform/definitions';
import { AppError } from '../../../platform/errors';

export interface LarkToolContext {
  lark: LarkApi;
  /** Reads a file of public/lark-catalog/. */
  catalog: (file: string) => Promise<Response>;
}

export type LarkTool = McpTool<LarkToolContext>;

/** Thrown by tool handlers for invalid arguments; reported to the model as a tool error. */
export class ToolInputError extends AppError {
  constructor(message: string) {
    super('invalid_arguments', message);
  }
}

/**
 * For the later writes of a tool that needs several. When one fails, the model has to know what is done already, because
 * repeating the whole call would do it twice.
 */
export async function afterDone<T>(done: string, next: Promise<T>): Promise<T> {
  try {
    return await next;
  } catch (error) {
    const known = error instanceof LarkError || error instanceof AppError;
    const failure = new LarkError(
      `${done} But the next step failed: ${known ? error.message : 'unexpected error.'}`,
      error instanceof LarkError ? error : {},
    );
    failure.hint = `Do not repeat the finished part.${failure.hint ? ` ${failure.hint}` : ''}`;
    throw failure;
  }
}

const MAX_TEXT = 100_000;

/** Successful result: `data` becomes structuredContent and (compact JSON) text content. */
export function ok(data: unknown, text?: string): ToolResult {
  const body = text ?? JSON.stringify(data);
  if (body.length > MAX_TEXT) {
    return {
      content: [
        {
          type: 'text',
          text: `${body.slice(0, MAX_TEXT)}\n…[truncated: output exceeded ${MAX_TEXT} characters; narrow the request]`,
        },
      ],
    };
  }
  return { content: [{ type: 'text', text: body }], structuredContent: data };
}

/** Recursively drops null/undefined, empty strings, empty arrays and empty objects. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => compact(v)).filter((v) => !isEmpty(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const c = compact(v);
      if (!isEmpty(c)) out[k] = c;
    }
    return out as T;
  }
  return value;
}

function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined || v === '') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v as object).length === 0;
  return false;
}

/**
 * Parses a time given as ISO 8601 (`2026-12-24T09:30:00+07:00`, `2026-12-24`), unix seconds or unix milliseconds.
 * Date-only values are interpreted at 00:00 in `defaultOffset` (e.g. `+07:00`, default `Z`).
 */
export function toUnixSeconds(input: string | number, field: string, defaultOffset = 'Z'): number {
  if (typeof input === 'number' || /^\d+$/.test(String(input).trim())) {
    const n = Number(input);
    if (!Number.isFinite(n) || n <= 0) throw new ToolInputError(`${field}: invalid timestamp`);
    return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  }
  let s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T00:00:00${defaultOffset}`;
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = `${s.replace(' ', 'T')}${defaultOffset}`;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw new ToolInputError(`${field}: expected ISO 8601 date-time (e.g. 2026-12-24T09:30:00+07:00) or unix seconds`);
  }
  return Math.floor(ms / 1000);
}

/** Formats unix seconds/milliseconds (number or numeric string) as ISO 8601 UTC. */
export function toIso(value: number | string | undefined | null): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
}

/** Clamps an optional integer argument into [min, max], using `fallback` when absent. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n =
    typeof value === 'number' ? value : value === undefined || value === null || value === '' ? NaN : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export type LarkIdType = 'open_id' | 'union_id' | 'user_id' | 'chat_id' | 'email';

/** Infers the Lark ID type from its prefix: `ou_` open_id, `on_` union_id, `oc_` chat_id, contains `@` email, otherwise user_id. */
export function idTypeOf(id: string): LarkIdType {
  if (id.startsWith('ou_')) return 'open_id';
  if (id.startsWith('on_')) return 'union_id';
  if (id.startsWith('oc_')) return 'chat_id';
  if (id.includes('@')) return 'email';
  return 'user_id';
}

/** Path segment encoder for Open API paths. */
export const seg = (s: string): string => encodeURIComponent(s);

/** Truncates long text for model consumption. */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated ${text.length - max} chars]` : text;
}
