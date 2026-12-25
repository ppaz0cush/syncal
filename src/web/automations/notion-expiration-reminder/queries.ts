import { hashKey, queryOptions } from '@tanstack/react-query';
import {
  hasExcludedStatuses,
  type NerConfig,
  type NerDataSource,
  type NerEntryList,
  type NerPreview,
  type NerProperty,
  type ReminderOverride,
  type TransferRecord,
} from '../../../shared/automations/notion-expiration-reminder';
import { api } from '../../api/client';
import { keys, queryClient } from '../../api/queries';
import { sourceKey } from './config-draft';

const LOOKUP_STALE_MS = 10 * 60_000;

const entriesKey = (automationId: string) => [...keys.automationData(automationId), 'entries'];

export interface LoadedEntryList extends NerEntryList {
  /** When the list arrived, by the clock of this device. */
  loadedAt: number;
}

/**
 * Reading a large database takes many requests to Notion. So completed entries are only read when they are asked for,
 * and the list is kept until something changes it.
 */
export const entriesQuery = (automationId: string, config: NerConfig, includeCompleted: boolean) => {
  const source = [...entriesKey(automationId), ...sourceKey(config)];
  const includeExcluded = includeCompleted || !hasExcludedStatuses(config);
  return queryOptions({
    queryKey: [...source, includeExcluded ? null : config.excludedStatuses.toSorted()],
    queryFn: async ({ signal }): Promise<LoadedEntryList> => {
      const list = await api.action<NerEntryList>(automationId, 'listEntries', { includeExcluded }, signal);
      return { ...list, loadedAt: Date.now() };
    },
    // After a change of the excluded statuses, the entries that are already here remain visible.
    placeholderData: (previous, previousQuery) =>
      previousQuery && hashKey(previousQuery.queryKey.slice(0, -1)) === hashKey(source) ? previous : undefined,
    staleTime: 15 * 60_000,
    gcTime: 30 * 60_000,
    // Comparing thousands of entries costs more than rendering the visible ones.
    structuralSharing: false,
  });
};

/** Loads the visible entries again. The lists that are not visible follow when they are needed. */
export const refreshEntries = (automationId: string) =>
  queryClient.invalidateQueries({ queryKey: entriesKey(automationId) });

/** Uses the saved configuration unless a draft is given. Always fresh, because the user is about to decide on it. */
export const previewQuery = (automationId: string, draft?: NerConfig) =>
  queryOptions({
    queryKey: [...keys.automationData(automationId), 'preview', draft ?? null],
    queryFn: ({ signal }) =>
      api.action<NerPreview>(automationId, 'preview', draft ? { config: draft } : {}, signal),
    staleTime: Infinity,
    gcTime: 0,
    structuralSharing: false,
  });

export const dataSourcesQuery = (automationId: string, connectionId: string | null) =>
  queryOptions({
    queryKey: [...keys.lookups, automationId, 'data-sources', connectionId],
    queryFn: async ({ signal }) =>
      (await api.action<{ dataSources: NerDataSource[] }>(automationId, 'listDataSources', { connectionId }, signal))
        .dataSources,
    enabled: connectionId !== null,
    staleTime: LOOKUP_STALE_MS,
  });

export const propertiesQuery = (automationId: string, connectionId: string | null, dataSourceId: string | null) =>
  queryOptions({
    queryKey: [...keys.lookups, automationId, 'properties', connectionId, dataSourceId],
    queryFn: async ({ signal }) =>
      (
        await api.action<{ dataSource: NerDataSource; properties: NerProperty[] }>(
          automationId,
          'describeDataSource',
          { connectionId, dataSourceId },
          signal,
        )
      ).properties,
    enabled: connectionId !== null && dataSourceId !== null,
    staleTime: LOOKUP_STALE_MS,
  });

function updateEntries(automationId: string, update: (list: LoadedEntryList) => LoadedEntryList): void {
  const queryKey = entriesKey(automationId);
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
    const { data, dataUpdatedAt, isInvalidated } = query.state;
    if (data === undefined) continue;
    // One changed row does not make the rest of the list any newer.
    queryClient.setQueryData(query.queryKey, update(data as LoadedEntryList), { updatedAt: dataUpdatedAt });
    if (isInvalidated) query.invalidate();
  }
  // A request that started before the change would bring back the old value. Invalidating alone does not restart the
  // first request of a list.
  if (queryClient.isFetching({ queryKey }) > 0) {
    void queryClient.cancelQueries({ queryKey }).then(() => queryClient.invalidateQueries({ queryKey }));
  }
}

export function storeOverride(automationId: string, pageId: string, override: ReminderOverride): void {
  updateEntries(automationId, (list) => ({
    ...list,
    entries: list.entries.map((entry) => (entry.pageId === pageId ? { ...entry, override } : entry)),
  }));
}

/** Null when the transfer was reset. */
export function storeTransfer(
  automationId: string,
  pageId: string,
  expiresOn: string,
  transfer: TransferRecord | null,
): void {
  const matches = (item: { pageId: string; expiresOn: string | null }) =>
    item.pageId === pageId && item.expiresOn === expiresOn;
  updateEntries(automationId, (list) => ({
    ...list,
    entries: list.entries.map((entry) => (matches(entry) ? { ...entry, transfer } : entry)),
    unresolved: list.unresolved.filter((item) => !matches(item)),
  }));
}
