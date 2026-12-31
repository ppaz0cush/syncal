import type { UsageReport } from '../../shared/usage';

/** Limits nobody can check from here, so that their absence is not mistaken for "no use". */
export function UnavailableSection({
  entries,
  serviceName,
}: {
  entries: UsageReport['unavailable'];
  serviceName: string;
}) {
  if (entries.length === 0) return null;
  return (
    <section aria-labelledby="usage-unavailable">
      <h2 id="usage-unavailable" className="text-base font-semibold">
        Not available
      </h2>
      <p className="mb-2 text-muted">These limits exist, but {serviceName} does not report how much of them is used.</p>
      <ul className="space-y-1 text-xs text-muted">
        {entries.map(({ service, name, limit, reason }) => (
          <li key={`${service} ${name}`} className="[overflow-wrap:anywhere]">
            <span className="text-fg">
              {service} {name}
            </span>{' '}
            ({limit}): {reason}
          </li>
        ))}
      </ul>
    </section>
  );
}
