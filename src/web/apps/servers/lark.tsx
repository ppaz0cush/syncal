import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, CircleDashed } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  larkScopeSchema,
  type ConnectLarkInput,
  type LarkAccountStatus,
  type LarkConfirmation,
  type LarkState,
} from '../../../shared/mcp/lark';
import { api } from '../../api/client';
import { keys, queryClient } from '../../api/queries';
import { Button, ExternalLink, Spinner } from '../../ui/button';
import { Dialog } from '../../ui/dialog';
import { ErrorNotice, LoadError, Notice, Skeleton } from '../../ui/feedback';
import { Checkbox, Field, Select } from '../../ui/field';
import { Status, type StatusLook } from '../../ui/status';
import { DateTime } from '../../ui/time';
import { useToast } from '../../ui/toast';

const queryKey = keys.mcpAccount('lark');
const POLL_MS = 5000;

const looks: Record<LarkAccountStatus, StatusLook> = {
  disconnected: { label: 'Not connected', tone: 'neutral', icon: CircleDashed },
  app_only: { label: 'Not finished', tone: 'warn', icon: CircleAlert },
  connected: { label: 'Connected', tone: 'ok', icon: CircleCheck },
  reauth_required: { label: 'Confirm again', tone: 'bad', icon: CircleAlert },
};

async function loadState(signal: AbortSignal): Promise<LarkState> {
  const state = await api.mcpAction<LarkState>('lark', 'state', {}, signal);
  // The reason is told only once, but has to stay visible until the user tries again or has confirmed after all. An
  // account that is asked for more permissions stays connected all the time.
  const earlier = queryClient.getQueryData<LarkState>(queryKey);
  const settled = state.confirmation !== null || state.account.consentExpiresAt !== earlier?.account.consentExpiresAt;
  return { ...state, failure: state.failure ?? (settled ? null : (earlier?.failure ?? null)) };
}

/** Permissions that a tool reported as missing. The link in its error message leads here. */
function useMissingScopes(): [string[], () => void] {
  const [params, setParams] = useSearchParams();
  const words = (params.get('add_scopes') ?? '').split(/[\s,]+/);
  const scopes = [...new Set(words)].filter((word) => larkScopeSchema.safeParse(word).success).slice(0, 30);
  return [scopes, () => setParams({}, { replace: true, preventScrollReset: true })];
}

export function LarkAccountSection() {
  const toast = useToast();
  const [missing, clearMissing] = useMissingScopes();
  const [disconnecting, setDisconnecting] = useState(false);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => loadState(signal),
    refetchInterval: ({ state }) => (state.data?.confirmation ? POLL_MS : false),
    // The user is in the tab of Lark meanwhile.
    refetchIntervalInBackground: true,
  });
  const store = (state: LarkState) => queryClient.setQueryData(queryKey, state);
  const connect = useMutation({
    mutationFn: (input: ConnectLarkInput) => api.mcpAction<LarkState>('lark', 'connect', input),
    onSuccess: store,
  });
  const cancel = useMutation({
    mutationFn: () => api.mcpAction<LarkState>('lark', 'cancel', {}),
    onSuccess: store,
    onError: (error) => toast.failure('Cancelling', error),
  });

  // The missing permissions are asked for until the user has confirmed them, also after a failed attempt.
  const confirmedUntil = query.data?.account.consentExpiresAt;
  const before = useRef(confirmedUntil);
  useEffect(() => {
    if (before.current !== undefined && confirmedUntil && confirmedUntil !== before.current) clearMissing();
    before.current = confirmedUntil;
  });

  if (!query.data) {
    return query.isError ? (
      <LoadError
        error={query.error}
        what="The Lark account"
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
      />
    ) : (
      <Skeleton className="w-56" />
    );
  }
  const { account, confirmation, failure } = query.data;
  const hasApp = account.status !== 'disconnected';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Status look={looks[account.status]} />
        {account.userName && (
          <span className="[overflow-wrap:anywhere]">
            {account.userName}
            {account.email && <span className="text-muted"> · {account.email}</span>}
          </span>
        )}
        {account.status === 'connected' && account.consentExpiresAt && (
          <span className="text-muted">
            Lark asks again on <DateTime at={account.consentExpiresAt} />
          </span>
        )}
      </div>

      {failure && (
        <Notice tone="bad" live title="Lark was not connected">
          {failure}
        </Notice>
      )}
      {account.lastError && account.status !== 'connected' && <Notice tone="warn">{account.lastError}</Notice>}

      {confirmation ? (
        <Confirmation confirmation={confirmation} busy={cancel.isPending} onCancel={() => cancel.mutate()} />
      ) : (
        <ConnectForm
          key={account.status}
          hasApp={hasApp}
          sendAsUser={account.canSendAsUser}
          missing={missing}
          busy={connect.isPending}
          onConnect={(input) => connect.mutate(input)}
          onDisconnect={() => setDisconnecting(true)}
        />
      )}
      {connect.isError && <ErrorNotice error={connect.error} title="Lark could not be asked" />}
      {disconnecting && (
        <DisconnectDialog
          onDone={(state) => {
            store(state);
            setDisconnecting(false);
            toast.success('Lark disconnected.');
          }}
          onClose={() => setDisconnecting(false)}
        />
      )}
    </div>
  );
}

