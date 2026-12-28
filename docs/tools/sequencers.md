# Cold Email

Sends your reviewed email sequences through VoyCiv, Instantly, Smartlead or lemlist, and brings every send,
reply, bounce and unsubscribe back into ProjectZTR.

**VoyCiv comes with this module.** It is our pick and the suggested sender, and has a page of its own:
[voyciv.md](voyciv.md). This page is about the other three, for a team that already sends from one of them. You need
only one of the four; ZTR does not ask for the key of one you do not use.

- Installing Cold Email installs VoyCiv too, whichever of the ids `sequencers` and `voyciv` you name.
- Settings, Workspace shows one card for both, and an update there covers both. An installation that has only one of
  the two gets the other with its next update. Its connection and key stay.
- Removing Cold Email removes VoyCiv too; if you choose to delete the data, that of both goes. A key saved for
  a service stays until you delete it. To stop using only one service, disconnect it.

Tool id `sequencers`, kind `connector`, provides `sequence.run@1`, risk `medium`. Start with one small launch.

## What it does

1. **Connect one or more.** Each of the three is its own connection with its own key (`tools_connect` with
   `providerId`; use it, not `tools_configure`, for a second or third one, since `tools_configure` replaces the
   default). `sequencers.status` lists which are connected.
2. **Pick it as the sender.** `campaigns.senders` lists every connected one for email, VoyCiv too, next to your
   mailboxes, with `supports` and `why` (they run email and wait steps only; a campaign with a WhatsApp step gets
   `supports: false`). Name it in the launch: `{ channel: "email", via: "tool", toolId: "sequencers",
   providerId: "instantly" | "smartlead" | "lemlist", accountIds }` (account ids are that vendor's mailboxes).
   Without `providerId` the launch is pinned to the tool's default connection when it is created, so changing the
   default later does not move it to another vendor.
3. **Nothing is sent before the approval.** Create, review and submit the launch as usual ([Launching a
   campaign](../assistant-guide.md#launching-a-campaign)). Submit returns `approval_required`, and no vendor call
   happens until a person says yes. Only in the mode "Run within my limits", which a person chooses, does a launch that
   fits the limits start without asking. The start uses exactly the provider named in the launch: one campaign is
   created there, each recipient is added once with the copy that was reviewed (as custom fields; the vendor's steps
   only reference them), and then the campaign is started. A retry never makes a second campaign or adds a person twice.
4. **What comes back.** A sync job runs every 2 minutes and reads each connected vendor's sends, replies,
   bounces, unsubscribes and stops. They go through the same core paths as VoyCiv: a reply lands on its conversation and
   stops the person's outreach; an unsubscribe records the withdrawal and puts the address on the suppression list;
   a bounce or a vendor stop ends the remaining steps. A reply, a bounce or an unsubscribe still arrives after the last
   email of a sequence. Smartlead can also send a signed webhook that only makes the
   sync run sooner (see "How to get the key").
5. **What goes out to the vendor.** A suppression, a withdrawn permission, a won deal, a merge or an ended
   enrolment stops the emails to that person at the vendor (job `sequencers.stop`): Instantly deletes the lead,
   Smartlead pauses it, lemlist ends it, and what the person writes later still comes back here. Pausing, resuming or
   cancelling the launch pauses or restarts the vendor campaign, and so does pausing or resuming the whole campaign.
   Erasing a person deletes them at the vendor and deletes everything this tool kept about them.

## The recommended option and why

Our pick for Cold Email is VoyCiv ([voyciv.md](voyciv.md)). Among the other three there is no pick.
**Instantly** (`instantly`) is the default: it is set up first. For sending, core suggests
VoyCiv whenever it is active and can run the campaign. Pick the one your team already pays for.

| Provider | Best for | Price |
| --- | --- | --- |
| Instantly (`instantly`) | Sending sequences from many mailboxes with built-in warm-up | A paid plan, Growth or above (about $47 a month). Instantly sets the price. |
| Smartlead (`smartlead`) | Sending sequences from many mailboxes, with signed webhooks | Pro or above (about $94 a month; Base has no API). Smartlead sets the price. |
| lemlist (`lemlist`) | Sending personal email sequences from your own mailbox | A paid plan with API access (from about $69 a month). lemlist sets the price. |

No call this tool makes costs anything per call or per email beyond the vendor's subscription.

## How to get the key

- **Instantly**: sign up at https://instantly.ai, then Settings, Integrations, API Keys
  (https://app.instantly.ai/app/settings/integrations). Create an API v2 key with access to accounts, campaigns,
  leads and emails (or all scopes).
- **Smartlead**: sign up at https://www.smartlead.ai, then app.smartlead.ai, your profile icon, Settings, API Keys,
  "Generate New API Key" (shown once).
- **lemlist**: sign up at https://www.lemlist.com, then app.lemlist.com, your profile picture, Settings,
  Integrations, "Generate a new API key".

Give the key to `tools_connect` (`{ "id": "sequencers", "providerId": "<provider>", "apiKey": "<key>" }`; it is
saved as the vendor key `vendor.<provider>`), or enter it through the secure link (`secrets_request_link` with
the credential name `vendor.<provider>`), or in the tool's key field in Settings; it is never shown again.

What the card says when something is wrong:

- "… did not accept this key": copy the key again, or make a new one at the vendor. Smartlead says the same when the
  plan has ended.
- "This Instantly account has no paid plan …" or "This lemlist plan does not include sending from here …": choose a
  plan there that has the API.
- "… is busy" or "… does not answer right now": your key may be fine. Try again in a few minutes.
- "… answered, but no sending mailbox is connected there yet": the key works. Connect a mailbox at the vendor, then a
  campaign can use it.

Optional, Smartlead only (an owner step): in Smartlead add a webhook to the tool's webhook URL
(`<ZTR_BASE_URL>/in/<workspace id>/sequencers.smartlead`) for EMAIL_SENT, EMAIL_REPLY, EMAIL_BOUNCE and
LEAD_UNSUBSCRIBED, turn on its signing secret and store that secret as the webhook secret. Without it, the
2-minute polling still brings every event back.

## Limits

- Email and wait steps only. Smartlead runs at most 20 email steps in one campaign.
- Daily cap: Instantly takes the approved cap directly (`daily_limit`). Smartlead and lemlist have no such field for all
  emails of a campaign, so they get it as a minimum gap between sends inside the send window (Smartlead
  `min_time_btw_emails`, 3 minutes at least, with `max_new_leads_per_day`; lemlist `secondsToWait`): a day never sends
  more than the cap but may send fewer.
- Unsubscribe: every email carries the vendor's unsubscribe option (Instantly's unsubscribe header, Smartlead's
  unsubscribe tag, lemlist's unsubscribe link). Smartlead and lemlist may add a short unsubscribe line to the
  reviewed copy.
- **Two cases in which an unsubscribe does not reach ZTR.** Tell your assistant who it was, so that nobody writes to this
  person again:
  - Somebody answers an email that VoyCiv sent and uses the unsubscribe link later. Only VoyCiv sees that.
  - The connection breaks while people are handed over to Instantly, Smartlead or lemlist, and ZTR says that the service
    may have them already. Until the hand-over is finished, an unsubscribe or a dead address there is not recorded here.
    Approve the launch again without changing it, or look into the service.
- Open and click tracking are off; a reply stops the sequence at the vendor too.
- Events are polled: a reply can take up to about 2 minutes to arrive here (Smartlead's reply sweep runs at
  most once a minute). Each provider watches its newest 200 campaigns made by this tool. With more than 20 of them,
  Smartlead is read in turns of 20, so a reply there can take up to about 20 minutes.
- lemlist: when somebody answers from another address than the one you wrote to, lemlist names no campaign for that
  reply. It stays in lemlist's inbox and does not come back here.
- Vendor rate limits: Instantly 100 requests a second per workspace (its email list 20 a minute); Smartlead 200 a
  minute per account; lemlist 20 per 2 seconds per key (adding 200 people takes about 400 requests).

## Risks

- Outbound: the vendor sends the email, so the launch approval is the only gate. An assistant passes on the
  person's yes and never decides by itself ([what an assistant may never
  do](../assistant-guide.md#what-an-assistant-may-never-do)); in the mode "Run within my limits" a launch that fits the
  limits starts without asking. Pausing or cancelling the launch reaches the vendor through a job; a vendor outage
  delays it.
- The vendor keeps a copy of the recipients and the reviewed copy. An erasure removes the person at the vendor
  (best effort) and deletes this tool's records of them.
- Webhooks from Instantly and lemlist are not used: they carry no signature that core can check.

## Vendor references

The vendors' own pages, read on 2026-12-25.

- Instantly API v2, base `https://api.instantly.ai`, `Authorization: Bearer`: campaigns
  https://developer.instantly.ai/api-reference/campaign/create-campaign, list, activate, pause, analytics; leads
  https://developer.instantly.ai/api-reference/lead/add-leads-in-bulk-to-a-campaign-or-list, list, delete; emails
  https://developer.instantly.ai/api-reference/email/list-email; accounts
  https://developer.instantly.ai/api-reference/account/list-account; rate limits
  https://developer.instantly.ai/getting-started/rate-limit; webhooks (unsigned)
  https://developer.instantly.ai/api-reference/webhook/create-webhook. Smallest real call: `GET /api/v2/accounts?limit=1`, no charge.
- Smartlead API v1, base `https://server.smartlead.ai/api/v1`, `X-API-Key` header: index https://api.smartlead.ai/llms.txt;
  auth https://api.smartlead.ai/authentication; rate limits https://api.smartlead.ai/guides/rate-limits; errors
  https://api.smartlead.ai/guides/error-handling; campaigns create, sequences, schedule, settings
  (https://api.smartlead.ai/api-reference/campaigns/update-settings, `add_unsubscribe_tag`), email accounts,
  status, leads, statistics, message history, analytics; webhooks and signing secret
  https://api.smartlead.ai/api-reference/webhooks/signing-secret and
  https://helpcenter.smartlead.ai/en/articles/470-secure-your-smartlead-webhooks-with-signing-hmac. Smallest real call:
  `GET /email-accounts/?offset=0&limit=1`, no charge.
- lemlist API, base `https://api.lemlist.com/api`, Basic auth with an empty user and the key as password: index
  https://developer.lemlist.com/llms.txt; auth
  https://developer.lemlist.com/api-reference/getting-started/authentication.md; rate limits
  https://developer.lemlist.com/api-reference/getting-started/rate-limits.md; campaigns, campaign settings
  (`general.addUnsubscribeLink`), sequences, senders, schedules, leads (create, launch, end, delete), activities, the
  inbox of a contact, contacts, stats under
  https://developer.lemlist.com/api-reference/endpoints/; webhooks (no signature)
  https://developer.lemlist.com/api-reference/endpoints/webhooks/add-webhook. Smallest real call: `GET /senders`, no charge.
