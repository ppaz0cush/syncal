import { useMutation } from '@tanstack/react-query';
import { useState, type ComponentType, type ReactNode } from 'react';
import type { AutomationSummary } from '../../shared/api';
import { api } from '../api/client';
import { queryClient, storeAutomation } from '../api/queries';
import { isActive, useObservedRun, useRunTracker } from '../shell/run-tracker';
import { Button } from '../ui/button';
import { Switch } from '../ui/field';
import { automationLooks, Status, type StatusLook } from '../ui/status';
import { useToast } from '../ui/toast';
import { moduleQuery, type ConfirmStartProps } from './registry';

type Action = ConfirmStartProps['action'];

export function automationLook(automation: AutomationSummary): StatusLook {
  if (automation.issues.length > 0) return automationLooks.setup;
  return automation.enabled ? automationLooks.enabled : automationLooks.disabled;
}

/** Enable, disable and run, with the confirmation the automation asks for. Render `dialog` next to the controls. */
export function useAutomationControls(automation: AutomationSummary) {
  const { id, type, name, enabled, issues, lastRun } = automation;
  const toast = useToast();
  const tracker = useRunTracker();
  const [preparing, setPreparing] = useState<Action | null>(null);
  const [asking, setAsking] = useState<{ action: Action; Confirm: ComponentType<ConfirmStartProps> } | null>(null);
  useObservedRun(lastRun);

  const setEnabled = useMutation({
    mutationFn: (value: boolean) => api.setEnabled(id, value),
    onSuccess: (updated) => {
      setAsking(null);
      storeAutomation(updated);
      toast.success(`${name} is ${updated.enabled ? 'enabled' : 'disabled'}.`);
    },
    onError: (error, value) => {
      if (!asking) toast.failure(`${value ? 'Enabling' : 'Disabling'} ${name}`, error);
    },
  });
  const run = useMutation({
    mutationFn: () => api.startRun(id),
    onSuccess: (result) => {
      setAsking(null);
      tracker.started(result);
    },
    onError: (error) => {
      if (!asking) toast.failure(`Starting ${name}`, error);
    },
  });

  const perform = (action: Action) => (action === 'enable' ? setEnabled.mutate(true) : run.mutate());
  const start = async (action: Action) => {
    setEnabled.reset();
    run.reset();
    setPreparing(action);
    try {
      const Confirm = (await queryClient.fetchQuery(moduleQuery(type)))?.ConfirmStart;
      if (Confirm) setAsking({ action, Confirm });
      else perform(action);
    } catch {
      toast.failure('Loading this page', new Error());
    } finally {
      setPreparing(null);
    }
  };

  const incomplete = issues.length > 0;
  const enableSwitch: ReactNode = (
    <span className="inline-flex items-center gap-2">
      <Switch
        checked={enabled}
        label={`Enable ${name}`}
        // An enabled automation can always be switched off, also when its setup broke.
        disabled={incomplete && !enabled}
        busy={setEnabled.isPending || preparing === 'enable'}
        onChange={(value) => (value ? void start('enable') : setEnabled.mutate(false))}
      />
      <Status look={automationLook(automation)} />
    </span>
  );

  const active = isActive(lastRun);
  const runButton = (size: 'sm' | 'md'): ReactNode => (
    <Button
      size={size}
      disabled={incomplete || active}
      busy={run.isPending || preparing === 'run' || asking?.action === 'run'}
      onClick={() => void start('run')}
    >
      Run now
    </Button>
  );

  const dialog: ReactNode = asking && (
    <asking.Confirm
      automation={automation}
      action={asking.action}
      busy={setEnabled.isPending || run.isPending}
      error={asking.action === 'enable' ? setEnabled.error : run.error}
      onConfirm={() => perform(asking.action)}
      onClose={() => setAsking(null)}
    />
  );

  return { enableSwitch, runButton, dialog };
}
