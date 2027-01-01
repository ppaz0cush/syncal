/** Actions of the MCP server "lark" for its part of the web page. */
import { z } from 'zod';

const larkBrandSchema = z.enum(['lark', 'feishu']);
export type LarkBrand = z.infer<typeof larkBrandSchema>;

/** At least two segments, such as "im:message.send_as_user". */
export const larkScopeSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9_.]+(:[a-z0-9_.]+)+$/);

export const connectLarkInputSchema = z.object({
  brand: larkBrandSchema.default('lark'),
  /** Ask for the permissions again with the existing Lark app, instead of creating a new one. */
  reauthorize: z.boolean().default(false),
  /** Some organisations have to approve the permission to send messages in the name of the user. */
  sendAsUser: z.boolean().default(false),
  /** Permissions that a tool reported as missing. */
  extraScopes: z.array(larkScopeSchema).max(30).default([]),
});
export type ConnectLarkInput = z.input<typeof connectLarkInputSchema>;

export type LarkAccountStatus = 'disconnected' | 'app_only' | 'connected' | 'reauth_required';

export interface LarkAccount {
  status: LarkAccountStatus;
  brand: LarkBrand;
  userName: string | null;
  email: string | null;
  canSendAsUser: boolean;
  /** Lark asks for a new confirmation after this time. */
  consentExpiresAt: number | null;
  /** Why Lark did not renew the access, if it did not. */
  lastError: string | null;
}

/** A confirmation that is waiting for the user in Lark. */
export interface LarkConfirmation {
  /** register creates the Lark app, authorize grants it access. Connecting takes both. */
  step: 'register' | 'authorize';
  url: string;
  userCode: string | null;
  expiresAt: number;
}

export interface LarkState {
  account: LarkAccount;
  confirmation: LarkConfirmation | null;
  /** Why the last confirmation ended without success. */
  failure: string | null;
}
