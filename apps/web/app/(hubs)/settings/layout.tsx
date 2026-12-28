'use client';

import { Suspense, type ReactNode } from 'react';
import { HubFrame } from '@/components/hub/hub-frame';
import { PanelFormSubmitVariant } from '@/components/renderer/views/form-view';
import { ReturnToBar, ReturnToProvider } from './components/return-to';
import { SettingsNav } from './components/settings-nav';

/**
 * Settings: one title, one level of section navigation (Tools & integrations, AI assistant, Sending &
 * approvals, Workspace), then the section. Tool panel forms here submit with an outline button,
 * so a section never shows two primary buttons.
 */
export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <HubFrame title="Settings">
      <Suspense fallback={null}>
        <ReturnToProvider>
          <PanelFormSubmitVariant.Provider value="outline">
            <div className="flex min-w-0 flex-col">
              <SettingsNav />
              <div className="flex min-w-0 flex-col gap-5">
                <ReturnToBar />
                {children}
              </div>
            </div>
          </PanelFormSubmitVariant.Provider>
        </ReturnToProvider>
      </Suspense>
    </HubFrame>
  );
}
