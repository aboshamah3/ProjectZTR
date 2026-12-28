# CRM (built in)

What you work with every day (results, contacts, replies and deals), over the people, companies, conversations and deals
that the core already stores. There is nothing to install, pause or remove: the core always provides it.

Tool id `crm`, kind `embedded`, version `1.0.0`, risk `low`, one provider `builtin`. It has no package, no
panels of its own in the tool list and no actions of its own: the web app and the core actions below do the work.

## What it does

- **Dashboard**: your results (`dashboard.get`) and what needs your decision (`dashboard.decisions`).
- **Contacts**: people and companies with their contact points, history and permission state
  (`people.create`, `people.get`, `people.list`, `people.update`, `people.contact_points.add`,
  `organizations.get`, `organizations.list`). Duplicates are found and merged, and a merge can be undone
  (`people.duplicates.list`, `people.merge`, `people.merge.undo`).
- **Replies**: conversations and their messages. The web app lists replies that wait for you on the Dashboard; an
  assistant reads and answers all of them with `inbox` (`inbox.conversations.list`, `.get`, `.close`,
  `inbox.reply.draft`, `inbox.conversations.resolve_review`). A reply is a draft until it passes the policy gate.
- **Deals**: one pipeline whose default stages are New, Contacted, Replied, Meeting booked, Won and Lost,
  created on first use (`pipeline.get`, `pipeline.stages.update`, `deals.create`, `.update`, `.move`, `.list`).

Everything the web app does here is also an action reachable over REST, the `ztr` CLI and MCP.

## Recommended option and why

Recommended: **Built into the core** (`builtin`). It is the only option: the records live in your own database,
so there is no account, no key and no outside service.

## How to get the key

None. The tool needs no key and is never `needs_key`.

## Limits

- `pipeline.get` returns a single pipeline with its ordered stages; there is no multi-pipeline action.
- It does not sync to another CRM by itself: use the CRM sync tool for HubSpot, Attio, Pipedrive or Twenty.
- Sending always goes through the policy gate; this tool cannot bypass it.

## Risks

- It holds personal data about the people you add. Export and erase requests are handled by the core's privacy
  actions, not by this tool.
- Merging people changes the records of both; use `people.merge.undo` if a merge was wrong.
