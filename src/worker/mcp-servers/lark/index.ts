import { z } from 'zod';
import { connectLarkInputSchema, type LarkState } from '../../../shared/mcp/lark';
import type { Env } from '../../env';
import { describeAccount, disconnect, keepAlive, loadAccount, reencryptAccount } from '../../integrations/lark/account';
import { LarkClient } from '../../integrations/lark/client';
import { cancelConnect, describeFlow, loadFlow, pollConnect, startConnect } from '../../integrations/lark/connect';
import { LarkError } from '../../integrations/lark/types';
import { defineMcpAction, type McpServerDefinition } from '../../platform/definitions';
import { apiTools } from './tools/api';
import { baseTools } from './tools/base';
import { calendarTools } from './tools/calendar';
import { catalogTools } from './tools/catalog';
import { contactTools } from './tools/contact';
import { docTools } from './tools/doc';
import { driveTools } from './tools/drive';
import { imTools } from './tools/im';
import { meTools } from './tools/me';
import { searchTools } from './tools/search';
import type { LarkToolContext } from './tools/shared';
import { sheetTools } from './tools/sheets';
import { taskTools } from './tools/task';

const INSTRUCTIONS = `
Tools for the owner's Lark (Feishu) workspace through the Lark Open API, acting as the connected Lark user.
Prefer the dedicated lark_* tools. For anything else: lark_api_search → lark_api_describe → lark_api_read (GET) or lark_api_write (POST/PUT/PATCH/DELETE).
IDs: users ou_… (open_id; resolve names/emails with lark_contact_search), chats oc_…, messages om_…; documents accept Lark URLs.
Times are ISO 8601 with an offset (e.g. 2026-12-24T09:00:00+07:00).
Write tools change real data and may notify people: confirm intent before sending messages, inviting attendees, overwriting or deleting.
When an error says that the outcome is not known, or that a part is finished, look at the result before you call the tool again.
`.trim();

async function state(env: Env, failure: string | null = null): Promise<LarkState> {
  const [account, flow] = await Promise.all([loadAccount(env), loadFlow(env)]);
  return { account: describeAccount(account), confirmation: describeFlow(flow), failure };
}

const noInput = z.object({});

let reader: { assets: Fetcher; catalog: LarkToolContext['catalog'] } | undefined;

/** One reader for the whole life of the isolate, because the tools keep the parsed catalog with it. */
function catalogOf({ ASSETS: assets }: Env): LarkToolContext['catalog'] {
  if (reader?.assets !== assets) {
    reader = {
      assets,
      catalog: async (file) => {
        const response = await assets.fetch(new URL(`/lark-catalog/${file}`, 'https://assets.invalid'));
        // For a missing file, the web app is returned.
        const missing = response.headers.get('Content-Type')?.startsWith('text/html');
        return missing ? new Response(null, { status: 404 }) : response;
      },
    };
  }
  return reader.catalog;
}

export const larkServer: McpServerDefinition<LarkToolContext> = {
  id: 'lark',
  name: 'Lark',
  description: 'Messages, documents, calendar, tasks, Base and spreadsheets of your Lark or Feishu account.',
  instructions: INSTRUCTIONS,
  tools: [
    ...searchTools,
    ...meTools,
    ...contactTools,
    ...imTools,
    ...docTools,
    ...driveTools,
    ...calendarTools,
    ...taskTools,
    ...baseTools,
    ...sheetTools,
    ...catalogTools,
    ...apiTools,
  ].toSorted((a, b) => a.name.localeCompare(b.name)),
  createContext: async (call) => ({ lark: await LarkClient.create(call), catalog: catalogOf(call.env) }),
  describeError: (error) => {
    if (!(error instanceof LarkError)) return null;
    return [error.message, error.hint, error.logId && `(log_id: ${error.logId})`].filter(Boolean).join('\n');
  },
  actions: {
    connect: defineMcpAction(connectLarkInputSchema, async ({ env }, input) => {
      await startConnect(env, input);
      return state(env);
    }),
    /** While the user has something to confirm, this also asks Lark whether it has happened. */
    state: defineMcpAction(noInput, async ({ env }) => state(env, await pollConnect(env))),
    cancel: defineMcpAction(noInput, async ({ env }) => {
      await cancelConnect(env);
      return state(env);
    }),
    disconnect: defineMcpAction(noInput, async ({ env }) => {
      await disconnect(env);
      return state(env);
    }),
  },
  maintain: async ({ env, background }) => {
    await reencryptAccount(env);
    await keepAlive(env, background);
  },
};
