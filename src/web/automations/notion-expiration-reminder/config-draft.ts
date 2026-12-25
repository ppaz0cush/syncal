/** Transitions of the setup form. Pure, because a wrong step here changes which tasks are created. */
import {
  SUGGESTED_EXCLUDED_STATUSES,
  type NerConfig,
  type NerDataSource,
  type NerProperty,
} from '../../../shared/automations/notion-expiration-reminder';
import type { ConnectionInfo } from '../../../shared/api';

export function chooseDataSource(config: NerConfig, dataSource: Pick<NerDataSource, 'id' | 'name'>): NerConfig {
  if (config.dataSource?.id === dataSource.id) return config;
  return {
    ...config,
    dataSource: { id: dataSource.id, name: dataSource.name },
    // Properties belong to one data source.
    expirationProperty: null,
    statusProperty: null,
    excludedStatuses: [],
  };
}

export function chooseStatusProperty(config: NerConfig, property: NerProperty | null): NerConfig {
  if (!property) return { ...config, statusProperty: null, excludedStatuses: [] };
  if (config.statusProperty?.id === property.id) return config;
  const suggested = new Set(SUGGESTED_EXCLUDED_STATUSES);
  return {
    ...config,
    statusProperty: { id: property.id, name: property.name },
    excludedStatuses: property.options.filter((option) => suggested.has(option.trim().toLowerCase())),
  };
}

const sameStatus = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function isExcluded(config: NerConfig, status: string): boolean {
  return config.excludedStatuses.some((name) => sameStatus(name, status));
}

export function toggleExcluded(config: NerConfig, status: string): NerConfig {
  return {
    ...config,
    excludedStatuses: isExcluded(config, status)
      ? config.excludedStatuses.filter((name) => !sameStatus(name, status))
      : [...config.excludedStatuses, status],
  };
}

export interface Choices {
  notion?: ConnectionInfo[] | undefined;
  tickTick?: ConnectionInfo[] | undefined;
  dataSources?: NerDataSource[] | undefined;
  properties?: NerProperty[] | undefined;
}

/** Fills in what has only one suitable choice. Never touches a field that has a value. */
export function preselect(config: NerConfig, choices: Choices): NerConfig {
  const only = <T>(list: T[] | undefined) => (list?.length === 1 ? list[0]! : null);
  let next = config;
  const notion = only(choices.notion);
  if (next.notionConnectionId === null && notion) next = { ...next, notionConnectionId: notion.id };
  const tickTick = only(choices.tickTick);
  if (next.tickTickConnectionId === null && tickTick) next = { ...next, tickTickConnectionId: tickTick.id };
  const dataSource = only(choices.dataSources);
  if (next.dataSource === null && dataSource) next = chooseDataSource(next, dataSource);
  // A saved configuration without a status property is a decision, so the status is only filled in for a new one.
  if (next.expirationProperty === null && choices.properties) {
    const status = only(choices.properties.filter((property) => property.canBeStatus));
    if (next.statusProperty === null && status) next = chooseStatusProperty(next, status);
    const expiration = only(choices.properties.filter((property) => property.canBeExpiration));
    if (expiration) next = { ...next, expirationProperty: { id: expiration.id, name: expiration.name } };
  }
  return next;
}

/** What still has to be chosen, in the order of the form. */
export function missingChoices(config: NerConfig): string[] {
  const missing: string[] = [];
  if (config.notionConnectionId === null) missing.push('Notion connection');
  if (config.dataSource === null) missing.push('data source');
  if (config.expirationProperty === null) missing.push('expiration property');
  if (config.tickTickConnectionId === null) missing.push('TickTick connection');
  return missing;
}

/** Entries have to be read again when any of these change. Everything else is evaluated in the browser. */
export function sourceKey(config: NerConfig): (string | boolean | null)[] {
  return [
    config.notionConnectionId,
    config.dataSource?.id ?? null,
    config.expirationProperty?.id ?? null,
    config.statusProperty?.id ?? null,
    // Without a fixed date the server decides which old entries are skipped.
    config.ignoreExpiredBefore === null,
  ];
}
