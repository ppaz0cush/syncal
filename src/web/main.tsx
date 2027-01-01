import './zod-config';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { queryClient } from './api/queries';
import { AutomationPage } from './automations/automation-page';
import { AutomationsPage } from './automations/automations-page';
import { HistoryPage } from './history/history-page';
import { RunPage } from './history/run-page';
import { IntegrationsPage } from './integrations/integrations-page';
import { SettingsPage } from './settings/settings-page';
import { CrashPage, NotFoundPage } from './shell/error-page';
import { Root, Shell } from './shell/shell';
import { Page } from './ui/page';
import './styles.css';

const router = createBrowserRouter([
  {
    element: <Root />,
    errorElement: <CrashPage />,
    children: [
      {
        // Apps send the user here to ask for access. The address is part of OAuth, see src/worker/mcp/oauth.ts.
        path: 'oauth/authorize',
        errorElement: <CrashPage />,
        lazy: async () => ({ Component: (await import('./apps/authorize-page')).AuthorizePage }),
        hydrateFallbackElement: <></>,
      },
      {
        element: <Shell />,
        errorElement: <CrashPage />,
        children: [
          { index: true, element: <AutomationsPage /> },
          { path: 'automations/:id', element: <AutomationPage /> },
          { path: 'history', element: <HistoryPage /> },
          { path: 'history/:runId', element: <RunPage /> },
          { path: 'integrations', element: <IntegrationsPage /> },
          {
            path: 'apps',
            lazy: async () => ({ Component: (await import('./apps/apps-page')).AppsPage }),
            hydrateFallbackElement: <Page title="Apps">{null}</Page>,
          },
          { path: 'settings', element: <SettingsPage /> },
          {
            path: 'usage',
            lazy: async () => ({ Component: (await import('./usage/usage-page')).UsagePage }),
            hydrateFallbackElement: <Page title="Usage">{null}</Page>,
          },
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
