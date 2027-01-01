import { useState, type ReactNode } from 'react';
import type { McpServerInfo } from '../../shared/api';
import { ExternalLink } from '../ui/button';
import { Field, Select } from '../ui/field';
import { APP_NAME } from '../ui/page';
import { Copyable } from './copyable';

interface Guide {
  name: string;
  /** Before the user allows the access in syncal. What comes after that is the same for every app. */
  steps: ReactNode[];
  note?: ReactNode;
}

const Menu = ({ children }: { children: ReactNode }) => <strong className="font-semibold">{children}</strong>;

/** Checked against the documentation of each app in January 2027. The apps change their menus now and then. */
function guidesFor({ id, url }: McpServerInfo): Record<string, Guide> {
  const command = (text: string) => <Copyable label="Command" text={text} />;
  return {
    claude: {
      name: 'Claude (web, desktop and phone)',
      steps: [
        <>
          Open{' '}
          <ExternalLink className="underline" href="https://claude.ai/customize/connectors">
            the connectors of Claude
          </ExternalLink>{' '}
          and choose <Menu>Add</Menu>, then <Menu>Add custom connector</Menu>.
        </>,
        <>
          Paste the address above and choose <Menu>Continue</Menu>. Keep the settings that Claude found, and choose{' '}
          <Menu>Add</Menu>.
        </>,
        <>
          Choose <Menu>Connect</Menu>.
        </>,
      ],
      note: 'Do this once on the web. The desktop and phone apps then have it too. The free plan allows one custom connector.',
    },
    chatgpt: {
      name: 'ChatGPT',
      steps: [
        <>
          Open{' '}
          <ExternalLink className="underline" href="https://chatgpt.com">
            ChatGPT on the web
          </ExternalLink>
          , go to <Menu>Plugins</Menu>, choose the plus button and then <Menu>Add custom MCP server</Menu>.
        </>,
        <>
          Enter a name, paste the address above under <Menu>Connection</Menu>, and choose <Menu>OAuth</Menu>.
        </>,
        <>
          Accept the warning and choose <Menu>Create as a plugin</Menu>.
        </>,
      ],
      note: (
        <>
          Your plan or workspace decides whether this is possible. Older accounts have it under{' '}
          <Menu>Settings &gt; Apps &gt; Create</Menu>.
        </>
      ),
    },
    'copilot-cli': {
      name: 'GitHub Copilot CLI',
      steps: [
        <>Run this in a terminal: {command(`copilot mcp add --transport http ${id} ${url}`)}</>,
        <>
          Start <code>copilot</code>. It opens the browser when it needs the sign-in.
        </>,
      ],
      note: (
        <>
          If the name is taken, remove the old entry first: <code>copilot mcp remove {id}</code>
        </>
      ),
    },
    'claude-code': {
      name: 'Claude Code',
      steps: [
        <>Run this in a terminal: {command(`claude mcp add --transport http --scope user ${id} ${url}`)}</>,
        <>Then sign in: {command(`claude mcp login ${id}`)}</>,
      ],
      note: (
        <>
          If the name is taken, remove the old entry first: <code>claude mcp remove {id}</code>
        </>
      ),
    },
    codex: {
      name: 'Codex',
      steps: [
        <>Run this in a terminal: {command(`codex mcp add ${id} --url ${url}`)}</>,
        <>If the browser did not open by itself, sign in: {command(`codex mcp login ${id}`)}</>,
      ],
      note: 'The command line and the editor extension share this setting.',
    },
    vscode: {
      name: 'VS Code',
      steps: [
        <>
          Open the Command Palette (Ctrl+Shift+P, on a Mac Cmd+Shift+P) and run <Menu>MCP: Add Server</Menu>.
        </>,
        <>
          Choose <Menu>HTTP</Menu>, paste the address above, and enter <code>{id}</code> as the name.
        </>,
        <>
          Choose <Menu>Global</Menu> to have it in every project, and accept the sign-in.
        </>,
      ],
    },
    cursor: {
      name: 'Cursor (Grok Build)',
      steps: [
        <>
          Add this to the file <code>~/.cursor/mcp.json</code>. If the file has servers already, add only the inner
          part.
          <Copyable label="Configuration" text={JSON.stringify({ mcpServers: { [id]: { url } } }, null, 2)} />
        </>,
        <>
          Open <Menu>Customize</Menu> in the app and sign in to <code>{id}</code>.
        </>,
      ],
    },
    opencode: {
      name: 'OpenCode',
      steps: [
        <>Run this in a terminal: {command(`opencode mcp add ${id} --global --url ${url}`)}</>,
        <>Then sign in: {command(`opencode mcp auth ${id}`)}</>,
      ],
    },
    other: {
      name: 'Another app',
      steps: [
        <>Look for a setting such as “remote MCP server” or “custom connector”, and paste the address above.</>,
        <>
          If it asks: the transport is <Menu>Streamable HTTP</Menu> and the sign-in is <Menu>OAuth</Menu>. Leave client
          ID and secret empty.
        </>,
      ],
      note: 'An app that only accepts an API key or a program on this computer cannot be connected.',
    },
  };
}

export function SetupGuide({ server }: { server: McpServerInfo }) {
  const guides = guidesFor(server);
  const [chosen, setChosen] = useState('claude');
  const { name, steps, note } = guides[chosen]!;
  const everyStep = [
    ...steps,
    <>
      {APP_NAME} opens in the browser. Sign in if it asks, tick <Menu>Also allow changes</Menu> if the app may send and
      edit things, and choose <Menu>Allow</Menu>.
    </>,
    <>Try it. Ask the app: “What can you do with {server.name}?”</>,
  ];
  return (
    <div className="mt-4">
      <Field label="Which app do you want to connect?">
        {(control) => (
          <Select
            {...control}
            wrapperClassName="w-full max-w-72"
            value={chosen}
            onChange={(event) => setChosen(event.target.value)}
          >
            {Object.entries(guides).map(([key, guide]) => (
              <option key={key} value={key}>
                {guide.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <ol aria-label={`Steps for ${name}`} className="mt-3 list-decimal space-y-2 pl-5 marker:text-muted">
        {everyStep.map((step, index) => (
          <li key={`${chosen}-${index}`} className="pl-1 [overflow-wrap:anywhere]">
            {step}
          </li>
        ))}
      </ol>
      {note && <p className="mt-3 text-muted [overflow-wrap:anywhere]">{note}</p>}
    </div>
  );
}
