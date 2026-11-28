// dsh-klbq — 卡拉彼丘战绩查询插件。
//
// 只做一件事：把一个 `klbq_query` 工具挂进 DSH，让 agent（以及通过桥接接进来的 QQ）
// 能按昵称查战绩，并把结果渲染成一张长图落到本地文件。
//
// 设计取舍：
//   - 不返回 base64 图片。工具结果是进模型上下文的，一张 500KB 的 PNG 变成 base64 会把
//     上下文撑爆；改成「写文件 + 返回路径 + 关键数据摘要」，模型看摘要、人看图片。
//   - 不依赖 canvas/puppeteer：用系统自带 Edge 无头截图（见 render.js 的说明）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { searchPlayers, fetchSummoner, rankedLabel, rankedTierOf } from './dakanu.js';
import { buildHtml, buildTeamUpsHtml, buildRolesHtml, normalizeRelations, renderPng } from './render.js';
import { detectQQBot, installQQBotBridge } from './qqbot.js';

export const name = 'dsh-klbq';
export const inject = ['tools'];

const DEFAULT_MAX_MATCHES = 10;

/** 图片输出目录：系统临时目录下，避免污染用户工作区 */
function cardDir() {
  const dir = path.join(os.tmpdir(), 'dsh-klbq-cards');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const pct = (v) => `${((Number(v) || 0) * 100).toFixed(1)}%`;
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? (d ? Number(v).toFixed(d) : String(Math.round(Number(v)))) : '-');

function summaryText(value) {
  if (!value?.ok) return `查询失败：${value?.error ?? '未知错误'}`;
  const s = value.summary ?? {};
  const lines = [
    `${value.nickname}（Lv.${value.level ?? '-'}）`,
    `当前段位：${value.currentRank}　历史最高：${value.topRank}`,
    `场次 ${num(s.rounds)}　胜率 ${pct(s.winRate)}　KDA ${num(s.kda, 2)}　均伤 ${num(s.avgDamage)}`,
    `图片：${value.imagePath}`,
  ];
  if (value.recent?.length) {
    lines.push(`最近 ${value.recent.length} 场：` + value.recent.map((m) => `${m.result === 'win' ? '胜' : '负'} ${m.kda}`).join(' / '));
  }
  return lines.join('\n');
}

/**
 * 昵称 → 图片。抽成独立函数，方便测试/复用。
 * @param {string} nickname
 * @param {{maxMatches?: number, browserPath?: string, width?: number}} options
 */
export async function queryPlayer(nickname, options = {}) {
  const q = String(nickname ?? '').trim();
  if (!q) throw new Error('nickname 不能为空');

  const candidates = await searchPlayers(q);
  if (!candidates.length) throw new Error(`没找到玩家「${q}」，检查游戏昵称是否正确`);

  // 精确匹配 > 前缀匹配 > 第一个候选
  const lower = q.toLowerCase();
  const pick = candidates.find((c) => c.nickname.toLowerCase() === lower)
    ?? candidates.find((c) => c.nickname.toLowerCase().startsWith(lower))
    ?? candidates[0];

  const profile = await fetchSummoner(pick.playerId, pick.nickname);
  const maxMatches = Math.max(0, Math.min(20, Number(options.maxMatches ?? DEFAULT_MAX_MATCHES) || DEFAULT_MAX_MATCHES));
  const width = Number(options.width ?? 900) || 900;

  const html = buildHtml(profile, { width, maxMatches });
  const buffer = await renderPng(html, { width, browserPath: options.browserPath });

  const safeName = String(profile.player?.nickname ?? pick.nickname).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  const file = path.join(cardDir(), `${safeName}-${Date.now()}.png`);
  fs.writeFileSync(file, buffer);

  const s = profile.summary ?? {};
  const matches = Array.isArray(profile.matches) ? profile.matches.slice(0, maxMatches) : [];
  return {
    ok: true,
    nickname: profile.player?.nickname ?? pick.nickname,
    playerId: pick.playerId,
    level: profile.player?.level ?? null,
    currentRank: rankedLabel(profile.rank?.segment),
    topRank: rankedLabel(profile.rank?.historicalSegment),
    currentSegment: profile.rank?.segment ?? null,
    topSegment: profile.rank?.historicalSegment ?? null,
    summary: {
      rounds: s.rounds ?? null,
      wins: s.wins ?? null,
      losses: s.losses ?? null,
      winRate: s.winRate ?? null,
      kda: s.kda ?? null,
      kd: s.kd ?? null,
      avgDamage: s.avgDamage ?? null,
      avgKill: s.avgKill ?? null,
      mvpRate: s.mvpRate ?? null,
      headshotRate: s.headshotRate ?? null,
    },
    matches: matches.length,
    recent: matches.map((m) => ({
      result: m.result,
      mode: m.modeLabel ?? m.mode ?? null,
      kda: `${num(m.kills)}/${num(m.deaths)}/${num(m.assists)}`,
      score: `${num(m.myScore)}:${num(m.opponentScore)}`,
    })),
    imagePath: file,
    imageBytes: buffer.length,
  };
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    nickname: { type: 'string' },
    playerId: { type: 'string' },
    level: { type: 'number' },
    currentRank: { type: 'string' },
    topRank: { type: 'string' },
    imagePath: { type: 'string' },
    imageBytes: { type: 'number' },
  },
};

