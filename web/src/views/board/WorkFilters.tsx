import { Button, Checkbox, FilterChip, Popover, Select } from '@kb.ui/react';
import { FilterControls } from '../../components';
import type { Filters, Snapshot, View } from './work';

const statuses = { ready: 'Ready', active: 'In progress', waiting: 'Waiting' } as const;
const statusOptions = Object.entries(statuses) as [keyof typeof statuses, string][];
const all = 'all';
const cleared: Partial<Filters> = {
  status: '',
  stage: '',
  lane: '',
  criticalOnly: false,
  parallelSafeOnly: false,
  completed: false,
};
type Props = { snapshot: Snapshot; filters: Filters; change: (patch: Partial<Filters>) => void };

// Grouping already separates its own dimension, so that dimension is never also a filter.
function shownFor(view: View) {
  return { status: view !== 'now', stage: view !== 'stages' && view !== 'now', lane: view !== 'lanes' };
}

export function clearedBy(view: View) {
  const shown = shownFor(view);
  const patch: Partial<Filters> = {};
  if (!shown.status) patch.status = '';
  if (!shown.stage) patch.stage = '';
  if (!shown.lane) patch.lane = '';
  return patch;
}

function unavailableLaneLabel(laneId: string) {
  return `${laneId} (unavailable)`;
}

function activeFilters({ snapshot, filters }: Omit<Props, 'change'>) {
  const stage = snapshot.checkpoints.find((item) => item.id === filters.stage);
  const lane = snapshot.plan.lanes.find((item) => item.id === filters.lane);
  const status = filters.status && filters.status !== 'done' ? statuses[filters.status] : '';
  return [
    status && { label: status, clear: { status: '' } },
    stage && { label: `Stage: ${stage.name}`, clear: { stage: '' } },
    filters.lane && { label: `Lane: ${lane?.name ?? unavailableLaneLabel(filters.lane)}`, clear: { lane: '' } },
    filters.parallelSafeOnly && { label: 'Parallel-safe', clear: { parallelSafeOnly: false } },
    filters.criticalOnly && { label: 'Critical path only', clear: { criticalOnly: false } },
    filters.completed && { label: 'Completed shown', clear: { completed: false } },
  ].filter((item) => !!item) as { label: string; clear: Partial<Filters> }[];
}

export function FilterMenu({ snapshot, filters, change, view }: Props & { view: View }) {
  const shown = shownFor(view);
  const count = activeFilters({ snapshot, filters }).length;
  const laneOptions = snapshot.plan.lanes.map((lane) => ({ value: lane.id, label: lane.name }));
  if (filters.lane && !laneOptions.some((option) => option.value === filters.lane)) {
    laneOptions.unshift({ value: filters.lane, label: unavailableLaneLabel(filters.lane) });
  }
  return (
    <Popover>
      <Popover.Trigger render={<Button variant="secondary" />}>
        {count ? `Filters (${count})` : 'Filters'}
      </Popover.Trigger>
      <Popover.Content title="Filter tasks" align="end" className="wb-filter-menu">
        {shown.status && (
          <FilterControls label="Task status">
            {statusOptions.map(([status, label]) => (
              <FilterChip
                key={status}
                label={label}
                selected={filters.status === status}
                onSelectedChange={(selected) => change({ status: selected ? status : '' })}
              />
            ))}
          </FilterControls>
        )}
        {shown.stage && snapshot.checkpoints.length > 0 && (
          <Select
            label="Stage"
            value={filters.stage || all}
            options={[
              { value: all, label: 'All stages' },
              ...snapshot.checkpoints.map((stage) => ({ value: stage.id, label: stage.name })),
            ]}
            onValueChange={(value) => change({ stage: value && value !== all ? value : '' })}
          />
        )}
        {shown.lane && laneOptions.length > 0 && (
          <Select
            label="Lane"
            value={filters.lane || all}
            options={[{ value: all, label: 'All lanes' }, ...laneOptions]}
            onValueChange={(value) => change({ lane: value && value !== all ? value : '' })}
          />
        )}
        <FilterChip
          label="Parallel-safe"
          selected={filters.parallelSafeOnly}
          onSelectedChange={(parallelSafeOnly) => change({ parallelSafeOnly })}
        />
        <FilterChip
          label="Critical path only"
          selected={filters.criticalOnly}
          onSelectedChange={(criticalOnly) => change({ criticalOnly })}
        />
        <Checkbox
          label="Show completed"
          checked={filters.completed}
          onCheckedChange={(completed) => change({ completed })}
        />
      </Popover.Content>
    </Popover>
  );
}

export function ActiveFilters(props: Props) {
  const active = activeFilters(props);
  if (!active.length) return null;
  return (
    <div className="wb-work-controls wb-work-filters">
      <FilterControls label="Active filters">
        {active.map((item) => (
          <FilterChip key={item.label} label={item.label} onRemove={() => props.change(item.clear)} />
        ))}
      </FilterControls>
      <Button size="sm" variant="ghost" onClick={() => props.change(cleared)}>
        Clear all
      </Button>
    </div>
  );
}
