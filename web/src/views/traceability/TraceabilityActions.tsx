import { Button, Callout, EmptyState, Inline, Stack } from '@kb.ui/react';
import { useEffect, useRef, useState } from 'react';
import type { BoardScope } from '../../api';
import type { Routes } from '../../api-contract';
import { InlineCodeText } from '../../components';
import { useBoardShell } from '../../shell/BoardShellContext';

type SyncResult = Routes['POST /api/docs/sync'][1];

export function TraceabilityActions({
  scope,
  empty,
  onApplied,
}: {
  scope: BoardScope;
  empty: boolean;
  onApplied: () => void;
}) {
  const { api } = useBoardShell();
  const [preview, setPreview] = useState<SyncResult>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function runSync(apply: boolean) {
    if (pending.current || (apply && !preview)) return;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    setNotice('');
    if (!apply) setPreview(undefined);
    pending.current = controller;
    try {
      const result = await api.request('POST /api/docs/sync', {
        scope,
        signal: controller.signal,
        body: { apply },
      });
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      if (!apply) {
        setPreview(result.data);
        return;
      }
      setPreview(undefined);
      setNotice('Traceability synced.');
      onApplied();
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <Stack gap="sm">
      <Inline align="center">
        <Button type="button" loading={busy} onClick={() => void runSync(false)}>
          Sync traceability
        </Button>
      </Inline>
      {empty && (
        <EmptyState
          title="No traceability docs yet"
          description="Run waveboard docs scaffold in your repository to create capability and slice docs."
        />
      )}
      {error && (
        <Callout tone="danger" live>
          {error}
        </Callout>
      )}
      {notice && (
        <Callout tone="success" live>
          {notice}
        </Callout>
      )}
      {preview && (
        <Callout
          title="Dry-run sync preview"
          tone="info"
          live
          actions={
            <Inline>
              <Button type="button" loading={busy} onClick={() => void runSync(true)}>
                Apply sync
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setPreview(undefined);
                  setError('');
                }}
              >
                Cancel
              </Button>
            </Inline>
          }
        >
          <SyncPreview result={preview} />
        </Callout>
      )}
    </Stack>
  );
}

function SyncPreview({ result }: { result: SyncResult }) {
  return (
    <Stack gap="sm">
      <span>{result.indexChanged ? 'Index will be updated' : 'Index already up to date'}</span>
      <Inline>
        {[result.indexPath, result.graphPath].filter(Boolean).map((path) => (
          <InlineCodeText key={path}>{path}</InlineCodeText>
        ))}
      </Inline>
      <span>
        {result.findings.length} rule {result.findings.length === 1 ? 'finding' : 'findings'}
      </span>
    </Stack>
  );
}
