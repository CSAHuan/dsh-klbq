// dakanu.cn 数据访问层。排位按 segment 映射，挑战赛按 gradeScore 计算。
const SITE = 'https://dakanu.cn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const pending = new Map();
const resultCache = new Map();
const CACHE_TTL_SEARCH = 10 * 60 * 1000;
const CACHE_TTL_SUMMONER = 90 * 1000;
const CACHE_MAX_ENTRIES = 200;

function cached(key, ttlMs, loader) {
  const hit = resultCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value);
  return loader().then((value) => {
    if (resultCache.size >= CACHE_MAX_ENTRIES) {
      const oldest = resultCache.keys().next().value;
      if (oldest !== undefined) resultCache.delete(oldest);
    }
    resultCache.set(key, { at: Date.now(), value });
    return value;
  });
}

export async function dakanuGet(pathname, { timeoutMs = 20000, method = 'GET' } = {}) {
  const response = await fetch(SITE + pathname, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
    headers: { 'User-Agent': UA, Accept: 'application/json', Referer: SITE + '/', Origin: SITE },
  });
  if (response.status >= 500) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  return { status: response.status, text: await response.text() };
}

// 只对读取请求重试，避免重复提交刷新任务。
async function readJson(pathname, { timeoutMs, retry = true, allowMissing = false } = {}) {
  const delays = retry ? [1200, 3000] : [];
  for (let attempt = 0; ; attempt++) {
    try {
      const { status, text } = await dakanuGet(pathname, { timeoutMs });
      if (allowMissing && (status === 204 || status === 404)) return null;
      if (status !== 200) throw new Error(`HTTP ${status}`);
      try { return JSON.parse(text); } catch { throw new Error(`返回非 JSON（HTTP ${status}）`); }
    } catch (error) {
      if (!/^HTTP 5\d\d$/.test(error.message)) throw error;
      if (attempt >= delays.length) {
        throw new Error(`dakanu 后端暂时不可用（${error.message}），过 1~2 分钟再试一次`);
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** 按昵称搜索玩家 */
export async function searchPlayers(query) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('昵称不能为空');
  const path = `/api/search/players?q=${encodeURIComponent(q)}`;
  const json = await cached(path, CACHE_TTL_SEARCH, () => readJson(path));
  const list = Array.isArray(json?.suggestions) ? json.suggestions : [];
  return list
    .map((s) => ({
      playerId: String(s.playerId ?? ''),
      nickname: String(s.nickname ?? ''),
      exact: s.exact === true,
      level: s.level ?? null,
    }))
    .filter((s) => s.playerId && s.nickname);
}

async function loadProfile(base) {
  const path = base + '/cache';
  const data = await readJson(path, { timeoutMs: 12000, allowMissing: true });
  const previous = data?.ok && data.profile;

  // 与网页一致，只提交一次，后续 GET 查询进度，不能缓存中间状态。
  const deadline = Date.now() + 16000;
  try {
    for (let i = 0; i <= 8; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 1500));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const { status, text } = await dakanuGet(base + '/refresh', {
        method: i ? 'GET' : 'POST', timeoutMs: remaining,
      });
      if (status !== 200 && status !== 202) break;
      const state = JSON.parse(text)?.job?.state;
      // 首次查询可能只更新最近对局，partial 也需要重新读取快照。
      if (state === 'completed' || state === 'partial') {
        const fresh = await readJson(path, { timeoutMs: Math.max(1, deadline - Date.now()), retry: false });
        if (fresh?.ok && fresh.profile) return fresh.profile;
        break;
      }
      if (!['queued', 'pending', 'running', 'retrying'].includes(state)) break;
    }
  } catch (error) {
    if (!previous) throw error;
  }
  if (previous) return previous;
  throw new Error('暂无战绩快照，刷新未完成，请稍后再试');
}

export async function fetchSummoner(playerId) {
  const base = `/api/summoner/${encodeURIComponent(playerId)}`;
  if (!pending.has(base)) {
    pending.set(base, cached(base, CACHE_TTL_SUMMONER, () => loadProfile(base))
      .finally(() => pending.delete(base)));
  }
  return pending.get(base);
}

/** 排位段位表（站点前端 es[]）：按 segment 号段映射，段内分 IV~I */
export const RANKED_TIERS = [
  { id: 'substance', name: '至纯物质', fromSeg: 1, toSeg: 3, divisions: ['III', 'II', 'I'], color: '#6c7178' },
  { id: 'molecule', name: '升格分子', fromSeg: 4, toSeg: 6, divisions: ['III', 'II', 'I'], color: '#c07a52' },
  { id: 'atom', name: '虚空原子', fromSeg: 7, toSeg: 10, divisions: ['IV', 'III', 'II', 'I'], color: '#9aa7b5' },
  { id: 'proton', name: '聚变质子', fromSeg: 11, toSeg: 14, divisions: ['IV', 'III', 'II', 'I'], color: '#d0a63c' },
  { id: 'neutron', name: '自由中子', fromSeg: 15, toSeg: 18, divisions: ['IV', 'III', 'II', 'I'], color: '#28b3a4' },
  { id: 'electron', name: '束缚电子', fromSeg: 19, toSeg: 23, divisions: ['V', 'IV', 'III', 'II', 'I'], color: '#3f8fd6' },
  { id: 'quark', name: '禁闭夸克', fromSeg: 24, toSeg: 28, divisions: ['V', 'IV', 'III', 'II', 'I'], color: '#9b5cd6' },
  { id: 'superstring', name: '无限超弦', fromSeg: 29, toSeg: 29, divisions: [], color: '#d94a44' },
  { id: 'singularity', name: '奇点', fromSeg: 30, toSeg: 30, divisions: [], color: '#d84a4a' },
];

export function rankedTierOf(segment) {
  const seg = Number(segment);
  if (!Number.isFinite(seg) || seg < 1) return null;
  const tier = RANKED_TIERS.find((t) => seg >= t.fromSeg && seg <= t.toSeg);
  if (!tier) return null;
  return { name: tier.name, division: tier.divisions[seg - tier.fromSeg] ?? '', color: tier.color, segment: seg };
}

export function rankedLabel(segment) {
  const t = rankedTierOf(segment);
  if (!t) return '未定级';
  return t.division ? `${t.name} ${t.division}` : t.name;
}
