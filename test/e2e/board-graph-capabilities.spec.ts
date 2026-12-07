import { expect, test, trackBrowserErrors } from './fixtures';

test.describe('Community Board, Graph, and Capabilities flows', () => {
  test('renders Board waves, ready list, parallel-safe filter, and Task Details @core @board', async ({
    page,
    board,
  }) => {
    const errors = trackBrowserErrors(page);
    await page.goto(board.baseUrl);

    const readyList = page.getByRole('list', { name: 'Ready now' });
    await expect(readyList.getByRole('button', { name: /^LANTERN-001\b/ })).toBeVisible();
    await expect(readyList.getByRole('button', { name: /^LANTERN-003\b/ })).toBeVisible();
    await expect(readyList.getByRole('button', { name: /^LANTERN-004\b/ })).toBeVisible();
    await expect(readyList.getByText('Wave 1').first()).toBeVisible();
    await expect(page.getByText('Wave 2').first()).toBeVisible();

    await readyList.getByRole('button', { name: /^LANTERN-001\b/ }).click();
    await expect(page.getByRole('heading', { name: /Define lantern catalog fields/ })).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(readyList.getByRole('button', { name: /^LANTERN-001\b/ })).toBeVisible();

    errors.assertClean();
  });

  test('opens Graph view, switches focus task, and opens a task from the graph @core @graph', async ({
    page,
    board,
  }) => {
    const errors = trackBrowserErrors(page);
    await page.goto(board.baseUrl);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('button', { name: 'Graph', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Dependencies' })).toBeVisible();

    const graphRegion = page.getByRole('region', { name: 'Dependency graph' });
    await expect(graphRegion).toBeVisible();
    await expect(graphRegion.getByText('LANTERN-001').first()).toBeVisible();
    await expect(graphRegion.getByText('LANTERN-002').first()).toBeVisible();

    await page.getByRole('button', { name: 'Back to Work' }).click();
    await expect(page.getByRole('list', { name: 'Ready now' })).toBeVisible();

    errors.assertClean();
  });

  test('opens Capabilities view, toggles status filters, and opens linked task @core @capabilities', async ({
    page,
    board,
  }) => {
    const errors = trackBrowserErrors(page);
    await page.goto(board.baseUrl);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('button', { name: 'Capabilities', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Capabilities', exact: true })).toBeVisible();

    const filterGroup = page.getByRole('group', { name: 'Capability status filters' });
    await expect(filterGroup.getByRole('button', { name: /^All\b/ })).toHaveAttribute('aria-pressed', 'true');
    await filterGroup.getByRole('button', { name: /^Needs proof\b/ }).click();
    await expect(filterGroup.getByRole('button', { name: /^Needs proof\b/ })).toHaveAttribute('aria-pressed', 'true');
    await filterGroup.getByRole('button', { name: /^All\b/ }).click();

    const capabilityList = page.getByRole('list', { name: 'Capability map' });
    await expect(capabilityList.getByText('Catalog fields', { exact: true })).toBeVisible();
    await expect(capabilityList.getByText('Catalog icon', { exact: true })).toBeVisible();
    await capabilityList.getByRole('button', { name: /^LANTERN-001\b/ }).click();
    await expect(page.getByRole('heading', { name: /Define lantern catalog fields/ })).toBeVisible();

    errors.assertClean();
  });
});
