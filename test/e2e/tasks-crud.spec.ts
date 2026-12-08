import fs from 'node:fs';
import path from 'node:path';
import { expect, test, trackBrowserErrors } from './fixtures';

test.describe('Community Task CRUD flows', () => {
  test('creates a task, edits its title, and persists changes in the isolated temp repo @core @tasks', async ({
    page,
    board,
  }) => {
    const errors = trackBrowserErrors(page);
    await page.goto(board.baseUrl);

    await page.getByRole('button', { name: '+ New task' }).click();
    const createDialog = page.getByRole('dialog', { name: 'New task' });
    await expect(createDialog).toBeVisible();

    await createDialog.getByRole('textbox', { name: 'Title' }).fill('Verify community task CRUD');
    await createDialog.getByRole('textbox', { name: 'Goal' }).fill('Confirm creation and editing persist on disk.');
    await createDialog.getByRole('button', { name: 'Create task' }).click();

    await expect(page.getByRole('heading', { name: 'Verify community task CRUD' })).toBeVisible();
    const createdId = new URL(page.url()).searchParams.get('task');
    expect(createdId).toMatch(/^LANTERN-\d+$/);

    const taskFile = path.join(board.repoDir, '.waveboard', 'tasks', `${createdId}.md`);
    expect(fs.existsSync(taskFile)).toBe(true);

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editDialog = page.getByRole('dialog', { name: `Edit ${createdId}` });
    await expect(editDialog).toBeVisible();
    await editDialog.getByRole('textbox', { name: 'Title' }).fill('Verify community task CRUD updated');
    await editDialog.getByRole('button', { name: 'Save changes' }).click();

    await expect(page.getByRole('heading', { name: 'Verify community task CRUD updated' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Verify community task CRUD updated' })).toBeVisible();
    expect(fs.readFileSync(taskFile, 'utf8')).toContain('Verify community task CRUD updated');

    errors.assertClean();
  });
});
