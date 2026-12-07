import { Badge, Button, Callout, Disclosure, EmptyState, Inline, Input, Stack, Status } from '@kb.ui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BoardScope } from '../../api';
import { ClickablePill, FilterControls, InlineCodeText, TreeList, type TreeListItem } from '../../components';
import { useBoardShell } from '../../shell/BoardShellContext';
import { CapabilityMapSection } from './CapabilityMap';
import { TraceabilityActions } from './TraceabilityActions';
import { type Audit, type Row, statusTone, traceabilityRows } from './tree';
import './traceability.css';

export function TraceabilityView() {
  const { mode, navigation, snapshot, navigate } = useBoardShell();
  const projectSlug = navigation.project ?? snapshot?.projectSlug;
  const preset = navigation.preset ?? snapshot?.activePreset;
  const scope = useMemo(() => ({ projectSlug, preset }), [projectSlug, preset]);
  const ready = snapshot && projectSlug === snapshot.projectSlug && preset === snapshot.activePreset;
  return (
    <Stack as="section" aria-labelledby="traceability-title" className="wb-traceability" gap="md">
      <header className="wb-traceability-header">
        <h1 id="traceability-title">Capabilities</h1>
        <p className="wb-traceability-subtitle">
          See how your product capabilities connect to tasks, and which ones are proven by tests.
        </p>
      </header>
      {mode === 'static' ? (
        snapshot?.capabilityMap && snapshot.capabilityMap.capabilities.length > 0 ? (
          <CapabilityMapSection
            capabilityMap={snapshot.capabilityMap}
            onOpenTask={(id) => navigate({ task: id })}
          />
        ) : (
          <EmptyState
            title="Capabilities audit is unavailable in this export"
            description="Live traceability checks require a running Waveboard server."
          />
        )
      ) : ready ? (
        <LiveTraceability key={JSON.stringify(scope)} scope={scope} />
      ) : (
        <Callout live>Waiting for the live board…</Callout>
      )}
    </Stack>
  );
}

function LiveTraceability({ scope }: { scope: BoardScope }) {
  const { api, snapshot, navigate } = useBoardShell();
  const [audit, setAudit] = useState<Audit | undefined>(() => snapshot?.traceability);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const inFlight = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    void api.request('GET /api/docs/check', { scope, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.ok) setAudit(result.data);
      setError(result.ok ? '' : result.error.message);
      setLoading(false);
    });
  }, [api, scope]);
  useEffect(() => {
    refresh();
    const unsubscribe = api.subscribe((event) => {
      if (event.reason === 'docs') refresh();
    }, scope);
    return () => {
      inFlight.current?.abort();
      unsubscribe();
    };
  }, [api, scope, refresh]);

  const rows = useMemo(
    () => (audit ? traceabilityRows(audit, snapshot?.tasks ?? [], search) : []),
    [audit, snapshot?.tasks, search],
  );
  const capabilityMap = snapshot?.capabilityMap;
  const hasCapabilities = Boolean(capabilityMap && capabilityMap.capabilities.length > 0);
  const openTask = (id: string) => navigate({ task: id });
  const auditError = error && (
    <Callout
      tone="danger"
      live
      actions={
        <Button type="button" variant="secondary" disabled={loading} onClick={refresh}>
          Retry check
        </Button>
      }
    >
      {error}
    </Callout>
  );
  const auditSection = !audit ? (
    auditError || <Callout live>Loading traceability check…</Callout>
  ) : (() => {
    const empty = !audit.graph.nodes.some((node) => node.type === 'doc');
    return (
      <Stack gap="md">
        {auditError}
        <Inline align="center">
          <Status appearance="chip" tone={audit.ok ? 'success' : 'warning'}>
            {audit.ok
              ? 'Traceability clean'
              : `${audit.findings.length} ${audit.findings.length === 1 ? 'violation' : 'violations'}`}
          </Status>
          {audit.indexUpToDate === false && <Badge tone="warning">Index out of date</Badge>}
          <Button type="button" variant="secondary" loading={loading} onClick={refresh}>
            {loading ? 'Refreshing…' : 'Refresh check'}
          </Button>
        </Inline>
        <AuditFindings audit={audit} />
        <TraceabilityActions scope={scope} empty={empty} onApplied={refresh} />
        {!empty && (
          <>
            <FilterControls label="Traceability filters">
              <Input
                type="search"
                label="Search traceability"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </FilterControls>
            {rows.length ? (
              <TreeList label="Traceability hierarchy" items={rows.map((row) => treeItem(row, openTask))} />
            ) : (
              <EmptyState title="No traceability items match the current filter" variant="plain" />
            )}
          </>
        )}
      </Stack>
    );
  })();

  if (hasCapabilities && capabilityMap) {
    return (
      <>
        <CapabilityMapSection capabilityMap={capabilityMap} onOpenTask={openTask} />
        <Disclosure className="wb-traceability-details">
          <Disclosure.Trigger>More map details</Disclosure.Trigger>
          <Disclosure.Panel>{auditSection}</Disclosure.Panel>
        </Disclosure>
      </>
    );
  }
  return auditSection;
}

