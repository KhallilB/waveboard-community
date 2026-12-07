import { Badge, Disclosure, EmptyState, Inline, Stack, Status } from '@kb.ui/react';
import { useMemo, useState } from 'react';
import type { CapabilityEntry, CapabilityMap, CapabilityStatus } from '../../api-contract';
import { ClickablePill, InlineCodeText } from '../../components';

type StatusFilter = 'all' | CapabilityStatus;

const STATUS_META: Record<CapabilityStatus, { label: string; tone: 'success' | 'warning' | 'neutral' }> = {
  proven: { label: 'Proven', tone: 'success' },
  in_progress: { label: 'In progress', tone: 'warning' },
  needs_proof: { label: 'Needs proof', tone: 'neutral' },
};

export function CapabilityMapSection({
  capabilityMap,
  onOpenTask,
}: {
  capabilityMap: CapabilityMap;
  onOpenTask: (id: string) => void;
}) {
  const [filter, setFilter] = useState<StatusFilter>('all');
  const { summary, capabilities, unlinkedTasks } = capabilityMap;

  const visible = useMemo(
    () => (filter === 'all' ? capabilities : capabilities.filter((cap) => cap.status === filter)),
    [capabilities, filter],
  );

  const filterOptions: readonly { id: StatusFilter; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: summary.totalCapabilities },
    { id: 'proven', label: 'Proven', count: summary.proven },
    { id: 'in_progress', label: 'In progress', count: summary.in_progress },
    { id: 'needs_proof', label: 'Needs proof', count: summary.needs_proof },
  ];

  return (
    <Stack gap="sm" className="wb-capability-map">
      <div className="wb-capability-bar">
        <fieldset aria-label="Capability status filters" className="wb-capability-filters">
          {filterOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              className="wb-capability-filter"
              aria-pressed={filter === option.id}
              data-status={option.id}
              onClick={() => setFilter(option.id)}
            >
              <span>{option.label}</span>
              <span className="wb-capability-count">{option.count}</span>
            </button>
          ))}
        </fieldset>
        {summary.unlinkedTasks > 0 && (
          <Badge tone="neutral" preserveCase>
            {summary.unlinkedTasks} {summary.unlinkedTasks === 1 ? 'unlinked task' : 'unlinked tasks'}
          </Badge>
        )}
      </div>

      {visible.length > 0 ? (
        <ul aria-label="Capability map" className="wb-capability-list">
          {visible.map((cap) => (
            <CapabilityRow key={cap.id} capability={cap} onOpenTask={onOpenTask} />
          ))}
        </ul>
      ) : (
        <EmptyState title="No capabilities match this filter" variant="plain" />
      )}

      {unlinkedTasks.length > 0 && (
        <Disclosure className="wb-capability-unlinked">
          <Disclosure.Trigger>
            {unlinkedTasks.length} {unlinkedTasks.length === 1 ? 'unlinked task' : 'unlinked tasks'}
          </Disclosure.Trigger>
          <Disclosure.Panel>
            <Inline align="center" gap="sm">
              {unlinkedTasks.map((task) => (
                <ClickablePill
                  key={task.id}
                  title={task.title}
                  variant="secondary"
                  onClick={() => onOpenTask(task.id)}
                >
                  {task.id}
                  {task.status && ` · ${task.status}`}
                </ClickablePill>
              ))}
            </Inline>
          </Disclosure.Panel>
        </Disclosure>
      )}
    </Stack>
  );
}

function capabilityTaskTone(status: string): 'success' | 'warning' | 'accent' | 'neutral' {
  const key = status.trim().toLowerCase();
  if (key === 'done' || key === 'completed') return 'success';
  if (key.includes('review')) return 'warning';
  if (key.includes('progress') || key.includes('working')) return 'accent';
  return 'neutral';
}

function CapabilityRow({
  capability,
  onOpenTask,
}: {
  capability: CapabilityEntry;
  onOpenTask: (id: string) => void;
}) {
  const meta = STATUS_META[capability.status];
  const { verified, total } = capability.acCoverage;

  return (
    <li className="wb-capability-row">
      <div className="wb-capability-row-head">
        <div className="wb-capability-identity">
          <strong className="wb-capability-title">{capability.title}</strong>
          {capability.title !== capability.id && <InlineCodeText>{capability.id}</InlineCodeText>}
        </div>
        <div className="wb-capability-meta">
          <span className="wb-capability-coverage">
            {verified} of {total} checks proven
          </span>
          <Status appearance="chip" tone={meta.tone}>
            {meta.label}
          </Status>
        </div>
      </div>

      <div className="wb-capability-tasks">
        {capability.tasks.length > 0 ? (
          <Inline align="center" gap="sm">
            {capability.tasks.map((task) => (
              <ClickablePill
                key={task.id}
                title={task.title}
                variant="secondary"
                className="wb-cap-task-pill"
                onClick={() => onOpenTask(task.id)}
              >
                <span className="wb-cap-task-id">{task.id}</span>
                {task.title && <span className="wb-cap-task-title">{task.title}</span>}
                {task.status && (
                  <span className="wb-cap-task-status" data-tone={capabilityTaskTone(task.status)}>
                    {task.status}
                  </span>
                )}
              </ClickablePill>
            ))}
          </Inline>
        ) : (
          <small className="wb-capability-empty-meta">No linked tasks</small>
        )}
      </div>
    </li>
  );
}
