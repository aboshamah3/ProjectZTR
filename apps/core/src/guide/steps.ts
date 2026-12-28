// The words of every step: the one place where `next` (next/candidates.ts, next/email-steps.ts),
// the command line and the /connect page take them from. For somebody who has never sold anything: short
// sentences, everyday words, one question at a time, and only what is true with the default settings (no
// spending limit is on, paid work and single replies can run without asking; every campaign waits for a yes).
// No imports, so anything can load it. `{name}` is a slot that `stepWords` fills.

export interface StepWords {
  /** What the step is, as a short instruction. */
  title: string;
  /** The step explained to the person, in a few sentences. */
  plain: string;
  /** The one question (or request) to put to the person. */
  ask: string;
  /** What still works when the person says no. */
  withoutIt: string;
  /** Said instead when the same step comes for the next person. */
  again?: { plain: string; ask: string };
}

const BY_HAND = 'You can still copy each message and send it yourself from your own email.';
const STAYS = 'Everything stays as it is until this is decided.';

const WORDS = {
  // ---- The way to the first customers ----
  describe_product: {
    title: 'Describe your product',
    plain: 'Tell me in your own words what you made, who it is for and which problem it solves. Every message is written from that. It is free and nothing is sent.',
    ask: 'What did you make, who is it for, and which problem does it solve for them?',
    withoutIt: 'You can still add people, but then I only know what you tell me when we write the message.',
  },
  first_message: {
    title: 'Write a first message',
    plain: 'A good first message is short, is about the other person and asks one easy question. I write it, and you change what you like. It is saved as a draft; nothing is sent.',
    ask: 'Does this message sound like you, or what should I change?',
    withoutIt: 'You can still collect the people you want to write to. The message can come later.',
  },
  add_first_people: {
    title: 'Add five people who may have this problem',
    plain: 'Start with people you can already reach. Five is enough to learn if the problem is real. It is free and nothing is sent yet.',
    ask: 'Who are five people that might have this problem? Name, email and country are enough, and tell me which of them you know.',
    withoutIt: 'You can still improve the message, or connect a tool that finds people for you.',
  },
  people_at_companies: {
    title: 'Name a person at the companies you saved',
    plain: 'The companies are saved, but a message needs a person and an email address. Many websites name the owner or an address for questions. It is free and nothing is sent yet.',
    ask: 'Who should get the message at these companies? A name, an email address and the country for each one are enough.',
    withoutIt: 'You can search again, for people instead of companies, or add people you know.',
  },
  send_by_hand: {
    title: 'Send the first messages yourself',
    plain: 'You can send these from your own email right now. It is free and needs no setup: I give you the text for each person, you copy it and send it, and I remember who you wrote to.',
    ask: 'Do you want to send them yourself, or shall we connect an email account that sends them from here?',
    withoutIt: 'You can connect an email account instead. Then the messages go out from here, after you say yes.',
    again: { plain: 'That one is saved. Here comes the text for the next person.', ask: 'Are you ready for the next one?' },
  },
  write_yourself: {
    title: 'Write to the others yourself',
    plain:
      "Some people cannot get an email to several people from here: you know them yourself, there is no working email address for them, or they are not saved as a business contact and have not said yes to email. You can still write to them yourself. I give you the text for each person, you send it, and I remember who you wrote to.",
    ask: 'Shall I give you the text for the first one?',
    withoutIt: 'Nobody writes to these people. You can come back to them at any time.',
    again: { plain: 'Here comes the text for the next person you write to yourself.', ask: 'Are you ready for the next one?' },
  },
  hand_answer: {
    title: 'Note who answered',
    plain: 'You wrote to {name} a few days ago. Knowing who answered shows whether the message works.',
    ask: 'Did {name} answer?',
    withoutIt: 'I stop asking about answers. You can tell me about one at any time.',
  },
  public_address: {
    title: 'Give this app a web address',
    plain: 'This app has no web address of its own yet, so the unsubscribe link in your emails would not work or would look suspicious. It needs a domain name before it can send to several people from your mailbox.',
    ask: 'Do you have a domain name that this app can use?',
    withoutIt: 'You can send with VoyCiv, or copy each message and send it yourself.',
  },
  activate_campaign: {
    title: 'Finish your message',
    plain: 'Your message is still a draft. This marks the text as final, so that it can be sent. Nothing is sent yet.',
    ask: 'Is the message final?',
    withoutIt: 'The message stays a draft and you can keep changing it.',
  },
  first_campaign: {
    title: 'Prepare the first messages for {people}',
    plain:
      'A campaign is one message sent to several people, each with their own name in it. The first one is small, so that you can learn from the answers. I prepare it for {people} and check every message. Nothing goes out before you say yes.',
    ask: 'Shall I prepare it for {people}?',
    withoutIt: BY_HAND,
  },
  pick_senders: {
    title: 'Prepare the next messages',
    plain: 'Some people on your list have not heard from you yet. We choose who gets a message next and which address it comes from. Nothing goes out before you say yes.',
    ask: 'Who should get a message next?',
    withoutIt: 'Nothing is sent. You can come back to it at any time.',
  },

  // ---- Finding people with a tool ----
  find_source: {
    title: 'Add a tool that finds people',
    plain: 'This tool searches a large list of people and the companies they work for, by job, country and more. It needs an account with LeadOcean, the service behind it. Adding it here is free; a search costs money.',
    ask: 'Do you want to add a tool that finds people for you?',
    withoutIt: 'You can add people you already know, one by one or from a file.',
  },
  connect_source: {
    title: 'Connect {name}',
    plain: 'A key is a long code from your {name} account that lets this app use it. Enter it on the page behind the link, not in this chat. If you have no account yet, open one first.',
    ask: 'Please open the link, enter the key, and tell me when it is saved.',
    withoutIt: 'You can add people you already know, one by one or from a file.',
  },
  resume_source: {
    title: 'Turn the search for people on again',
    plain: 'The tool that finds people is added, but it is switched off. This switches it on. It costs nothing until you search.',
    ask: 'Shall I switch it on?',
    withoutIt: 'You can add people you already know, one by one or from a file.',
  },
  prospect: {
    title: 'Find people',
    plain: 'Now we look for people who may have this problem. You see what the search may cost at most, and I ask you before it starts.',
    ask: 'Who should I look for: which job, in which country, at what size of company?',
    withoutIt: 'You can add people you already know, one by one or from a file.',
  },
  save_results: {
    title: 'Save the people found',
    plain: 'The search found people who are not in your contacts yet. We go through them, and you say who fits.',
    ask: 'Shall I show you who was found?',
    withoutIt: 'They stay in the search results; nobody is added to your contacts.',
  },
  find_emails: {
    title: 'Look up the email addresses of {people}',
    plain: 'You saved {people} without an email address, so no email can reach them yet. A tool can look the address up.{account} You see the most it can cost before it starts, and it does not find everybody.',
    ask: 'Shall I look up the missing email addresses?',
    withoutIt: 'You can add an address yourself, or reach these people another way.',
  },

  // ---- Sending by email ----
  install_email_sender: {
    title: 'Send with VoyCiv',
    plain: 'VoyCiv is a service that sends your messages from email accounts made for this, so your own address is not used. It comes with the module Cold Email (email to people who do not know you yet). Open an account at https://voyciv.com, or sign in at https://app.voyciv.com if you have one. Adding it here sends nothing.',
    ask: 'Do you want to send with VoyCiv?',
    withoutIt: 'You can connect your own mailbox instead, or copy each message and send it yourself.',
  },
  connect_email_sender: {
    title: 'Connect VoyCiv',
    plain: 'A key is a long code from your VoyCiv account that lets this app send through it. Sign in at https://app.voyciv.com to get it, or open an account at https://voyciv.com first. Enter it on the page behind the link, not in this chat.',
    ask: 'Please open the link, enter the key, and tell me when it is saved.',
    withoutIt: 'You can connect your own mailbox instead, or copy each message and send it yourself.',
  },
  install_email: {
    title: 'Turn on email from your own mailbox',
    plain: 'This turns on sending from an email address you already have. Nothing is sent yet.',
    ask: 'Do you want to send from your own email address?',
    withoutIt: BY_HAND,
  },
  mailbox_password: {
    title: 'Enter the app password of your mailbox',
    plain:
      'An app password is a second password that you make for one app and can delete at any time. For Gmail, make one at {url} (Google asks you to turn on 2-Step Verification first). With another provider, look for "app password" and for the names of its SMTP and IMAP servers in its help pages. Type them on the page behind the link, not in this chat. This does not work with Microsoft 365.',
    ask: 'Please open the link, enter the app password and the two server names, and tell me when you have saved them.',
    withoutIt: BY_HAND,
  },
  mailbox_connect: {
    title: 'Connect your mailbox',
    plain: 'Now we sign in to your mailbox and check that it can send and receive.',
    ask: 'Which email address does this app password belong to?',
    withoutIt: BY_HAND,
  },
  mailbox_signin: {
    title: 'Sign in to your mailbox with {provider}',
    plain: 'You sign in with {provider} in your browser and allow sending and reading mail. No password is typed here.',
    ask: 'Please open the link, sign in to the mailbox you want to send from, and tell me when you are done.',
    withoutIt: BY_HAND,
  },
  mail_records: {
    title: 'Add the missing mail records of {domain}',
    plain:
      "Your mailbox is connected, but it cannot send yet. {problems} You add this where you manage your domain, usually where you bought it. Your email provider's help pages list the exact values to copy.",
    ask: 'Can you add the {records} record for {domain}, or ask the person who looks after your website? Tell me when it is done.',
    withoutIt: BY_HAND,
  },
  mailbox_resume: {
    title: 'Turn your mailbox on',
    plain: 'Your mailbox is ready, but it is switched off. This switches it on. Nothing is sent yet.',
    ask: 'Shall I switch your mailbox on?',
    withoutIt: BY_HAND,
  },
  mailbox_check: {
    title: 'Check your mailbox again',
    plain: 'Your mailbox does not answer at the moment. A new check shows what is wrong; often it needs a new app password or a new sign-in.',
    ask: 'Shall I check your mailbox now?',
    withoutIt: BY_HAND,
  },
  mailbox_test: {
    title: 'Send yourself a test mail',
    plain: 'This sends one short email from your mailbox to the address you sign in with here, so you can see that it arrives. Look in your spam folder too.',
    ask: 'Shall I send you a test email now?',
    withoutIt: 'Your mailbox stays connected; you just have not seen it work yet.',
  },

  // ---- A campaign on its way ----
  review_launch: {
    title: 'Check every message',
    plain: 'Each message is written out with the name of the person who gets it, and checked for gaps. Nothing is sent.',
    ask: 'Shall I check the messages now?',
    withoutIt: 'The messages stay prepared and nothing is sent.',
  },
  fix_flags: {
    title: 'Fix the messages with a problem',
    plain: 'Some messages cannot go out yet ({count}), for example because a name is missing. We add what is missing, or leave the person out.',
    ask: 'Shall I show you which ones?',
    withoutIt: 'The messages stay prepared and nothing is sent.',
  },
  submit_launch: {
    title: 'Ask for your yes',
    plain: 'Every message is ready. You see who gets it, the text and what it may cost at most. The messages go out only after you say yes.',
    ask: 'Do you want to see the summary now?',
    withoutIt: 'The messages stay prepared and nothing is sent.',
  },
  start_launch: {
    title: 'Start sending',
    plain: 'Every message is ready. I show you who gets it, the text and what it may cost at most. With your yes the messages can start to go out.',
    ask: 'Shall I start it?',
    withoutIt: 'The messages stay prepared and nothing is sent.',
  },
  launch_empty: {
    title: 'Drop messages that reach nobody',
    plain: 'Nobody is left who can get these messages from here, so there is nothing to send. I can tell you why each person is left out.',
    ask: 'Shall I drop them?',
    withoutIt: 'Nothing is sent. You can still write to each person yourself.',
  },
  launch_refused: {
    title: 'Change something before these messages can go out',
    plain: 'These messages cannot be sent as they are. {why} Nothing is sent until that is changed.',
    ask: 'What would you like to change?',
    withoutIt: 'The messages stay prepared and nothing is sent.',
  },
  launch_declined: {
    title: 'Drop the messages, or change them',
    plain: 'You said no, so nothing was sent. The messages are still prepared: I can drop them, leave somebody out, or write another text with you.',
    ask: 'Shall I drop them, or do you want to change something first?',
    withoutIt: 'The messages stay prepared and nothing is sent.',
  },
  launch_status: {
    title: 'Your messages are on their way',
    plain: 'They go out a few at a time. I can tell you how many are sent and how many are left.',
    ask: 'Do you want to see how far it is?',
    withoutIt: 'They keep going out. You can stop them at any time.',
  },

  // ---- What needs a decision or a repair ----
  approval: {
    title: 'Something waits for your yes or no',
    plain: 'Nothing happens until you decide. I show you what it would do, to whom, and what it costs at most.',
    ask: 'Do you want to look at it now?',
    withoutIt: STAYS,
  },
  held_messages: {
    title: 'Check messages that may not have been sent',
    plain: 'For some messages ({count}) it is not clear whether they went out. Look in the sent folder of your mailbox, then mark each one on the Dashboard in the web app: it was sent, send it again, or drop it.',
    ask: 'Can you check them on the Dashboard?',
    withoutIt: 'They stay on hold and are not sent again.',
  },
  fix_tool: {
    title: 'Repair a tool: {name}',
    plain: 'The connection to {name} stopped working, so the work that needs it is on hold. Often it only needs a new key.',
    ask: 'Shall I look at what is wrong?',
    withoutIt: 'Everything that does not need this tool goes on.',
  },
  failed_run: {
    title: 'Look at something that stopped',
    plain: 'A task stopped before it was finished. Its report says why and what is left to do.',
    ask: 'Shall I look at why it stopped?',
    withoutIt: 'What was done before it stopped is kept.',
  },
  run_status: {
    title: 'A search is running',
    plain: 'It works on its own and tells us when it is done.',
    ask: 'Shall I look how far it is?',
    withoutIt: 'It keeps running; you can do something else in the meantime.',
  },
  budget_spent: {
    title: 'The spending limit for {period} is reached',
    plain: 'The amount you allow for {period} is used up, so nothing that costs money starts before {from}. Only you can raise the limit, in the web app under Settings, Sending & approvals.',
    ask: 'Do you want to wait until {until}, or raise the limit yourself?',
    withoutIt: 'Everything that is free keeps working.',
  },
  ask_owner: {
    title: 'Ask the owner of this workspace',
    plain: '{what} is something only the owner of this workspace can do.',
    ask: 'Can you ask the owner to do that?',
    withoutIt: BY_HAND,
  },
  replies: {
    title: 'Answer the people who wrote back ({channel})',
    plain: 'Somebody wrote back and waits for an answer. I can suggest one, and you decide what is sent.',
    ask: 'Shall I show you what they wrote?',
    withoutIt: 'The messages stay in the inbox.',
  },
  deals: {
    title: 'Go through your open deals',
    plain: 'A deal is a possible sale you are talking about with somebody. We look at each one: is it moving on, won or lost?',
    ask: 'Shall I show you the open ones?',
    withoutIt: 'They stay as they are.',
  },
} satisfies Record<string, StepWords>;

export type StepId = keyof typeof WORDS;
export const STEP_WORDS: Readonly<Record<StepId, StepWords>> = WORDS;

/** The lines of the plan the person sees. `next` shows the first four and one of the last two. */
export const PLAN_WORDS = {
  product: 'Describe your product',
  message: 'Write a first message',
  people: 'Pick people to write to',
  send: 'Send it yourself, or connect an email account',
  answers: 'See who answers',
  campaign: 'Write to up to 20 people',
} as const;

const SLOT = /(?<!\{)\{(\w+)\}(?!\})/g;

/** The words of step `id` with every `{slot}` filled. A slot without a value is a mistake in the code. */
export function stepWords(id: StepId, slots: Readonly<Record<string, string>> = {}, again = false): Omit<StepWords, 'again'> {
  const { again: next, ...first } = STEP_WORDS[id];
  const w = again && next ? { ...first, ...next } : first;
  const fill = (text: string) =>
    text.replace(SLOT, (_, slot: string) => {
      const v = slots[slot];
      if (v === undefined) throw new Error(`step "${id}" needs a value for {${slot}}`);
      return v;
    });
  return { title: fill(w.title), plain: fill(w.plain), ask: fill(w.ask), withoutIt: fill(w.withoutIt) };
}
