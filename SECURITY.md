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

Only the newest code. A fix goes into the code here or into the code of the modules (the tools you can add). To get it,
fetch the newest code of both and build ZTR again: [one line does it](docs/updates.md#getting-newer-code).

## What ZTR protects, and what it does not

[docs/security.md](docs/security.md) says what is enforced, and the most important things that are not. In short:

- An assistant cannot raise a limit, read a stored key or install an update.
- Tools run inside the server program. ZTR installs only tools from a list it trusts: the one that came with your
  version, a newer one signed with ProjectZTR's keys, or your own signed list.
- Whoever can get into your server or has your backups can read everything in them. Keep the server up to date, and
  keep `deploy/.env` and `deploy/backups` to yourself.