function Confirmation({
  confirmation: { step, url, userCode, expiresAt },
  busy,
  onCancel,
}: {
  confirmation: LarkConfirmation;
  busy: boolean;
  onCancel: () => void;
}) {
  return (
    <Notice
      tone="info"
      live
      title={step === 'register' ? 'Step 1 of 2: create the Lark app' : 'Step 2 of 2: allow the access'}
      actions={
        <Button size="sm" busy={busy} onClick={onCancel}>
          Cancel
        </Button>
      }
    >
      <p>
        <ExternalLink href={url}>Open Lark and confirm</ExternalLink>
        {userCode && (
          <>
            . The code is <code className="font-medium">{userCode}</code>
          </>
        )}
        .
      </p>
      <p className="mt-1 flex items-center gap-2 text-muted">
        <Spinner /> Waiting for you until <DateTime at={expiresAt} />. This page continues by itself.
      </p>
    </Notice>
  );
}

function ConnectForm({
  hasApp,
  sendAsUser: initialSendAsUser,
  missing,
  busy,
  onConnect,
  onDisconnect,
}: {
  hasApp: boolean;
  sendAsUser: boolean;
  missing: string[];
  busy: boolean;
  onConnect: (input: ConnectLarkInput) => void;
  onDisconnect: () => void;
}) {
  const [brand, setBrand] = useState<'lark' | 'feishu'>('lark');
  const [sendAsUser, setSendAsUser] = useState(initialSendAsUser);
  return (
    <div className="space-y-3">
      {missing.length > 0 && (
        <Notice tone="warn" title="A tool needs more permissions">
          Reauthorize to ask Lark for <code>{missing.join(', ')}</code>.
        </Notice>
      )}
      {!hasApp && (
        <Field label="Service">
          {(control) => (
            <Select
              {...control}
              wrapperClassName="max-w-64"
              value={brand}
              onChange={(event) => setBrand(event.target.value === 'feishu' ? 'feishu' : 'lark')}
            >
              <option value="lark">Lark (larksuite.com)</option>
              <option value="feishu">Feishu (feishu.cn)</option>
            </Select>
          )}
        </Field>
      )}
      <div>
        <Checkbox
          label="Send messages in my name"
          checked={sendAsUser}
          onChange={(event) => setSendAsUser(event.target.checked)}
        />
        <p className="pl-5.5 text-muted">Some organisations have to approve this first.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant={hasApp && missing.length === 0 ? 'secondary' : 'primary'}
          busy={busy}
          onClick={() => onConnect({ brand, reauthorize: hasApp, sendAsUser, extraScopes: missing })}
        >
          {hasApp ? 'Reauthorize' : 'Connect Lark'}
        </Button>
        {hasApp && <Button onClick={onDisconnect}>Disconnect Lark</Button>}
      </div>
    </div>
  );
}

function DisconnectDialog({ onDone, onClose }: { onDone: (state: LarkState) => void; onClose: () => void }) {
  const disconnect = useMutation({
    mutationFn: () => api.mcpAction<LarkState>('lark', 'disconnect', {}),
    onSuccess: onDone,
  });
  return (
    <Dialog
      title="Disconnect Lark?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={disconnect.isPending} onClick={() => disconnect.mutate()}>
            Disconnect
          </Button>
        </>
      }
    >
      <p>
        The stored access is deleted, and the tools stop working until you connect Lark again. Connecting again creates
        a new Lark app.
      </p>
      {disconnect.isError && <ErrorNotice error={disconnect.error} className="mt-3" />}
    </Dialog>
  );
}
