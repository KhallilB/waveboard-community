import { Button, Popover, Status } from '@kb.ui/react';
import { useEffect, useState } from 'react';
import type { ApiResult, BoardClient } from '../../api';
import type { Routes } from '../../api-contract';

type Projects = Routes['GET /api/projects'][1];
const labels = new Map([
  ['live', 'Live'],
  ['offline', 'Offline'],
  ['wrong-project', 'Wrong project'],
  ['unconfigured', 'No endpoint'],
]);

function destination(rawUrl: string, slug: string) {
  try {
    const url = new URL('/board', rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (location.hostname === 'localhost' && url.hostname === '127.0.0.1') url.hostname = 'localhost';
    url.searchParams.set('project', slug);
    return url.href;
  } catch {
    return undefined;
  }
}

const PROJECTS_CACHE_KEY = 'waveboard_projects_cache';

function readCachedProjects(): ApiResult<Projects> | null {
  try {
    const raw = sessionStorage.getItem(PROJECTS_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'projects' in parsed && Array.isArray((parsed as Projects).projects)) {
      return { ok: true, data: parsed as Projects };
    }
  } catch {}
  return null;
}

export function ProjectPicker({ api, project, slug }: { api: BoardClient; project: string; slug: string }) {
  const [open, setOpen] = useState(false);
  const [fetchTick, setFetchTick] = useState(0);
  const [result, setResult] = useState<ApiResult<Projects> | null>(readCachedProjects);
  useEffect(() => {
    if (fetchTick === 0) return;
    const controller = new AbortController();
    void api
      .request('GET /api/projects', { scope: { projectSlug: slug }, signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        setResult(response);
        if (response.ok) {
          try { sessionStorage.setItem(PROJECTS_CACHE_KEY, JSON.stringify(response.data)); } catch {}
        }
      });
    return () => controller.abort();
  }, [api, fetchTick, slug]);

  const prefetch = () => {
    if (fetchTick === 0) setFetchTick(1);
  };

  const projects = result?.ok ? result.data.projects.filter((row) => !row.archived) : [];
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value) setFetchTick((tick) => tick + 1);
      }}
    >
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="wb-navbar-picker-trigger"
            onMouseEnter={prefetch}
            onFocus={prefetch}
          />
        }
        aria-label={`Switch project: ${project}`}
      >
        <span>{project}</span>
        <svg className="wb-navbar-picker-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </Popover.Trigger>
      <Popover.Content
        title="Switch project"
        align="start"
        sideOffset={6}
        className="wb-project-picker wb-navbar-picker-popup"
        classNames={{ positioner: 'wb-navbar-picker-positioner' }}
      >
        {!result && <Status live>Checking projects…</Status>}
        {result && !result.ok && (
          <>
            <Status live tone="warning">
              {result.error.message}
            </Status>
            <Button onClick={() => { setResult(null); setFetchTick((tick) => tick + 1); }}>Retry</Button>
          </>
        )}
        {result?.ok &&
          (projects.length === 0 ? (
            <Status>No active projects.</Status>
          ) : (
            <ul>
              {projects.map((row) => {
                const current = row.slug === slug;
                const href = !current && row.liveUrl ? destination(row.liveUrl, row.slug) : undefined;
                return (
                  <li key={row.slug}>
                    {href ? (
                      <a href={href}>{row.project}</a>
                    ) : (
                      <strong aria-current={current || undefined}>{row.project}</strong>
                    )}
                    <Status compact tone={row.liveStatus === 'live' ? 'success' : 'neutral'}>
                      {labels.get(row.liveStatus) ?? 'Health unverified'}
                    </Status>
                    {row.presets[0] && <small>{row.presets[0].name}</small>}
                  </li>
                );
              })}
            </ul>
          ))}
      </Popover.Content>
    </Popover>
  );
}
