import { queryOptions } from '@tanstack/react-query';
import type { ComponentType } from 'react';
import type { AutomationDetail, AutomationSummary } from '../../shared/api';

/** What a folder in src/web/automations/<type>/ exports. */
export interface AutomationModule {
  /** Shown below the generic parts of the automation page. */
  Page: ComponentType<{ automation: AutomationDetail }>;
  /**
   * Asks before the automation is enabled or run by hand, typically with a preview. Call `onConfirm` without showing
   * anything when there is nothing to ask. Without this component both actions start directly.
   */
  ConfirmStart?: ComponentType<ConfirmStartProps>;
}

export interface ConfirmStartProps {
  automation: AutomationSummary;
  action: 'enable' | 'run';
  /** The confirmed action has been sent. */
  busy: boolean;
  /** Why the confirmed action failed. */
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
}

/** One line per automation type. A type without an entry gets a page with only the generic parts. */
const modules: Record<string, () => Promise<AutomationModule>> = {
  'notion-expiration-reminder': () => import('./notion-expiration-reminder'),
};

export const moduleQuery = (type: string) =>
  queryOptions({
    queryKey: ['automation-module', type],
    queryFn: async () => (Object.hasOwn(modules, type) ? await modules[type]!() : null),
    staleTime: Infinity,
    gcTime: Infinity,
    structuralSharing: false,
  });
