import { queryOptions } from '@tanstack/react-query';
import type {
  NerConfig,
  NerDataSource,
  NerEntryList,
  NerPreview,
  NerProperty,
  ReminderOverride,
  TransferRecord,
} from '../../../shared/automations/notion-expiration-reminder';
import { api } from '../../api/client';
import { keys, queryClient } from '../../api/queries';
import { sourceKey } from './config-draft';

const LOOKUP_STALE_MS = 10 * 60_000;

const entriesKey = (automationId: string) => [...keys.automationData(automationId), 'entries'];

/** Reading a large database takes several requests to Notion, so the list is kept until something changes it. */
export const entriesQuery = (automationId: string, config: NerConfig) =>
  queryOptions({
    queryKey: [...entriesKey(automationId), ...sourceKey(config)],
    queryFn: ({ signal }) => api.action<NerEntryList>(automationId, 'listEntries', {}, signal),
    staleTime: 15 * 60_000,
    gcTime: 30 * 60_000,
    // Comparing thousands of entries costs more than rendering the visible ones.
    structuralSharing: false,
  });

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

function updateEntries(automationId: string, update: (list: NerEntryList) => NerEntryList): void {
  const queryKey = entriesKey(automationId);
  queryClient.setQueriesData<NerEntryList>({ queryKey }, (list) => list && update(list));
  // A request that started before the change would bring back the old value.
  if (queryClient.isFetching({ queryKey }) > 0) void queryClient.invalidateQueries({ queryKey });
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
