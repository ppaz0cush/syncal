import { useId, type ReactNode } from 'react';

export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="border-t py-5 md:grid md:grid-cols-[14rem_minmax(0,1fr)] md:gap-8">
      <div className="mb-3">
        <h2 id={id} className="font-semibold">
          {title}
        </h2>
        <p className="text-muted">{description}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}
