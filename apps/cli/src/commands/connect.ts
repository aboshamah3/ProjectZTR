import { CONNECT_TEXT, addressReach, connectGuides, type ConnectGuide } from '@ztr/sdk/connect';
import { wrap } from '../screen.js';

interface Io {
  out(s: string): void;
  err(s: string): void;
}

const FIRST_REQUEST = '"Connect to my ZTR and help me get my first customers. I have never done sales."';

const mcpOf = (publicUrl: string): string => `${publicUrl.replace(/\/+$/, '')}/mcp`;

/** The last screen of the setup: the address, where the steps are, and what to say first. */
export function connectScreen(publicUrl: string): string {
  const mcp = mcpOf(publicUrl);
  return [
    'ZTR is ready.',
    '',
    '1. Give your AI assistant this address:',
    `   ${mcp}`,
    ...(addressReach(mcp) === 'this_computer' ? [wrap(CONNECT_TEXT.onlyThisComputer, '   ')] : []),
    `   Steps for each assistant: ${mcp.replace(/\/mcp$/, '/connect')}`,
    '   or, in this terminal: ./ztr connect',
    '2. Then say:',
    wrap(FIRST_REQUEST, '   '),
  ].join('\n');
}

/** `claude-code`, `Claude Code` or a word of the name, such as `cursor`. */
function find(guides: ConnectGuide[], typed: string): ConnectGuide | undefined {
  const name = typed.trim().toLowerCase();
  return guides.find((g) => g.id === name.replace(/\s+/g, '-')) ?? guides.find((g) => name !== '' && g.name.toLowerCase().includes(name));
}

/** `ztr connect [assistant]`: how to connect an assistant to this instance. It prints and changes nothing. */
export function connectCommand(publicUrl: string, assistant: string | undefined, io: Io): number {
  const mcp = mcpOf(publicUrl);
  const guides = connectGuides(mcp);
  const guide = assistant === undefined ? undefined : find(guides, assistant);
  if (!guide) {
    if (assistant !== undefined) io.err('There are no steps for an assistant with that name. These are known:\n');
    const width = Math.max(...guides.map((g) => g.id.length));
    const list = guides.map((g) => `  ./ztr connect ${g.id.padEnd(width)}  ${g.name}${g.usable ? '' : ' (not with this address)'}`);
    const print = assistant === undefined ? io.out : io.err;
    print(`The address for your assistant: ${mcp}\n`);
    if (addressReach(mcp) === 'this_computer') print(`${wrap(CONNECT_TEXT.onlyThisComputer)}\n`);
    print(`\nThe steps for each assistant:\n${list.join('\n')}\n`);
    return assistant === undefined ? 0 : 1;
  }
  io.out(`${guide.name}\nYour address: ${mcp}\n\n`);
  if (!guide.usable) {
    io.out(`${wrap(CONNECT_TEXT.needsPublicHttps)}\n`);
    return 0;
  }
  guide.steps.forEach((s, i) => {
    io.out(`${wrap(`${i + 1}. ${s.text}`)}\n`);
    // On a line of its own, whatever its length: it is there to be copied.
    if (s.command) io.out(`\n${s.command}\n\n`);
  });
  io.out(`${wrap(`${guide.steps.length + 1}. Then say: "${CONNECT_TEXT.firstWords}"`)}\n`);
  if (guide.notes.length > 0) io.out(`\n${guide.notes.map((n) => wrap(n)).join('\n')}\n`);
  return 0;
}
