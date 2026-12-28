# Connecting an assistant

Every assistant connects with one address: `<address>/mcp`, for example `https://ztr.example.com/mcp`, or
`http://localhost:8080/mcp` when ZTR runs only on this computer. The first time, it opens a ZTR sign-in page: sign in with
your own email and password, and press **Allow**. There is no key to copy.

The page `/connect` of your ZTR and the command `./ztr connect` show the same steps with your address filled in. After
connecting, say to your assistant: "Call the ProjectZTR tool next and help me from there."

## The steps

### Claude Code

```sh
claude mcp add --transport http ztr <address>/mcp
claude mcp login ztr
```

This adds ZTR for the folder you run it in. For every folder, write `claude mcp add --scope user` instead of
`claude mcp add`. You can also sign in inside Claude Code: type `/mcp` and choose ztr.
[Claude Code's page](https://code.claude.com/docs/en/mcp)

### Codex and the ChatGPT desktop app

```sh
codex mcp add ztr --url <address>/mcp
```

The sign-in page opens by itself. To sign in again later: `codex mcp login ztr`. The desktop app shares its settings
with Codex. [Codex's page](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

### Gemini CLI

```sh
gemini mcp add --transport http ztr <address>/mcp
```

Start Gemini CLI and type `/mcp auth ztr`. When it asks "Do you want to continue?", answer Yes. It needs a browser on the
same computer. This adds ZTR for the folder you run it in; for every folder, write `gemini mcp add --scope user` instead
of `gemini mcp add`. [Gemini CLI's page](https://geminicli.com/docs/tools/mcp-server.md)

### Antigravity

```sh
agy mcp add --type http ztr <address>/mcp
```

Start Antigravity in the terminal, type `/mcp`, choose ztr, then Authenticate. The web page then shows a code; paste it
into the terminal. In the app: open MCP Servers, choose Add, then Custom, and paste the address.
[Antigravity's page](https://antigravity.google/docs/mcp/)

### Claude on the web, desktop and phone

Needs a public https address. Open Connectors, choose "Add custom connector", paste the address and sign in. The free
plan allows one custom connector. On a Team plan, an owner of the team has to add it.
[Claude's page](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

### ChatGPT on the web

Needs a public https address. Open Plugins, press the plus and choose a custom MCP server. Paste the address and sign in.
The help page names the Business, Enterprise and Edu plans.
After an update of ZTR, ChatGPT may keep an old list of tools.
[ChatGPT's page](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

### Gemini app

Needs a public https address. On the web, go to Settings, Connected Apps, and choose "Add a custom app". Paste the
address and sign in. Google offers this only in the US, in English, from age 18, with a personal account and with history
turned on. [Gemini's page](https://support.google.com/gemini/answer/17209137)

### Cursor and other assistants

Open the place where your assistant adds an MCP server or a connector, paste the address and sign in. An assistant that
runs on the web needs a public https address.

An assistant that cannot open a sign-in page can use a key, as a last resort: the workspace owner makes one in Settings,
Workspace, and enters it in the assistant as the header `x-api-key`. Keep the key secret.

## Disconnecting

Settings, AI assistant, lists the assistants that are connected. **Disconnect** ends the access at once.

## Good to know

- **Signing in again.** The access an assistant gets is good for one hour, and it can renew it without a second sign-in.
- **Too many tries.** The fourth wrong sign-in in a row and the sixth registration in a row from one address are refused.
  The count of sign-ins starts again after ten quiet seconds, that of registrations after a quiet minute, so somebody who
  connects many assistants in a row from one place may have to wait a minute.
- **Behind Cloudflare** or another service in front of your server, ZTR has to know the proxies, or all users share one
  count: see "Client IP" in [security.md](security.md#rate-limits-and-health-signal).
- **Claude Code.** `claude mcp login ztr` in a terminal does the same as `/mcp` inside Claude Code. `claude mcp logout ztr`
  also ends the access on the server.
- **Codex.** `codex mcp add` finds the sign-in and opens the browser at once. `codex mcp login ztr` is only needed to
  sign in again.
- **Gemini CLI.** `/mcp auth ztr` first asks "Do you want to continue?"; choose Yes. Type the address without a slash
  at the end: with `/mcp/` Gemini CLI refuses to sign in ("Protected resource … does not match"). It also refuses an
  address in a private network (such as `192.168.…`) until `oauth.allowPrivateNetwork` is set for the server in its
  `settings.json`.
- **Antigravity.** In `/mcp`, choose ztr, then Authenticate. The sign-in ends on a page of `antigravity.google` that
  shows a code; paste it in the terminal.
- **Disconnecting.** Codex, Gemini CLI and Antigravity do not tell the server when you remove ztr, and Gemini CLI and
  Antigravity keep the saved sign-in on the computer. To end the access for certain, open Settings, AI assistant, in
  ProjectZTR and press Disconnect next to the assistant.
