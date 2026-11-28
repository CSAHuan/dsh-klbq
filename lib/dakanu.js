// dakanu.com 数据访问层。
//
// 两个必须保留的细节（都是实测结论，改动前先读）：
//
// 1) **SNI 阻断**：本机直连 https://dakanu.com 会在 TLS 握手阶段被 RST
//    （ClientHello 里带这个域名就被重置；不带 SNI 直连 IP 能正常拿到 301/200）。
//    因此统一「连 IP + servername:'' 不发 SNI + Host 头指明站点」，
//    并设置 rejectUnauthorized:false —— 证书是签给域名的，省略 SNI 后必然对不上。
//    这条通道只取公开战绩、不传任何凭据；不要用它传输密钥或隐私数据。
//    注意：servername 必须是**空字符串**，写 undefined 时 Node 会补成域名 → 必被重置。
//
// 2) **两套段位体系**：排位是「原子/质子/中子/电子/夸克/超弦…」（按 segment 号段），
//    挑战赛是「青铜…传奇」（按 gradeScore 算）。卡片右上角用排位，别混用。

import https from 'node:https';
import dns from 'node:dns';

const SITE_HOST = 'www.dakanu.com';
// 2026-11 实测的 A 记录；解析失败时兜底
const FALLBACK_IPS = ['43.169.14.133', '43.169.13.133'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let ipCache = { at: 0, ips: [] };

// 连接复用：一次查询要走「搜索 + 详情」两次请求，共用一条 TLS 连接能省掉
// 第二次 0.4~0.7 秒的握手开销。注意 servername 保持空字符串（见 httpsGetOnce 的说明）。
// 结果缓存：dakanu 后端不稳定（同一接口实测 0.6~25 秒都有），
// 同一个玩家短时间内重复查询没必要再走网络。搜索映射缓存 10 分钟（昵称极少变），
// 详情缓存 90 秒（战绩不会秒变）。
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
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30000 });

/** 解析站点 IP：系统 DNS 没被拦（只有 SNI 被拦），失败退回内置列表 */
async function resolveSiteIps() {
  const now = Date.now();
  if (ipCache.ips.length && now - ipCache.at < 10 * 60 * 1000) return ipCache.ips;
  try {
    const list = await dns.promises.resolve4(SITE_HOST);
    if (list.length) {
      ipCache = { at: now, ips: list };
      return list;
    }
  } catch { /* 用兜底 IP */ }
  return FALLBACK_IPS;
}

function httpsGetOnce(ip, pathname, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: ip,
      port: 443,
      path: pathname,
      method: 'GET',
      servername: '',            // 关键：空字符串，不能是 undefined
      rejectUnauthorized: false,  // 证书签给域名；这条通道只取公开数据
      agent: keepAliveAgent,      // 复用连接：省下每次 0.4~0.7 秒的 TLS 握手
      headers: {
        host: SITE_HOST,
        'user-agent': UA,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
        'accept-encoding': 'identity',
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时（${ip}${pathname}）`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 并行对冲取数。
 *
 * 为什么不能「按 DNS 顺序依次尝试」：站点两个 A 记录**快慢差 5 倍**
 * （实测 43.169.13.133 搜索接口 5.4s，43.169.14.133 只要 0.9s）。
 * 顺序尝试会稳定选中那个慢的，用户看到的就是「查一次要八九秒」。
 * 改成两个 IP 同时发、谁先成功用谁，慢 IP 只做备份，总耗时取决于快的那个。
 */
export async function dakanuGet(pathname, opts = {}) {
  const ips = await resolveSiteIps();
  if (ips.length === 1) return httpsGetOnce(ips[0], pathname, opts);

  return new Promise((resolve, reject) => {
    let settled = false;
    let pending = ips.length;
    let lastError = null;

    const fail = (error) => {
      lastError = error;
      pending -= 1;
      if (pending === 0 && !settled) reject(lastError ?? new Error('dakanu 请求失败'));
    };

    for (const ip of ips) {
      httpsGetOnce(ip, pathname, opts).then((res) => {
        if (settled) return;
        if (res.status >= 500) { fail(new Error(`HTTP ${res.status}`)); return; }
        settled = true;
        resolve(res);
      }).catch((error) => {
        if (settled) return;
        fail(error);
      });
    }
  });
}

async function dakanuJson(pathname) {
  // 缓存放在这一层最省事：搜索和详情都从这里出去，按 pathname 分档过期。
  const ttl = pathname.startsWith('/api/search/players') ? CACHE_TTL_SEARCH
    : pathname.startsWith('/api/summoner/') ? CACHE_TTL_SUMMONER
      : 60 * 1000;
  return cached(pathname, ttl, async () => {
    let res;
    // 5xx 是上游瞬时故障（站点做了按需聚合，冷门玩家第一次查常常 504）。
    // 退避重试 2 次，多数情况第三次就能拿到数据；连续失败才真的报错。
    const backoff = [0, 1200, 3000];
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          res = await dakanuGet(pathname);
          break;
        } catch (error) {
          const is5xx = /HTTP 5\d\d/.test(String(error?.message ?? ''));
          if (!is5xx || attempt >= backoff.length - 1) throw error;
          await new Promise((r) => setTimeout(r, backoff[attempt + 1]));
        }
      }
    } catch (error) {
      // 重试到第三次还是 5xx：站点本身在抽风，把错误换成人话，别让群里看到「HTTP 502」。
      const msg = String(error?.message ?? error);
      if (/HTTP 5\d\d/.test(msg)) {
        throw new Error(`dakanu 后端暂时不可用（${msg}），过 1~2 分钟再试一次`);
      }
      throw error;
    }
    let json = null;
    try { json = JSON.parse(res.text); } catch { /* 下面统一报错 */ }
    if (!json) throw new Error(`返回非 JSON（HTTP ${res.status}）`);
    return json;
  });
}

/** 按昵称搜索玩家 */
export async function searchPlayers(query) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('昵称不能为空');
  const json = await dakanuJson(`/api/search/players?q=${encodeURIComponent(q)}`);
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

/** 拉取玩家详情（段位/总览/模式/角色/最近对局） */
export async function fetchSummoner(playerId, nickname) {
  const qs = nickname ? `?nickname=${encodeURIComponent(nickname)}` : '';
  const json = await dakanuJson(`/api/summoner/${encodeURIComponent(playerId)}${qs}`);
  if (!json?.ok || !json.profile) throw new Error(json?.error || '查询失败：站点未返回战绩数据');
  return json.profile;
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