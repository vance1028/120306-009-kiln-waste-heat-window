#!/usr/bin/env node
// 本地终端：分别录入窑炉供应、阀位、共管温区、入箱流向、物料进出，
// 并办理申请/试验起停/接续/独立预热/后半阶段/补做/对账查询。
//
// 本地直连（默认，事件日志落在 --data 目录）：
//   node tools/ops.mjs --data .data/demo apply --box X --minimum 5 --required 12 --at 0
//   node tools/ops.mjs --data .data/demo valve --box X --at 2 --kind applied
//   node tools/ops.mjs --data .data/demo inlet --box X --span 2,10 --dir in --units 6
//   node tools/ops.mjs --data .data/demo report
// 远程服务模式：加 --url http://127.0.0.1:<port>。
// 交互终端：node tools/ops.mjs repl
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { HeatService } from '../src/service.mjs';
import { DeviceClient } from '../src/device-client.mjs';
import { parseCli, csv, spanOf, num } from '../src/cli-args.mjs';
import {
  formatReportText,
  formatServicesText,
  formatSecondHalfText,
  formatOverviewText,
} from '../src/format.mjs';
import { readJsonSidecar, writeJsonSidecar } from '../src/store.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'help', 'h', 'accepted', 'repl']);

function banner() {
  return [
    '窑炉余热工位接续终端（合成管路/热采样，仅本机）',
    '命令: apply | trial-start | trial-stop | kiln-supply | schedule | valve | zone | inlet | material |',
    '      availability | device | delivery | ingest | pull | inbox | continue | preheat | second-half |',
    '      makeup | reconcile | report | services | segments | devices | windows | overview | repl | help',
    '时间为合成节拍；区间一律 start,end（左闭右开）。用 --json 取机器可读结果。',
  ].join('\n');
}

async function remoteCall(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) throw new Error(typeof json === 'object' && json?.error ? json.error : `HTTP ${res.status}`);
  return json;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function compactSegments(service, batchId) {
  const segs = service.segments(batchId);
  if (!segs.length) return '  （该批次暂无段）';
  return segs.map((s) => `  - ${s.id} ${s.status} req=${s.required ?? '?'} qualified=${s.qualifiedDuration} completedAt=${s.completedAt ?? '-'}${s.failure ? ` failure=${s.failure.reason}@${s.failure.at}` : ''}`).join('\n');
}

