import { lazy, type ComponentType } from 'react';

/** One line per MCP server that needs an account. Each shows its state and connects it. */
export const accounts: Record<string, ComponentType> = {
  lark: lazy(async () => ({ default: (await import('./lark')).LarkAccountSection })),
};
