# The web pages

The Next.js app of ProjectZTR: the Dashboard, Contacts, Deals, Settings and the pages around signing in. It holds no
secrets and no data. The browser talks to core (`apps/core`) on the same address. How the two fit together:
[docs/architecture.md](../../docs/architecture.md).

## Working on it

Install once at the top of the repository (`pnpm install`). Then, in this folder:

```sh
pnpm dev                          # http://localhost:3000
pnpm typecheck && pnpm lint
```

The pages need a running core. Give the development server its address in `ZTR_CORE_URL` (for example
`http://localhost:8787`) and it passes core's paths on. Core's `ZTR_BASE_URL` and `ZTR_WEB_ORIGIN` must be the address
you open in the browser. After a change in `packages/*`, run `pnpm build` at the top first.

`pnpm build` makes the standalone server that the Docker image runs.

## What is where

| Folder | What |
|---|---|
| `app/(hubs)` | the four pages, each with its own `components/` |
| `app/(auth)`, `app/connect` | first run, sign-in, consent, pairing, connecting an assistant |
| `app/components` | what is around every page: header, menu, footer, "page not found" |
| `components/ui` | the building blocks, from ReUI v1; `x21/` holds those from 21st.dev ([list](components/ui/x21/README.md)) |
| `components/*` | our own parts, used by more than one page |
| `css` | `reui.css` (neutral colours), `tokens.css` (our colours), `charts.css`, and `styles.css`, which imports them |
| `lib`, `hooks`, `providers`, `config` | the client for core, small helpers, the menu |
| `public` | files served as they are |

`components.json` tells the `shadcn` command where these folders are.

## Pictures, fonts and logos

- `public/fonts` holds one font, Fraunces, for the name beside the logo. The text font, Inter, comes from `next/font`.
- There are no picture files. `app/icon.svg` and the picture on the "page not found" page
  (`app/components/errors/not-found-picture.tsx`) were drawn for this project.
- Icons come from the packages `pulsoicon-react`, `lucide-react` and `@remixicon/react`.
- No logo of another company is kept here. The logos of tools and providers belong to each tool
  (`tools/<tool>/logos/`), and core sends them to the page.

Licences and sources of everything taken from others: [NOTICE](../../NOTICE).
