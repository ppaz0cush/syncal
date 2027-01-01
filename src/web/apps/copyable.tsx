import { useMutation } from '@tanstack/react-query';
import { Button } from '../ui/button';
import { useToast } from '../ui/toast';

/** Text that the user needs in another program, exactly as it is. */
export function Copyable({ label, text }: { label: string; text: string }) {
  const toast = useToast();
  const copy = useMutation({
    mutationFn: () => navigator.clipboard.writeText(text),
    onSuccess: () => toast.success(`${label} copied.`),
  });
  return (
    <div className="my-1">
      <div className="flex items-start gap-2">
        <pre
          aria-label={label}
          className="min-w-0 flex-1 rounded-md border bg-panel px-2 py-1.5 whitespace-pre-wrap [overflow-wrap:anywhere] select-all"
        >
          {text}
        </pre>
        <Button aria-label={`Copy ${label.toLowerCase()}`} onClick={() => copy.mutate()}>
          Copy
        </Button>
      </div>
      {copy.isError && (
        <p role="alert" className="mt-1 text-muted">
          The browser did not allow copying. Select the text and copy it by hand.
        </p>
      )}
    </div>
  );
}
