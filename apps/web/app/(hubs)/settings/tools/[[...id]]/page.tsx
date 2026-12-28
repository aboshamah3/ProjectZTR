'use client';

import { ToolsDirectory } from '../components/directory';

/** Settings → Tools & integrations; `/settings/tools/<id>` (a tool, `mailboxes`, `key-<vendor>` or a provider card) selects its group and opens its card. */
export default function ToolsPage() {
  return <ToolsDirectory />;
}
