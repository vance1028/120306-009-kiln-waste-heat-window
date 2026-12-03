// 极简 CLI 参数解析：--key value / --key=value / --bool-flag；其余为位置参数。
export function parseCli(argv, { boolean = new Set() } = {}) {
  const flags = {};
  const positionals = [];
  const isBool = (key) => boolean.has(key);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    let key = token.slice(2);
    let inline;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      inline = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (isBool(key)) {
      if (inline !== undefined) flags[key] = inline !== 'false' && inline !== '0';
      else flags[key] = true;
      continue;
    }
    if (inline !== undefined) {
      flags[key] = inline;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || (next.startsWith('--') && !/^-?\d/.test(next))) {
      flags[key] = true; // 缺失值时按布尔处理
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { flags, positionals };
}

export function csv(value) {
  if (value === undefined || value === null || value === true) return [];
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

export function spanOf(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string' && value.includes(',')) {
    const [a, b] = value.split(',').map((x) => Number(x.trim()));
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error(`span 格式应为 start,end：${value}`);
    return [a, b];
  }
  throw new Error(`span 格式应为 start,end：${value}`);
}

export function num(value, fallback) {
  if (value === undefined || value === null || value === true) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
