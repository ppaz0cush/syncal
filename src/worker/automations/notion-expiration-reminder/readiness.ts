import type { NerConfig } from '../../../shared/automations/notion-expiration-reminder';
import type { ReadinessIssue } from '../../../shared/api';

/** What has to be chosen before entries can be read. */
export function readingIssues(config: NerConfig): ReadinessIssue[] {
  const issues: ReadinessIssue[] = [];
  if (!config.notionConnectionId) {
    issues.push({ code: 'notion_connection_missing', message: 'Choose a Notion connection.' });
  }
  if (!config.dataSource) issues.push({ code: 'data_source_missing', message: 'Choose a Notion database.' });
  if (!config.expirationProperty) {
    issues.push({ code: 'expiration_property_missing', message: 'Choose the property with the expiration date.' });
  }
  return issues;
}

/** What has to be chosen before the automation can run. */
export function readinessIssues(config: NerConfig): ReadinessIssue[] {
  const issues = readingIssues(config);
  if (!config.tickTickConnectionId) {
    issues.push({ code: 'ticktick_connection_missing', message: 'Choose a TickTick connection.' });
  }
  return issues;
}
