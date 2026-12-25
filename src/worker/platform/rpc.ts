import { AppError, logUnexpected, toSafeError } from './errors';

/** Error classes do not survive Durable Object RPC, so methods return their outcome as plain data. */
export type RpcResult<T> = { ok: true; data: T } | { ok: false; error: RpcError };

interface RpcError {
  code: string;
  message: string;
  status: number;
  /** JSON text, because the RPC types cannot describe unknown values. */
  details: string | null;
}

export async function toRpcResult<T>(scope: string, action: () => Promise<T>): Promise<RpcResult<T>> {
  try {
    return { ok: true, data: await action() };
  } catch (error) {
    logUnexpected(scope, error);
    const known = error instanceof AppError ? error : null;
    const details = known?.details === undefined ? null : JSON.stringify(known.details);
    return { ok: false, error: { ...toSafeError(error), status: known?.status ?? 500, details } };
  }
}

export function unwrap<T>(result: RpcResult<T>): T {
  if (result.ok) return result.data;
  const { code, message, status, details } = result.error;
  throw new AppError(code, message, status, details === null ? undefined : JSON.parse(details));
}
