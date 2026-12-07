import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import {
  type ApiResult,
  type BoardClient,
  createBoardClient,
  isBoardSnapshot,
  normalizeSnapshot,
  readBootstrap,
  readLiveBootstrap,
} from '../api';
import type { BoardSnapshot } from '../api-contract';
import { createDependencyTrace } from '../domain/trace';

export type Snapshot = BoardSnapshot;
export type Theme = 'light' | 'dark' | 'system';
export type HashPage = 'graph' | 'traceability' | 'settings';
const queryRouteKeys = ['project', 'preset', 'view', 'task', 'blockers'] as const;

export type Navigation = {
  project?: string;
  preset?: string;
  view?: string;
  task?: string;
  blockers?: string;
  page?: HashPage;
};

type LocalBoard = {
  homeView?: string;
  localChecked?: Record<string, boolean>;
  localAc?: Record<string, boolean>;
  notes?: Record<string, string>;
};

type ApiError = Extract<ApiResult<never>, { ok: false }>['error'];
type Props = { children?: ReactNode };
export type Connection = 'offline' | 'connecting' | 'live' | 'reconnecting';

function load<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function hashPageFrom(hash: string): HashPage | undefined {
  const normalized = hash.replace(/^#\/?/, '').split(/[/?]/)[0]?.toLowerCase();
  if (normalized === 'graph' || normalized === 'traceability' || normalized === 'settings') return normalized;
  return undefined;
}

export function routeFromLocation(): Navigation {
  const params = new URLSearchParams(location.search);
  const next: Navigation = {};
  for (const key of queryRouteKeys) {
    const value = params.get(key);
    if (value) next[key] = value;
  }
  const page = hashPageFrom(location.hash);
  if (page) next.page = page;
  else if (params.get('settings')) next.page = 'settings';
  else if (next.view === 'traceability') next.page = 'traceability';
  return next;
}

function navigationKey(slug: string, preset = '') {
  return `waveboard_navigation:${JSON.stringify([slug, preset])}`;
}

function boardKey(snapshot: Snapshot) {
  return `waveboard_state_${snapshot.project}:${snapshot.activePreset}`;
}

function loadTheme(): Theme {
  let theme: Theme = 'system';
  try {
    const value = localStorage.getItem('waveboard_theme');
    theme = value === 'dark' || value === 'light' ? value : 'system';
  } catch {}
  if (typeof document !== 'undefined') {
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }
  return theme;
}

const offlineApi: BoardClient = createBoardClient({ offline: true });
const nothing = () => {};

export type BoardShell = Readonly<{
  mode: 'live' | 'static';
  snapshot: Snapshot | null;
  error: ApiError | null;
  connection: Connection;
  navigation: Readonly<Navigation>;
  theme: Theme;
  local: Readonly<LocalBoard>;
  api: BoardClient;
  navigate: (patch: Navigation, historyMode?: 'push' | 'replace') => void;
  navigationHref: (patch: Navigation) => string;
  setTheme: (theme: Theme) => void;
  saveLocal: (patch: LocalBoard) => void;
  refresh: () => void;
  trace: ReturnType<typeof createDependencyTrace<Snapshot['tasks'][number]>> | null;
}>;

const BoardShellContext = createContext<BoardShell | null>(null);

const mockDefaults: BoardShell = {
  mode: 'static',
  snapshot: null,
  error: null,
  connection: 'offline',
  navigation: {},
  theme: 'system',
  local: {},
  api: offlineApi,
  navigate: nothing,
  navigationHref: () => location.href,
  setTheme: nothing,
  saveLocal: nothing,
  refresh: nothing,
  trace: null,
};

export function BoardShellProvider({
  children,
  basePath,
  client,
}: Props & { basePath?: string; client?: BoardClient }) {
  const [bootstrap] = useState(readBootstrap);
  const mode = bootstrap ? 'static' : 'live';
  const api = useMemo(
    () => (bootstrap ? offlineApi : (client ?? createBoardClient({ basePath }))),
    [bootstrap, client, basePath],
  );
  const [loadedSnapshot, setSnapshot] = useState<Snapshot | null>(() => {
    if (bootstrap) return bootstrap.ok ? bootstrap.data : null;
    const live = readLiveBootstrap();
    if (!live) return null;
    const initialRoute = routeFromLocation();
    if (initialRoute.project && live.projectSlug && initialRoute.project !== live.projectSlug) return null;
    if (initialRoute.preset && initialRoute.preset !== live.activePreset) return null;
    return live;
  });
  const [error, setError] = useState<ApiError | null>(() => (bootstrap && !bootstrap.ok ? bootstrap.error : null));
  const [local, setLocal] = useState<LocalBoard>(() => (loadedSnapshot ? load(boardKey(loadedSnapshot), {}) : {}));
  const [navigation, setNavigation] = useState<Navigation>(() => ({ view: local.homeView, ...routeFromLocation() }));
  const [theme, setTheme] = useState(loadTheme);
  const [connection, setConnection] = useState<Connection>(mode === 'static' ? 'offline' : 'connecting');
  const [reload, setReload] = useState(0);
  const { project, preset } = navigation;
  const snapshot =
    mode === 'live' &&
    ((project && loadedSnapshot?.projectSlug && project !== loadedSnapshot.projectSlug) ||
      (preset && loadedSnapshot && preset !== loadedSnapshot.activePreset))
      ? null
      : loadedSnapshot;

  useEffect(() => {
    const sync = () => setNavigation(routeFromLocation());
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('hashchange', sync);
    };
  }, []);

  useEffect(() => {
    try {
      if (theme === 'system') {
        delete document.documentElement.dataset.theme;
        localStorage.removeItem('waveboard_theme');
      } else {
        document.documentElement.dataset.theme = theme;
        localStorage.setItem('waveboard_theme', theme);
      }
    } catch {}
  }, [theme]);

  useEffect(() => {
    if (mode === 'static') return;
    setConnection((current) => (current === 'live' ? 'reconnecting' : current));
    const controller = new AbortController();
    let unsubscribe = nothing;
    let inFlight: AbortController | undefined;

    async function connect() {
      const remembered = project ? load<string | undefined>(navigationKey(project), undefined) : undefined;
      const initialScope = { projectSlug: project, preset: preset ?? remembered };
      let activeScope = initialScope;
      let restored = false;

      async function fetchSnapshot() {
        inFlight?.abort();
        const request = new AbortController();
        inFlight = request;
        const next = await api.request('GET /api/snapshot', { scope: activeScope, signal: request.signal });
        if (request.signal.aborted || controller.signal.aborted) return false;
        if (!next.ok) {
          setError(next.error);
          return false;
        }
        if (!isBoardSnapshot(next.data)) {
          setError({
            status: 409,
            code: 'BOARD_SCOPE',
            message: 'The board snapshot could not be read.',
          });
          return false;
        }
        const normalized = normalizeSnapshot(next.data);
        if (project && normalized.projectSlug && normalized.projectSlug !== project) {
          setError({
            status: 409,
            code: 'PROJECT_MISMATCH',
            message: 'This board is serving a different project.',
          });
          return false;
        }
        activeScope = {
          projectSlug: normalized.projectSlug ?? project,
          preset: preset ?? normalized.activePreset,
        };
        setSnapshot(normalized);
        setError(null);
        if (!restored) {
          restored = true;
          const slug = normalized.projectSlug ?? normalized.project;
          save(navigationKey(slug), normalized.activePreset);
          const saved = load<LocalBoard>(boardKey(normalized), {});
          setLocal(saved);
          if (saved.homeView) {
            setNavigation((current) => (current.view ? current : { ...current, view: saved.homeView }));
          }
        }
        return true;
      }

      const loaded = await fetchSnapshot();
      if (controller.signal.aborted || !loaded) return;

      let openedOnce = false;
      const stop = api.subscribe((event) => {
        if (event.type === 'stream_error') {
          openedOnce = true;
          setConnection('reconnecting');
          return;
        }
        setConnection('live');
        if (event.type === 'open' && !openedOnce) {
          openedOnce = true;
          return;
        }
        void fetchSnapshot();
      }, activeScope);

      const visible = () => {
        if (document.visibilityState === 'visible') void fetchSnapshot();
      };
      document.addEventListener('visibilitychange', visible);
      unsubscribe = () => {
        stop();
        document.removeEventListener('visibilitychange', visible);
      };
    }

    void connect().catch(() => {
      if (!controller.signal.aborted) {
        setError({ status: 0, code: 'STREAM', message: 'Waveboard live updates could not connect.' });
      }
    });
    return () => {
      controller.abort();
      inFlight?.abort();
      unsubscribe();
    };
  }, [api, mode, preset, project, reload]);

  function changesScope(patch: Navigation) {
    return Boolean(
      (patch.project && patch.project !== (project ?? snapshot?.projectSlug)) ||
        (patch.preset && patch.preset !== (preset ?? snapshot?.activePreset)),
    );
  }

  function nextNavigation(patch: Navigation, switching = changesScope(patch)): Navigation {
    return { ...(switching ? { project, preset, page: navigation.page } : navigation), ...patch };
  }

  function routeUrl(next: Navigation) {
    const url = new URL(location.href);
    for (const key of queryRouteKeys) {
      const value = next[key];
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    url.searchParams.delete('settings');
    url.hash = next.page ? `#/${next.page}` : '';
    return url;
  }

  function navigate(patch: Navigation, historyMode: 'push' | 'replace' = 'replace') {
    const switching = changesScope(patch);
    const next = nextNavigation(patch, switching);
    const url = routeUrl(next);
    if (url.href !== location.href) {
      if (historyMode === 'push') history.pushState(null, '', url);
      else history.replaceState(history.state, '', url);
    }
    setNavigation(next);
    if (switching) {
      setSnapshot(null);
      setLocal({});
      return;
    }
    const selected = next.preset ?? snapshot?.activePreset;
    const slug = next.project ?? snapshot?.projectSlug ?? snapshot?.project;
    if (slug && selected) {
      save(navigationKey(slug), selected);
      if (next.view && snapshot) updateLocal({ homeView: next.view });
    }
  }

  function updateLocal(patch: LocalBoard) {
    const next = { ...local, ...patch };
    if (snapshot) save(boardKey(snapshot), next);
    setLocal(next);
  }

  const trace = useMemo(
    () =>
      snapshot
        ? createDependencyTrace(new Map(snapshot.tasks.map((task) => [task.id, task])), snapshot.plan.waveById)
        : null,
    [snapshot],
  );

  const value: BoardShell = Object.freeze({
    mode,
    snapshot,
    error,
    connection,
    navigation,
    theme,
    local,
    api,
    navigate,
    navigationHref: (patch) => routeUrl(nextNavigation(patch)).href,
    setTheme,
    saveLocal: updateLocal,
    refresh: () => setReload((count) => count + 1),
    trace,
  });

  return <BoardShellContext.Provider value={value}>{children}</BoardShellContext.Provider>;
}

export function MockBoardShellProvider({ children, value }: Props & { value?: Partial<BoardShell> }) {
  return (
    <BoardShellContext.Provider value={Object.freeze({ ...mockDefaults, ...value })}>
      {children}
    </BoardShellContext.Provider>
  );
}

export function useBoardShell() {
  const value = useContext(BoardShellContext);
  if (!value) throw new Error('BoardShellProvider is required.');
  return value;
}
