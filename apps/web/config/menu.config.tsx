import { ChartColumn, LayoutDashboard, Settings, Users, type PulsoIcon } from 'pulsoicon-react';

/** A link in a menu: its words and the page it opens. */
export interface MenuLink {
  title: string;
  path: string;
  icon?: PulsoIcon;
}

/** The main menu's destinations, in this order and no others. */
export const MAIN_MENU: readonly MenuLink[] = [
  { title: 'Dashboard', path: '/dashboard', icon: LayoutDashboard },
  { title: 'Contacts', path: '/contacts', icon: Users },
  { title: 'Deals', path: '/deals', icon: ChartColumn },
  { title: 'Settings', path: '/settings', icon: Settings },
];
