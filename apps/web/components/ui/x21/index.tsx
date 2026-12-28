'use client';

/**
 * Smoke entries for the installed 21st components. This file is ours; the component files next to it are
 * installed as published (see README.md). Each entry mounts one component with its demo's minimal props
 * inside a `data-testid="x21-<name>"` wrapper, for the `/dev/blocks` page.
 */
import * as React from 'react';
import { FileText, Inbox, Search } from 'lucide-react';
import { AsyncSelect } from './async-select';
import { Combobox, Field } from './combobox';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from './command-menu';
import DataTableToolbar, {
  DataTableToolbarBulkActions,
  DataTableToolbarClearSelection,
  DataTableToolbarColumn,
  DataTableToolbarColumns,
  DataTableToolbarExport,
  DataTableToolbarGroup,
  DataTableToolbarSearch,
  DataTableToolbarSelectionCount,
} from './data-table-toolbar';
import { EmptyState } from './empty-state';
import { Component as FiltersPopover } from './filters';
import Integrations from './integrations';
import OnboardingChecklist from './onboarding-checklist';

type Person = { id: string; name: string; role: string };

const PEOPLE: Person[] = [
  { id: '1', name: 'Ana Silva', role: 'Head of Sales' },
  { id: '2', name: 'Ben Okafor', role: 'Founder' },
  { id: '3', name: 'Chen Wei', role: 'Marketing lead' },
];

const searchPeople = async (query?: string): Promise<Person[]> => {
  if (!query) return PEOPLE;
  const q = query.toLowerCase();
  return PEOPLE.filter((p) => p.name.toLowerCase().includes(q) || p.role.toLowerCase().includes(q));
};

function AsyncSelectSmoke() {
  const [value, setValue] = React.useState('');
  return (
    <AsyncSelect<Person>
      fetcher={searchPeople}
      renderOption={(p) => (
        <div className="flex flex-col">
          <span className="font-medium">{p.name}</span>
          <span className="text-xs text-muted-foreground">{p.role}</span>
        </div>
      )}
      getOptionValue={(p) => p.id}
      getDisplayValue={(p) => p.name}
      label="Person"
      placeholder="Pick a person"
      value={value}
      onChange={setValue}
      width="260px"
    />
  );
}

const TAG_OPTIONS = ['founders', 'saas', 'europe', 'hiring'].map((t) => ({ value: t, label: t }));

function ComboboxSmoke() {
  const [tags, setTags] = React.useState<string[]>(['saas']);
  const [options, setOptions] = React.useState(TAG_OPTIONS);
  return (
    <Field label="Tags" hint="Type to create a new tag">
      <Combobox
        multiple
        options={options}
        value={tags}
        onValueChange={setTags}
        placeholder="Add tags"
        searchPlaceholder="Find or create a tag"
        onCreate={(t) => {
          setOptions((o) => [...o, { value: t, label: t }]);
          setTags((v) => [...v, t]);
        }}
      />
    </Field>
  );
}

function DataTableToolbarSmoke() {
  const [selected, setSelected] = React.useState(3);
  return (
    <DataTableToolbar selectedCount={selected} onClearSelection={() => setSelected(0)}>
      <DataTableToolbarGroup>
        <DataTableToolbarSearch placeholder="Search rows..." />
        <DataTableToolbarColumns defaultValue={['name', 'email', 'status']}>
          <DataTableToolbarColumn value="name">Name</DataTableToolbarColumn>
          <DataTableToolbarColumn value="email">Email</DataTableToolbarColumn>
          <DataTableToolbarColumn value="status">Status</DataTableToolbarColumn>
        </DataTableToolbarColumns>
        <DataTableToolbarExport />
      </DataTableToolbarGroup>
      <DataTableToolbarBulkActions>
        <DataTableToolbarSelectionCount />
        <DataTableToolbarClearSelection />
      </DataTableToolbarBulkActions>
    </DataTableToolbar>
  );
}

function CommandMenuSmoke() {
  return (
    <div className="overflow-hidden rounded-xl bg-popover ring-1 ring-border">
      <Command loop>
        <CommandInput placeholder="Search or jump to..." />
        <CommandList>
          <CommandEmpty>No results.</CommandEmpty>
          <CommandGroup heading="Go to">
            <CommandItem value="inbox" icon={<Inbox />} shortcut="G I">
              Inbox
            </CommandItem>
            <CommandItem value="contacts" icon={<FileText />} hint="People and companies">
              Contacts
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </div>
  );
}

function EmptyStateSmoke() {
  return (
    <EmptyState
      title="No contacts yet"
      description="Import a list or find people to get started."
      icons={[Search, FileText, Inbox]}
      action={{ label: 'Find people', onClick: () => undefined }}
    />
  );
}

function wrap(name: string, node: React.ReactNode): React.JSX.Element {
  return <div data-testid={`x21-${name}`}>{node}</div>;
}

export const SMOKE: Record<string, () => React.JSX.Element> = {
  'async-select': () => wrap('async-select', <AsyncSelectSmoke />),
  combobox: () => wrap('combobox', <ComboboxSmoke />),
  filters: () => wrap('filters', <FiltersPopover />),
  'data-table-toolbar': () => wrap('data-table-toolbar', <DataTableToolbarSmoke />),
  integrations: () => wrap('integrations', <Integrations />),
  'onboarding-checklist': () => wrap('onboarding-checklist', <OnboardingChecklist />),
  'empty-state': () => wrap('empty-state', <EmptyStateSmoke />),
  'command-menu': () => wrap('command-menu', <CommandMenuSmoke />),
};
