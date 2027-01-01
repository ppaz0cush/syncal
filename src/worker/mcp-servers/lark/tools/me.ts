import type { LarkTool } from './shared';
import { compact, ok } from './shared';

export const meTools: LarkTool[] = [
  {
    name: 'lark_me',
    title: 'Current Lark user',
    description:
      "Returns the connected Lark account: name, open_id, email and brand (lark = larksuite.com, feishu = feishu.cn). Use the open_id wherever an API needs the current user's ID.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Current Lark user', readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(_args, ctx) {
      const me = await ctx.lark.me();
      return ok(
        compact({
          open_id: me.openId,
          name: me.name,
          email: me.email,
          tenant_key: me.tenantKey,
          brand: ctx.lark.brand,
        }),
      );
    },
  },
];
