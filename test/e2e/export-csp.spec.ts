import fs from 'node:fs';
import path from 'node:path';
import { expect, startIsolatedBoard, test } from './fixtures';

test.describe('Community Static Export and CSP invariants', () => {
  test('enforces nonce CSP on live board and renders static file:// export offline with XSS escaping @core @export-csp', async ({
    page,
  }) => {
    const { board, cleanup } = await startIsolatedBoard((repoDir) => {
      fs.writeFileSync(
        path.join(repoDir, '.waveboard', 'tasks', 'LANTERN-099.md'),
        [
          '---',
          'id: LANTERN-099',
          'title: "Hostile <img src=x onerror=window.__xss=1> task"',
          'status: To Do',
          '---',
          '',
          '## Goal',
          '<script>window.__xss="script"</script> [Bad](javascript:window.__xss=2) [Safe](https://example.test/safe)',
          '',
        ].join('\n'),
      );
    });

    try {
      await page.addInitScript(() => {
        const violations: string[] = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          violations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
        });
        Object.assign(globalThis, { __cspViolations: violations });
      });

      const response = await page.goto(board.baseUrl);
      expect(response?.status()).toBe(200);
      const csp = response?.headers()['content-security-policy'] ?? '';
      expect(csp).toBeTruthy();
      expect(csp).not.toMatch(/'unsafe-inline'/i);
      const nonce = csp.match(/(?:^|;\s*)script-src 'nonce-([^']+)'(?:;|$)/)?.[1];
      expect(nonce).toBeTruthy();

      await expect(page.getByRole('button', { name: /^LANTERN-099\b/ })).toBeVisible();
      const moduleNonce = await page
        .locator('script[type="module"]')
        .evaluate((el) => (el as HTMLScriptElement).nonce);
      expect(moduleNonce).toBe(nonce);

      await page.getByRole('button', { name: /^LANTERN-099\b/ }).click();
      await expect(page.getByRole('link', { name: 'Safe' })).toHaveAttribute('href', 'https://example.test/safe');
      expect(await page.locator('a[href^="javascript:"]').count()).toBe(0);
      expect(await page.evaluate(() => Reflect.get(globalThis, '__xss'))).toBeUndefined();
      expect(await page.evaluate(() => Reflect.get(globalThis, '__cspViolations'))).toEqual([]);

      const { fileUrl } = await board.exportStatic('community-export.html');
      const offlinePage = await page.context().newPage();
      const offlineRequests: string[] = [];
      offlinePage.on('request', (req) => offlineRequests.push(req.url()));

      await offlinePage.goto(`${fileUrl}?task=LANTERN-099`);
      await expect(offlinePage.getByRole('link', { name: 'Safe' })).toHaveAttribute(
        'href',
        'https://example.test/safe',
      );
      expect(await offlinePage.evaluate(() => Reflect.get(globalThis, '__xss'))).toBeUndefined();
      expect(offlineRequests).toEqual([`${fileUrl}?task=LANTERN-099`]);
      await offlinePage.close();
    } finally {
      await cleanup();
    }
  });
});
