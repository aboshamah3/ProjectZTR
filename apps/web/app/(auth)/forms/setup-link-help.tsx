import { BRAND } from '@ztr/sdk';

/** The host script at the top of the folder; it finds the container and its settings by itself. */
const SETUP_LINK_COMMAND = './ztr setup-link';

/** How to get a setup link, for the pages a person can reach without one. */
export function SetupLinkHelp() {
  return (
    <div className="space-y-3 text-sm text-secondary-foreground">
      <p>
        On the computer or server where {BRAND.name} runs, open a terminal in the {BRAND.name} folder and run:
      </p>
      <code className="block break-words rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground">
        {SETUP_LINK_COMMAND}
      </code>
      <p>
        It prints a link. Open it in this browser. The link works once, for 24 hours, and replaces any earlier one.
        Whoever uses it first becomes the owner, so do not share it.
      </p>
      <p>Did somebody else install {BRAND.name} for you? Ask them for the link.</p>
    </div>
  );
}
