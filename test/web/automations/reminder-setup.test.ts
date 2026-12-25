import { describe, expect, it } from 'vitest';
import {
  NER_DEFAULT_CONFIG,
  type NerConfig,
  type NerProperty,
} from '../../../src/shared/automations/notion-expiration-reminder';
import {
  chooseDataSource,
  chooseStatusProperty,
  isExcluded,
  missingChoices,
  preselect,
  toggleExcluded,
} from '../../../src/web/automations/notion-expiration-reminder/config-draft';

const property = (id: string, more: Partial<NerProperty> = {}): NerProperty => ({
  id,
  name: `Property ${id}`,
  type: 'text',
  canBeExpiration: false,
  canBeStatus: false,
  options: [],
  ...more,
});
const expiry = property('expiry', { type: 'date', canBeExpiration: true });
const stage = property('stage', { type: 'status', canBeStatus: true, options: ['Active', 'DONE', ' Archived '] });

const configured: NerConfig = {
  ...NER_DEFAULT_CONFIG,
  notionConnectionId: 'n1',
  tickTickConnectionId: 't1',
  dataSource: { id: 'd1', name: 'Renewals' },
  expirationProperty: { id: 'expiry', name: 'Expiry' },
  statusProperty: { id: 'stage', name: 'Stage' },
  excludedStatuses: ['Paused'],
};

describe('changing the data source', () => {
  it('drops the properties of the previous one', () => {
    const next = chooseDataSource(configured, { id: 'd2', name: 'Other' });
    expect(next).toMatchObject({ expirationProperty: null, statusProperty: null, excludedStatuses: [] });
    expect(next.tickTickConnectionId).toBe('t1');
  });

  it('keeps everything when the same one is chosen again', () => {
    expect(chooseDataSource(configured, { id: 'd1', name: 'Renewals' })).toBe(configured);
  });
});

describe('excluded statuses', () => {
  it('are suggested when a status property is first chosen, with the exact names of its options', () => {
    const next = chooseStatusProperty({ ...configured, statusProperty: null, excludedStatuses: [] }, stage);
    expect(next.excludedStatuses).toEqual(['DONE', ' Archived ']);
  });

  it('are not suggested again for the same property', () => {
    expect(chooseStatusProperty(configured, stage).excludedStatuses).toEqual(['Paused']);
  });

  it('are compared like the planner does, without case and surrounding spaces', () => {
    expect(isExcluded(configured, ' paused')).toBe(true);
    expect(toggleExcluded(configured, 'PAUSED').excludedStatuses).toEqual([]);
    expect(toggleExcluded(configured, 'Active').excludedStatuses).toEqual(['Paused', 'Active']);
  });
});

describe('preselect', () => {
  it('fills in everything that has only one suitable choice', () => {
    const next = preselect(
      { ...NER_DEFAULT_CONFIG, notionConnectionId: 'n1' },
      { dataSources: [{ id: 'd1', name: 'Renewals', url: null }], properties: [property('title'), expiry, stage] },
    );
    expect(next.dataSource?.id).toBe('d1');
    expect(next.expirationProperty?.id).toBe('expiry');
    expect(next.excludedStatuses).toEqual(['DONE', ' Archived ']);
    expect(missingChoices(next)).toEqual(['TickTick connection']);
  });

  it('leaves several choices to the user', () => {
    const other = property('other', { canBeExpiration: true });
    const start = { ...configured, expirationProperty: null };
    expect(preselect(start, { properties: [expiry, other] }).expirationProperty).toBeNull();
  });

  it('never changes a complete setup, not even a missing status property', () => {
    const start = { ...configured, statusProperty: null, excludedStatuses: [] };
    expect(preselect(start, { properties: [expiry, stage] })).toBe(start);
  });
});
