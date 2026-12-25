import type { Context } from 'hono';
import type { z } from 'zod';
import type { Env } from '../env';
import { parseInput, invalidInput } from '../platform/validation';

export interface AppEnv {
  Bindings: Env;
  /** Set for every endpoint that is not public. */
  Variables: { sessionId: string };
}

/** Validated JSON body. No body at all counts as an empty object. */
export async function readBody<Schema extends z.ZodType>(c: Context<AppEnv>, schema: Schema): Promise<z.infer<Schema>> {
  const text = await c.req.text();
  let body: unknown;
  try {
    body = text === '' ? {} : JSON.parse(text);
  } catch {
    throw invalidInput([{ path: '', message: 'The request body is not valid JSON' }]);
  }
  return parseInput(schema, body);
}

export function jsonText(text: string): Response {
  return new Response(text, { headers: { 'Content-Type': 'application/json' } });
}
