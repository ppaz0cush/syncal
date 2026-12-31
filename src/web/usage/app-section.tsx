import { useSearchParams } from 'react-router';
import { usageOfApp, usageShare, type AppUsage, type UsageApp, type UsageReport } from '../../shared/usage';
import { Select } from '../ui/field';
import { Amount, rowGrid } from './metric-row';
import { ShareCells } from './share-bar';
import { chooseApp } from './summary';

/** What one app used. The choice is kept in the address. */
export function AppSection({ report, serviceName }: { report: UsageReport; serviceName: string }) {
  const [params, setParams] = useSearchParams();
  const app = chooseApp(report, params.get('app'));
  return (
    <section aria-labelledby="usage-by-app">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="usage-by-app" className="text-base font-semibold">
          By app
        </h2>
        {app && (
          <Select
            aria-label="App"
            wrapperClassName="w-full sm:w-72"
            value={app.key}
            onChange={(event) => setParams({ app: event.target.value }, { replace: true, preventScrollReset: true })}
          >
            {report.apps?.map(({ key, name }) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </Select>
        )}
      </div>
      {app ? (
        <AppRows report={report} app={app} />
      ) : (
        <p className="border-y py-3 text-muted">
          {report.apps === null
            ? `${serviceName} did not tell which resources belong together, so the use of a single app is not known.`
            : 'This account has no apps.'}
        </p>
      )}
    </section>
  );
}

function AppRows({ report, app }: { report: UsageReport; app: UsageApp }) {
  const rows = usageOfApp(report, app).filter(({ used }) => used > 0);
  if (rows.length === 0) return <p className="border-y py-3 text-muted">{app.name} used nothing that is counted by resource.</p>;
  return (
    <>
      <ul className="border-t">
        {rows.map((row) => (
          <AppRow key={row.metric.id} row={row} />
        ))}
      </ul>
      <p className="mt-2 text-muted">
        Only limits that are counted by resource appear here.
        {rows.some(({ sharedWith }) => sharedWith.length > 0) &&
          ' The use of a shared resource cannot be split, so it counts in full for each of its apps.'}
      </p>
    </>
  );
}

function AppRow({ row: { metric, used, sharedWith } }: { row: AppUsage }) {
  const { service, name, limit } = metric;
  return (
    <li className={`border-b ${rowGrid}`}>
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span className="text-muted">{service}</span> {name}
      </span>
      <Amount used={used} metric={metric} />
      <ShareCells
        share={limit > 0 ? usageShare(used, limit) : Infinity}
        label={`${service}: ${name}`}
        tone="normal"
      />
      {sharedWith.length > 0 && (
        <span className="text-muted [overflow-wrap:anywhere] max-lg:col-span-2 lg:col-span-2">
          shared with {sharedWith.join(', ')}
        </span>
      )}
    </li>
  );
}
