import { BRAND } from './brand.js';

/**
 * How to connect each AI assistant: the one list behind the web page `/connect`, the CLI and the
 * assistant's guide (docs/connect.md). Plain data without secrets. The steps come from the makers' own pages
 * (`source`, read 2026-12-22).
 * Imported as `@ztr/sdk/connect`, not from the index: every tool bundles the index, and these links do not
 * belong in a tool's package.
 */
export interface ConnectStep {
  text: string;
  /** To type in a terminal. `{address}` stands for the MCP address. */
  command?: string;
}

export interface Assistant {
  id: 'claude' | 'claude-code' | 'chatgpt' | 'codex' | 'gemini' | 'gemini-cli' | 'antigravity' | 'other';
  name: string;
  /** Connects from its maker's servers, so it only reaches a public https address on port 443. */
  needsPublicHttps: boolean;
  steps: readonly ConnectStep[];
  /** Limits worth knowing before trying. */
  notes: readonly string[];
  /** The maker's own page. */
  source: string | null;
}

/** An assistant with the address filled in. */
export interface ConnectGuide extends Assistant {
  /** False when this assistant cannot reach the address; `CONNECT_TEXT.needsPublicHttps` says why. */
  usable: boolean;
}

const SIGN_IN = `Sign in to ${BRAND.name} and allow access.`;
const ONE_FOLDER = (add: string) =>
  `This adds ${BRAND.name} for the folder you run it in. To have it in every folder, write “${add} --scope user” instead of “${add}”.`;

export const ASSISTANTS: readonly Assistant[] = [
  {
    id: 'claude',
    name: 'Claude (web, desktop and phone)',
    needsPublicHttps: true,
    steps: [{ text: 'In Claude, open Connectors and choose “Add custom connector”.' }, { text: 'Paste your address.' }, { text: SIGN_IN }],
    notes: ['The free plan allows one custom connector.', 'On a Team plan, an owner of the team has to add it.'],
    source: 'https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    needsPublicHttps: false,
    steps: [
      { text: 'In a terminal, run:', command: 'claude mcp add --transport http ztr {address}' },
      { text: `Then run this. ${SIGN_IN}`, command: 'claude mcp login ztr' },
    ],
    notes: [
      'You can also sign in inside Claude Code: type /mcp and choose ztr.',
      ONE_FOLDER('claude mcp add'),
    ],
    source: 'https://code.claude.com/docs/en/mcp',
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT on the web',
    needsPublicHttps: true,
    steps: [{ text: 'In ChatGPT on the web, open Plugins, press the plus and choose a custom MCP server.' }, { text: 'Paste your address.' }, { text: SIGN_IN }],
    notes: [
      'The help page of ChatGPT names the Business, Enterprise and Edu plans.',
      `After an update of ${BRAND.name}, ChatGPT may keep an old list of tools.`,
    ],
    source: 'https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt',
  },
  {
    id: 'codex',
    name: 'Codex and the ChatGPT desktop app',
    needsPublicHttps: false,
    steps: [
      { text: 'In a terminal, run this. It opens the sign-in page by itself:', command: 'codex mcp add ztr --url {address}' },
      { text: SIGN_IN },
    ],
    notes: [
      'To sign in again later, run “codex mcp login ztr”.',
      'The ChatGPT desktop app shares its settings with Codex.',
    ],
    source: 'https://learn.chatgpt.com/docs/extend/mcp?surface=cli',
  },
  {
    id: 'gemini',
    name: 'Gemini app',
    needsPublicHttps: true,
    steps: [
      { text: 'Open Gemini on the web. Go to Settings, Connected Apps, and choose “Add a custom app”.' },
      { text: 'Paste your address.' },
      { text: SIGN_IN },
    ],
    notes: ['Google offers this only in the US, in English, from age 18, with a personal account and with history turned on.'],
    source: 'https://support.google.com/gemini/answer/17209137',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    needsPublicHttps: false,
    steps: [
      { text: 'In a terminal, run:', command: 'gemini mcp add --transport http ztr {address}' },
      { text: `Start Gemini CLI and type /mcp auth ztr. When it asks “Do you want to continue?”, answer Yes. ${SIGN_IN}` },
    ],
    notes: ['It needs a browser on the same computer.', ONE_FOLDER('gemini mcp add')],
    source: 'https://geminicli.com/docs/tools/mcp-server.md',
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    needsPublicHttps: false,
    steps: [
      { text: 'In a terminal, run:', command: 'agy mcp add --type http ztr {address}' },
      { text: `Start Antigravity in the terminal, type /mcp, choose ztr, then Authenticate. ${SIGN_IN}` },
      { text: 'The web page then shows a code. Paste it into the terminal.' },
    ],
    notes: [
      'In the Antigravity app: open MCP Servers, choose Add, then Custom, and paste your address.',
    ],
    source: 'https://antigravity.google/docs/mcp/',
  },
  {
    id: 'other',
    name: 'Cursor and other assistants',
    needsPublicHttps: false,
    steps: [{ text: 'Open the place where your assistant adds an MCP server or a connector.' }, { text: 'Paste your address.' }, { text: SIGN_IN }],
    notes: [
      'An assistant that runs on the web needs a public https address.',
      'Last resort, for an assistant that cannot open a sign-in page: the workspace owner makes a key in Settings, Workspace, and enters it in the assistant as the header x-api-key. Keep the key secret.',
    ],
    source: null,
  },
];

/** Sentences around the list, the same everywhere it is shown. */
export const CONNECT_TEXT = {
  onlyThisComputer: 'This address works only on this computer. Assistants on the web or on a phone cannot reach it.',
  needsPublicHttps: 'Connects from the web, so it needs a public https address. Yours is not one.',
  firstWords: `Call the ${BRAND.name} tool next and help me from there.`,
} as const;

/** `this_computer`: only assistants on it. `public_https`: every assistant. `other`: a private name, plain http or another port. */
export type AddressReach = 'this_computer' | 'public_https' | 'other';

const PRIVATE_IPV4 = /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;

export function addressReach(mcpAddress: string): AddressReach {
  let url: URL;
  try {
    url = new URL(mcpAddress);
  } catch {
    return 'other';
  }
  const host = url.hostname;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return 'this_computer';
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host);
  const publicName = isIp ? !PRIVATE_IPV4.test(host) : host.includes('.') && !/\.(local|internal|lan)$/.test(host);
  return url.protocol === 'https:' && url.port === '' && publicName ? 'public_https' : 'other';
}

/** The list for one install. `mcpAddress` is the full address, `/mcp` included. */
export function connectGuides(mcpAddress: string): ConnectGuide[] {
  const address = mcpAddress.replace(/\/+$/, '');
  const reach = addressReach(address);
  return ASSISTANTS.map((a) => ({
    ...a,
    steps: a.steps.map((s) => (s.command ? { ...s, command: s.command.replace('{address}', () => address) } : s)),
    usable: !a.needsPublicHttps || reach === 'public_https',
  }));
}
