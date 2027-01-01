import type { Env } from '../../env';
import type { Brand } from './types';

export interface BrandHosts {
  /** Open Platform / API host. */
  open: string;
  /** Accounts host (OAuth, device flows, token endpoint). */
  accounts: string;
  /** Web host used as a fallback for document links. */
  web: string;
  label: string;
}

const BRANDS: Record<Brand, BrandHosts> = {
  lark: {
    open: 'https://open.larksuite.com',
    accounts: 'https://accounts.larksuite.com',
    web: 'https://www.larksuite.com',
    label: 'Lark (larksuite.com)',
  },
  feishu: {
    open: 'https://open.feishu.cn',
    accounts: 'https://accounts.feishu.cn',
    web: 'https://www.feishu.cn',
    label: 'Feishu (feishu.cn)',
  },
};

export function hostsOf(env: Env, brand: Brand): BrandHosts {
  const base = env.LARK_API_BASE;
  if (!base) return BRANDS[brand];
  return { ...BRANDS[brand], open: `${base}/${brand}/open`, accounts: `${base}/${brand}/accounts` };
}
