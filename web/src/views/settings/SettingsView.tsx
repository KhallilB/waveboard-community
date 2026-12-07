import { Button, FormSection, PageHeader, Select, Settings, Tabs } from '@kb.ui/react';
import { InlineCodeText } from '../../components';
import { type BoardShell, useBoardShell } from '../../shell/BoardShellContext';
import { Projects } from './SettingsProjects';
import { type SettingsSection, settingsSections } from './settings-route';
import './settings.css';

type SettingsProps = {
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onBack: () => void;
};

function Preferences({ theme, setTheme, snapshot, mode }: BoardShell) {
  return (
    <>
      <FormSection title="Appearance" headingLevel={2} layout="stack">
        <Select
          label="Theme"
          value={theme}
          options={[
            { value: 'system', label: 'Follow device' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ]}
          onValueChange={(value) => {
            if (value === 'system' || value === 'light' || value === 'dark') setTheme(value);
          }}
        />
      </FormSection>
      <FormSection title="Board info" headingLevel={2} layout="stack">
        <dl className="wb-settings-board-info">
          <dt>Project</dt>
          <dd>{snapshot?.project ?? '—'}</dd>
          <dt>Active preset</dt>
          <dd>{snapshot?.activePreset ?? '—'}</dd>
          <dt>Mode</dt>
          <dd>{mode === 'live' ? 'Live server' : 'Static export'}</dd>
          <dt>Source</dt>
          <dd>{snapshot?.sourceType ?? 'waveboard'}</dd>
          <dt>Tasks</dt>
          <dd>{snapshot ? snapshot.tasks.length : 0}</dd>
          {snapshot?.repo && (
            <>
              <dt>Repository</dt>
              <dd>
                <InlineCodeText>{snapshot.repo}</InlineCodeText>
              </dd>
            </>
          )}
          {snapshot?.revision && (
            <>
              <dt>Revision</dt>
              <dd>
                <InlineCodeText>{snapshot.revision}</InlineCodeText>
              </dd>
            </>
          )}
        </dl>
      </FormSection>
    </>
  );
}

export function SettingsView({ section, onSectionChange, onBack }: SettingsProps) {
  const shell = useBoardShell();
  const sections = Object.entries(settingsSections);

  return (
    <Settings
      className="wb-settings"
      header={
        <PageHeader
          title="Settings"
          actions={
            <Button variant="secondary" onClick={onBack}>
              Back to board
            </Button>
          }
        />
      }
    >
      <Tabs
        className="wb-settings-tabs"
        orientation="vertical"
        value={section}
        onValueChange={(value) => {
          if (typeof value === 'string' && Object.hasOwn(settingsSections, value)) {
            onSectionChange(value as SettingsSection);
          }
        }}
      >
        <Tabs.List aria-label="Settings sections">
          {sections.map(([key, title]) => (
            <Tabs.Tab key={key} value={key}>
              {title}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value="preferences">
          <Preferences {...shell} />
        </Tabs.Panel>
        <Tabs.Panel value="projects">
          <Projects />
        </Tabs.Panel>
      </Tabs>
    </Settings>
  );
}
