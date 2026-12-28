# CSV and manual import (built in)

Brings people in from a CSV file or by hand, and records why you may contact them. There is nothing to install,
pause or remove: the core always provides it.

Tool id `csv-import`, kind `embedded`, version `1.0.0`, risk `low`, one provider `builtin`. The work is done
by the core actions `import.csv.preview`, `import.csv.start` and `import.get`, plus `people.create` for one person
at a time.

## What it does

1. **Preview.** `import.csv.preview` takes the file (base64), detects the delimiter (comma, semicolon or tab) and
   whether there is a header row, and suggests a mapping from columns to person fields.
2. **Start.** `import.csv.start` takes the file, your mapping, a **source-rights attestation** and the motion
   (`b2b_prospecting` or `opt_in`). The attestation is `rights: user_attested`, a statement and a lawful basis
   (`consent` or `legitimate_interest`). The import runs as a background job. With `consent`, an
   import that an assistant or a key starts first waits for a person to approve it, in every approval mode.
3. **Progress.** `import.get` shows status, totals (created, updated, skipped), row errors and the rows whose email
   is on the suppression list. Those rows are imported but never granted permission to be contacted.

Row errors and suppressed rows are listed up to 100 each; the counts are always complete.

## Recommended option and why

Recommended: **Built into the core** (`builtin`). It is the only option: the file is read on your server and
nothing is sent to an outside service.

## How to get the key

None. The tool needs no key and is never `needs_key`.

## Limits

- A file is at most 20 MiB.
- Mapping targets are the person fields the importer knows; a column mapped to nothing is ignored.
- The attestation is required: an import without it does not start.

## Risks

- **Personal data and consent.** The attestation is your statement, stored as the source of each person. ProjectZTR
  does not check it. Import only people you may lawfully contact for the motion you chose.
- **Duplicates.** Rows that match an existing person update it rather than create a new one; review the
  created and updated counts after a run.
