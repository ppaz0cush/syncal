import { useRouteError } from 'react-router';
import { Button, TextLink } from '../ui/button';
import { Page } from '../ui/page';

/** Shown when a page crashes, or when its code is gone because a newer version has been deployed. */
export function CrashPage() {
  const error = useRouteError();
  console.error(error);
  return (
    <Page title="This page stopped working">
      <p className="mb-4 text-muted">
        Your data is not affected. Reload the page; this also loads the latest version of the app.
      </p>
      <Button variant="primary" onClick={() => window.location.reload()}>
        Reload
      </Button>
    </Page>
  );
}

export function NotFoundPage() {
  return (
    <Page title="Page not found">
      <p className="text-muted">
        This address does not exist. Go to <TextLink to="/" className="underline">Automations</TextLink>.
      </p>
    </Page>
  );
}
