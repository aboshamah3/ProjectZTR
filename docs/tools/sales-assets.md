# Sales assets

## What it does

Turns a short brief into a clean PDF you can send yourself: a one-page overview, a case study or a proposal outline.
The web app has no page for it: give your assistant a title and the brief (the facts to use), and it runs
`sales_assets.draft`. `sales_assets.list` shows each asset with its page count, and `sales_assets.download` gets the
file. The markdown can be edited afterwards (`sales_assets.update`), and the PDF is rendered again.

`sales_assets.draft` does three things:

1. Asks your own AI model to write the slides as Marp markdown. The model reads text only: it has no tools, it
   cannot browse or send anything, and your brief is handed over as untrusted data, never as instructions.
2. Cleans what comes back: HTML, images, links, web addresses, front matter and directives are removed, so the
   words stay and nothing remote can be named.
3. Draws the slides into a landscape PDF on this server with pdfkit. There is no headless browser, and nothing is
   fetched while rendering. The PDF contains no link, image or script, so opening it reaches nothing.

An asset can be noted on an email step of a campaign. **The campaign email does not carry the PDF:** download it and
send it yourself. To note it: `sales_assets.attach` with the asset id, the campaign id and
the step number, counted from 1, which `campaigns.steps_for_picker` lists. Attaching the
same asset to the same step twice keeps one attachment.

Other actions: `sales_assets.list`, `sales_assets.get` (brief and markdown), `sales_assets.download` (the PDF as
base64), `sales_assets.detach` and `sales_assets.attachments.list`.

## Recommended option and why

Recommended: **Built-in (AI draft, Marp, PDF)** (`builtin`). Runs inside the tool on your own AI key; no extra account or cost.

**Built-in** (`builtin`) is the only option and is recommended: it runs inside the tool, needs no extra account
and has no running cost beyond the AI model you already use. There is no paid alternative, and the tool never
switches to one.

## How to get a key

The tool needs the workspace AI key (the same one personalization uses). Connect it with `ai.configure`; never
paste a key into a chat. Until it is set the tool is `needs_key`, and its actions answer
`needs_key` naming the `builtin` provider. Rendering and editing an existing asset do not call the model, but
the tool stays inactive until the key exists.

## Limits

- A brief is at most 8,000 characters; the markdown at most 40,000; at most 30 slides are drawn.
- The PDF uses the standard Helvetica font, so characters outside Western European text may not print correctly.
  Images and custom fonts are not supported.
- Attachments are stored by campaign id and step number. Core's campaign view has no step id, so if you reorder the
  steps of a campaign the attachment stays on the same number.
- Prices: the model call is billed by your AI provider, see the provider site. The tool records usage in the
  spend ledger and asks the spend limits before each call.

## Risks

- **Invented facts.** The prompt allows only facts from the brief, but a model can still be wrong. Read every
  asset before it goes to anyone; edit it with `sales_assets.update`.
- **Prompt injection.** A brief pasted from the web may contain instructions. The model has no tools and its
  output is a schema-checked markdown string that is cleaned before use, so the worst outcome is poor text.
- **Sending.** This tool stores which asset belongs to which step. The campaign sender does not add the PDF to the
  email: download it and send it yourself. Outbound messages always pass the policy gate.
- **Size.** Each asset keeps its PDF in the database (tens of KB for a short deck).
