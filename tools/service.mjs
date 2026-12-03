#!/usr/bin/env node
// 工位接续 HTTP 服务入口：
//   node tools/service.mjs --data .data/service --port 0
// 启动后在 stdout 打印一行 {"port": <实际端口>, "data": "..."}，与 tools/device.mjs 约定一致。
import { pathToFileURL } from 'node:url';
import { HeatService } from '../src/service.mjs';
import { createServiceHttpServer } from '../src/http.mjs';
import { parseCli } from '../src/cli-args.mjs';

async function main() {
  const { flags } = parseCli(process.argv.slice(2), { boolean: new Set(['help', 'h']) });
  if (flags.help || flags.h) {
    console.log('用法: node tools/service.mjs [--data <目录>] [--port <端口，默认0>]');
    return;
  }
  const dataDir = flags.data ?? '.data/service';
  const port = Number(flags.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');

  const service = HeatService.open(dataDir);
  const server = createServiceHttpServer(service);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  console.log(JSON.stringify({ port: address.port, data: dataDir, pid: process.pid }));

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, service };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export { main };
