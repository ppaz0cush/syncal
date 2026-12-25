import { useMemo } from 'react';
import type { AutomationDetail } from '../../../shared/api';
import { nerConfigSchema } from '../../../shared/automations/notion-expiration-reminder';
import { Button } from '../../ui/button';
import { Notice } from '../../ui/feedback';
import { EntriesSection } from './entries-section';
import { SetupRow } from './setup';

export { ConfirmStart } from './preview';

export function Page({ automation }: { automation: AutomationDetail }) {
  const config = useMemo(() => nerConfigSchema.safeParse(automation.config).data, [automation.config]);
  if (!config) {
    return (
      <Notice
        tone="bad"
        title="The setup cannot be read"
        actions={<Button onClick={() => window.location.reload()}>Reload</Button>}
      >
        It was probably saved by a newer version of the app. Reload the page to use the latest version.
      </Notice>
    );
  }
  const readable = config.notionConnectionId && config.dataSource && config.expirationProperty;
  return (
    <>
      <SetupRow automation={automation} config={config} />
      {readable && <EntriesSection automation={automation} config={config} />}
    </>
  );
}
