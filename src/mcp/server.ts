import { createMcpContext } from './context.js';
import { toolsForProfile, validateReadSelection } from './definitions.js';
import { createMcpProtocol, startMcpStdio } from './protocol.js';
import { createMcpResources, QUICKSTART_GUIDE } from './resources.js';
import { createBoardTools } from './tools/board.js';
import { createDocsTools } from './tools/docs.js';
import { createTaskTools } from './tools/tasks.js';
import type { McpOptions, ToolArguments } from './types.js';

type ToolHandler = (args: ToolArguments) => Promise<unknown>;

export function createWaveboardMcpServer(opts: McpOptions = {}) {
  const context = createMcpContext(opts);
  const handlers = new Map<string, ToolHandler>(
    Object.entries({
      ...createBoardTools(context),
      ...createTaskTools(context),
      ...createDocsTools(context),
    }),
  );
  const visibleTools = toolsForProfile(opts.profile);
  const visibleNames = new Set(visibleTools.map((tool) => tool.name));

  async function invokeTool(name: string, args: ToolArguments = {}): Promise<unknown> {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    return handler(args);
  }

  const { listResources, readResource } = createMcpResources(context, invokeTool);

  async function callTool(name: string | undefined, args: ToolArguments = {}) {
    if (!name || !visibleNames.has(name)) {
      throw Object.assign(new Error(`Unknown tool: ${name} (unavailable in this profile)`), { code: 'UNKNOWN_TOOL' });
    }
    validateReadSelection(name, args);
    return invokeTool(name, args);
  }

  const handleMessage = createMcpProtocol<ToolArguments>({
    instructions: `Read ${QUICKSTART_GUIDE.uri} for the daily workflow, MCP profiles, and waveboard://project/<slug>/summary, /manifest, /task/<id>, and /traceability resources.`,
    tools: visibleTools,
    callTool,
    listResources,
    readResource,
  });

  let stdio: ReturnType<typeof startMcpStdio> | null = null;

  function start() {
    if (!stdio) stdio = startMcpStdio(handleMessage);
  }

  function stop() {
    stdio?.stop();
    stdio = null;
  }

  return {
    handleMessage,
    handleRequest: handleMessage,
    start,
    stop,
    tools: visibleTools,
  };
}

export function createWaveboardMcpHandler(opts: McpOptions = {}) {
  const server = createWaveboardMcpServer(opts);
  return { handleRequest: server.handleMessage, tools: server.tools };
}

export function startWaveboardMcpStdio(opts: McpOptions = {}) {
  const server = createWaveboardMcpServer(opts);
  server.start();
  return server;
}
