# Analytics and attribution

## What it does

Counts what your outreach led to. It has no page in the web app (the Dashboard has its own results); an assistant reads
these numbers with `report` (`summary`, `funnel`, `breakdown`). It answers one question: of the people you sourced, how
many did you contact, how many replied, how many booked a meeting and how many did you win.

- **Stats**: the five counts for the last 30 days, plus the reply rate (replied of contacted), booking rate (booked of
  replied) and win rate (won of booked).
- **Funnel**: the same five steps (sourced, contacted, replied, booked, won), for everything or for one campaign.
- **By campaign**: one row per campaign, counting the people enrolled in it in the window.
- **By source**: one row per source (the tool that sourced the person, or `csv`, `form`, `manual`; `unknown` when
  nothing is on file), using the earliest source record of each person.

Everything is read from your own activity (event) log with plain read-only queries. Nothing is stored by the tool
and nothing leaves your server. People are counted once however many messages they got. The funnel follows a cohort:
the people sourced (or enrolled) in the window, and which of them reached each later step since. Sourced is everyone
added in the window, also by CSV import or a form. A merged person counts once. A form enquiry is not counted as a
reply (as on the Dashboard). Steps are read from
the events `person.created`, `enrollment.created`, `dispatch.accepted` (contacted), `reply.received`,
`booking.booked` (booked, from the booking tool) and `deal.won`. Actions: `analytics.stats`, `analytics.funnel`,
`analytics.breakdown` (all read-only; they take `days` from 1 to 366, default 30).

## Recommended option and why

Recommended: **Built-in** (`builtin`). Reads your own activity log on your server; no key and nothing leaves it.

**Built-in**: no account, no key, no cost, and the numbers come from the same log the rest of ProjectZTR writes, so
they always agree with what happened. The tool never switches to another option on its own.

The alternative **Umami (your own instance)** is built but not recommended. Today it only connects to your Umami
and checks the key; page analytics stay in Umami's own dashboard, because the platform has no page-analytics
capability a tool action can call yet. Pick it only if you already run Umami and want the connection checked.

## How to get a key

None for the built-in option. For Umami: run Umami 3.4 or newer yourself, or use Umami Cloud (https://umami.is/; the
API needs the Pro plan, $20 a month, read 2026-12-25; its address is `https://api.umami.is/v1`), create an API key in its
settings, put your Umami address in the tool setting "Umami address" (for example `https://stats.example.com`), then
add the key through a one-time secure link. Without the key the tool reports `needs_key` for Umami and
sends nothing.

## Limits

- Counts are of distinct people, so a person with five emails counts once.
- A person added before the window is not in that window's cohort.
- Booked counts only the `booking.booked` event of the booking tool (Cal.com, Calendly or the built-in option); a booking made outside ProjectZTR is not seen.
- Prices: the built-in option and your own Umami server are free.

## Risks

- A funnel is only as good as the events behind it: a channel that does not record a reply or a booking shows lower
  numbers than reality.
- Umami (if chosen) is reached on the address you give it, from your server, with your key; point it only at an
  instance you trust. Private and loopback addresses are blocked.
