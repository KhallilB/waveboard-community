import { Select } from '@kb.ui/react';
import { useBoardShell } from '../../shell/BoardShellContext';
import { ProjectPicker } from './ProjectPicker';
import './board-view.css';

export function BoardScope() {
  const { snapshot, mode, api, navigate } = useBoardShell();
  if (!snapshot) return null;
  const staticMode = mode === 'static';
  const hasSourceChoice = !staticMode && snapshot.presets.length > 1;
  return (
    <div className="wb-board-scope">
      {staticMode || !snapshot.projectSlug ? (
        <strong>{snapshot.project}</strong>
      ) : (
        <ProjectPicker api={api} project={snapshot.project} slug={snapshot.projectSlug} />
      )}
      {hasSourceChoice && (
        <>
          <span className="wb-navbar-picker-divider" aria-hidden="true" />
          <Select
            label="Board source"
            classNames={{
              label: 'kb-sr-only',
              control: 'wb-navbar-picker-trigger',
              icon: 'wb-navbar-picker-icon',
              popup: 'wb-navbar-picker-popup',
              positioner: 'wb-navbar-picker-positioner',
            }}
            container={document.body}
            value={snapshot.activePreset}
            options={snapshot.presets.map((preset) => ({ value: preset.id, label: preset.name ?? preset.id }))}
            onValueChange={(value) => {
              if (value && value !== snapshot.activePreset) navigate({ preset: value });
            }}
          />
        </>
      )}
    </div>
  );
}
