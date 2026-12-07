import { cleanup, render, screen } from '@testing-library/react';
import { createElement as h } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeMarkdown } from './SafeMarkdown';

afterEach(() => {
  cleanup();
});

describe('SafeMarkdown', () => {
  it('renders structured markdown with safe external links', () => {
    const content = [
      '## Summary',
      '',
      'Ship **PR insights** with *guardrails* and `SafeMarkdown`.',
      '',
      '- [Waveboard docs](https://example.test/docs_(v1))',
      '- Verify strict CSP',
      '',
      '1. Check status',
      '2. Confirm merge',
      '',
      '> Quoted note',
      '',
      '```ts',
      'const safe = true;',
      '```',
    ].join('\n');

    const { container } = render(h(SafeMarkdown, { content }));
    expect(screen.getByRole('heading', { name: 'Summary' })).toBeTruthy();
    expect(container.querySelector('strong')?.textContent).toBe('PR insights');
    expect(container.querySelector('em')?.textContent).toBe('guardrails');
    expect(container.querySelector('blockquote')?.textContent).toContain('Quoted note');
    expect(container.querySelector('pre')?.textContent).toContain('const safe = true;');
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol li')).toHaveLength(2);

    const link = screen.getByRole('link', { name: 'Waveboard docs' });
    expect(link.getAttribute('href')).toBe('https://example.test/docs_(v1)');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');
  });

  it('renders raw HTML, images, and javascript: links as inert text with zero inline handlers', () => {
    const hostile = [
      '<script>alert("xss")</script>',
      '',
      '<img src="x" onerror="alert(1)">',
      '<svg onload="alert(2)"><a href="javascript:alert(3)" onclick="alert(4)">bad</a></svg>',
      '',
      '[Run script](javascript:alert(1))',
      '[Mixed case](  JaVaScRiPt:void(0)  )',
      '[Control char](java\tscript:alert(1))',
      '[Data URL](data:text/html,<script>alert(1)</script>)',
      '[VBScript](vbscript:msgbox(1))',
      '![Tracker](https://evil.test/pixel.png)',
      '[Safe link](https://github.com/org/repo/pull/42)',
    ].join('\n');

    const { container } = render(h(SafeMarkdown, { content: hostile }));

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();

    const links = [...container.querySelectorAll('a')];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('href')).toBe('https://github.com/org/repo/pull/42');

    expect(container.textContent).toContain('<script>alert("xss")</script>');
    expect(container.textContent).toContain('<img src="x" onerror="alert(1)">');
    expect(container.textContent).toContain('[Run script](javascript:alert(1))');
    expect(container.textContent).toContain('![Tracker](https://evil.test/pixel.png)');

    for (const element of container.querySelectorAll('*')) {
      for (const attr of element.getAttributeNames()) {
        expect(attr.toLowerCase().startsWith('on')).toBe(false);
        expect(attr.toLowerCase()).not.toBe('style');
      }
    }
  });
});
