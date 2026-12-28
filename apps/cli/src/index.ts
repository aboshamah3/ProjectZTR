#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createClient } from '@ztr/client';
import { readTerminalKey, resolveConfig } from './config.js';
import { actionCommand, actionsCommand } from './commands/actions.js';
import { applyCommand } from './commands/apply.js';
import { connectCommand } from './commands/connect.js';
import { initCommand } from './commands/init.js';
import { migrateCommand } from './commands/migrate.js';
import { NOT_ALLOWED, nextCommand } from './commands/next.js';
import { setupCommand } from './commands/setup.js';
import { resetPasswordCommand } from './commands/reset-password.js';
import { makeSetupLink, setupLinkCommand } from './commands/setup-link.js';
import { toolIndexCommand, toolKeygenCommand, toolPackCommand } from './commands/tool-pack.js';
import { toolsConnectionCommand, toolsInstallCommand, toolsListCommand, toolsUpgradeCommand } from './commands/tools.js';
import { statusCommand } from './commands/status.js';
import { tokenCreateCommand } from './commands/token.js';
import { limitsCommand } from './commands/limits.js';
import { terminalOf, type Terminal } from './terminal.js';
import { terminalScreen } from './screen.js';

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

const USAGE = `usage: ztr <command> [options]

  migrate                                   apply database migrations (DATABASE_URL_MIGRATE)
  init --email --password --workspace [--name] [--print-operator-key [--save]]
  setup-link [--json]                       a new one-time link to claim this instance, valid for 24 hours; the old
                                            one stops working (local: run in the core container)
  reset-password                            a one-time link where the owner chooses a new password, valid for 1 hour
                                            (local: run in the core container)
  setup [--link-shown]                      the guided setup: password, three questions, connecting an assistant; run
                                            it again at any time (--link-shown: the setup link is on the screen already)
  connect [assistant]                       how to connect an AI assistant; prints the steps, changes nothing
  next                                      the next step, in words (with the key of the guided setup)
  token create --name <n> [--operator] [--role owner|admin|member] [--workspace <id>]
                                            --operator needs a person: a terminal and the workspace name typed in
  limits get                                approval mode and limits (local: DATABASE_URL, run in the core container)
  limits set [--mode ask_every|ask_launches|within_limits] [--spending-limit on|off] [--day <usd>]
             [--month <usd>] [--max-recipients <n>] [--chat-approvals on|off] [--workspace <id>]
                                            only tightens (local: DATABASE_URL); raise limits in the web app, Settings
  status [--plain]                          JSON; --plain prints it for a person
  actions
  apply [--dry-run] [--out <file>]
  action <id> [--json '<input>'] [--idempotency-key <k>]
  tools list                                tools with state and RECOMMENDED provider
  tools install <id> [--provider <pid>]     install and configure (default: the recommended provider)
  tools upgrade --all | <id>                reinstall tools that need an upgrade and outdated ones
  tools connect <id> [--provider <pid>] [--settings '<json>'] [--default] [--allow '<new permissions>']
                                            connect a provider next to the others and check it
  tools disconnect <id> --provider <pid>    remove one connected provider (its saved key stays)
  tools set-default <id> --provider <pid>   use this connected provider first
  tool pack <dir> --out <dir>
  tool index <packagesDir> --out registry/index.json [--sign <keyfile>] [--base-url <url>]
  tool keygen --out <keyfile>

global: --url <base url> (ZTR_URL), --key <api key> (ZTR_API_KEY); ~/.config/ztr/config.json
exit codes: 0 ok, 1 error, 2 approval required, 3 already claimed (setup-link), 130 stopped with Ctrl-C (setup)
`;

const options = {
  url: { type: 'string' },
  key: { type: 'string' },
  email: { type: 'string' },
  password: { type: 'string' },
  workspace: { type: 'string' },
  name: { type: 'string' },
  'print-operator-key': { type: 'boolean' },
  save: { type: 'boolean' },
  operator: { type: 'boolean' },
  role: { type: 'string' },
  json: { type: 'string' },
  'idempotency-key': { type: 'string' },
  help: { type: 'boolean' },
  all: { type: 'boolean' },
  provider: { type: 'string' },
  settings: { type: 'string' },
  default: { type: 'boolean' },
  allow: { type: 'string' },
  'dry-run': { type: 'boolean' },
  out: { type: 'string' },
  sign: { type: 'string' },
  'base-url': { type: 'string' },
  mode: { type: 'string' },
  'spending-limit': { type: 'string' },
  day: { type: 'string' },
  month: { type: 'string' },
  'max-recipients': { type: 'string' },
  'chat-approvals': { type: 'string' },
  'link-shown': { type: 'boolean' },
  plain: { type: 'boolean' },
} as const;

