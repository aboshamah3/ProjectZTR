import { ZtrError, type ActionDescription } from '@ztr/sdk';

interface Io {
  out(s: string): void;
  err(s: string): void;
}

/** The slice of `@ztr/client` the generic commands need. */
export interface ActionClient {
  actions(): Promise<ActionDescription[]>;
  runDynamic(id: string, input: unknown, o?: { idempotencyKey?: string }): Promise<unknown>;
}

function fail(err: unknown, io: Io): number {
  if (err instanceof ZtrError) {
    io.err(`${JSON.stringify(err.toBody())}\n`);
  } else {
    io.err(`${err instanceof Error ? err.message : 'unexpected error'}\n`);
  }
  return 1;
}

/** `ztr actions`: the actions the caller may run (`GET /api/v1/actions`). */
export async function actionsCommand(client: ActionClient, io: Io): Promise<number> {
  try {
    io.out(`${JSON.stringify(await client.actions(), null, 2)}\n`);
    return 0;
  } catch (err) {
    return fail(err, io);
  }
}

/** `ztr action <id>`: exit 0 on success, 2 on `approval_required` (prints the ticket), 1 otherwise. */
export async function actionCommand(
  client: ActionClient,
  id: string | undefined,
  json: string | undefined,
  idempotencyKey: string | undefined,
  io: Io,
): Promise<number> {
  if (!id) {
    io.err('usage: ztr action <id> [--json <input>] [--idempotency-key <key>]\n');
    return 1;
  }
  let input: unknown = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json) as unknown;
    } catch {
      io.err('--json must be valid JSON\n');
      return 1;
    }
  }
  try {
    const output = await client.runDynamic(id, input, idempotencyKey !== undefined ? { idempotencyKey } : {});
    io.out(`${JSON.stringify(output, null, 2)}\n`);
    return 0;
  } catch (err) {
    if (err instanceof ZtrError && err.code === 'approval_required') {
      io.out(`${JSON.stringify(err.details ?? {}, null, 2)}\n`);
      io.err('approval required: ask a human to approve the ticket above\n');
      return 2;
    }
    return fail(err, io);
  }
}
