// 设备端客户端：对接 tools/device.mjs 暴露的合成来件服务。
// GET /feed?stream=&offset=&limit= 分页；重复偏移返回相同来件（偏移不是业务时刻）。
// POST /inbox 只拿 202 收讫——收讫仅证明报文进入设备端，绝不作为业务证据。
export class DeviceClient {
  constructor(baseUrl, options = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async _json(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal });
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
      if (!res.ok) throw new Error(`设备端 ${url} 返回 HTTP ${res.status}: ${body?.error ?? text}`);
      return { status: res.status, body };
    } finally {
      clearTimeout(timer);
    }
  }

  async feed(stream, { offset = 0, limit = 20 } = {}) {
    const q = new URLSearchParams({ stream, offset: String(offset), limit: String(limit) });
    const { body } = await this._json(`${this.baseUrl}/feed?${q}`);
    return body; // { stream, records, next, end }
  }

  // 从游标开始逐页拉取；onPage(page) 可用于即时入库。返回最终游标与全部记录。
  async pullStream(stream, { cursor = 0, limit = 100, onPage } = {}) {
    let offset = cursor;
    let total = 0;
    const pages = [];
    for (;;) {
      const page = await this.feed(stream, { offset, limit });
      pages.push(page);
      total += page.records.length;
      if (typeof onPage === 'function') onPage(page);
      if (page.end) return { stream, cursor: page.next, read: total, pages };
      offset = page.next;
    }
  }

  // 拉取若干流并直接写入 HeatService（幂等）；cursorState 为 {stream:offset}。
  async pullInto(service, source, streams, cursorState = {}, { limit = 100, onProgress } = {}) {
    const state = { ...cursorState };
    const summary = [];
    for (const stream of streams) {
      const startCursor = Number(state[stream] ?? 0);
      let pageCount = 0;
      const result = await this.pullStream(stream, {
        cursor: startCursor,
        limit,
        onPage: (page) => {
          service.ingestRecords(source, stream, page.records);
          state[stream] = page.next;
          pageCount += 1;
          onProgress?.({ stream, page: pageCount, offset: page.next, records: page.records.length, end: page.end });
        },
      });
      summary.push({ stream, from: startCursor, cursor: result.cursor, read: result.read, pages: pageCount });
    }
    return { cursors: state, summary };
  }

  // 向设备端 inbox 发送控制/登记报文；只返回收讫。
  async postInbox(message) {
    if (!message || typeof message.id !== 'string' || !message.id || !Object.hasOwn(message, 'payload')) {
      throw new Error('inbox 报文须含字符串 id 与 payload');
    }
    const { status, body } = await this._json(`${this.baseUrl}/inbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
    });
    return { status, receipt: body };
  }

  async health() {
    const { body } = await this._json(`${this.baseUrl}/feed?stream=heat&offset=0&limit=1`);
    return { reachable: true, sampleStream: body.stream };
  }
}
