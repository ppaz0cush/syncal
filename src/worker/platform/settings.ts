import { appSettingsSchema, DEFAULT_SETTINGS, type AppSettings } from '../../shared/api';
import { parseJson } from './validation';

/** One damaged value falls back to its default without affecting the others. */
export async function loadSettings(db: D1Database): Promise<AppSettings> {
  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const settings = { ...DEFAULT_SETTINGS };
  for (const { key, value } of results) {
    const stored = parseJson(value);
    const parsed = appSettingsSchema.partial().safeParse({ [key]: stored });
    if (stored !== undefined && parsed.success) Object.assign(settings, parsed.data);
  }
  return settings;
}

export function settingsStatements(db: D1Database, patch: Partial<AppSettings>): D1PreparedStatement[] {
  return Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) =>
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(key, JSON.stringify(value), Date.now()),
    );
}
