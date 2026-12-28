// Gate reason codes. Every reason carries a precise message, a specific `unblock`
// sentence telling a human what would make the send possible, and `plain`: one short sentence for a
// person who has never sent a campaign, saying what to do instead.

export type GateReason =
  | 'suppressed'
  | 'invalid_address'
  | 'no_permission'
  | 'quiet_hours'
  | 'frequency_cap'
  | 'account_cap'
  | 'account_unhealthy'
  | 'dns_failed'
  | 'budget_exhausted'
  | 'erased'
  | 'window_closed'
  | 'not_initiated'
  | 'transport_required';

export interface GateReasonEntry {
  code: GateReason;
  message: string;
  unblock: string;
  plain: string;
}

export const GATE_REASONS: Record<GateReason, { message: string; unblock: string; plain: string }> = {
  suppressed: {
    message: 'The address is on the suppression list (unsubscribe, complaint, bounce or manual).',
    unblock:
      'Only an admin can remove the suppression, and only when the person has asked to hear from you again; otherwise do not contact this address.',
    plain: 'This address is on your do-not-contact list, so leave this person out and write to someone else.',
  },
  invalid_address: {
    message: 'The email address failed verification and is marked invalid.',
    unblock: 'Add a different, valid email address for this person or re-verify the address if it has been fixed.',
    plain: 'There is no working email address for this person, so add one that works before you write.',
  },
  no_permission: {
    message: 'There is no live permission for this purpose, and the person is not marked as a business contact.',
    unblock:
      'Record a permission grant for this person and purpose, or set the person\'s relationship to "business_contact" (people.update) if they are one and you want to email them.',
    plain:
      'This person has not agreed to get these messages, so write to them yourself, by hand, or mark them as a business contact if they are one and you want to email them.',
  },
  quiet_hours: {
    message: "The tool that sends may not write at this hour in the recipient's local time; the send is deferred, not dropped.",
    unblock: "No action needed: the send goes out automatically when the tool's sending hours begin (see deferUntil).",
    plain: 'It is too early or too late where this person lives, so the message waits and goes out by itself later.',
  },
  frequency_cap: {
    message: 'This person already got as many messages from the tool that sends as its rule allows.',
    unblock: 'Wait until the older messages no longer count, or have an admin raise the messages per person in the rule of this tool.',
    plain: 'This person already got enough messages from you lately, so wait a few days before you write again.',
  },
  account_cap: {
    message: "The sending mailbox has reached today's daily cap (sent plus reserved).",
    unblock: "Wait until tomorrow, send from another mailbox, or have an admin raise this mailbox's daily cap.",
    plain: 'This mailbox has sent all it may send today, so wait until tomorrow or send from another mailbox.',
  },
  account_unhealthy: {
    message: 'The sending mailbox is unhealthy (paused, disconnected or failing checks).',
    unblock: 'Reconnect or fix the mailbox (check its credentials and health) and resume it, or choose another mailbox.',
    plain: 'This mailbox cannot send right now, so check its sign-in and turn it back on, or use another mailbox.',
  },
  dns_failed: {
    message: "The sending domain's DNS is missing required records (MX or SPF), so mail would likely be rejected.",
    unblock: "Add the missing MX/SPF (and DMARC) records for the sending domain, then re-run the mailbox check.",
    plain:
      'Your email domain is not fully set up for sending mail, so add the missing settings where you bought the domain and check the mailbox again.',
  },
  budget_exhausted: {
    message: 'The spending budget for this run or period is exhausted.',
    unblock: 'Wait for the budget period to reset, or have an admin raise the workspace budget.',
    plain: 'The spending limit is used up, so wait until it starts again or raise it in the web app.',
  },
  erased: {
    message: "The person's data has been erased; they can never be contacted again from this record.",
    unblock: 'Nothing can unblock this: an erased person cannot be contacted.',
    plain: "This person's data was deleted for good, so do not contact them and write to someone else.",
  },
  window_closed: {
    message:
      "The channel's messaging window with this person is closed (WhatsApp: more than 24 hours since their last message).",
    unblock:
      'Wait for the person to message you again, or send an approved message template, which the 24-hour window does not limit.',
    plain:
      'It has been too long since this person last wrote to you here, so wait for their next message or send a message template that WhatsApp has approved.',
  },
  not_initiated: {
    message: 'This person has never messaged the bot first, so the channel does not allow the bot to start the conversation.',
    unblock: 'Ask the person to open the bot and send it a message (for example /start); after that the bot can reply.',
    plain: 'This person has not written to your bot yet, so ask them to open it and send it a first message.',
  },
  transport_required: {
    message:
      'A message on a channel other than email must name the transport (tool) it is sent through, and that transport must be for the same channel.',
    unblock:
      'Send it through the core dispatcher for that channel (it binds the tool transport), or fix the caller so the transport and the channel match.',
    plain: 'This message has no tool that can send it, so connect the tool for this channel and try again.',
  },
};

export function reason(code: GateReason, message?: string): GateReasonEntry {
  const r = GATE_REASONS[code];
  return { code, message: message ?? r.message, unblock: r.unblock, plain: r.plain };
}
