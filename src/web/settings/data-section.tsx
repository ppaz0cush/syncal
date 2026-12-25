import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type ChangeEvent } from 'react';
import { exportFileSchema, type ExportFile, type ImportReport } from '../../shared/api';
import { toLocalDate } from '../../shared/time';
import { api, ApiError } from '../api/client';
import { queryClient } from '../api/queries';
import { formatDateTime } from '../lib/format';
import { useTimeZone } from '../lib/hooks';
import { Button } from '../ui/button';
import { Dialog } from '../ui/dialog';
import { ErrorNotice, Notice } from '../ui/feedback';
import { useToast } from '../ui/toast';
import { Section } from './section';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

function download(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function readExportFile(file: File): Promise<ExportFile> {
  const invalid = (message: string) => new ApiError(0, 'invalid_file', message);
  if (file.size > MAX_FILE_BYTES) throw invalid('This file is too large to be an export of this app.');
  let content: unknown;
  try {
    content = JSON.parse(await file.text());
  } catch {
    throw invalid('This file is not valid JSON. Choose a file that was exported from this app.');
  }
  const parsed = exportFileSchema.safeParse(content);
  if (!parsed.success) throw invalid('This file is not a complete export of this app. Choose another file.');
  return parsed.data;
}

export function DataSection() {
  const toast = useToast();
  const timeZone = useTimeZone();
  const picker = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ file: ExportFile; report: ImportReport } | null>(null);

  const exportData = useMutation({
    mutationFn: api.exportData,
    onSuccess: (file) => {
      download(`syncal-export-${toLocalDate(file.exportedAt, timeZone)}.json`, JSON.stringify(file, null, 2));
      toast.success('The export has been downloaded.');
    },
    onError: (error) => toast.failure('Exporting', error),
  });
  const check = useMutation({
    mutationFn: async (selected: File) => {
      const file = await readExportFile(selected);
      return { file, report: await api.importData({ file, dryRun: true }) };
    },
    onSuccess: setPending,
  });
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) check.mutate(file);
  };

  return (
    <Section
      title="Export and import"
      description="Settings, configurations and the records that prevent duplicate work. Credentials are never included."
    >
      <div className="flex flex-wrap gap-2">
        <Button busy={exportData.isPending} onClick={() => exportData.mutate()}>
          Export data
        </Button>
        <Button busy={check.isPending} onClick={() => picker.current?.click()}>
          Import from a file
        </Button>
        <input
          ref={picker}
          type="file"
          hidden
          accept="application/json,.json"
          aria-label="Export file"
          onChange={choose}
        />
      </div>
      <p className="mt-2 text-xs text-muted">You see what an import would change before anything is saved.</p>
      {check.isError && <ErrorNotice error={check.error} title="The file cannot be imported" className="mt-3" />}
      {pending && <ImportDialog {...pending} onClose={() => setPending(null)} />}
    </Section>
  );
}

function ImportDialog({ file, report, onClose }: { file: ExportFile; report: ImportReport; onClose: () => void }) {
  const timeZone = useTimeZone();
  const run = useMutation({
    mutationFn: () => api.importData({ file, dryRun: false }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const shown = run.data ?? report;
  const empty = shown.changes.length === 0;
  return (
    <Dialog
      title={run.data ? 'Import finished' : 'Import this file?'}
      onClose={onClose}
      footer={
        run.data || empty ? (
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" busy={run.isPending} onClick={() => run.mutate()}>
              Import
            </Button>
          </>
        )
      }
    >
      <p className="text-muted">
        {run.data
          ? 'These changes have been saved.'
          : `Exported on ${formatDateTime(file.exportedAt, timeZone)}. Nothing has been changed yet. An import adds to
             your data: it deletes nothing and enables no automation.`}
      </p>
      <h3 className="mt-3 font-medium">{run.data ? 'Changes' : 'What will change'}</h3>
      {empty ? (
        <p>Nothing. Everything in this file is already here.</p>
      ) : (
        <ul className="list-disc pl-5">
          {shown.changes.map((change, index) => (
            <li key={index}>{change}</li>
          ))}
        </ul>
      )}
      {shown.warnings.length > 0 && (
        <Notice tone="warn" title="Please note" className="mt-3">
          <ul className="list-disc pl-4">
            {shown.warnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </Notice>
      )}
      {run.isError && <ErrorNotice error={run.error} title="The import failed" className="mt-3" />}
    </Dialog>
  );
}