const DEFINITION = {
  name: 'klbq_query',
  description:
    '查询卡拉彼丘（Strinova）玩家战绩。按游戏昵称在 dakanu.com 取数，'
    + '渲染一张包含排位段位（当前/历史最高）、总览、模式、角色、最近对局的长图，'
    + '图片写到本地并返回路径与关键数据摘要。'
    + '在 QQ 机器人等即时通讯通道里，拿到 imagePath 后应调用 present 把它声明为交付物，'
    + '图片会随本轮自动发送给用户。',
  parameters: {
    type: 'object',
    properties: {
      nickname: { type: 'string', description: '游戏昵称或 UID，例如 ahiahdiawh' },
      maxMatches: { type: 'number', description: `最近对局条数，0~20，默认 ${DEFAULT_MAX_MATCHES}` },
    },
    required: ['nickname'],
    additionalProperties: false,
  },
  output: {
    schema: OUTPUT_SCHEMA,
    render: (_args, value) => [{ type: 'text', text: summaryText(value) }],
  },
  // dsh-tools 的分派直接调 tool.execute(args, exec)；老宿主用 resolve。
  // 两个都挂上，避免出现「tool.execute is not a function」。
  async execute(args) {
    return runQueryTool(() => queryPlayer(args?.nickname, { maxMatches: args?.maxMatches }));
  },
  async resolve(args) {
    return runQueryTool(() => queryPlayer(args?.nickname, { maxMatches: args?.maxMatches }));
  },
};

const TEAMMATE_DEFAULT_LIMIT = 10;

