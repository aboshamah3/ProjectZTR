# VoyCiv

Runs your email sequences from warmed-up sending accounts and reports every send, reply and
bounce back here.

VoyCiv is a separate service with its own account and price. You sign up at <https://voyciv.com>, sign in at
<https://app.voyciv.com>, and connect it with an API key. You can use ZTR without it.

VoyCiv is part of the module [Cold Email](sequencers.md) and comes with it: they are installed, updated and removed
together. Removing VoyCiv alone is refused; to stop using it, disconnect it. If you send through another service of
Cold Email, you do not need a VoyCiv account, and ZTR does not ask for its key.

Tool id `voyciv`, kind `connector`, provides `sequence.run@1`, risk `medium`. Recommended in
the setup wizard for every business profile.

## What it does

- You build a campaign in ProjectZTR as usual and choose VoyCiv as the sender of its email. The approval of
  the launch hands the people who pass the gate to VoyCiv, which sends the steps from your VoyCiv sending
  accounts on your schedule and daily cap.
- VoyCiv sends from Monday to Friday, from 08:00 to 20:00 in your workspace's time zone, until you choose other hours.
  Ask your assistant to change them, or see Settings, Sending & approvals. A campaign that VoyCiv already has keeps its hours.
- Every step is written and rendered here, per person, before hand-off. VoyCiv only sends it.
- Sends, replies, bounces and unsubscribes come back every two minutes. Replies land in the inbox
  on the right conversation. Bounces and unsubscribes suppress the address and end the campaign.
- When someone withdraws permission, replies, is suppressed, wins as a deal, is merged or
  deleted, or the campaign is paused, the person is removed from the VoyCiv sequence. A removal
  that keeps failing is shown on the Dashboard, and the sequence is paused until it succeeds.
- Somebody who got every email stays in the finished sequence, so a late reply, bounce or unsubscribe still comes back.

### When VoyCiv's answer is lost

If the connection breaks while people are handed over, nobody can tell whether VoyCiv has them. The approval then
fails and says: "VoyCiv may already have these people and may be writing to them. Approve this launch again
without changing it, or cancel it."

- **Approve the same launch again, unchanged.** VoyCiv first takes out whoever left the launch meanwhile, then
  goes on. Nobody is added twice, and the text stays the one you approved.
- **Or cancel it.** ZTR tells VoyCiv to stop.

Do not make a new launch instead: **until VoyCiv confirms the stop, a new launch leaves these people out.**
Taking somebody out, an opt-out, an erasure or a cancel reaches VoyCiv without another yes, and is tried again for
24 hours when VoyCiv does not answer. While VoyCiv cannot be reached, its key is wrong or the tool is paused, the stop
cannot be confirmed. Reconnect it and wait a few minutes.

If the stop is never confirmed, for example because the campaign had not started in VoyCiv or was deleted there, look
in VoyCiv that nothing is sent. Then let your assistant run `voyciv.prospects.stop` for each person: it takes the
person out of VoyCiv, and new launches can include them again.

One gap: when somebody unsubscribes at VoyCiv between the lost answer and your second yes, VoyCiv stops writing to
them, but ZTR does not record it. Check the unsubscribes in VoyCiv after such a break.

Another gap: when somebody answers an email and uses the unsubscribe link later, only VoyCiv sees it. Tell your assistant,
so that nobody writes to this person again.

## Recommended option and why

For Cold Email, setup suggests **VoyCiv** (`voyciv`) first. Unlimited mailboxes, pay per email sent, and every reply comes back here.

Use it when you want sending spread over warmed-up mailboxes that VoyCiv
manages, instead of sending from your own connected mailbox through the built-in campaigns.

Price: from $9. One credit is one email sent; opens, clicks and replies cost nothing. Billing is at VoyCiv, and
<https://voyciv.com> shows the plans and prices of today.

## How to get the key

1. No VoyCiv account yet? Sign up at <https://voyciv.com>. Billing for VoyCiv happens there, not here.
2. Sign in at <https://app.voyciv.com> and create an API key in the API settings.
3. In ProjectZTR, open Settings, Tools & integrations, choose VoyCiv and enter the key. If an assistant sets this up
   for you, it can give you a one-time secure link to enter the key instead.
4. The tool checks the key by reading your sending accounts:
   - "VoyCiv did not accept this key": the key is wrong or expired. Create a new one at
     <https://app.voyciv.com> and enter that.
   - "VoyCiv does not answer right now": your key may be fine. Try again in a few minutes.

## Limits

- At most 10 email steps per sequence. Waits are whole days.
- Each step's subject and body travel as per-person fields of at most 2,000 characters. A person
  whose rendered step is longer is not handed off (reason `content_too_long`); nothing is cut.
- Follow-up steps are sent in the same thread, under the first step's subject.
- People are handed off in batches of 100. VoyCiv allows about 60 requests per minute per
  account; the tool waits when VoyCiv asks it to (up to 60 seconds) and then retries.
- Opens and clicks are shown as totals only, not per person.
- Results arrive by polling every two minutes; VoyCiv offers no signed push notifications.

## Risks

- **Outbound email.** Launching a sequence sends email to real people. You approve each
  launch once (who, how many, how fast, which text). An assistant can pass on your yes, never decide by itself. Only if
  you choose "Run within my limits" does a launch inside your limits start without asking.
- **Stops depend on VoyCiv.** A person is removed from VoyCiv when outreach must stop. If VoyCiv
  is unreachable, the removal is retried and the sequence is paused; a send that VoyCiv reports
  after a stop is flagged on the Dashboard and pauses the sequence.
- **Deliverability.** Sending accounts with failing SPF or DMARC, or disconnected accounts, block
  a launch until they are fixed.
- **Your data at VoyCiv.** Each person's email address, name, company and rendered steps are
  stored in your VoyCiv account. Deleting a person here removes them from running sequences; data
  already in your VoyCiv account is governed by your agreement with VoyCiv.
