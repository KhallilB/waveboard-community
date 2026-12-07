import { useSyncExternalStore } from 'react';

export const settingsSections = {
  preferences: 'Preferences',
  projects: 'Projects',
} as const;

export type SettingsSection = keyof typeof settingsSections;

const routeEvent = 'waveboard-settings';

function readSection(): SettingsSection | null {
  const hash = location.hash.replace(/^#\/?/, '');
  if (hash === 'settings' || hash.startsWith('settings/')) {
    const sub = hash.split('/')[1];
    return sub && Object.hasOwn(settingsSections, sub) ? (sub as SettingsSection) : 'preferences';
  }
  const value = new URLSearchParams(location.search).get('settings');
  if (value === null) return null;
  return Object.hasOwn(settingsSections, value) ? (value as SettingsSection) : 'preferences';
}

function subscribe(update: () => void) {
  window.addEventListener('popstate', update);
  window.addEventListener('hashchange', update);
  window.addEventListener(routeEvent, update);
  return () => {
    window.removeEventListener('popstate', update);
    window.removeEventListener('hashchange', update);
    window.removeEventListener(routeEvent, update);
  };
}

function updateSection(section: SettingsSection | null) {
  const url = new URL(location.href);
  url.searchParams.delete('settings');
  url.hash = section ? (section === 'preferences' ? '#/settings' : `#/settings/${section}`) : '';
  if (url.href === location.href) return;
  if (!section && history.state?.waveboardSettings) {
    history.back();
    return;
  }
  if (section && !readSection()) history.pushState({ ...history.state, waveboardSettings: true }, '', url);
  else history.replaceState(history.state, '', url);
  window.dispatchEvent(new Event(routeEvent));
}

export function useSettingsRoute() {
  return {
    section: useSyncExternalStore(subscribe, readSection),
    open: updateSection,
    close: () => updateSection(null),
  };
}
