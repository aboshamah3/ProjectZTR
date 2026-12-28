# Sending email

There are three ways to send. You can start with the first one today and change later.

1. By hand. You get the text for each person, copy it into your own email and send it. It is free and needs no setup.
2. With VoyCiv, part of the module Cold Email (email to people you do not know). It sends from email accounts made for this, not from your address. Open an account at https://voyciv.com, or sign in at https://app.voyciv.com.
3. From your own mailbox. You make an app password (a second password for one app) at your email provider and enter it on a secure page. This does not work with Microsoft 365. This app also needs a web address of its own, so that the link to unsubscribe works.

Before you write to several people from your own mailbox, send yourself a test email and see that it arrives. Look in the spam folder too. If settings are missing where you bought your domain, the app tells you which ones.

Send a few messages a day at first. An address that suddenly sends a lot of email is treated as spam.

Each tool that sends has its own hours: from 08:00 to 20:00 until you change them. A message that is ready at night waits until the morning. You can also limit how many messages one person gets from a tool; until you do, there is no such limit.

For the assistant: `campaign` hand_message gives the text for one person and sends nothing. After the person sent it, record it with `campaign` hand_sent. `next` brings the steps for the other two ways. `manage_tools` sending_rules shows the hours and the limit of a tool; set_sending_rules changes them, and a looser rule waits for the person's yes.
