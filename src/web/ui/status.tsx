import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Clock,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react';
import type { ConnectionStatus, RunItemStatus, RunStatus } from '../../shared/api';
import { cx } from './cx';

export type Tone = 'ok' | 'warn' | 'bad' | 'active' | 'neutral';

const tones: Record<Tone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  bad: 'text-bad',
  active: 'text-accent',
  neutral: 'text-muted',
};

export interface StatusLook {
  label: string;
  tone: Tone;
  icon: LucideIcon;
}

/** The only way a status is displayed: an icon and a word in the colour of its tone. */
export function Status({ look, className }: { look: StatusLook; className?: string }) {
  const { icon: Icon, label, tone } = look;
  return (
    <span className={cx('inline-flex items-center gap-1.5 align-top font-medium whitespace-nowrap', tones[tone], className)}>
      <Icon size={14} aria-hidden className={cx('shrink-0', Icon === LoaderCircle && 'animate-spin')} />
      {label}
    </span>
  );
}

export const runLooks: Record<RunStatus, StatusLook> = {
  queued: { label: 'Queued', tone: 'active', icon: Clock },
  running: { label: 'Running', tone: 'active', icon: LoaderCircle },
  success: { label: 'Successful', tone: 'ok', icon: CircleCheck },
  partial: { label: 'Partially successful', tone: 'warn', icon: CircleAlert },
  failed: { label: 'Failed', tone: 'bad', icon: CircleX },
  skipped: { label: 'Skipped', tone: 'neutral', icon: CircleMinus },
};

export const itemLooks: Record<RunItemStatus, StatusLook> = {
  success: runLooks.success,
  failed: runLooks.failed,
  skipped: runLooks.skipped,
};

export const automationLooks = {
  enabled: { label: 'Enabled', tone: 'ok', icon: CircleCheck },
  disabled: { label: 'Disabled', tone: 'neutral', icon: CircleMinus },
  setup: { label: 'Setup needed', tone: 'warn', icon: CircleAlert },
} satisfies Record<string, StatusLook>;

export const connectionLooks: Record<ConnectionStatus, StatusLook> = {
  untested: { label: 'Not tested', tone: 'neutral', icon: CircleDashed },
  ok: { label: 'Working', tone: 'ok', icon: CircleCheck },
  auth_error: { label: 'Credentials rejected', tone: 'bad', icon: CircleX },
  permission_error: { label: 'Access denied', tone: 'bad', icon: CircleX },
  error: { label: 'Check failed', tone: 'bad', icon: CircleX },
};