/** 统一的错误兜底：工具不抛异常，只返回 ok:false。 */
async function runQueryTool(fn) {
  try {
    return await fn();
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * 组队（或敌对）胜率。数据在 profile.teamUps / profile.rivals，
 * 和战绩卡共用同一次取数，不用额外请求。
 */
export async function queryTeammates(nickname, options = {}) {
  const q = String(nickname ?? '').trim();
  if (!q) throw new Error('nickname 不能为空');

  const type = options.type === 'rival' ? 'rival' : 'team';
  const limit = Math.max(1, Math.min(30, Number(options.limit ?? TEAMMATE_DEFAULT_LIMIT) || TEAMMATE_DEFAULT_LIMIT));
  const width = Number(options.width ?? 900) || 900;

  const candidates = await searchPlayers(q);
  if (!candidates.length) throw new Error(`没找到玩家「${q}」，检查游戏昵称是否正确（玩家改过名的话要用新昵称）`);

  const lower = q.toLowerCase();
  const pick = candidates.find((c) => c.nickname.toLowerCase() === lower)
    ?? candidates.find((c) => c.nickname.toLowerCase().startsWith(lower))
    ?? candidates[0];

  const profile = await fetchSummoner(pick.playerId, pick.nickname);
  const relations = normalizeRelations(type === 'rival' ? profile.rivals : profile.teamUps, type)
    .sort((a, b) => b.games - a.games);

  if (!relations.length) {
    throw new Error(type === 'rival'
      ? `「${profile.player?.nickname ?? pick.nickname}」还没有读到敌对记录`
      : `「${profile.player?.nickname ?? pick.nickname}」还没有读到组队记录`);
  }

  const shown = relations.slice(0, limit);
  const html = buildTeamUpsHtml(profile, { width, limit, type });
  const buffer = await renderPng(html, { width, browserPath: options.browserPath });

  const safeName = String(profile.player?.nickname ?? pick.nickname).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  const file = path.join(cardDir(), `${safeName}-${type === 'rival' ? 'rival' : 'team'}-${Date.now()}.png`);
  fs.writeFileSync(file, buffer);

  return {
    ok: true,
    type,
    nickname: profile.player?.nickname ?? pick.nickname,
    playerId: pick.playerId,
    currentRank: rankedLabel(profile.rank?.segment),
    topRank: rankedLabel(profile.rank?.historicalSegment),
    count: shown.length,
    totalGames: shown.reduce((s, r) => s + r.games, 0),
    teammates: shown.map((r) => ({
      nickname: r.nickname ?? null,
      playerId: r.playerId ?? null,
      games: r.games,
      wins: r.wins,
      losses: r.losses,
      draws: r.draws,
      winRate: r.winRate,
    })),
    imagePath: file,
    imageBytes: buffer.length,
  };
}

const ROLES_DEFAULT_LIMIT = 10;

/**
 * 角色使用榜：按场次排序，含 K/D、均伤、最高击杀、胜率、场次。
 * 数据在 profile.roles，和战绩卡共用同一次取数。
 */
export async function queryRoles(nickname, options = {}) {
  const q = String(nickname ?? '').trim();
  if (!q) throw new Error('nickname 不能为空');

  const limit = Math.max(1, Math.min(30, Number(options.limit ?? ROLES_DEFAULT_LIMIT) || ROLES_DEFAULT_LIMIT));
  const width = Number(options.width ?? 900) || 900;

  const candidates = await searchPlayers(q);
  if (!candidates.length) throw new Error(`没找到玩家「${q}」，检查游戏昵称是否正确（玩家改过名的话要用新昵称）`);

  const lower = q.toLowerCase();
  const pick = candidates.find((c) => c.nickname.toLowerCase() === lower)
    ?? candidates.find((c) => c.nickname.toLowerCase().startsWith(lower))
    ?? candidates[0];

  const profile = await fetchSummoner(pick.playerId, pick.nickname);
  const all = (Array.isArray(profile.roles) ? profile.roles : []).filter((r) => r && Number(r.count) > 0);
  if (!all.length) throw new Error(`「${profile.player?.nickname ?? pick.nickname}」还没有读到角色记录`);

  const sorted = [...all].sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0));
  const shown = sorted.slice(0, limit);

  const html = buildRolesHtml(profile, { width, limit });
  const buffer = await renderPng(html, { width, browserPath: options.browserPath });

  const safeName = String(profile.player?.nickname ?? pick.nickname).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  const file = path.join(cardDir(), `${safeName}-roles-${Date.now()}.png`);
  fs.writeFileSync(file, buffer);

  return {
    ok: true,
    type: 'roles',
    nickname: profile.player?.nickname ?? pick.nickname,
    playerId: pick.playerId,
    currentRank: rankedLabel(profile.rank?.segment),
    topRank: rankedLabel(profile.rank?.historicalSegment),
    count: shown.length,
    totalGames: shown.reduce((sum, r) => sum + (Number(r.count) || 0), 0),
    roles: shown.map((r) => ({
      name: r.name ?? null,
      roleId: r.roleId ?? null,
      games: Number(r.count) || 0,
      wins: Number(r.wins) || 0,
      winRate: Number(r.winRate) || 0,
      kd: Number(r.kd) || 0,
      avgDamage: Math.round(Number(r.avgDamage) || 0),
      maxKill: Number(r.maxKill) || 0,
    })),
    imagePath: file,
    imageBytes: buffer.length,
  };
}

