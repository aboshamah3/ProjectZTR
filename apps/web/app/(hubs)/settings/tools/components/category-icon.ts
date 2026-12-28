import type { ToolCategory } from '@ztr/sdk';
import { Apps, CalendarCheck, ChartBar, CreditCard, MailCheck, PenLine, RefreshCw, Send, UserRoundSearch, type PulsoIcon } from 'pulsoicon-react';

/** A small icon per category; a new category falls back to a grid. */
const CATEGORY_ICON: Partial<Record<ToolCategory, PulsoIcon>> = {
  'find-contacts': UserRoundSearch,
  'find-emails': MailCheck,
  send: Send,
  write: PenLine,
  book: CalendarCheck,
  payments: CreditCard,
  sync: RefreshCw,
  automate: ChartBar,
};

export const categoryIcon = (id: ToolCategory): PulsoIcon => CATEGORY_ICON[id] ?? Apps;