/** `setup-link` parses its own options: here `--json` is a switch, elsewhere it takes the input. */
async function setupLink(argv: string[], env: Record<string, string | undefined>, io: Io): Promise<number> {
  let v: { json?: boolean | undefined; help?: boolean | undefined };
  try {
    v = parseArgs({ args: argv, options: { json: { type: 'boolean' }, help: { type: 'boolean' } } }).values;
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : 'bad arguments'}\n${USAGE}`);
    return 1;
  }
  if (v.help) {
    io.err(USAGE);
    return 0;
  }
  try {
    return await setupLinkCommand({ json: v.json === true }, env, io);
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : 'unexpected error'}\n`);
    return 1;
  }
}

/** Runs the CLI and returns its exit code. `env`, `io` and `terminal` are injectable for tests. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  io: Io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
  fetchImpl: typeof fetch = globalThis.fetch,
  terminal: Terminal = terminalOf(process.stdin, process.stdout),
): Promise<number> {
  if (argv[0] === 'setup-link') return await setupLink(argv.slice(1), env, io);
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true });
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : 'bad arguments'}\n${USAGE}`);
    return 1;
  }
  const { values: v, positionals } = parsed;
  const [command, sub] = positionals;
  if (v.help || !command) {
    io.err(USAGE);
    return v.help ? 0 : 1;
  }

  try {
    switch (command) {
      case 'migrate':
        return await migrateCommand(env, io.out);
      case 'init':
        return await initCommand(
          {
            ...(v.email !== undefined ? { email: v.email } : {}),
            ...(v.password !== undefined ? { password: v.password } : {}),
            ...(v.workspace !== undefined ? { workspace: v.workspace } : {}),
            ...(v.name !== undefined ? { name: v.name } : {}),
            printOperatorKey: v['print-operator-key'] === true,
            save: v.save === true,
          },
          env,
          io,
        );
      case 'reset-password':
        if (sub !== undefined) {
          io.err(USAGE);
          return 1;
        }
        return await resetPasswordCommand(env, io);
      case 'token':
        if (sub !== 'create') {
          io.err(USAGE);
          return 1;
        }
        return await tokenCreateCommand(
          {
            ...(v.name !== undefined ? { name: v.name } : {}),
            operator: v.operator === true,
            ...(v.role !== undefined ? { role: v.role } : {}),
            ...(v.workspace !== undefined ? { workspace: v.workspace } : {}),
          },
          env,
          io,
          terminal,
        );
      case 'limits':
        // Local only, like `token create`: never the REST client. It only tightens.
        return await limitsCommand(
          sub,
          {
            ...(v.mode !== undefined ? { mode: v.mode } : {}),
            ...(v['spending-limit'] !== undefined ? { spendingLimit: v['spending-limit'] } : {}),
            ...(v.day !== undefined ? { day: v.day } : {}),
            ...(v.month !== undefined ? { month: v.month } : {}),
            ...(v['max-recipients'] !== undefined ? { maxRecipients: v['max-recipients'] } : {}),
            ...(v['chat-approvals'] !== undefined ? { chatApprovals: v['chat-approvals'] } : {}),
            ...(v.workspace !== undefined ? { workspace: v.workspace } : {}),
          },
          env,
          io,
        );
      case 'tool': {
        const arg = positionals[2];
        if (sub === 'pack') return await toolPackCommand(arg, v.out, io);
        if (sub === 'index') {
          return await toolIndexCommand(
            arg,
            {
              ...(v.out !== undefined ? { out: v.out } : {}),
              ...(v.sign !== undefined ? { sign: v.sign } : {}),
              ...(v['base-url'] !== undefined ? { baseUrl: v['base-url'] } : {}),
            },
            io,
          );
        }
        if (sub === 'keygen') return await toolKeygenCommand(v.out, io);
        io.err(USAGE);
        return 1;
      }
      case 'setup':
      case 'connect':
      case 'next': {
        const cfg = await resolveConfig(
          { ...(v.url !== undefined ? { url: v.url } : {}), ...(v.key !== undefined ? { key: v.key } : {}) },
          env,
        );
        // In the core container ZTR_URL is core's own port and ZTR_BASE_URL the address people use.
        const url = cfg.url ?? env.ZTR_BASE_URL;
        if (!url) {
          io.err('no server url: pass --url, set ZTR_URL or write ~/.config/ztr/config.json\n');
          return 1;
        }
        const publicUrl = env.ZTR_BASE_URL ?? url;
        if (command === 'connect') return connectCommand(publicUrl, positionals.slice(1).join(' ') || undefined, io);
        if (command === 'next') {
          const key = cfg.key ?? (await readTerminalKey(env));
          if (!key) {
            io.err(NOT_ALLOWED);
            return 1;
          }
          return await nextCommand(createClient({ baseUrl: url, apiKey: key, fetch: fetchImpl }), io);
        }
        if (!terminal.interactive) {
          io.err('The guided setup asks questions, so run it yourself in a terminal: ./ztr setup\n');
          return 1;
        }
        return await setupCommand(
          { linkShown: v['link-shown'] === true },
          { url, publicUrl, env, fetch: fetchImpl, screen: terminalScreen(process.stdin, process.stdout), makeLink: () => makeSetupLink(env) },
        );
      }
      case 'status':
      case 'actions':
      case 'apply':
      case 'tools':
      case 'action': {
        const tools = command === 'tools';
        const connection = sub === 'connect' || sub === 'disconnect' || sub === 'set-default';
        if (tools && sub !== 'upgrade' && sub !== 'list' && sub !== 'install' && !connection) {
          io.err(USAGE);
          return 1;
        }
        const cfg = await resolveConfig(
          { ...(v.url !== undefined ? { url: v.url } : {}), ...(v.key !== undefined ? { key: v.key } : {}) },
          env,
        );
        if (!cfg.url) {
          io.err('no server url: pass --url, set ZTR_URL or write ~/.config/ztr/config.json\n');
          return 1;
        }
        if (command === 'status') {
          return await statusCommand(cfg.url, fetchImpl, io, cfg.key, v.plain ? { publicUrl: env.ZTR_BASE_URL ?? cfg.url } : undefined);
        }
        if (!cfg.key && tools) {
          io.err(
            'This terminal may not look at tools or change them. Do that in the web app (Settings, Tools & integrations) or ask your assistant.\nWith an API key that may: ZTR_API_KEY=<key> before the command.\n',
          );
          return 1;
        }
        if (!cfg.key) {
          io.err('no api key: pass --key, set ZTR_API_KEY or write ~/.config/ztr/config.json\n');
          return 1;
        }
        const client = createClient({ baseUrl: cfg.url, apiKey: cfg.key, fetch: fetchImpl });
        if (tools && sub === 'list') return await toolsListCommand(client, io);
        if (tools && sub === 'install') {
          return await toolsInstallCommand(client, { id: positionals[2], provider: v.provider }, io);
        }
        if (tools && connection) {
          return await toolsConnectionCommand(
            client,
            sub as 'connect' | 'disconnect' | 'set-default',
            { id: positionals[2], provider: v.provider, settings: v.settings, makeDefault: v.default === true, allow: v.allow },
            io,
          );
        }
        if (tools) return await toolsUpgradeCommand(client, { all: v.all === true, id: positionals[2] }, io);
        if (command === 'apply') return await applyCommand({ dryRun: v['dry-run'] === true, ...(v.out !== undefined ? { out: v.out } : {}) }, client, io);
        return command === 'actions'
          ? await actionsCommand(client, io)
          : await actionCommand(client, sub, v.json, v['idempotency-key'], io);
      }
      default:
        io.err(`unknown command "${command}"\n${USAGE}`);
        return 1;
    }
  } catch (err) {
    // Messages only: never the argv, which may carry a password or key.
    io.err(`${err instanceof Error ? err.message : 'unexpected error'}\n`);
    return 1;
  }
}

/**
 * Ends the program after its output has left. A pipe takes 64 KB at a time, and `process.exit` alone drops the rest.
 * It still has to be `process.exit`: a connection that is left open must not keep the command from ending.
 */
async function exitWhenWritten(code: number): Promise<void> {
  // An empty write is answered after everything before it, and also when the reader has gone.
  const written = (stream: NodeJS.WriteStream) => new Promise<void>((done) => stream.write('', () => done()));
  await Promise.all([written(process.stdout), written(process.stderr)]);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // A reader that has seen enough (`| head`) is no error: the command finishes with its own exit code.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') throw err;
    });
  }
  if (existsSync('.env')) process.loadEnvFile('.env');
  main(process.argv.slice(2)).then(exitWhenWritten, () => exitWhenWritten(1));
}
