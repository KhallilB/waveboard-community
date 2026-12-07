import type { BoardEvent, BoardLane, BoardSnapshot, BoardTask, Routes, WavePlan } from './api-contract';
import { computeWavePlan } from './domain/trace';

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { status: number; code: string; message: string; details?: unknown } };

export type BoardScope = { projectSlug?: string; preset?: string };

type Query = Record<string, string | number | boolean | undefined>;
type RequestOptions<Key extends keyof Routes> = {
  scope?: BoardScope;
  query?: Query;
  signal?: AbortSignal;
} & (undefined extends Routes[Key][0] ? { body?: Routes[Key][0] } : { body: Routes[Key][0] });

type Options = {
  basePath?: string;
  offline?: boolean;
  fetcher?: typeof fetch;
  createEventSource?: (url: string) => EventSource;
};

function fail(status: number, code: string, message: string, details?: unknown): ApiResult<never> {
  return { ok: false, error: { status, code, message, ...(details === undefined ? {} : { details }) } };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasWavePlan(value: unknown): value is WavePlan {
  return record(value) && record(value.waveById);
}

export function isBoardSnapshot(value: unknown): value is BoardSnapshot {
  return (
    record(value) &&
    typeof value.project === 'string' &&
    typeof value.activePreset === 'string' &&
    Array.isArray(value.tasks) &&
    (hasWavePlan(value.plan) || hasWavePlan(value.waves) || Array.isArray(value.waves) || record(value.autoWaves))
  );
}

// Normalizes top-level waves/lanes payloads into the canonical WavePlan shape expected by views.
export function normalizeSnapshot(raw: BoardSnapshot): BoardSnapshot {
  const tasks = raw.tasks as readonly BoardTask[];
  const rawLanes = Array.isArray(raw.lanes) ? (raw.lanes as readonly BoardLane[]) : undefined;
  let plan: WavePlan;
  if (hasWavePlan(raw.plan)) {
    const computed = !raw.plan.lanes || !raw.plan.criticalPath || !raw.plan.directUnblocks
      ? computeWavePlan(tasks, { lanes: rawLanes })
      : null;
    plan = computed ? { ...computed, ...raw.plan, lanes: raw.plan.lanes ?? computed.lanes } : raw.plan;
  } else if (hasWavePlan(raw.waves)) {
    plan = raw.waves;
  } else {
    plan = computeWavePlan(tasks, { lanes: rawLanes });
  }
  const presets = Array.isArray(raw.presets) && raw.presets.length
    ? raw.presets
    : [{ id: raw.activePreset, name: raw.activePreset }];
  const checkpoints = Array.isArray(raw.checkpoints) ? raw.checkpoints : [];
  return {
    ...raw,
    presets,
    checkpoints,
    plan,
    lanes: rawLanes ?? plan.lanes,
    notes: raw.notes ?? {},
    seams: raw.seams ?? {},
  };
}

export function readBootstrap(): ApiResult<BoardSnapshot> | null {
  const element = document.getElementById('waveboard-bootstrap');
  if (!element) return null;
  if (element instanceof HTMLScriptElement && element.type === 'application/json') {
    try {
      const data: unknown = JSON.parse(element.textContent || '');
      if (isBoardSnapshot(data)) return { ok: true, data: normalizeSnapshot(data) };
    } catch {}
  }
  return fail(0, 'INVALID_BOOTSTRAP', 'The exported board data could not be read.');
}

export function readLiveBootstrap(): BoardSnapshot | null {
  const element = document.getElementById('waveboard-live-bootstrap');
  if (!(element instanceof HTMLScriptElement) || element.type !== 'application/json') return null;
  try {
    const data: unknown = JSON.parse(element.textContent || '');
    return isBoardSnapshot(data) ? normalizeSnapshot(data) : null;
  } catch {
    return null;
  }
}

export function createBoardClient(options: Options = {}) {
  const origin = location.origin === 'null' ? 'http://127.0.0.1' : location.origin;
  const base = new URL(options.basePath ?? document.querySelector<HTMLBaseElement>('base[href]')?.href ?? '/', origin);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/`;
  const fetcher = options.fetcher ?? ((...args) => fetch(...args));

  function endpoint(path: string, scope?: BoardScope, query?: Query) {
    const url = new URL(path.replace(/^\//, ''), base);
    if (url.origin !== origin || !url.pathname.startsWith(`${base.pathname}api/`)) {
      throw new Error('Invalid Waveboard API endpoint.');
    }
    for (const [key, value] of Object.entries({ ...query, ...scope })) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  async function send<T>(
    method: string,
    path: string,
    requestOptions?: {
      body?: unknown;
      scope?: BoardScope;
      query?: Query;
      signal?: AbortSignal;
    },
  ): Promise<ApiResult<T>> {
    if (options.offline) return fail(0, 'OFFLINE', 'Network operations are unavailable in an exported board.');
    const { body, scope, query, signal } = requestOptions ?? {};
    try {
      const response = await fetcher(endpoint(path, scope, query), {
        method,
        signal,
        cache: 'no-store',
        credentials: 'same-origin',
        ...(method === 'GET'
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
      });
      const data: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const error = record(data) ? data : {};
        return fail(
          response.status,
          typeof error.code === 'string' ? error.code : 'HTTP',
          typeof error.error === 'string' ? error.error : `Waveboard returned HTTP ${response.status}.`,
          error.details,
        );
      }
      if (data === undefined) return fail(response.status, 'INVALID_RESPONSE', 'Waveboard returned invalid JSON.');
      return { ok: true, data: data as T };
    } catch (error) {
      const aborted = signal?.aborted || (record(error) && error.name === 'AbortError');
      return fail(
        0,
        aborted ? 'ABORTED' : 'NETWORK',
        aborted ? 'Request canceled.' : 'Waveboard could not be reached.',
      );
    }
  }

  async function request<Key extends keyof Routes>(
    key: Key,
    ...args: undefined extends Routes[Key][0]
      ? [requestOptions?: RequestOptions<Key>]
      : [requestOptions: RequestOptions<Key>]
  ): Promise<ApiResult<Routes[Key][1]>> {
    const [method, path] = key.split(' ');
    return send<Routes[Key][1]>(method, path, args[0]);
  }

  function subscribe(listener: (event: BoardEvent) => void, scope?: BoardScope) {
    if (options.offline || (!options.createEventSource && typeof EventSource === 'undefined')) return () => {};
    const connect = options.createEventSource ?? ((url: string) => new EventSource(url));
    const stream = connect(endpoint('/api/events', scope).href);
    stream.onopen = () => listener({ type: 'open' });
    stream.onerror = () => listener({ type: 'stream_error' });
    stream.onmessage = (message) => {
      try {
        const event: unknown = JSON.parse(message.data);
        if (record(event)) listener(event);
      } catch {}
    };
    return () => {
      stream.onopen = stream.onmessage = stream.onerror = null;
      stream.close();
    };
  }

  const getDependencies = (taskId: string, opts?: { scope?: BoardScope; signal?: AbortSignal }) =>
    request('GET /api/dependencies', { ...opts, query: { taskId } });

  return Object.freeze({ request, subscribe, getDependencies });
}

export type BoardClient = ReturnType<typeof createBoardClient>;
