# Security

## Report a problem

Please do not open a public issue for something that could be used against people who run ZTR.

- On GitHub, open the **Security** tab of this repository and choose **Report a vulnerability**. Only the people who
  look after ProjectZTR can read it. If you do not see that button, write to the address below.
- Or write to this address:
  <security@projectztr.com>

Say which version you use (Settings, Workspace, Updates), what somebody could do, and how to see it. Please leave out
real passwords, keys and data of other people. A problem in one tool belongs here too.

## Which versions get fixes

No version is out yet, so there is nothing for Settings to offer. Until the first one, a fix goes into the code here: get
the newest code of both repositories and build ZTR again ([how](docs/updates.md#before-the-first-release)).

The newest one. A fix comes as a new version, and Settings offers it to every installation that looks for updates
([docs/updates.md](docs/updates.md)). A fix in a module (a tool you can add) does not need a new version of ZTR: it comes in
a signed list of modules, and the owner or an admin installs it with a click
([docs/updates.md](docs/updates.md#updates-of-tools)). A server built with all modules inside, or with its own list,
gets such a fix with the next version of that build or list.

## What ZTR protects, and what it does not

[docs/security.md](docs/security.md) says what is enforced, and the most important things that are not. In short:

- An assistant cannot raise a limit, read a stored key or install an update.
- Tools run inside the server program. ZTR installs only tools from a list it trusts: the one that came with your
  version, a newer one signed with ProjectZTR's keys, or your own signed list.
- Whoever can get into your server or has your backups can read everything in them. Keep the server up to date, and
  keep `deploy/.env` and `deploy/backups` to yourself.
