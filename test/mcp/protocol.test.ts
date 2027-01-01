import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/worker/platform/errors';
import { resetApp, signedIn } from '../helpers/app';
import { connectApp, fakeServer, fakeTool, message } from '../helpers/mcp';

let token: string;
let readOnly: string;
const change = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'changed' }] }));

beforeEach(async () => {
  await resetApp();
  change.mockClear();
  fakeServer('notes', {
    tools: [
      fakeTool({ name: 'notes_look' }),
      fakeTool({ name: 'notes_change', write: true, handler: change }),
      fakeTool({
        name: 'notes_fail',
        write: true,
        handler: async ({ text }) => {
          throw text === 'known' ? new AppError('known', 'Ask for less.') : new Error('token=secret');
        },
      }),
    ],
  });
  const user = await signedIn();
  token = (await connectApp(user, 'notes')).access;
  readOnly = (await connectApp(user, 'notes', { write: false })).access;
});

const names = ({ body }: { body: any }) => body.result.tools.map(({ name }: { name: string }) => name);
const callTool = (name: string, args: object = {}, as = token) =>
  message('notes', as, 'tools/call', { name, arguments: args });

describe('the legacy protocol', () => {
  it('agrees on a version and describes the server', async () => {
    const start = async (protocolVersion: string) =>
      (await message('notes', token, 'initialize', { protocolVersion })).body.result;
    expect(await start('2025-06-18')).toMatchObject({
      protocolVersion: '2025-06-18',
      instructions: 'How to use notes.',
      serverInfo: { name: 'syncal-notes', title: 'Server notes' },
    });
    expect((await start('1999-01-01')).protocolVersion).toBe('2025-11-25');
  });

  it('calls a tool, and refuses arguments that it does not have', async () => {
    expect((await callTool('notes_look', { text: 'hi' })).body.result.content[0].text).toBe('notes_look: hi');
    const wrong = (await callTool('notes_look', { txt: 'hi' })).body.result;
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toContain('arguments.txt');
  });

  it('accepts notifications and refuses what is no message', async () => {
    expect((await message('notes', token, 'unknown')).body.error.code).toBe(-32601);
    expect((await message('notes', token, 'ping', undefined, { 'MCP-Protocol-Version': '1999-01-01' })).status).toBe(
      400,
    );
  });
});

describe('the modern protocol', () => {
  const VERSION = '2026-07-28';
  const meta = {
    'io.modelcontextprotocol/protocolVersion': VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const modern = (method: string, params: object = {}, headers: object = {}) =>
    message(
      'notes',
      token,
      method,
      { ...params, _meta: meta },
      {
        'MCP-Protocol-Version': VERSION,
        'Mcp-Method': method,
        ...headers,
      },
    );

  it('describes the server and calls a tool', async () => {
    const { body, headers } = await modern('server/discover');
    expect(body.result).toMatchObject({ resultType: 'complete', instructions: 'How to use notes.' });
    expect(headers.get('MCP-Protocol-Version')).toBe(VERSION);
    const call = await modern('tools/call', { name: 'notes_look', arguments: {} }, { 'Mcp-Name': 'notes_look' });
    expect(call.body.result.content[0].text).toBe('notes_look: ');
  });

  it('refuses headers that contradict the message', async () => {
    const name = { name: 'notes_change', arguments: {} };
    const { status, body } = await modern('tools/call', name, { 'Mcp-Name': 'notes_look' });
    expect([status, body.error.code]).toEqual([400, -32020]);
    expect((await modern('ping', {}, { 'Mcp-Method': 'tools/list' })).status).toBe(400);
    expect(change).not.toHaveBeenCalled();
  });
});

describe('an app that may only read', () => {
  it('neither sees nor calls a tool that changes something', async () => {
    expect(names(await message('notes', token, 'tools/list'))).toContain('notes_change');
    expect(names(await message('notes', readOnly, 'tools/list'))).toEqual(['notes_look']);
    expect((await callTool('notes_change', {}, readOnly)).body.error.message).toContain('only to read');
    expect(change).not.toHaveBeenCalled();
  });
});

describe('a tool that fails', () => {
  it('explains a known problem, and keeps the details of an unknown one to itself', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await callTool('notes_fail', { text: 'known' })).body.result).toMatchObject({
      isError: true,
      content: [{ text: 'Ask for less.' }],
    });
    const { text } = (await callTool('notes_fail')).body.result.content[0];
    expect(text).not.toContain('secret');
    // It was a write, so the AI model must not simply try again.
    expect(text).toContain('not known whether something was changed');
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});
