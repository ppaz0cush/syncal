import type { z } from 'zod';
import { AppError } from './errors';

export interface InputProblem {
  /** Dotted path from the root of the request body. */
  path: string;
  message: string;
}

export function invalidInput(details: InputProblem[]): AppError {
  return new AppError('invalid_input', 'Some of the values are not valid.', 400, details);
}

/** Validates untrusted input. `prefix` is the path of `value` inside the request body. */
export function parseInput<Schema extends z.ZodType>(schema: Schema, value: unknown, prefix?: string): z.infer<Schema> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw invalidInput(
    parsed.error.issues.map((issue) => ({
      path: [...(prefix ? [prefix] : []), ...issue.path.map(String)].join('.'),
      message: issue.message,
    })),
  );
}

/** Stored JSON. Returns undefined instead of throwing, so that one damaged value cannot take a page down. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
