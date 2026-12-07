import { readBuildRevision, readPackageVersion } from '../infra/package-version.mjs';
import type { ToolDefinition } from './definitions.js';
import { formatToolError, formatToolOutput } from './format.js';

interface Request<Args> {
  id?: string | number | null;
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: Args;
    uri?: string;
  };
}

interface McpResource {
  uri: string;
  name: string;
  mimeType: string;
  description: string;
}

interface McpResourceContent {
  uri?: string;
  mimeType: string;
  text: string;
}

type EmptyResult = Record<string, never>;
type Result =
  | EmptyResult
  | {
      protocolVersion: string;
      capabilities: { tools: EmptyResult; resources: EmptyResult };
      serverInfo: { name: string; version: string; revision?: string };
      instructions: string;
    }
  | { tools: ToolDefinition[] }
  | { content: { type: 'text'; text: string }[]; isError: boolean }
  | { resources: McpResource[] }
  | { contents: McpResourceContent[] };

export type McpResponse = { jsonrpc: '2.0'; id: string | number | null } & (
  { result: Result } | { error: { code: number; message: string } }
);

export type HandleRequest = (message: unknown) => Promise<McpResponse | null>;

interface Operations<Args> {
  instructions: string;
  tools: ToolDefinition[];
  callTool: (name: string | undefined, args?: Args) => Promise<unknown>;
  listResources: () => Promise<McpResource[]>;
  readResource: (uri: string | undefined) => Promise<McpResourceContent>;
}

export function createMcpProtocol<Args extends { format?: unknown }>({
  instructions,
  tools,
  callTool,
  listResources,
  readResource,
}: Operations<Args>): HandleRequest {
  return async function handleRequest(msg: unknown): Promise<McpResponse | null> {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg as Request<Args>;

    if (id === undefined || id === null) return null;

    try {
      if (method === 'initialize') {
        const revision = readBuildRevision();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'waveboard-community', version: readPackageVersion(), ...(revision ? { revision } : {}) },
            instructions,
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools } };
      }
      if (method === 'tools/call') {
        try {
          const toolArgs = params?.arguments || undefined;
          const fmt = toolArgs?.format === 'json' ? 'json' : 'compact';
          const data = await callTool(params?.name, toolArgs);
          const text = formatToolOutput(params?.name, data, fmt);
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }], isError: false },
          };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: formatToolError(error) }], isError: true },
          };
        }
      }
      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: await listResources() } };
      }
      if (method === 'resources/read') {
        const content = await readResource(params?.uri);
        return { jsonrpc: '2.0', id, result: { contents: [content] } };
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: (err as Error).message } };
    }
  };
}

export function startMcpStdio(handleRequest: HandleRequest) {
  let buf = Buffer.alloc(0);
  let queue = Promise.resolve();
  let stopped = false;

  function send(resp: McpResponse | null) {
    if (!resp || stopped) return;
    process.stdout.write(`${JSON.stringify(resp)}\n`);
  }

  function enqueue(rawJson: string) {
    queue = queue.then(async () => {
      if (stopped) return;
      let msg: unknown;
      try {
        msg = JSON.parse(rawJson);
      } catch (err) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${(err as SyntaxError).message}` } });
        return;
      }
      const resp = await handleRequest(msg);
      send(resp);
    });
  }

  function drain() {
    while (buf.length > 0) {
      const asStr = buf.toString('utf8', 0, Math.min(buf.length, 64));
      if (/^Content-Length:/i.test(asStr)) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const header = buf.subarray(0, sep).toString('utf8');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buf = buf.subarray(sep + 4);
          continue;
        }
        const len = Number(m[1]);
        if (buf.length < sep + 4 + len) return;
        const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
        buf = buf.subarray(sep + 4 + len);
        enqueue(body);
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) enqueue(line);
      }
    }
  }

  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    drain();
  };

  const onEnd = () => {
    if (buf.length > 0) {
      const rem = buf.toString('utf8').trim();
      if (rem) enqueue(rem);
    }
    queue.finally(() => {
      if (!stopped) process.stdout.write('', () => process.exit(0));
    });
  };

  process.stdin.on('data', onData);
  process.stdin.on('end', onEnd);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
    },
  };
}
