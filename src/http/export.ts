import fs from 'node:fs';
import { createBoardService, type BoardConfig, type BoardObservers } from '../board/board.js';

export function readUiHtml() {
  try {
    return fs.readFileSync(new URL('../../dist/web/index.html', import.meta.url), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error('Build the Waveboard frontend with npm run build before serving or exporting.', { cause: error });
  }
}

export function embedBoardData(html: string, scripts: Record<string, unknown>, nonce?: string) {
  const nonceAttribute = nonce ? ` nonce="${nonce}"` : '';
  const entries = Object.entries(scripts).map(([id, value]) => {
    const json = JSON.stringify(value).replace(/</g, '\\u003c');
    return `<script id="${id}" type="application/json"${nonceAttribute}>${json}</script>`;
  });
  const headEnd = html.lastIndexOf('</head>');
  if (headEnd === -1) throw new Error('Waveboard document is missing its head');
  return `${html.slice(0, headEnd)}${entries.join('\n')}\n${html.slice(headEnd)}`;
}

export async function renderStaticHtml(
  config: BoardConfig,
  presetId?: string,
  { isolated = false, observers: extraObservers, uiHtml }: {
    isolated?: boolean;
    observers?: BoardObservers;
    uiHtml?: string;
  } = {},
) {
  const options: BoardConfig = {
    ...config,
    watch: false,
    pollPrsMs: 0,
    ...(isolated ? { fetchRemote: false, observePrs: false } : {}),
  };
  const observers: BoardObservers | undefined = isolated
    ? { ...(extraObservers || {}), notesReader: { read: () => ({}) } }
    : extraObservers;
  const service = createBoardService(options, observers);
  try {
    const snap = await service.getSnapshot(presetId, true);
    return embedBoardData(uiHtml ?? readUiHtml(), { 'waveboard-bootstrap': snap });
  } finally {
    service.stop();
  }
}
