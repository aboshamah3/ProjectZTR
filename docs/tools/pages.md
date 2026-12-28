# Personalized pages

## What it does

Makes a private web page for each person from your templates: their name, their company, your offer, a button to
book a call, and optionally a personal video. You send the link in your message; the tool shows you when the
person opens it.

- **Templates** (the web app has no page for them; an assistant writes them): a template is a list of blocks (Heading,
  Text, Button, Image, Video, Divider, Spacer) stored as Puck-compatible JSON data (`{ root: { props: { title, accent }
  }, content: [{ type, props }] }`). Save one with `pages.templates.save`, read one with `pages.templates.get`, list
  them with `pages.templates.list`. Text, links and image addresses can use `{{person.firstName}}`, `{{person.name}}`,
  `{{company.name}}`, `{{company.domain}}` and `{{vars.<key>}}`, each with an optional fallback, for example
  `{{person.firstName|there}}`.
- **Pages**: `pages.create` with `{ personId, templateId, vars? }` makes the person's page for that template (or
  returns the live one that exists) and gives back its path, `/p/pages.<workspace>.<key>`, to put after your
  ProjectZTR address. `vars` holds extra values for the template, such as `videoUrl`. `pages.list` lists pages with
  their view counts; `pages.archive` turns a page off.
- **Views**: each time the page is opened in a new browser session the tool records one view and emits the event
  `page.viewed` (`{ pageId, personId, templateId }`), once per session. Opening it again in the same browser does not
  count again. `pages.views.list` with a `personId` lists one person's views.

Templates, pages and views are kept per workspace in the tool's own tables (`tool_pages.template`,
`tool_pages.page`, `tool_pages.page_view`), with row-level security.

## Recommended option and why

Recommended: **Built-in** (`builtin`). Free and private: pages are rendered here from your templates, with no key and no outside service.

**Built-in** is recommended: it is free, needs no account or key, and the page is rendered on your own server
from the template, so no outside service sees your prospects. There is no drag-and-drop editor in this version:
templates are JSON data (the same shape the Puck editor saves), written through the actions or an agent.

**Tavus** (`tavus`, alternative, not recommended) makes personal AI videos. The tool includes a Tavus client
(start a video, read its status and hosted link, health check), but in this version no action calls it: core has
no way yet for an action to reach a tool's own provider when the tool provides no capability. Today you make
the video in Tavus and pass its hosted link to `pages.create` as a var (for example `vars.videoUrl`) used by a Video
block. If you choose Tavus without a key the tool is `needs_key` with the sign-up link; nothing falls back to a
paid option on its own.

## How to get a key

None for the built-in option. For Tavus, create an account at <https://maker.tavus.io/>, create an API key in
the developer settings, then enter it through the secure link ProjectZTR gives you (never paste a key into a
chat). The Tavus endpoints the tool uses (`tavusapi.com/v2`) are from the vendor's documentation (read
2026-12-25).

## Limits

- Up to 100 blocks per template; a text block up to 5,000 characters; up to 20 vars per page, 2,000 characters each.
- One live page per person and template; archive it to make a new one with a new link.
- Videos and images are shown as links and pictures from https addresses only; there are no embedded players,
  frames or scripts on the page.
- Views count browser sessions (a cookie core sets on `/p/`), not people: the same person on two devices counts
  twice, and mail scanners that open links can count as a view.
- A page has no form of its own. Put the address that `forms.create` gives you into a Button block.
- Prices: the built-in option is free. Tavus (read 2026-12-25) charges a finished video by the minute, at least 30
  seconds: up to $1 for a minute beyond your plan. The free plan has an API; paid plans start at $22 a month. A script has at
  most 1,400 characters (about 2 minutes), so one video costs at most about $2. Today no action starts a video, so
  ProjectZTR spends nothing at Tavus.

## Risks

- **Anyone with the link can open the page.** The link holds 128 random bits, so it cannot be guessed, but it can be
  forwarded. Put only what the person may see on it. Pages are marked `noindex` and send no referrer.
- **Hostile text.** Every value on the page (template text, the person's and company's names, vars) is HTML-escaped;
  link targets must be `https:`, `http:` or `mailto:` and image and video addresses `https:`, otherwise the block is
  left out. Core serves the page with a content security policy that blocks every script, frame and form target
  elsewhere.
- **Deleted people.** When a person is deleted their page answers 410 (gone) and records no views. Erasing a person
  (privacy request) deletes their views, unlinks their pages and clears the page vars; those links then answer 410
  as well. An archived page also answers 410.
- **Merges.** Merging two people keeps the merged-away person's record as a redirect, so their page keeps working,
  but its company moves to the kept person, so `{{company.*}}` falls back on that page. Make a new page for the
  kept person if needed.
