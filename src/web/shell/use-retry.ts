import { useMutation } from '@tanstack/react-query';
import type { StartRunResult } from '../../shared/api';
import { api } from '../api/client';
import { useToast } from '../ui/toast';
import { useRunTracker } from './run-tracker';

/** Retries a failed run. Everything that succeeded before is left alone by the server. */
export function useRetryRun(onStarted?: (result: StartRunResult) => void) {
  const tracker = useRunTracker();
  const toast = useToast();
  return useMutation({
    mutationFn: api.retryRun,
    onSuccess: (result) => {
      tracker.started(result);
      onStarted?.(result);
    },
    onError: (error) => toast.failure('Retrying the run', error),
  });
}
