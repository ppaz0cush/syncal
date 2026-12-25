import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notionIntegration } from '../../src/worker/integrations/notion';
import { NotionClient } from '../../src/worker/integrations/notion/client';
import { readDate, readOptionNames } from '../../src/worker/integrations/notion/values';
import type { IntegrationContext } from '../../src/worker/platform/definitions';
import { CallBudget } from '../../src/worker/platform/http';
import { DATA_SOURCE_ID, FakeServices, NOTION_TOKEN, PROPERTY_IDS, connectionLost, failure, json } from './fake-services';

let services: FakeServices;
let ctx: IntegrationContext;
let client: NotionClient;

beforeEach(() => {
  services = new FakeServices(Date.now);
  vi.stubGlobal('fetch', services.fetch);
  ctx = { env, budget: new CallBudget(), now: Date.now, timeZone: 'Asia/Ho_Chi_Minh', onError: async () => {} };
  client = new NotionClient(NOTION_TOKEN, ctx);
});
afterEach(() => vi.unstubAllGlobals());

const QUERY = `POST notion/data_sources/${DATA_SOURCE_ID}/query`;
const query = (limit = 3000) => client.queryPages(DATA_SOURCE_ID, { propertyIds: [PROPERTY_IDS.expiration], limit });

describe('reading pages', () => {
  it('follows the cursor to the last page', async () => {
    for (let i = 0; i < 230; i++) services.notion.add();
    const { pages, truncated } = await query();
    expect(new Set(pages.map(({ id }) => id)).size).toBe(230);
    expect(truncated).toBe(false);
    expect(services.bodies(QUERY).map((body) => body.start_cursor)).toEqual([undefined, '100', '200']);
  });

  it('stops at the limit and reports that there is more', async () => {
    for (let i = 0; i < 230; i++) services.notion.add();
    const { pages, truncated } = await query(150);
    expect(pages).toHaveLength(150);
    expect(truncated).toBe(true);
  });

  it('reports a result that Notion itself cut off', async () => {
    for (let i = 0; i < 130; i++) services.notion.add();
    services.notion.queryCap = 120;
    expect(await query()).toMatchObject({ truncated: true, pages: { length: 120 } });
  });

  it('refuses a list that ends without its next cursor instead of ignoring the rest', async () => {
    services.intercept(QUERY, () => json({ results: [], has_more: true, next_cursor: null }));
    await expect(query()).rejects.toMatchObject({ kind: 'bad_response' });
  });

  it('requests properties by their encoded id and returns them by their decoded id', async () => {
    services.notion.add({ title: 'Domain', expires: '2027-01-10' });
    const { pages } = await query();
    expect(services.requests[0]!.query.getAll('filter_properties')).toEqual(['title', PROPERTY_IDS.expiration]);
    expect(pages[0]!.properties.get(PROPERTY_IDS.expiration)).toMatchObject({ data: { start: '2027-01-10' } });
  });

  it('describes a data source that has unknown property types', async () => {
    const { properties } = await client.getDataSource(DATA_SOURCE_ID);
    expect(properties).toContainEqual({
      id: PROPERTY_IDS.status,
      name: 'Status',
      type: 'status',
      options: ['Active', 'Done', 'Cancelled'],
      rollupFunction: null,
    });
    expect(properties).toContainEqual(expect.objectContaining({ name: 'Future', type: 'not_invented_yet' }));
  });
});

describe('failures', () => {
  it('repeats reads after temporary problems', async () => {
    services.notion.add();
    services.intercept(QUERY, failure(529), 1);
    services.intercept(QUERY, failure(503), 1);
    expect((await query()).pages).toHaveLength(1);
    expect(services.requests).toHaveLength(3);
  });

  it.each([
    [403, { code: 'restricted_resource' }, 'permission'],
    [429, { code: 'rate_limited', additional_data: { rate_limit_reason: 'public_api_request_blocked' } }, 'permission'],
    [400, { code: 'validation_error' }, 'invalid_request'],
  ])('does not repeat a %i with %j', async (status, body, kind) => {
    services.intercept(QUERY, failure(status, body));
    await expect(query()).rejects.toMatchObject({ kind });
    expect(services.requests).toHaveLength(1);
  });
});

describe('connection test', () => {
  const test = (token = NOTION_TOKEN) =>
    notionIntegration.test(notionIntegration.createClient({ token }, ctx), ctx);

  it('names the workspace', async () => {
    expect(await test()).toMatchObject({ status: 'ok', accountLabel: 'Test workspace' });
  });

  it('explains how to share a database when none is shared', async () => {
    services.notion.dataSources = [];
    const result = await test();
    expect(result.status).toBe('permission_error');
    expect(result.message).toContain('Connections');
  });

  it('reports a rejected token and an unreachable service', async () => {
    expect((await test('ntn_wrong')).status).toBe('auth_error');
    services.intercept(/./, connectionLost);
    vi.spyOn(scheduler, 'wait').mockResolvedValue(undefined);
    expect((await test()).status).toBe('error');
    vi.restoreAllMocks();
  });
});

describe('values', () => {
  const date = { start: '2027-01-10', end: null, time_zone: null };
  const found = { kind: 'date', date: { start: '2027-01-10', end: null, timeZone: null } };

  it.each([
    ['date', { type: 'date', data: date }, found],
    ['empty date', { type: 'date', data: null }, { kind: 'empty' }],
    ['date without a start', { type: 'date', data: {} }, { kind: 'unusable' }],
    ['date formula', { type: 'formula', data: { type: 'date', date } }, found],
    ['empty date formula', { type: 'formula', data: { type: 'date', date: null } }, { kind: 'empty' }],
    ['formula with an empty text', { type: 'formula', data: { type: 'string', string: '' } }, { kind: 'empty' }],
    ['number formula', { type: 'formula', data: { type: 'number', number: 5 } }, { kind: 'unusable' }],
    ['date rollup', { type: 'rollup', data: { type: 'date', date, function: 'latest_date' } }, found],
    ['rollup of one date', { type: 'rollup', data: { type: 'array', array: [{ type: 'date', date }] } }, found],
    [
      'rollup in which only one entry has a date',
      { type: 'rollup', data: { type: 'array', array: [{ type: 'date', date: null }, { type: 'date', date }] } },
      found,
    ],
    [
      'rollup of several dates',
      { type: 'rollup', data: { type: 'array', array: [{ type: 'date', date }, { type: 'date', date }] } },
      { kind: 'unusable' },
    ],
    ['empty rollup', { type: 'rollup', data: { type: 'array', array: [] } }, { kind: 'empty' }],
    ['unfinished rollup', { type: 'rollup', data: { type: 'incomplete', incomplete: {} } }, { kind: 'unusable' }],
    ['text', { type: 'rich_text', data: [] }, { kind: 'unusable' }],
  ])('reads a %s', (_, value, expected) => {
    expect(readDate(value)).toEqual(expected);
  });

  it.each([
    ['status', { name: 'Done' }, ['Done']],
    ['select', { name: 'Done' }, ['Done']],
    ['select', null, []],
    ['multi_select', [{ name: 'Done' }, { name: 'Paid' }], ['Done', 'Paid']],
    ['multi_select', [], []],
    ['status', undefined, null],
    ['checkbox', true, null],
  ])('reads the options of %s %j', (type, data, expected) => {
    expect(readOptionNames({ type, data })).toEqual(expected);
  });
});
