import { Button, Callout, Checkbox, FormSection, Status } from '@kb.ui/react';
import { useCallback, useEffect, useState } from 'react';
import type { ProjectRow } from '../../api-contract';
import { useBoardShell } from '../../shell/BoardShellContext';

const statusLabels = new Map([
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

export function Projects() {
  const { api, mode, snapshot } = useBoardShell();
  const [rows, setRows] = useState<readonly ProjectRow[]>();
  const [showArchived, setShowArchived] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const result = await api.request('GET /api/projects', { signal });
      if (signal?.aborted) return;
      if (result.ok) {
        setRows(result.data.projects);
        setMessage('');
      } else {
        setMessage(result.error.message);
      }
    },
    [api],
  );

  useEffect(() => {
    if (mode === 'static') return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, mode]);

  const visible = (rows ?? []).filter((project) => showArchived || !project.archived);
  const hasArchived = (rows ?? []).some((project) => project.archived);

  return (
    <FormSection title="Connected projects" headingLevel={2} layout="stack">
      {mode === 'static' ? (
        <Callout>Open a live Waveboard server to view connected projects.</Callout>
      ) : (
        <>
          {message && <Callout live tone="warning">{message}</Callout>}
          {!rows &&
            (message ? (
              <Button
                variant="secondary"
                onClick={() => {
                  setMessage('');
                  void load();
                }}
              >
                Retry
              </Button>
            ) : (
              <p role="status">Loading projects…</p>
            ))}
          {rows && (
            <>
              {hasArchived && (
                <Checkbox label="Show archived projects" checked={showArchived} onCheckedChange={setShowArchived} />
              )}
              {visible.length === 0 ? (
                <Callout>No connected projects found.</Callout>
              ) : (
                <ul>
                  {visible.map((project) => {
                    const current = Boolean(snapshot?.projectSlug && project.slug === snapshot.projectSlug);
                    const href = !current && project.liveUrl ? destination(project.liveUrl, project.slug) : undefined;
                    return (
                      <li key={project.slug}>
                        <strong>
                          {href ? <a href={href}>{project.project}</a> : project.project}
                        </strong>
                        <p>
                          {project.slug}
                          {current ? ' · Current board' : ''}
                          {project.archived ? ' · Archived' : ''}
                        </p>
                        <Status compact tone={project.liveStatus === 'live' ? 'success' : 'neutral'}>
                          {statusLabels.get(project.liveStatus) ?? 'Health unverified'}
                        </Status>
                        {project.description && <p>{project.description}</p>}
                        {project.presets.length > 0 && (
                          <p>Presets: {project.presets.map((preset) => preset.name ?? preset.id).join(', ')}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </>
      )}
    </FormSection>
  );
}
