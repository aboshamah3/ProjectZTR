'use client';

import { Suspense } from 'react';
import { ContactsTable } from './components/contacts-table';

/** Contacts opens on its one people table; `?person=<id>` opens that person's row. */
export default function ContactsPage() {
  return (
    <Suspense fallback={null}>
      <ContactsTable />
    </Suspense>
  );
}
