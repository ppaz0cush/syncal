/** Rules that keep every database upgradable, and the previous version of the app usable after a rollback. */
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';

/** SHA-256 of the statements. Add a line for a new migration, and never change one: it was applied to real databases. */
const APPLIED: Record<string, string> = {
  '0001_core.sql': '788ceb54c60679a82c37a5d8d18af084ff394af34b7025c34fb89ada14b5e786',
  '0002_notion_expiration_reminder.sql': '688f3ca6b8cb1d040031c3368f2bf0bc08a07b8b22713d1a0a7494d490884b8b',
  '0003_credentials_set_at.sql': '5c38e69130d980adb4ddd7e20d7adfb0113b29245e6334e6e827c7391dad4973',
  '0004_mcp.sql': 'ce9682d8d47e1fd46f1dd27fe53846dc95f5171d65dd8527aa153d7cc026f2bc',
};

const statementsOf = (queries: string[]) =>
  queries.map((query) => query.replace(/--.*$/gm, '').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim()).filter(Boolean);

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

it('never changes a migration that was applied', async () => {
  const actual = await Promise.all(
    env.TEST_MIGRATIONS.map(async ({ name, queries }) => [name, await sha256(statementsOf(queries).join('\n'))]),
  );
  expect(Object.fromEntries(actual)).toEqual(APPLIED);
});

/**
 * The previous version keeps running for a moment during a deployment, and again after a rollback. So a migration only
 * adds, and what it adds must not make the statements of the previous version fail.
 */
function problemOf(statement: string, created: string[]): string | null {
  const table = /^CREATE TABLE (\w+)/.exec(statement)?.[1];
  if (table) {
    created.push(table);
    return null;
  }
  const index = /^CREATE (UNIQUE )?INDEX \w+ ON (\w+)/.exec(statement);
  if (index) return index[1] && !created.includes(index[2]!) ? 'a unique index can refuse existing or older writes' : null;
  if (!/^ALTER TABLE \w+ ADD COLUMN /.test(statement)) return 'only additions are safe';
  return / NOT NULL/.test(statement) && !/ DEFAULT /.test(statement) ? 'older versions do not fill this column' : null;
}

const problemsOf = (queries: string[]) => {
  const created: string[] = [];
  return statementsOf(queries).flatMap((statement) => {
    const problem = problemOf(statement, created);
    return problem ? [`${problem}: ${statement}`] : [];
  });
};

it('only adds to the schema', () => {
  for (const { name, queries } of env.TEST_MIGRATIONS) expect(problemsOf(queries), name).toEqual([]);
});

it.each([
  'DROP TABLE effects',
  'ALTER TABLE runs RENAME COLUMN input TO request',
  'ALTER TABLE runs DROP COLUMN input',
  'ALTER TABLE runs ADD COLUMN reason TEXT NOT NULL',
  "UPDATE effects SET state = 'done'",
  'CREATE UNIQUE INDEX idx_names ON automations(type)',
])('refuses %s', (statement) => {
  expect(problemsOf([`-- comment\n${statement};`])).toHaveLength(1);
});
