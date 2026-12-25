import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AutomationSummary, RunInfo, StartRunResult } from '../../shared/api';
import { hasCode } from '../api/client';
import { keys, queryClient, refreshAfterRun, runQuery, storeRunProgress } from '../api/queries';
import { TextLink } from '../ui/button';
import { runLooks } from '../ui/status';
import { useToast } from '../ui/toast';

const POLL_MS = 2_000;
const POLL_AFTER_ERROR_MS = 10_000;

export function isActive(run: RunInfo | null | undefined): run is RunInfo {
  return run?.status === 'queued' || run?.status === 'running';
}

interface RunTracker {
  /** Follows a run started here and announces its result. */
  started: (result: StartRunResult) => void;
  /** Follows a run that was found active, without announcing it. */
  observe: (run: RunInfo) => void;
  isTracked: (runId: string) => boolean;
}

const RunTrackerContext = createContext<RunTracker | null>(null);

export function useRunTracker(): RunTracker {
  return useContext(RunTrackerContext)!;
}

/** Follows the latest run of an automation while it is active. */
export function useObservedRun(run: RunInfo | null | undefined): void {
  const { observe } = useRunTracker();
  useEffect(() => {
    if (isActive(run)) observe(run);
  }, [run, observe]);
}

/**
 * The only polling in the app: one request every two seconds per active run, and none while the tab is hidden. It lives
 * in the shell, so a result is announced even after moving to another page.
 */
export function RunTrackerProvider({ children }: { children: ReactNode }) {
  const [tracked, setTracked] = useState<ReadonlyMap<string, { announce: boolean }>>(new Map());

  const add = useCallback((run: RunInfo, announce: boolean) => {
    setTracked((map) => {
      const current = map.get(run.id);
      if (current && (current.announce || !announce)) return map;
      return new Map(map).set(run.id, { announce });
    });
  }, []);
  const remove = useCallback((runId: string) => {
    setTracked((map) => {
      const next = new Map(map);
      next.delete(runId);
      return next;
    });
  }, []);

  const value = useMemo<RunTracker>(
    () => ({
      started: ({ run }) => {
        storeRunProgress(run);
        void queryClient.invalidateQueries({ queryKey: keys.runs });
        add(run, true);
      },
      observe: (run) => add(run, false),
      isTracked: (runId) => tracked.has(runId),
    }),
    [add, tracked],
  );

  return (
    <RunTrackerContext value={value}>
      {children}
      {[...tracked].map(([runId, { announce }]) => (
        <TrackedRun key={runId} runId={runId} announce={announce} onEnd={remove} />
      ))}
    </RunTrackerContext>
  );
}

function TrackedRun({ runId, announce, onEnd }: { runId: string; announce: boolean; onEnd: (runId: string) => void }) {
  const toast = useToast();
  const ended = useRef(false);
  const { data, error } = useQuery({
    ...runQuery(runId),
    staleTime: 0,
    refetchInterval: ({ state }) => {
      if (state.data && !isActive(state.data.run)) return false;
      return state.status === 'error' ? POLL_AFTER_ERROR_MS : POLL_MS;
    },
  });

  useEffect(() => {
    if (ended.current) return;
    if (hasCode(error, 'not_found')) {
      ended.current = true;
      onEnd(runId);
      return;
    }
    if (!data) return;
    storeRunProgress(data.run);
    if (isActive(data.run)) return;
    ended.current = true;
    refreshAfterRun(data.run);
    if (announce) announceResult(data.run);
    onEnd(runId);

    function announceResult(run: RunInfo) {
      const name = queryClient
        .getQueryData<AutomationSummary[]>(keys.automations)
        ?.find((automation) => automation.id === run.automationId)?.name;
      const text = run.error?.message ?? run.summary ?? 'The run has finished.';
      toast.show({
        look: runLooks[run.status],
        text: name ? `${name}: ${text}` : text,
        action: <TextLink to={`/history/${encodeURIComponent(run.id)}`}>Show details</TextLink>,
        sticky: run.status === 'failed' || run.status === 'partial',
      });
    }
  }, [data, error, announce, onEnd, runId, toast]);

  return null;
}
