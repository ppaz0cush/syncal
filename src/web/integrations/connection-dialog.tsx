import { useMutation } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import type { ConnectionInfo, IntegrationInfo } from '../../shared/api';
import { api, errorMessage, fieldError, hasCode } from '../api/client';
import { Button, ExternalLink } from '../ui/button';
import { Dialog } from '../ui/dialog';
import { ErrorNotice } from '../ui/feedback';
import { Field, Input, PasswordInput } from '../ui/field';

function freeName(integration: IntegrationInfo, taken: string[]): string {
  const names = new Set(taken.map((name) => name.toLowerCase()));
  let name = integration.name;
  for (let number = 2; names.has(name.toLowerCase()); number++) name = `${integration.name} ${number}`;
  return name;
}

/** Adds a connection, or renames an existing one and replaces its credentials. */
export function ConnectionDialog({
  integration,
  connection,
  takenNames,
  onSaved,
  onClose,
}: {
  integration: IntegrationInfo;
  connection: ConnectionInfo | null;
  takenNames: string[];
  /** `credentialsChanged` tells whether the connection should be tested. */
  onSaved: (connection: ConnectionInfo, credentialsChanged: boolean) => void;
  onClose: () => void;
}) {
  const formId = useId();
  const [name, setName] = useState(() => connection?.name ?? freeName(integration, takenNames));
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const fields = integration.credentialFields;
  const filled = fields.filter((field) => values[field.key]?.trim());
  const needsCredentials = !connection || filled.length > 0;

  const save = useMutation({
    mutationFn: () => {
      const credentials = Object.fromEntries(fields.map((field) => [field.key, (values[field.key] ?? '').trim()]));
      if (!connection) return api.createConnection({ integration: integration.id, name: name.trim(), credentials });
      return api.updateConnection(connection.id, {
        name: name.trim(),
        ...(needsCredentials ? { credentials } : {}),
      });
    },
    onSuccess: (saved) => onSaved(saved, needsCredentials),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (save.isPending || !name.trim() || (needsCredentials && filled.length < fields.length)) return;
    save.mutate();
  };

  const nameError =
    submitted && !name.trim()
      ? 'Enter a name'
      : hasCode(save.error, 'name_taken')
        ? errorMessage(save.error)
        : fieldError(save.error, 'name');
  const missingText = connection ? 'All credentials are replaced together. Fill in this one too.' : 'Required';

  return (
    <Dialog
      title={connection ? `Edit ${connection.name}` : `Add ${integration.name} connection`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" busy={save.isPending}>
            {connection ? 'Save' : 'Add connection'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} autoComplete="off" className="space-y-4">
        {integration.setupSteps.length > 0 && (
          <details open={!connection} className="rounded-md border bg-panel px-3 py-2">
            <summary className="font-medium touch:py-2.5">How to get the credentials</summary>
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {integration.setupSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            {integration.setupUrl && (
              <p className="mt-2">
                <ExternalLink href={integration.setupUrl}>{new URL(integration.setupUrl).host}</ExternalLink>
              </p>
            )}
          </details>
        )}
        <Field label="Name" help="Only used inside this app." error={nameError}>
          {(control) => (
            <Input
              {...control}
              {...(connection ? { 'data-autofocus': true } : {})}
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </Field>
        {connection && fields.length > 0 && (
          <p className="text-muted">
            Stored credentials are never shown. Leave {fields.length === 1 ? 'the field' : 'the fields'} below empty to
            keep them unchanged.
          </p>
        )}
        {fields.map((field, index) => (
          <Field
            key={field.key}
            label={field.label}
            help={field.help}
            error={
              submitted && needsCredentials && !values[field.key]?.trim()
                ? missingText
                : fieldError(save.error, field.key)
            }
          >
            {(control) => (
              <PasswordInput
                {...control}
                {...(!connection && index === 0 ? { 'data-autofocus': true } : {})}
                name={`credential-${field.key}`}
                autoComplete="new-password"
                maxLength={4000}
                placeholder={connection ? 'Unchanged' : field.placeholder}
                value={values[field.key] ?? ''}
                onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
              />
            )}
          </Field>
        ))}
        {save.isError && !hasCode(save.error, 'name_taken') && <ErrorNotice error={save.error} />}
      </form>
    </Dialog>
  );
}