const TEAMMATE_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    type: { type: 'string' },
    nickname: { type: 'string' },
    playerId: { type: 'string' },
    currentRank: { type: 'string' },
    topRank: { type: 'string' },
    count: { type: 'number' },
    totalGames: { type: 'number' },
    imagePath: { type: 'string' },
    imageBytes: { type: 'number' },
  },
};

function teammateSummaryText(value) {
  if (!value?.ok) return `查询失败：${value?.error ?? '未知错误'}`;
  const isTeam = value.type !== 'rival';
  const lines = [
    `${value.nickname}　${isTeam ? '组队胜率' : '敌对胜率'}（${value.count} 位${isTeam ? '队友' : '对手'}，共 ${value.totalGames} 场）`,
    `段位：${value.currentRank}　历史最高：${value.topRank}`,
    `图片：${value.imagePath}`,
  ];
  const top = (value.teammates ?? []).slice(0, 5);
  if (top.length) {
    lines.push(isTeam ? '同队最多的几位：' : '交手最多的几位：');
    for (const t of top) {
      lines.push(`  ${t.nickname ?? t.playerId}　${t.games} 场 ${t.wins}胜${t.losses}负${t.draws ? `${t.draws}平` : ''}　胜率 ${pct(t.winRate)}`);
    }
  }
  return lines.join('\n');
}

const TEAMMATE_DEFINITION = {
  name: 'klbq_teammates',
  description:
    '查询卡拉彼丘（Strinova）玩家的组队胜率榜：列出和这名玩家一起打过的队友，'
    + '含同队场次、胜负平、对战胜率、最近一起赢过多久，并渲染成一张长图。'
    + '把 type 设为 rival 可以改看「敌对胜率」（经常排到的对手）。'
    + '在 QQ 机器人等即时通讯通道里，拿到 imagePath 后应调用 present 把它声明为交付物。',
  parameters: {
    type: 'object',
    properties: {
      nickname: { type: 'string', description: '游戏昵称或 UID' },
      limit: { type: 'number', description: `榜单人数 1~30，默认 ${TEAMMATE_DEFAULT_LIMIT}` },
      type: { type: 'string', enum: ['team', 'rival'], description: 'team=组队胜率（默认），rival=敌对胜率' },
    },
    required: ['nickname'],
    additionalProperties: false,
  },
  output: {
    schema: TEAMMATE_SCHEMA,
    render: (_args, value) => [{ type: 'text', text: teammateSummaryText(value) }],
  },
  async execute(args) {
    return runQueryTool(() => queryTeammates(args?.nickname, { limit: args?.limit, type: args?.type }));
  },
  async resolve(args) {
    return runQueryTool(() => queryTeammates(args?.nickname, { limit: args?.limit, type: args?.type }));
  },
};

const ROLES_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    type: { type: 'string' },
    nickname: { type: 'string' },
    playerId: { type: 'string' },
    currentRank: { type: 'string' },
    topRank: { type: 'string' },
    count: { type: 'number' },
    totalGames: { type: 'number' },
    imagePath: { type: 'string' },
    imageBytes: { type: 'number' },
  },
};

