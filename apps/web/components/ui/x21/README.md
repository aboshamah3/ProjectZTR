# x21: components installed from 21st.dev

Installed as published on 2026-12-12. Apart from a source and licence comment at the top, no logic,
markup or import path was changed at install. ProjectZTR behaviour lives in `components/blocks/`, never in these files.
`index.tsx` (smoke entries) is ours.

The app imports only `@/components/ui/x21/async-select` (single select, async) and
`@/components/ui/x21/combobox` (multi select with create).

Installed and unused by the app: `async-select.tsx` (RemoteSelect uses the Combobox for single and multiple; only the smoke entries in `index.tsx` render it), `components/hooks/use-debounce.tsx` (only
async-select imports it).

## Components

"Version date" is the publish timestamp of the 21st preview the code was fetched with (878 carries none).

| File | 21st id | Name | Registry URL | Version date | Alternate / swap |
|---|---|---|---|---|---|
| `async-select.tsx` | 878 | Async Select | https://21st.dev/r/rudrodip/async-select | fetched 2026-12-12 | as planned |
| `combobox.tsx` | 34820 | Combobox (multi, create) | https://21st.dev/r/uvain/combobox-multi-create | 2026-10-05 | as planned (alternate 26775 not needed) |
| `filters.tsx` | 398 | Popover, "Filters" demo (Origin UI) | https://21st.dev/r/originui/popover | 2026-08-14 | swap for 1633, see below |
| `data-table-toolbar.tsx` | 39966 | Data Table Toolbar | https://21st.dev/r/skovhm/data-table-toolbar | 2026-10-20 | as planned |
| `integrations.tsx` | 22082 | Integrations 02 | https://21st.dev/r/shadcnui-blocks/integrations-02 | 2026-08-25 | swap for 26810, see below |
| `onboarding-checklist.tsx` | 30552 | Onboarding Checklist (ssych ui) | https://21st.dev/r/ssychui/onboarding-checklist | 2026-09-24 | swap for 29442, see below |
| `empty-state.tsx` | 1435 | Empty State | https://21st.dev/r/serafimcloud/empty-state | 2026-11-30 | as planned |
| `command-menu.tsx` | 33510 | Command Menu (Layro) | https://21st.dev/r/uvain/command-menu-palette | 2026-09-29 | swap for 27378, see below |

`filters.tsx` is the published "Filters" demo of 398 (export `Component`).
The demo imports `@/components/ui/popover`, which resolves to the app's own popover.

### Swaps (vetting rule: React 19, Tailwind 4, no second headless library, and it must compile unedited)

- **Filters 1633 -> 398.** 1633 fails `tsc` here: `transition={{ ..., dampping: 0.2 }}` is not a motion `Transition`
  key. Also tried 35030 Filter Toolbar (imports `filter-toolbar-utils/*` files the registry does not ship) and
  26824 Filter Token Bar (best fit: field, operator, value with async options; fails `tsc` under React 19 types
  because two ref callbacks return a value, `register: (el) => (itemRefs.current[idx] = el)`), and 22213 (imports
  `v-toggle-10-utils/*` not shipped, `Badge size` prop missing). 398 is the only one that compiles unedited; it is
  a plain popover with checkboxes. If the owner accepts a one-line type fix, 26824 is the better filter bar.
- **Integration Card 26810 -> 22082.** 26810 needs `@base-ui/react` (a second headless library). Also rejected
  28170 (Base UI `render` prop, missing `integrations-1-utils/*`) and 46370 Connectors (`@base-ui/react`).
- **Onboarding Checklist 29442 -> 30552.** 29442 uses Base UI's `render` prop on `DropdownMenuTrigger`, which the
  Radix dropdown here does not accept, and adds `@tabler/icons-react`.
- **Command Menu 27378 -> 33510.** 27378 passes `title`, `description` and `showCloseButton` to a shadcn v4
  `CommandDialog`; neither the app's nor its registry's `command.tsx` accepts them, so it does not compile.

## Licences

Read on the 21st.dev listing pages on 2026-12-24. 21st.dev's terms give no default licence; the licence is
the one each listing states. Notices for the cleared files are in the root `NOTICE`.

| Component | Stated licence | In a public Apache-2.0 repository |
|---|---|---|
| 878, 34820, 398, 39966, 1435, 30552, 33510 | MIT | yes, with the notice |
| 22082 `integrations.tsx` | listing: `no-license`; the author's repository (akash3444/shadcn-ui-blocks), which holds the same file, is MIT | yes, with the notice |

## What the install needed (no component code touched)

- npm: `lucide-react` and `@radix-ui/react-label` (`pnpm --filter @ztr/web add`). `cmdk`,
  `framer-motion`, `motion`, `class-variance-authority` and `@radix-ui/react-dialog` were already there.
- `components/hooks/use-debounce.tsx`: the registry file 878 imports as `@/components/hooks/use-debounce`, added at
  that path.
- Other `@/components/ui/*` imports (button, command, popover, input, checkbox, label, badge) resolve to the app's
  existing ReUI primitives; their APIs (variants `outline`, `secondary`, `ghost`; sizes `sm`, `icon`) fit.
- `css/tokens.css`: the names `data-table-toolbar` expects: `--border-strong` and `--subtle-foreground`, mapped to
  existing tokens, light and dark, and the easing `ease-out-quint`.
- `components.json` `iconLibrary` stays `lucide`: it is now true (lucide-react is a dependency; the app's own code
  still uses pulsoicon-react).

Notes on look: `onboarding-checklist` colours its progress with `var(--chart-2)`, which is sky in this theme, not
green. `integrations` loads its demo logos from `www.google.com/s2/favicons` at runtime (demo data only).
`filters`/`integrations`/`onboarding-checklist` carry fixed demo data and no
props; later phases take their structure into `components/blocks/`.

## 21st check findings (not fixed here)

Run with `mcp__21st__check` on 2026-12-12. Line numbers are for the installed files, before the
licence comment was added at the top of each.

- `async-select.tsx`, `empty-state.tsx`, `integrations.tsx`, `filters.tsx`: no findings.
- `onboarding-checklist.tsx`: warning no-framer-motion (L4); warning typography-inline-family (L36, `fontFamily`);
  info design-hardcoded-color (L12, L68, L69: `#4dbe95` fallback); info typography-arbitrary-size (L38, L39, L86).
- `command-menu.tsx`: error focus-outline-none (L73 input, L125 item, L172 dialog content: `outline-none` without a
  focus-visible replacement on the same line; cmdk marks the active item with `data-selected` instead); info
  typography-arbitrary-size (several `text-[13px]`-style sizes); info copy-no-all-caps (group headings).
- `combobox.tsx` (whole file, 448 lines, one call): error focus-outline-none at L26 (field base; the next string
  does add `focus-visible:ring-2`), L75 (popover content), L396 (search input), L415 (item), L436 (create row);
  info typography-arbitrary-size at L18, L19, L20, L113, L199, L209, L359, L396, L401, L415, L422, L436.
- `data-table-toolbar.tsx` (whole file, 485 lines, one call): no errors; warning interaction-disabled-pointer at L67
  (`disabled:pointer-events-none` in the control variants); info typography-arbitrary-size at L71, L72, L73, L80,
  L187, L188, L331, L364, L454.

Both whole-file calls above sent the complete installed file; no call was refused for size, so no file was split.
