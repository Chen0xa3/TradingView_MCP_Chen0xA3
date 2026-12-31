import { createRequire } from 'node:module';
import { symbols, timeframes, settings } from './src/config.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { chartLook } from './src/look.js';
import { brief, monitor } from './src/signals.js';
import { disconnect } from './src/connection.js';

const { name, version } = createRequire(import.meta.url)('./package.json');

function jsonResult(data, isError = false) {
  return {content: [{type: 'text', text: JSON.stringify(data)}], isError};
}

async function startServer() {
  const server = new McpServer({ name, version }, {
    instructions: '盯盘调用 scan_signals，同一批标的的周期一次传入，所有周期都报单信号和叠加信号。每轮只转发一份合并简报，不按周期拆分，不加任务名、来源或分析。仅在需要核对画面时调用 chart_look。请串行调用。',
  });
  registerLookTool(server);
  server.tool('scan_signals', '读取百万Eric 1012 信号。按已收盘重点、多周期、单周期和盘中未确认分组。默认优先读取 config.local.json，其次读取 config.json。', {
    symbols: symbols.optional(),
    timeframes: timeframes.optional(),
    details: z.boolean().optional().describe('返回含 K 线时间、耗时与错误信息的 JSON'),
  }, async (args, extra) => {
    try {
      const result = await monitor({...settings(args), signal: extra?.signal});
      if (args.details) return jsonResult(result);
      return {content: [{type: 'text', text: brief(result)}]};
    } catch (err) {
      return jsonResult({success: false, error: err.message}, true);
    }
  });
  await server.connect(new StdioServerTransport());
}

if (process.argv[2] === '--version') {
  console.log('v' + version);
} else if (process.argv[2] === '--scan') {
  const args = process.argv.slice(3).filter(x => x !== '--json');
  try {
    const result = await monitor(settings({timeframes: args.length ? args : undefined}));
    console.log(process.argv.includes('--json') ? JSON.stringify(result) : brief(result));
    if (!result.success) process.exitCode = 1;
  } finally {
    await disconnect();
  }
} else {
  await startServer();
}

function registerLookTool(server) {
  server.tool('chart_look', 'View 百万Eric 1012 trend + band as PNG. Optional temporary symbol/timeframe and auto-scaled recent bars. Run sequentially. Read signals visually, verify header and latest_visible. bars_ago=0 may be open. Null band_labels means unavailable.', {
    symbol: z.string().trim().min(1).max(100).optional(),
    timeframe: z.string().regex(/^(?:[1-9]\d*[HDWMS]?|[DWM])$/i).optional().describe('D, 4H, 240, 60, etc.'),
    bars: z.number().int().min(20).max(500).optional().describe('Use 120 for a recent view, omit to preserve zoom'),
    region: z.enum(['all', 'main', 'band']).optional(),
    timeout_ms: z.number().int().min(500).max(30000).optional(),
  }, async args => {
    try {
      const { metadata, data } = await chartLook(args);
      const result = jsonResult(metadata);
      result.content.push({ type: 'image', data, mimeType: 'image/png' });
      return result;
    } catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}