function rolesSummaryText(value) {
  if (!value?.ok) return `查询失败：${value?.error ?? '未知错误'}`;
  const lines = [
    `${value.nickname}　角色使用（${value.count} 个角色，共 ${value.totalGames} 场）`,
    `段位：${value.currentRank}　历史最高：${value.topRank}`,
    `图片：${value.imagePath}`,
  ];
  for (const r of (value.roles ?? []).slice(0, 6)) {
    lines.push(`  ${r.name ?? r.roleId}　${r.games} 场 ${pct(r.winRate)}　K/D ${r.kd.toFixed(2)}　均伤 ${r.avgDamage}`);
  }
  return lines.join('\n');
}

const ROLES_DEFINITION = {
  name: 'klbq_roles',
  description:
    '查卡拉彼丘（Strinova）玩家的「角色使用」榜：每个超弦体打了多少场、胜率、K/D、均伤、单场最高击杀，'
    + '按场次排序并渲染成一张长图。'
    + '在 QQ 机器人等即时通讯通道里，拿到 imagePath 后应调用 present 把它声明为交付物。',
  parameters: {
    type: 'object',
    properties: {
      nickname: { type: 'string', description: '游戏昵称或 UID' },
      limit: { type: 'number', description: `榜单人数 1~30，默认 ${ROLES_DEFAULT_LIMIT}` },
    },
    required: ['nickname'],
    additionalProperties: false,
  },
  output: {
    schema: ROLES_SCHEMA,
    render: (_args, value) => [{ type: 'text', text: rolesSummaryText(value) }],
  },
  async execute(args) {
    return runQueryTool(() => queryRoles(args?.nickname, { limit: args?.limit }));
  },
  async resolve(args) {
    return runQueryTool(() => queryRoles(args?.nickname, { limit: args?.limit }));
  },
};

export function apply(ctx, config = {}) {
  // 加载自检：插件装好了但没被 loader 挂上时，光看「没报错」分辨不出来。
  // 每次 apply 往临时目录追加一行，够判断 DSH 到底有没有把它载入。
  const marker = path.join(os.tmpdir(), 'dsh-klbq-plugin.log');
  const note = (msg) => {
    try { fs.appendFileSync(marker, `[${new Date().toISOString()}] ${msg}\n`); } catch { /* 自检写不进去不影响主流程 */ }
  };
  note('apply() 已执行');

  for (const def of [DEFINITION, TEAMMATE_DEFINITION, ROLES_DEFINITION]) {
    try {
      const dispose = ctx.tools.register(def);
      note(`${def.name} 注册成功`);
      ctx.effect(() => () => {
        try { dispose?.(); } catch { /* 卸载失败不该拖垮进程退出 */ }
      }, `dsh-klbq: ${def.name} tool`);
    } catch (error) {
      // 不抛出：插件挂不上也不该让 DSH 启动失败，但必须留下原因。
      note(`${def.name} 注册失败：${error?.message ?? error}`);
      ctx.logger?.warn?.(`dsh-klbq: ${def.name} 注册失败：${error?.message ?? error}`);
    }
  }

  // ── QQ 官方机器人通道适配 ──
  // dsh-qqbot 的 /klbq 不会命中它自己的命令表，最终作为普通消息进 agent，
  // 所以这里把「收到 /klbq 该怎么做」挂到 system prompt 上。
  try {
    const qqbotConfig = config?.integrations?.qqbot ?? {};
    if (qqbotConfig.promptInjection === false) {
      note('QQ 机器人适配：已按配置禁用');
    } else if (detectQQBot()) {
      const ok = installQQBotBridge(ctx, { logger: ctx.logger, prompt: qqbotConfig.prompt });
      note(`QQ 机器人适配：${ok ? '已挂载' : '挂载失败'}`);
    } else {
      note('QQ 机器人适配：未检测到 @tencent-connect/dsh-qqbot，跳过');
    }
  } catch (error) {
    note(`QQ 机器人适配异常：${error?.message ?? error}`);
    ctx.logger?.warn?.(`dsh-klbq: QQ 机器人适配异常：${error?.message ?? error}`);
  }
}
