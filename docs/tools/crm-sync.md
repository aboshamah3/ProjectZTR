# CRM sync

Keeps the contacts in ProjectZTR and in your CRM in step, both ways, through a field mapping you control.
It never undoes an unsubscribe and never deletes a person here because the CRM deleted a contact.

Tool id `crm-sync`, kind `connector`, provides `crm.sync@1` (`pull(cursor)`, `push(changes)`), risk `medium`.

## What it does

- **Pull** (`crm_sync.pull`) reads the contacts the CRM changed since the last pull (the sync cursor) and
  applies the mapped fields to people here. A CRM contact is linked to a person by email: an existing person
  with that address is reused, otherwise one is created with only the address. A contact without an email is
  skipped.
- **Push** (`crm_sync.push`) sends the mapped fields of linked people that changed here since both sides last
  agreed. With `personIds` it takes exactly the people you choose, also those the CRM does not know yet: it looks for
  each by their email addresses, links the contact it finds, and adds a new contact when there is none. A person
  without an email address, who asked for no more messages, or whose contact was deleted in the CRM, is refused with
  the reason. Without `personIds`
  it only updates linked people and adds nobody. It never deletes a CRM record. The answer says how many were
  looked at, sent, added and linked, and, when nothing was sent, why.
- **Conflicts resolve by field assertion time.** For every linked contact and mapped field the tool keeps
  the last value both sides agreed on and when each side last asserted it. When both sides changed a field,
  the later edit wins; a tie keeps the value here. A CRM value older than one already seen is ignored.
- **A suppression here is never overwritten by the CRM.** The `suppressed` field only moves towards
  "opted out": a CRM opt-out adds the address to the suppression list here; a CRM "not opted out" never lifts
  a suppression here (push sends the opt-out back instead), and push never sends "not opted out".
  Suppression is per address: a CRM opt-out suppresses the address the CRM record holds and every email
  address of the linked person here (including one the same pull adds). A person counts as suppressed
  here when any of their addresses is, and an address a pull adds to such a person is suppressed too.
- **A contact deleted in the CRM is not deleted here.** The link is marked as deleted in the CRM, the person
  and their history stay, and push stops sending to that record. The status card counts these.
- In the settings of this tool (Settings, Tools & integrations): a status line with "Pull now" and "Push now", the **CRM
  field mapping** form, and the **CRM sync settings** form (which CRM, the Twenty address, extra HubSpot properties).
- `crm_sync.mappings.list` shows the mapping in use. An empty mapping form restores the CRM's standard mapping;
  the email field must stay mapped because contacts are linked by it.

The name shown in your contact list is made from the CRM's first and last name, unless you gave the person another
name here. A person who only has a full name here is added to the CRM with first and last name.

Local fields a mapping can name: `email`, `firstName`, `lastName`, `title`, `company`, `phone`, `suppressed`.

## The recommended option: HubSpot

Recommended: **HubSpot** (`hubspot`). Free for 2 users and 1,000 contacts, with a service key you make in HubSpot.

HubSpot's free CRM covers up to 2 users and 1,000 contacts. The standard mapping covers email, first and last name,
job title, company, phone and `hs_email_optout`. HubSpot lets nobody write that last one: an opt-out from here is sent
as "unsubscribe from all email" for the contact's address, which needs one more permission (below).

Alternatives (built, never recommended):

- **Attio**: an access token from Workspace settings, Developers (https://app.attio.com/welcome/sign-in), allowed to
  read and write records and to read the object configuration. Attio wants a company email address to sign up. Free
  for up to 3 seats.
- **Pipedrive**: the personal API token from Personal preferences, API (https://www.pipedrive.com/en/register).
  Company (`org_name`) is pull only. Other addresses and numbers a person has in Pipedrive stay when one changes.
- **Twenty** (your own instance; <https://twenty.com/>): an API key from Settings, APIs, plus the instance address in the
  `twentyUrl` setting (for Twenty's own cloud, the address you sign in at). The provider may reach any public host (egress `public:*`), so it can talk to your
  instance; private and loopback addresses stay blocked.

Nothing switches to an alternative on its own: with no key for the chosen CRM the tool is `needs_key`,
and its actions say so, naming the CRM and its signup page.

Prices: see the provider sites. The tool records request counts only (no cost is reported to the budget).

## How to get the key

- HubSpot (recommended): sign up at <https://app.hubspot.com/signup-hubspot/crm>, open Development, Keys, Service
  keys, choose Create service key, allow `crm.objects.contacts.read` and `crm.objects.contacts.write`, and copy the
  key. To send opt-outs as well, also allow writing communication subscription statuses. HubSpot no longer lets you
  make a private app for this; the token of one you already have still works.
- Attio, Pipedrive and Twenty: see the links in the alternatives above.

Enter the key through the one-time secure link you are given; never paste it into chat. Without a key for the
chosen CRM the tool is `needs_key`.

## Limits

- Contacts (people) only in this version: company and deal records are not synced.
- At most 100 contacts per pull page (up to 5 pages per pull) and 100 linked contacts per push.
- Adding contacts happens only for the people you name, at most 100 a call. When the CRM asks to slow down halfway,
  the answer names who is left.
- HubSpot: deleted (archived) contacts are read from the first 10 pages of the archived list (1,000 contacts) on each pull. The tool uses
  HubSpot's version 2026-09 of the contacts address; HubSpot supports each version for a limited time.
- Attio cannot filter by modification time, so pull pages through all people (the cursor is an offset that
  starts over after the last page) and dates a record by the newest value change; Attio does not report
  deleted records, so nothing is marked deleted for Attio.
- Fields written here from the CRM are recorded as human edits by the core `people.update` action (locked
  against imports and enrichment). Phone and email changes from the CRM are added as extra contact points;
  an address another person already owns is left alone.
- The calls of all four CRMs follow the vendors' own documentation, read on 2026-12-25.

## Risks

- Push sends personal data (names, addresses, phone numbers) to the CRM: the action is marked
  `discloses_pii`. Map only the fields you want there.
- A wrong mapping can overwrite good data on either side. Check the mapping and pull once before the first
  push.
- Linking is by email: two CRM contacts with the same address are linked to the same person here.
- Links and sync state of a person are exported and erased with that person.
