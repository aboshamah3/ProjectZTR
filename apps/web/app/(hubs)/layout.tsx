import { HubsLayoutClient } from './hubs-layout-client';

export default function HubsLayout({ children }: { children: React.ReactNode }) {
  return <HubsLayoutClient>{children}</HubsLayoutClient>;
}
