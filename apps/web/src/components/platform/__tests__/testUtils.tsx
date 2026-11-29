import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import { render } from '@testing-library/react';
import auth from '../../../locales/en/auth.json';
import settings from '../../../locales/en/settings.json';
import platform from '../../../locales/en/platform.json';
import notifications from '../../../locales/en/notifications.json';

export function makeI18n() {
  const i18n = i18next.createInstance();
  void i18n.init({
    lng: 'en', fallbackLng: 'en', ns: ['auth', 'settings', 'platform', 'notifications'], defaultNS: 'auth',
    resources: { en: { auth, settings, platform, notifications } }, interpolation: { escapeValue: false }, initImmediate: false,
  });
  return i18n;
}

function LocationProbe() {
  const l = useLocation();
  return <div data-testid="location">{l.pathname}{l.search}</div>;
}

/** Render `ui` at `path` inside a router + English i18n; a probe element exposes the current location. */
export function renderAt(ui: ReactElement, { path = '/', route = '/' }: { path?: string; route?: string } = {}) {
  return render(
    <I18nextProvider i18n={makeI18n()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path={route} element={ui} /><Route path="*" element={<LocationProbe />} /></Routes>
        <LocationProbe />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

/** Shape of an axios error as produced by the API client. */
export const apiError = (code: string, error = 'server message', status = 400) => ({ isAxiosError: true, message: error, response: { status, data: { code, error } } });