function AuditFindings({ audit }: { audit: Audit }) {
  if (!audit.findings.length) return null;
  return (
    <Disclosure>
      <Disclosure.Trigger>Violation details</Disclosure.Trigger>
      <Disclosure.Panel>
        <Inline>
          {Object.entries(audit.byRule).map(([rule, count]) => (
            <Badge key={rule} mono preserveCase>
              {rule} · {count}
            </Badge>
          ))}
        </Inline>
        <ul className="wb-trace-path">
          {audit.findings.map((finding) => (
            <li key={`${finding.rule}-${finding.file}-${finding.id}-${finding.message}`}>
              <InlineCodeText>{finding.rule}</InlineCodeText>{' '}
              {finding.id && (
                <>
                  <strong>{finding.id}</strong>{' '}
                </>
              )}
              {finding.file && (
                <>
                  <InlineCodeText>{finding.file}</InlineCodeText>{' '}
                </>
              )}
              <span>{finding.message}</span>
            </li>
          ))}
        </ul>
      </Disclosure.Panel>
    </Disclosure>
  );
}

function treeItem(row: Row, openTask: (id: string) => void): TreeListItem {
  if (!('node' in row)) {
    return {
      id: row.id,
      label: <strong>Unassigned docs</strong>,
      children: row.children.map((child) => treeItem(child, openTask)),
    };
  }
  const { node, status } = row;
  const meta = node.kind === 'vertical' ? node.vertical : node.kind === 'slice' ? node.area : '';
  return {
    id: row.id,
    label: (
      <>
        <Inline align="center" gap="sm" className="wb-trace-path">
          <strong>{node.id}</strong>
          {!!meta && <Badge preserveCase>{String(meta)}</Badge>}
          <Status tone={statusTone(status)}>{status}</Status>
          {'scopeProgress' in row && row.scopeProgress && (
            <Badge tone={row.scopeComplete ? 'success' : 'neutral'} preserveCase>
              {row.scopeProgress}
            </Badge>
          )}
          {node.filePath && <InlineCodeText>{node.filePath}</InlineCodeText>}
        </Inline>
        {'tasks' in row ? (
          <>
            <Inline align="center">
              {row.tasks.length ? (
                row.tasks.map((task) => (
                  <ClickablePill key={task.id} title={task.title} variant="secondary" onClick={() => openTask(task.id)}>
                    {task.id}
                    {task.status && ` · ${task.status}`}
                  </ClickablePill>
                ))
              ) : (
                <small>No linked tasks</small>
              )}
            </Inline>
            {!!row.evidence.length && (
              <Inline align="center" className="wb-trace-path">
                <small>Evidence</small>
                {row.evidence.map((target) => (
                  <InlineCodeText key={target}>{target}</InlineCodeText>
                ))}
              </Inline>
            )}
          </>
        ) : (
          <>
            {!!row.directTasks?.length && (
              <Inline align="center">
                {row.directTasks.map((task) => (
                  <ClickablePill key={task.id} title={task.title} variant="secondary" onClick={() => openTask(task.id)}>
                    {task.id}
                    {task.status && ` · ${task.status}`}
                  </ClickablePill>
                ))}
              </Inline>
            )}
            {!row.children.length && !row.directTasks?.length && (
              <small>{node.kind === 'vertical' ? 'No journeys linked yet.' : 'No slices linked.'}</small>
            )}
          </>
        )}
      </>
    ),
    children: 'children' in row ? row.children.map((child) => treeItem(child, openTask)) : undefined,
  };
}