async function execute(argv) {
  const { flags, positionals } = parseCli(argv, { boolean: BOOLEAN_FLAGS });
  const command = positionals[0];
  const args = positionals.slice(1);
  const asJson = !!flags.json;
  const dataDir = flags.data ?? '.data/ops';
  const serviceUrl = flags.url ?? null;

  if (!command || command === 'help' || flags.help || flags.h) {
    console.log(banner());
    return 0;
  }

  // 向合成设备端 inbox 发送控制/登记报文：只返回 202 收讫，不产生业务证据。
  if (command === 'inbox') {
    const deviceUrl = flags['device-url'] ?? flags.deviceUrl;
    if (!deviceUrl) throw new Error('inbox 需要 --device-url http://127.0.0.1:<设备端口>');
    const payload = flags['payload-json'] ? JSON.parse(String(flags['payload-json'])) : { kind: flags.kind ?? 'observe', box: flags.box ?? null, at: num(flags.at, null) };
    const message = { id: flags.id ?? `msg-${Date.now().toString(36)}`, payload };
    const client = new DeviceClient(deviceUrl);
    const receipt = await client.postInbox(message);
    if (asJson) printJson(receipt);
    else console.log(`📨 报文已送达设备端 ${deviceUrl}：id=${message.id}，HTTP ${receipt.status}，收讫 kind=${receipt.receipt?.kind}。注意：收讫不等于阀位/交付证据。`);
    return 0;
  }

  // 远程模式：只读文本端点与 JSON API。
  if (serviceUrl && command !== 'repl' && command !== 'pull' && command !== 'ingest') {
    return executeRemote(command, args, flags, { asJson, serviceUrl });
  }

  const service = HeatService.open(dataDir);

  const body = () => ({
    serviceId: flags['service-id'] ?? flags.serviceId ?? undefined,
    at: num(flags.at, 0),
  });

  switch (command) {
    case 'apply': {
      let profile;
      if (flags.profile) profile = JSON.parse(String(flags.profile));
      const r = service.apply({
        ...body(),
        tenant: flags.tenant ?? null,
        box: flags.box,
        batchId: flags.batch ?? flags['batch-id'],
        mode: flags.mode ?? 'continuous',
        minimum: num(flags.minimum, 0),
        required: flags.required === undefined ? null : num(flags.required),
        stageKey: flags.stage ?? undefined,
        profile,
        note: flags.note ?? null,
      });
      const rec = service.reconcile();
      if (asJson) printJson({ ...r, delivered: rec.delivered });
      else console.log(`✅ 新热利用申请已办理：service=${r.serviceId} batch=${r.batchId} box=${flags.box}（事件 seq=${r.seq}）\n${compactSegments(service, r.batchId)}`);
      return 0;
    }
    case 'trial-start': {
      const r = service.startTrial({ ...body(), trialId: flags.trial ?? 'T1', furnace: flags.furnace ?? 'K', note: flags.note });
      if (asJson) printJson(r); else console.log(`🔥 试验开始：trial=${r.trialId ?? flags.trial} furnace=${flags.furnace ?? 'K'} @t=${num(flags.at, 0)} service=${r.serviceId}`);
      return 0;
    }
    case 'trial-stop': {
      const r = service.stopTrial({ ...body(), trialId: flags.trial ?? 'T1', furnace: flags.furnace ?? 'K', note: flags.note });
      if (asJson) printJson(r); else console.log(`🛑 试验停止：trial=${flags.trial ?? 'T1'} @t=${num(flags.at, 0)} service=${r.serviceId}`);
      return 0;
    }
    case 'kiln-supply': {
      const r = service.recordKilnSupply({
        id: flags.id, trialId: flags.trial, furnace: flags.furnace ?? 'K',
        at: flags.at === undefined ? null : num(flags.at),
        span: flags.span ? spanOf(flags.span) : null,
        units: num(flags.units, NaN), boot: flags.boot,
      });
      const rec = service.reconcile();
      if (asJson) printJson({ r, delivered: rec.delivered }); else console.log(`📈 窑炉实际供应采样已录入 ${r.obsId} units=${flags.units}（仅实际采样计入可供量；保留另扣）`);
      return 0;
    }
    case 'schedule': {
      const r = service.recordSchedule({ id: flags.id, at: num(flags.at, NaN), kind: flags.kind ?? 'retained', furnace: flags.furnace ?? 'K', units: num(flags.units, 0) });
      service.reconcile({ at: num(flags.at, 0) });
      if (asJson) printJson(r); else console.log(`📅 排班/保留已录入 ${r.obsId} kind=${flags.kind ?? 'retained'} units=${flags.units} @t=${flags.at}`);
      return 0;
    }
    case 'valve': {
      const kind = flags.accepted ? 'accepted' : (flags.kind ?? 'applied');
      const r = service.recordValve({ id: flags.id, valveId: flags['valve-id'] ?? flags.valve, box: flags.box, at: num(flags.at, NaN), kind, boot: flags.boot });
      const rec = service.reconcile();
      if (asJson) printJson({ r, delivered: rec.delivered });
      else console.log(`🔀 阀位来件已录入 ${r.obsId} box=${flags.box} kind=${kind} @t=${flags.at}${kind === 'accepted' ? '（命令回执，不作阀位证据）' : '（现场确认阀位，仍需入口同向确认）'}`);
      return 0;
    }
    case 'zone': {
      const r = service.recordZone({ id: flags.id, group: flags.group ?? 'P', boot: flags.boot, span: spanOf(flags.span), units: num(flags.units, 0) });
      service.reconcile();
      if (asJson) printJson(r); else console.log(`🌡 老仪表共管温区已录入 ${r.obsId} group=${flags.group ?? 'P'} span=${flags.span} units=${flags.units}（仅证明共管升温）`);
      return 0;
    }
    case 'inlet': {
      const r = service.recordInlet({
        id: flags.id, box: flags.box, boot: flags.boot, span: spanOf(flags.span),
        direction: flags.dir ?? flags.direction ?? 'in', units: num(flags.units, 0), source: flags.source,
      });
      const rec = service.reconcile();
      if (asJson) printJson({ r, delivered: rec.delivered });
      else console.log(`➡ 新仪表入箱流向已录入 ${r.obsId} box=${flags.box} ${flags.dir ?? 'in'} span=${flags.span} units=${flags.units}${flags.source ? ` source=${flags.source}` : ''}`);
      return 0;
    }
    case 'material': {
      const r = service.recordMaterial({ id: flags.id, batch: flags.batch, kind: flags.kind ?? 'loaded', at: num(flags.at, NaN) });
      service.reconcile({ at: num(flags.at, 0) });
      if (asJson) printJson(r); else console.log(`📦 实际物料${flags.kind === 'unloaded' ? '出' : '进'}已录入 ${r.obsId} batch=${flags.batch} @t=${flags.at}`);
      return 0;
    }
    case 'availability': {
      const r = service.recordAvailability({ id: flags.id, box: flags.box, allowed: csv(flags.allowed) || ['preheat'], units: num(flags.units, 0), local: flags.local === 'false' ? false : true });
      service.reconcile();
      if (asJson) printJson(r); else console.log(`🔌 独立热源可用资料已录入 ${r.obsId} box=${flags.box} allowed=${csv(flags.allowed).join('/') || 'preheat'} units=${flags.units} local=Y`);
      return 0;
    }
    case 'device': {
      const r = service.recordDeviceStatus({ id: flags.id, device: flags.device ?? flags.boot, boot: flags.boot, status: flags.status ?? 'online', at: flags.at === undefined ? null : num(flags.at), reason: flags.reason });
      if (asJson) printJson(r); else console.log(`📡 设备状态已录入 ${r.obsId} device=${flags.device ?? flags.boot} status=${flags.status ?? 'online'} @t=${flags.at ?? '-'}`);
      return 0;
    }
    case 'delivery': {
      const r = service.recordDelivery({ id: flags.id, batch: flags.batch, stage: flags.stage, kind: flags.kind ?? 'recorded', at: num(flags.at, NaN) });
      service.reconcile();
      if (asJson) printJson(r); else console.log(`📨 交付/需求来件已录入 ${r.obsId} batch=${flags.batch} stage=${flags.stage} kind=${flags.kind}`);
      return 0;
    }
    case 'ingest': {
      const file = flags.file ?? 'inputs.json';
      const data = JSON.parse(await readFile(file, 'utf8'));
      const r = service.ingestJson(data, flags.source ?? file);
      const rec = service.reconcile();
      if (asJson) printJson({ ...r, delivered: rec.delivered });
      else {
        console.log(`📥 已导入 ${file}：${r.streams.map((s) => `${s.stream}=${s.stored}条(重复${s.duplicated})`).join('，')}`);
        console.log(formatOverviewText(service.overview()));
      }
      return 0;
    }
    case 'pull': {
      const deviceUrl = flags['device-url'] ?? flags.deviceUrl;
      if (!deviceUrl) throw new Error('pull 需要 --device-url http://127.0.0.1:<设备端口>');
      const streams = csv(flags.streams) || ['heat', 'valves', 'batches', 'schedules', 'field', 'availability', 'delivery'];
      const cursorFile = `${dataDir}/feed-cursors.json`;
      const cursors = readJsonSidecar(dataDir, 'feed-cursors.json', {});
      const client = new DeviceClient(deviceUrl);
      const r = await client.pullInto(service, flags.source ?? deviceUrl, streams, cursors, {
        onProgress: (p) => console.error(`  拉取 ${p.stream} offset=${p.offset} 本页${p.records} 条${p.end ? '（结束）' : ''}`),
      });
      writeJsonSidecar(dataDir, 'feed-cursors.json', r.cursors);
      const rec = service.reconcile();
      if (asJson) printJson({ ...r, delivered: rec.delivered });
      else console.log(`🔄 重连续读完成：${r.summary.map((s) => `${s.stream}[${s.from}→${s.cursor}]`).join('，')}；幂等去重后事件 ${service.store.read().length} 条`);
      return 0;
    }
    case 'continue': {
      const r = service.continueBox({
        ...body(), batchId: flags.batch, box: flags.box, stageKey: flags.stage ?? 'holding',
        source: flags.source ?? 'waste', linkedServiceId: flags.link ?? flags.linked ?? null, note: flags.note,
      });
      const rec = service.reconcile();
      if (asJson) printJson({ ...r, delivered: rec.delivered });
      else console.log(`🤝 一箱接续已办理 service=${r.serviceId} batch=${flags.batch} stage=${flags.stage ?? 'holding'} source=${flags.source ?? 'waste'} @t=${flags.at ?? 0}\n${compactSegments(service, flags.batch)}`);
      return 0;
    }
    case 'preheat': {
      const r = service.startIndependentPreheat({ ...body(), batchId: flags.batch, box: flags.box, linkedServiceId: flags.link ?? null, note: flags.note });
      const rec = service.reconcile();
      if (asJson) printJson({ ...r, delivered: rec.delivered });
      else console.log(`🔋 另一箱独立热源预热已办理 service=${r.serviceId} batch=${flags.batch} box=${flags.box} @t=${flags.at ?? 0}\n${compactSegments(service, flags.batch)}`);
      return 0;
    }
    case 'second-half': {
      const r = service.requestSecondHalf({ ...body(), batchId: flags.batch, box: flags.box, stageKey: flags.stage ?? 'second_half', note: flags.note });
      service.reconcile();
      if (asJson) printJson(r);
      else console.log(formatSecondHalfText(r.view, r.serviceId));
      return 0;
    }
    case 'makeup': {
      const r = service.createMakeup({
        ...body(), batchId: flags.batch, box: flags.box, stageKey: flags.stage ?? 'holding',
        source: flags.source ?? 'waste', reason: flags.reason, linkedServiceId: flags.link ?? null,
      });
      const rec = service.reconcile();
      if (asJson) printJson({ ...r, delivered: rec.delivered });
      else console.log(`🧯 补做已办理 service=${r.serviceId} batch=${flags.batch} stage=${flags.stage ?? 'holding'} @t=${flags.at ?? 0}（历史完成段保留）\n${compactSegments(service, flags.batch)}`);
      return 0;
    }
    case 'reconcile':
    case 'report': {
      const opts = { at: flags.at === undefined ? null : num(flags.at), untilSeq: flags['until-seq'] === undefined ? null : num(flags['until-seq']) };
      const r = service.reconcile(opts);
      if (asJson) printJson({ ok: true, delivered: r.delivered, ...r.evaluation });
      else console.log(formatReportText(r.evaluation));
      return 0;
    }
    case 'services': {
      const list = service.services();
      if (asJson) printJson(list); else console.log(formatServicesText(list));
      return 0;
    }
    case 'segments': {
      const list = service.segments(flags.batch ?? undefined);
      if (asJson) printJson(list);
      else for (const s of list) console.log(`${s.id} 箱${s.box} ${s.stageKey}/${s.source} 第${s.attemptNo}次 => ${s.status} qualified=${s.qualifiedDuration} completedAt=${s.completedAt ?? '-'}`);
      return 0;
    }
    case 'devices': {
      const list = service.devices();
      if (asJson) printJson(list); else for (const d of list) console.log(`${d.id} kind=${d.kind} online=${d.online} lastSeq=${d.lastSeq} lastAt=${d.lastAt ?? '-'}`);
      return 0;
    }
    case 'windows': {
      const w = service.windows({ at: flags.at === undefined ? null : num(flags.at), minimum: num(flags.minimum, 0) });
      if (asJson) printJson(w); else { console.log('可用窗口:'); for (const x of w.windows) console.log(`  [${x.start},${x.end ?? '∞'}) net≈${x.netUnits} 凭据 ${x.basis.join('+')}`); for (const p of w.planned) console.log(`  计划(不计入): ${p.id} @${p.at} u${p.units}`); }
      return 0;
    }
    case 'overview': {
      const ov = service.overview({ at: flags.at === undefined ? null : num(flags.at) });
      if (asJson) printJson(ov); else console.log(formatOverviewText(ov));
      return 0;
    }
    case 'repl':
      return runRepl(dataDir);
    default:
      console.error(`未知命令: ${command}（运行 help 查看）`);
      return 2;
  }
}

