import {
  CalendarX,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleMinus,
  CircleX,
  LoaderCircle,
  Send,
} from 'lucide-react';
import type { EntryStatus } from '../../../shared/automations/notion-expiration-reminder';
import type { StatusLook } from '../../ui/status';

export const entryLooks: Record<EntryStatus, StatusLook> = {
  uncertain: { label: 'Unconfirmed', tone: 'warn', icon: CircleHelp },
  failed: { label: 'Failed', tone: 'bad', icon: CircleX },
  in_progress: { label: 'Transferring', tone: 'active', icon: LoaderCircle },
  due: { label: 'Due', tone: 'active', icon: Send },
  pending: { label: 'Pending', tone: 'neutral', icon: CircleDashed },
  transferred: { label: 'Transferred', tone: 'ok', icon: CircleCheck },
  invalid: { label: 'Invalid date', tone: 'warn', icon: CalendarX },
  skipped: { label: 'Skipped', tone: 'neutral', icon: CircleMinus },
  disabled: { label: 'Disabled', tone: 'neutral', icon: CircleMinus },
  excluded: { label: 'Excluded', tone: 'neutral', icon: CircleMinus },
};
