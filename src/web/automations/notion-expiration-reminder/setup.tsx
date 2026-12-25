import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useBlocker } from 'react-router';
import type { AutomationDetail, ConnectionInfo } from '../../../shared/api';
import {
  type NerConfig,
  type NerDataSource,
  type NerProperty,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear } from '../../../shared/time';
import { api } from '../../api/client';
import { connectionsQuery, storeAutomation } from '../../api/queries';
import { Button, ButtonLink, TextButton, TextLink } from '../../ui/button';
import { Combobox } from '../../ui/combobox';
import { cx } from '../../ui/cx';
import { Dialog } from '../../ui/dialog';
import { ErrorNotice, LoadError, SkeletonRows } from '../../ui/feedback';
import { DateInput, Field, Select } from '../../ui/field';
import { useToast } from '../../ui/toast';
import { SettingRow } from '../setting-row';
import {
  chooseDataSource,
  chooseStatusProperty,
  isExcluded,
  missingChoices,
  preselect,
  toggleExcluded,
} from './config-draft';
import { describeLeadDays } from './entries';
import { PreviewDialog } from './preview';
import { dataSourcesQuery, propertiesQuery } from './queries';
import { ReminderSelect } from './reminder-select';

const NOTION = 'notion';
const TICKTICK = 'ticktick';

export function SetupRow({ automation, config }: { automation: AutomationDetail; config: NerConfig }) {
  const complete = missingChoices(config).length === 0;
  const [reopened, setReopened] = useState(false);
  const open = reopened || !complete;
  return (
    <SettingRow
      label="Setup"
      open={open}
      openLabel="Edit"
      {...(complete ? { onToggle: setReopened } : {})}
      summary={
        complete ? (
          <SetupSummary config={config} />
        ) : (
          <span className="text-muted">Choose where entries are read and where tasks are created</span>
        )
      }
    >
      <SetupForm automation={automation} config={config} complete={complete} onDone={() => setReopened(false)} />
    </SettingRow>
  );
}

function SetupSummary({ config }: { config: NerConfig }) {
  const excluded = config.excludedStatuses;
  return (
    <>
      {config.dataSource!.name || 'Untitled data source'}
      <span className="text-muted">
        {[
          '',
          `expires on “${config.expirationProperty!.name}”`,
          `reminds ${config.defaultLeadDays === 0 ? 'on the same day' : describeLeadDays(config.defaultLeadDays)}`,
          ...(excluded.length > 0 ? [`excludes ${excluded.join(', ')}`] : []),
          ...(config.ignoreExpiredBefore
            ? [`ignores entries that expired before ${formatDayMonthYear(config.ignoreExpiredBefore)}`]
            : []),
        ].join(' · ')}
      </span>
    </>
  );
}