async function executeRemote(command, _args, flags, { asJson, serviceUrl }) {
  const call = (path, body) => remoteCall(serviceUrl, 'POST', path, body);
  const get = (path) => remoteCall(serviceUrl, 'GET', path);
  switch (command) {
    case 'report':
    case 'reconcile': {
      if (asJson) return printJson(await call('/api/reconcile', { at: flags.at === undefined ? undefined : num(flags.at) }));
      const text = await (await fetch(`${serviceUrl}/text/report`)).text();
      console.log(text); return 0;
    }
    case 'services': {
      if (asJson) return printJson(await get('/api/services'));
      console.log(await (await fetch(`${serviceUrl}/text/services`)).text()); return 0;
    }
    case 'overview': return printJson(await get('/api/overview'));
    case 'segments': return printJson(await get(`/api/segments${flags.batch ? `?batchId=${encodeURIComponent(flags.batch)}` : ''}`));
    case 'devices': return printJson(await get('/api/devices'));
    case 'windows': return printJson(await get('/api/windows'));
    case 'apply': return printJson(await call('/api/apply', { box: flags.box, batchId: flags.batch, mode: flags.mode, minimum: num(flags.minimum, 0), required: num(flags.required, null), profile: flags.profile ? JSON.parse(flags.profile) : undefined, at: num(flags.at, 0), tenant: flags.tenant }));
    case 'trial-start': return printJson(await call('/api/trial/start', { trialId: flags.trial ?? 'T1', furnace: flags.furnace ?? 'K', at: num(flags.at, 0) }));
    case 'trial-stop': return printJson(await call('/api/trial/stop', { trialId: flags.trial ?? 'T1', at: num(flags.at, 0) }));
    case 'valve': return printJson(await call('/api/record/valve', { box: flags.box, at: num(flags.at, NaN), kind: flags.accepted ? 'accepted' : (flags.kind ?? 'applied'), id: flags.id }));
    case 'zone': return printJson(await call('/api/record/zone', { group: flags.group ?? 'P', span: spanOf(flags.span), units: num(flags.units, 0), id: flags.id }));
    case 'inlet': return printJson(await call('/api/record/inlet', { box: flags.box, span: spanOf(flags.span), direction: flags.dir ?? 'in', units: num(flags.units, 0), source: flags.source, id: flags.id }));
    case 'material': return printJson(await call('/api/record/material', { batch: flags.batch, kind: flags.kind ?? 'loaded', at: num(flags.at, NaN), id: flags.id }));
    case 'kiln-supply': return printJson(await call('/api/record/kiln-supply', { units: num(flags.units, NaN), at: num(flags.at, 0), span: flags.span ? spanOf(flags.span) : null, id: flags.id }));
    case 'schedule': return printJson(await call('/api/record/schedule', { at: num(flags.at, NaN), kind: flags.kind ?? 'retained', units: num(flags.units, 0), id: flags.id }));
    case 'availability': return printJson(await call('/api/record/availability', { box: flags.box, allowed: csv(flags.allowed) || ['preheat'], units: num(flags.units, 0), id: flags.id }));
    case 'device': return printJson(await call('/api/record/device', { device: flags.device ?? flags.boot, status: flags.status ?? 'online', at: num(flags.at, null), id: flags.id }));
    case 'continue': return printJson(await call('/api/continue', { batchId: flags.batch, box: flags.box, stageKey: flags.stage ?? 'holding', source: flags.source ?? 'waste', at: num(flags.at, 0), linkedServiceId: flags.link ?? null, serviceId: flags['service-id'] }));
    case 'preheat': return printJson(await call('/api/preheat', { batchId: flags.batch, box: flags.box, at: num(flags.at, 0), serviceId: flags['service-id'] }));
    case 'second-half': return printJson(await call('/api/second-half', { batchId: flags.batch, box: flags.box, stageKey: flags.stage ?? 'second_half', at: num(flags.at, 0), serviceId: flags['service-id'] }));
    case 'makeup': return printJson(await call('/api/makeup', { batchId: flags.batch, stageKey: flags.stage ?? 'holding', at: num(flags.at, 0), reason: flags.reason, linkedServiceId: flags.link ?? null, serviceId: flags['service-id'] }));
    default:
      console.error(`远程模式暂不支持命令: ${command}`);
      return 2;
  }
}

function tokenize(line) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) tokens.push(m[1] ?? m[2] ?? m[3]);
  return tokens;
}

async function runRepl(dataDir) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'kw> ' });
  console.log(banner());
  rl.prompt();
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) { rl.prompt(); return; }
    if (['exit', 'quit', '退出'].includes(trimmed)) { rl.close(); return; }
    try {
      await execute(['--data', dataDir, ...tokenize(trimmed)]);
    } catch (error) {
      console.error(`✗ ${error.message}`);
    }
    rl.prompt();
  });
  rl.on('close', () => process.exit(0));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  execute(process.argv.slice(2)).then((code) => {
    if (code && code !== 0) process.exitCode = code;
  }).catch((error) => {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  });
}

export { execute };
