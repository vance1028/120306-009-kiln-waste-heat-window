import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeviceClient } from '../src/device-client.mjs';
import { HeatService } from '../src/service.mjs';
import { MemoryStore } from '../src/store.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const deviceProgram = join(root, 'tools', 'device.mjs');
const serviceProgram = join(root, 'tools', 'service.mjs');
const demoProgram = join(root, 'tools', 'demo.mjs');
const inputsFile = join(root, 'inputs.json');

async function startJsonLineServer(program, args = [], { timeoutMs = 8000 } = {}) {
  const child = spawn(process.execPath, [program, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const rl = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(rl, 'line').then(([text]) => text),
    once(child, 'exit').then((code) => { throw new Error(`服务进程提前退出 code=${code}`); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('等待服务端口行超时')), timeoutMs)),
  ]);
  const info = JSON.parse(line);
  return { child, rl, info };
}

test('设备端 /feed 分页、重复偏移与重连续读；/inbox 只返回收讫', { timeout: 20000 }, async (t) => {
  const servers = [];
  t.after(() => servers.forEach(({ child }) => child.kill()));
  const proc = await startJsonLineServer(deviceProgram, [inputsFile]);
  servers.push(proc);
  const client = new DeviceClient(`http://127.0.0.1:${proc.info.port}`);

  const page1 = await client.feed('heat', { offset: 0, limit: 1 });
  assert.equal(page1.records.length, 1);
  assert.equal(page1.next, 1);
  assert.equal(page1.end, false);
  const page1Again = await client.feed('heat', { offset: 0, limit: 1 });
  assert.deepEqual(page1Again.records, page1.records, '重复同一偏移必须得到相同来件');

  const svc = new HeatService(new MemoryStore());
  const pulled = await client.pullInto(
    svc, 'device-fixture',
    ['heat', 'valves', 'batches', 'schedules', 'field', 'availability', 'delivery'],
    {}, { limit: 2 },
  );
  assert.equal(svc.store.read().length, 14, 'inputs.json 七个流共 14 条来件全部入库');
  assert.equal(pulled.cursors.heat, 4);
  assert.equal(pulled.summary.find((s) => s.stream === 'valves').cursor, 2);

  const ev = svc.evaluate();
  assert.deepEqual(ev.pipe.P.merged, [[1, 9]]);
  assert.equal(Object.values(ev.boxReports).flatMap((r) => r.confirmations).length, 0);

  // 模拟设备重连：从保存的游标续拉，无新数据时不重复入库。
  const again = await client.pullInto(svc, 'device-fixture', ['heat'], pulled.cursors, { limit: 2 });
  assert.equal(again.summary[0].read, 0);
  assert.equal(svc.store.read().length, 14);

  // inbox 收讫只证明报文进入设备端。
  const receipt = await client.postInbox({ id: 'msg-1', payload: { kind: 'switch-command', box: 'X', at: 8 } });
  assert.equal(receipt.status, 202);
  assert.deepEqual(receipt.receipt, { id: 'msg-1', kind: 'receipt' });
  assert.equal(svc.store.read().length, 14, 'inbox 报文不得自动成为业务证据');
});

test('HTTP 接续服务：办理→对账交付→杀进程重启→台账仍可查明', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kw-http-e2e-'));
  const children = [];
  t.after(() => {
    for (const c of children) { try { c.kill('SIGKILL'); } catch { /* noop */ } }
    rmSync(dir, { recursive: true, force: true });
  });

  let proc = await startJsonLineServer(serviceProgram, ['--data', dir, '--port', '0']);
  children.push(proc.child);
  const base = `http://127.0.0.1:${proc.info.port}`;
  const post = async (p, body) => (await fetch(base + p, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const get = async (p) => (await fetch(base + p)).json();

  assert.equal((await get('/api/health')).ok, true);
  await post('/api/apply', { serviceId: 'e-apply', box: 'X', batchId: 'E1', mode: 'continuous', minimum: 5, required: 3, at: 0 });
  await post('/api/record/valve', { id: 'e-v', box: 'X', at: 0, kind: 'applied' });
  await post('/api/record/inlet', { id: 'e-i', box: 'X', span: [0, 3], units: 6 });
  await post('/api/continue', { serviceId: 'e-go', batchId: 'E1', box: 'X', at: 0 });

  const services = await get('/api/services');
  const go = services.services.find((s) => s.id === 'e-go');
  assert.equal(go.status, 'delivered');
  assert.equal(go.deliveries[0].segmentId, 'seg:E1:holding:waste:a1');

  const textReport = await (await fetch(base + '/text/report')).text();
  assert.match(textReport, /余热接入与工位接续/);
  assert.match(textReport, /双确认/);

  // 重启服务进程，复用同一事件目录。
  proc.child.kill('SIGTERM');
  await once(proc.child, 'exit');
  proc = await startJsonLineServer(serviceProgram, ['--data', dir, '--port', '0']);
  children.push(proc.child);
  const base2 = `http://127.0.0.1:${proc.info.port}`;
  const services2 = await (await fetch(base2 + '/api/services')).json();
  const go2 = services2.services.find((s) => s.id === 'e-go');
  assert.equal(go2.status, 'delivered', '重启后交付台账必须仍在');
  assert.equal(go2.deliveries[0].segmentId, 'seg:E1:holding:waste:a1');
  const segments = await (await fetch(base2 + '/api/segments?batchId=E1')).json();
  assert.equal(segments.segments[0].status, 'completed');
});

test('tools/demo.mjs 合成演练子进程全断言通过并输出 DEMO_RESULT', { timeout: 40000 }, async () => {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [demoProgram], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(result.code, 0, `demo 应退出 0：\n${result.stderr.slice(-3000)}`);
  const resultLines = result.stdout.trim().split('\n').filter((l) => l.startsWith('DEMO_RESULT '));
  assert.ok(resultLines.length >= 1, '必须输出 DEMO_RESULT 行');
  const parsed = JSON.parse(resultLines.at(-1).slice('DEMO_RESULT '.length));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.phase1.confirmedBoxes.length, 0);
  assert.equal(parsed.phase2.restartDelivered, 4);
  assert.deepEqual(parsed.phase2.deliveredServices.sort(), ['svc-x-hold', 'svc-x-mk', 'svc-x-sh', 'svc-y-pre'].sort());
});
