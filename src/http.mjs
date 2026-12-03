// 本地 HTTP 接入服务：把 HeatService 用例暴露给本机终端/设备进程联调。
// 仅监听 127.0.0.1；端口传 0 时由系统分配，启动后打印 {"port":...}。
import { createServer } from 'node:http';
import { RECORD_TYPES } from './service.mjs';
import { formatReportText, formatServicesText, formatSecondHalfText, formatOverviewText } from './format.mjs';

function replyJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJson(req, maxBytes = 1 << 20) {
  const blocks = [];
  let bytes = 0;
  for await (const block of req) {
    bytes += block.length;
    if (bytes > maxBytes) throw new Error('请求报文过长');
    blocks.push(block);
  }
  if (!blocks.length) return {};
  return JSON.parse(Buffer.concat(blocks).toString('utf8'));
}

export function createServiceHttpServer(service) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '/api')) {
        replyJson(res, 200, {
          service: 'kiln-waste-heat-workstation-continuation',
          endpoints: [
            'GET /api/health', 'GET /api/overview', 'GET /api/report', 'GET /api/services',
            'GET /api/segments?batchId=', 'GET /api/devices', 'GET /api/windows',
            'POST /api/apply', 'POST /api/trial/start', 'POST /api/trial/stop',
            'POST /api/record/:kind', 'POST /api/ingest',
            'POST /api/continue', 'POST /api/preheat', 'POST /api/second-half',
            'POST /api/makeup', 'POST /api/reconcile',
            'GET /text/report', 'GET /text/services',
          ],
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/health') {
        replyJson(res, 200, { ok: true, ts: new Date().toISOString(), events: service.store.read().length });
        return;
      }
      if (req.method === 'GET' && path === '/api/overview') {
        replyJson(res, 200, service.overview({ at: queryNumber(url, 'at') }));
        return;
      }
      if (req.method === 'GET' && path === '/api/report') {
        const result = service.reconcile({ at: queryNumber(url, 'at'), untilSeq: queryNumber(url, 'untilSeq') });
        replyJson(res, 200, { ok: true, ...result.evaluation, delivered: result.delivered });
        return;
      }
      if (req.method === 'GET' && path === '/text/report') {
        const ev = service.evaluate({ at: queryNumber(url, 'at') });
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(formatReportText(ev));
        return;
      }
      if (req.method === 'GET' && path === '/api/services') {
        replyJson(res, 200, { ok: true, services: service.services() });
        return;
      }
      if (req.method === 'GET' && path === '/text/services') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(formatServicesText(service.services()));
        return;
      }
      if (req.method === 'GET' && path === '/api/segments') {
        replyJson(res, 200, { ok: true, segments: service.segments(url.searchParams.get('batchId') ?? undefined) });
        return;
      }
      if (req.method === 'GET' && path === '/api/devices') {
        replyJson(res, 200, { ok: true, devices: service.devices() });
        return;
      }
      if (req.method === 'GET' && path === '/api/windows') {
        replyJson(res, 200, { ok: true, windows: service.windows({ at: queryNumber(url, 'at'), minimum: queryNumber(url, 'minimum') ?? 0 }) });
        return;
      }

      if (req.method === 'POST') {
        const body = await readJson(req);
        const q = (name) => url.searchParams.get(name);
        const settle = (result) => {
          if (body.reconcile !== false && path !== '/api/reconcile') service.reconcile();
          return replyJson(res, 200, result);
        };
        if (path === '/api/apply') return settle(service.apply(body));
        if (path === '/api/trial/start') return settle(service.startTrial(body));
        if (path === '/api/trial/stop') return settle(service.stopTrial(body));
        if (path === '/api/continue') return settle(service.continueBox(body));
        if (path === '/api/preheat') return settle(service.startIndependentPreheat(body));
        if (path === '/api/second-half') return settle(service.requestSecondHalf(body));
        if (path === '/api/makeup') return settle(service.createMakeup(body));
        if (path === '/api/reconcile') {
          const r = service.reconcile(body);
          return replyJson(res, 200, { ok: true, delivered: r.delivered, evaluation: r.evaluation });
        }
        if (path === '/api/ingest') {
          const r = service.ingestRecords(body.source ?? 'http', body.stream, body.records ?? []);
          service.reconcile();
          return replyJson(res, 200, r);
        }
        const recordMatch = path.match(/^\/api\/record\/([a-z-]+)$/);
        if (recordMatch) {
          const kind = recordMatch[1];
          const method = RECORD_TYPES[kind];
          if (!method) return replyJson(res, 404, { error: `未知录入类型 ${kind}` });
          return settle(service[method](body));
        }
        return replyJson(res, 404, { error: `端点不存在: ${path}` });
      }
      replyJson(res, 405, { error: '方法不允许' });
    } catch (error) {
      replyJson(res, 400, { error: error.message });
    }
  });
}

function queryNumber(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
