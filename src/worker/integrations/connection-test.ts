import type { ConnectionCheck, ConnectionTestResult } from '../../shared/api';
import { IntegrationError } from '../platform/errors';

/** Reports an expected failure of the external service as a test result. Anything else is a bug and is thrown again. */
export function failedTest(error: unknown, checks: ConnectionCheck[] = []): ConnectionTestResult {
  if (!(error instanceof IntegrationError)) throw error;
  const status =
    error.kind === 'auth' ? 'auth_error' : error.kind === 'permission' ? 'permission_error' : 'error';
  return { status, message: error.message, checks };
}
