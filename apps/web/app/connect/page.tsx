import type { Metadata } from 'next';
import { ConnectSteps } from './connect-steps';

export const metadata: Metadata = { title: 'Connect your AI assistant' };

/** `/connect`: public, for anybody who has the address. It shows no secret and asks for no sign-in. */
export default function Page() {
  return <ConnectSteps />;
}