function SetupForm({
  automation,
  config,
  complete,
  onDone,
}: {
  automation: AutomationDetail;
  config: NerConfig;
  /** Whether the saved configuration is complete. */
  complete: boolean;
  onDone: () => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState(config);
  const [touched, setTouched] = useState(false);
  const [dateInvalid, setDateInvalid] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const change = (next: NerConfig | ((current: NerConfig) => NerConfig)) => {
    setTouched(true);
    setDraft(next);
  };

  const connections = useQuery(connectionsQuery);
  const notion = connections.data?.filter((connection) => connection.integration === NOTION);
  const tickTick = connections.data?.filter((connection) => connection.integration === TICKTICK);
  const notionConnection = notion?.some((connection) => connection.id === draft.notionConnectionId)
    ? draft.notionConnectionId
    : null;
  const dataSources = useQuery(dataSourcesQuery(automation.id, notionConnection));
  const properties = useQuery(propertiesQuery(automation.id, notionConnection, draft.dataSource?.id ?? null));

  useEffect(() => {
    const [notionChoices, tickTickChoices] = [NOTION, TICKTICK].map((integration) =>
      connections.data?.filter((connection) => connection.integration === integration),
    );
    setDraft((current) =>
      preselect(current, {
        notion: notionChoices,
        tickTick: tickTickChoices,
        dataSources: dataSources.data,
        properties: properties.data,
      }),
    );
  }, [connections.data, dataSources.data, properties.data]);

  const save = useMutation({
    mutationFn: () => api.saveConfig(automation.id, draft),
    onSuccess: (updated) => {
      setTouched(false);
      storeAutomation(updated);
      const ready = missingChoices(draft).length === 0;
      toast.success(ready && !updated.enabled ? 'Setup saved. Enable the automation to start it.' : 'Setup saved.');
      if (ready) onDone();
    },
  });
  const missing = missingChoices(draft);
  const changed = JSON.stringify(draft) !== JSON.stringify(config);

  if (connections.isPending) return <SkeletonRows rows={3} className="h-14" label="Loading the setup" />;
  if (!connections.data) {
    return (
      <LoadError
        error={connections.error}
        what="Your connections"
        onRetry={() => void connections.refetch()}
        busy={connections.isFetching}
      />
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (changed && !dateInvalid && !save.isPending) save.mutate();
  };

  return (
    <form onSubmit={submit} className="max-w-3xl">
      <div className="grid gap-x-6 gap-y-4 md:grid-cols-2">
        <ConnectionField
          label="Notion connection"
          service="Notion"
          integration={NOTION}
          connections={notion!}
          value={draft.notionConnectionId}
          onChange={(id) => change((current) => ({ ...current, notionConnectionId: id }))}
        />
        <ConnectionField
          label="TickTick connection"
          service="TickTick"
          integration={TICKTICK}
          connections={tickTick!}
          value={draft.tickTickConnectionId}
          onChange={(id) => change((current) => ({ ...current, tickTickConnectionId: id }))}
        />
        <DataSourceField
          selected={draft.dataSource}
          query={dataSources}
          connected={notionConnection !== null}
          onReload={() => {
            void dataSources.refetch();
            if (draft.dataSource) void properties.refetch();
          }}
          onChange={(source) => change((current) => chooseDataSource(current, source))}
        />
        <Field label="Default reminder" help="For all entries without their own setting.">
          {(control) => (
            <ReminderSelect
              {...control}
              value={{ mode: 'days', days: draft.defaultLeadDays }}
              onChange={(value) => {
                if (value.mode === 'days') change((current) => ({ ...current, defaultLeadDays: value.days }));
              }}
            />
          )}
        </Field>
        {properties.isError && !properties.data ? (
          <div className="md:col-span-2">
            <LoadError
              error={properties.error}
              what="The properties of this data source"
              onRetry={() => void properties.refetch()}
              busy={properties.isFetching}
            />
          </div>
        ) : (
          <>
            <PropertyField
              label="Expiration property"
              selected={draft.expirationProperty}
              choices={properties.data?.filter((property) => property.canBeExpiration)}
              loading={properties.isLoading}
              emptyText="This data source has no date property. Add one in Notion, then reload the choices."
              onChange={(property) =>
                change((current) => ({
                  ...current,
                  expirationProperty: property && { id: property.id, name: property.name },
                }))
              }
            />
            <PropertyField
              label="Status property (optional)"
              selected={draft.statusProperty}
              choices={properties.data?.filter((property) => property.canBeStatus)}
              loading={properties.isLoading}
              noneLabel="None"
              emptyText="This data source has no status or select property."
              onChange={(property) => change((current) => chooseStatusProperty(current, property))}
            />
            {draft.statusProperty && (
              <ExcludedStatuses
                className="md:col-span-2"
                config={draft}
                options={
                  properties.data?.find((property) => property.id === draft.statusProperty?.id)?.options ?? []
                }
                onToggle={(status) => change((current) => toggleExcluded(current, status))}
              />
            )}
          </>
        )}
        <Field
          label="Ignore entries that expired before (optional)"
          help="Empty: the day on which this setup is first used. Old entries then never create tasks."
          error={dateInvalid ? 'Use a date such as 31/12/2026' : null}
        >
          {(control) => (
            <DateInput
              {...control}
              label="the date"
              className="w-40"
              value={draft.ignoreExpiredBefore}
              onChange={(date) => change((current) => ({ ...current, ignoreExpiredBefore: date }))}
              onInvalid={setDateInvalid}
            />
          )}
        </Field>
      </div>

      {save.isError && <ErrorNotice error={save.error} title="The setup was not saved" className="mt-4" />}
      {missing.length > 0 && (
        <p className="mt-4 text-muted" aria-live="polite">
          Still to choose: {missing.join(', ')}.
        </p>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" busy={save.isPending} disabled={!changed || dateInvalid}>
          Save setup
        </Button>
        {missing.length === 0 && changed && (
          <Button onClick={() => setPreviewing(true)}>Preview with these changes</Button>
        )}
        {complete ? (
          <Button onClick={onDone}>Cancel</Button>
        ) : (
          touched &&
          changed && (
            <Button
              variant="ghost"
              onClick={() => {
                setDraft(config);
                setTouched(false);
              }}
            >
              Discard changes
            </Button>
          )
        )}
      </div>
      {previewing && (
        <PreviewDialog automationId={automation.id} draft={draft} onClose={() => setPreviewing(false)} />
      )}
      <UnsavedChangesGuard active={touched && changed && !save.isPending} />
    </form>
  );
}

function ConnectionField({
  label,
  service,
  integration,
  connections,
  value,
  onChange,
}: {
  label: string;
  service: string;
  integration: string;
  connections: ConnectionInfo[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  const addPath = `/integrations?add=${integration}`;
  const selected = connections.find((connection) => connection.id === value);
  if (connections.length === 0) {
    return (
      <div>
        <p className="mb-1 font-medium">{label}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-muted">No {service} connection yet.</span>
          <ButtonLink size="sm" to={addPath}>
            Add {service} connection
          </ButtonLink>
        </div>
      </div>
    );
  }
  const problem =
    value !== null && !selected
      ? 'The saved connection no longer exists. Choose another one.'
      : selected && !['ok', 'untested'].includes(selected.status)
        ? (selected.statusMessage ?? 'The last check of this connection failed.')
        : null;
  return (
    <Field
      label={label}
      error={problem}
      help={problem && selected ? <TextLink to="/integrations">Open integrations</TextLink> : undefined}
    >
      {(control) => (
        <Select
          {...control}
          wrapperClassName="w-full"
          value={selected ? selected.id : ''}
          onChange={(event) => onChange(event.target.value)}
        >
          {!selected && (
            <option value="" disabled>
              Choose a connection
            </option>
          )}
          {connections.map((connection) => (
            <option key={connection.id} value={connection.id}>
              {connection.name}
              {connection.accountLabel ? ` (${connection.accountLabel})` : ''}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

function DataSourceField({
  selected,
  query,
  connected,
  onReload,
  onChange,
}: {
  selected: NerConfig['dataSource'];
  query: {
    data: NerDataSource[] | undefined;
    error: unknown;
    isError: boolean;
    isFetching: boolean;
  };
  connected: boolean;
  onReload: () => void;
  onChange: (source: NerDataSource) => void;
}) {
  const reload = (
    <TextButton disabled={query.isFetching} onClick={onReload}>
      {query.isFetching ? 'Reloading…' : 'Reload from Notion'}
    </TextButton>
  );
  if (query.isError && !query.data) {
    return (
      <LoadError
        error={query.error}
        what="The Notion data sources"
        onRetry={onReload}
        busy={query.isFetching}
      />
    );
  }
  const sources = query.data ?? [];
  const listed = selected && !sources.some((source) => source.id === selected.id) ? [selected, ...sources] : sources;
  const help: ReactNode =
    query.data?.length === 0 ? (
      <>
        Notion shares no database with this connection. Open the database in Notion, choose ••• and Connections, and add
        your integration. {reload}
      </>
    ) : (
      query.data && <>The table inside a Notion database. {reload}</>
    );
  return (
    <Field label="Data source" help={help}>
      {(control) => (
        <Combobox
          {...control}
          options={listed.map((source) => ({ value: source.id, label: source.name || 'Untitled' }))}
          value={selected?.id ?? null}
          disabled={!connected || (!query.data && !selected)}
          placeholder={
            !connected ? 'Choose a Notion connection first' : query.data ? 'Search data sources' : 'Loading data sources…'
          }
          emptyText="No data source matches. Only databases shared with the integration are listed."
          onChange={(id) => {
            const source = sources.find((item) => item.id === id);
            if (source) onChange(source);
          }}
        />
      )}
    </Field>
  );
}

function PropertyField({
  label,
  selected,
  choices,
  loading,
  noneLabel,
  emptyText,
  onChange,
}: {
  label: string;
  selected: { id: string; name: string } | null;
  choices: NerProperty[] | undefined;
  loading: boolean;
  /** Offers to choose nothing. */
  noneLabel?: string;
  emptyText: string;
  onChange: (property: NerProperty | null) => void;
}) {
  const missing = selected !== null && choices !== undefined && !choices.some(({ id }) => id === selected.id);
  return (
    <Field
      label={label}
      error={missing ? `“${selected.name}” no longer exists or changed its type in Notion. Choose another one.` : null}
      help={choices?.length === 0 ? emptyText : undefined}
    >
      {(control) => (
        <Select
          {...control}
          wrapperClassName="w-full"
          disabled={!choices || choices.length === 0}
          value={selected?.id ?? ''}
          onChange={(event) => onChange(choices?.find(({ id }) => id === event.target.value) ?? null)}
        >
          {(noneLabel || !selected) && (
            <option value="" disabled={!noneLabel}>
              {loading ? 'Loading properties…' : !choices ? 'Choose a data source first' : (noneLabel ?? 'Choose a property')}
            </option>
          )}
          {selected && (missing || !choices) && <option value={selected.id}>{selected.name}</option>}
          {choices?.map((property) => (
            <option key={property.id} value={property.id}>
              {property.name} ({property.type.replaceAll('_', ' ')})
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

function ExcludedStatuses({
  config,
  options,
  onToggle,
  className,
}: {
  config: NerConfig;
  options: string[];
  onToggle: (status: string) => void;
  className?: string;
}) {
  // Names that were removed in Notion stay visible, so that they can be switched off.
  const all = [...options, ...config.excludedStatuses.filter((name) => !options.some((option) => isExcluded({ ...config, excludedStatuses: [name] }, option)))];
  return (
    <fieldset className={cx('min-w-0', className)}>
      <legend className="mb-1 font-medium">Excluded statuses</legend>
      {all.length === 0 ? (
        <p className="text-muted">This property has no options yet.</p>
      ) : (
        <div className="-mx-0.5 flex max-h-40 flex-wrap gap-1.5 overflow-y-auto p-0.5">
          {all.map((status) => {
            const checked = isExcluded(config, status);
            return (
              <label
                key={status}
                className={cx(
                  'inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2 has-focus-visible:outline-2 has-focus-visible:outline-accent touch:h-10 touch:px-3',
                  checked ? 'border-accent bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover',
                )}
              >
                <input
                  type="checkbox"
                  className="size-3 accent-accent touch:size-4"
                  checked={checked}
                  onChange={() => onToggle(status)}
                />
                <span className="truncate">{status}</span>
              </label>
            );
          })}
        </div>
      )}
      <p className="mt-1 text-xs text-muted">Entries with one of these statuses count as completed and create no tasks.</p>
    </fieldset>
  );
}

function UnsavedChangesGuard({ active }: { active: boolean }) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => active && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);

  if (blocker.state !== 'blocked') return null;
  return (
    <Dialog
      title="Leave without saving?"
      onClose={() => blocker.reset()}
      footer={
        <>
          <Button onClick={() => blocker.reset()}>Keep editing</Button>
          <Button variant="primary" onClick={() => blocker.proceed()}>
            Leave
          </Button>
        </>
      }
    >
      <p>Your changes to the setup are not saved yet and will be lost.</p>
    </Dialog>
  );
}
