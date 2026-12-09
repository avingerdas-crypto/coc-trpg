// 暗夜调查局 · COC 跑团平台服务器（零依赖：HTTP + Server-Sent Events）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dice = require('./lib/dice');
const store = require('./lib/store');
const COMMON = require('./scenarios/common');
const ZONE_HINTS = require('./scenarios/zone_hints');

const PORT = process.env.PORT || 7700;
const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
const SCEN = { short: require('./scenarios/short'), long: require('./scenarios/long') };
const DOCS = { short: require('./scenarios/docs_short'), long: require('./scenarios/docs_long') };
const FOG_W = 24, FOG_H = 16, FOG_N = FOG_W * FOG_H;
const DATA_DIR = process.env.COC_DATA_DIR ? path.resolve(process.env.COC_DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

let rooms = {};
const clients = {};   // roomId -> Set<{res,key}>
const history = {};   // roomId -> [snapshot]（撤回栈，仅内存）

const rid = (n = 6) => crypto.randomBytes(n).toString('hex');
const hash = (room, s) => crypto.createHash('sha256').update(room + '::' + String(s || '')).digest('hex');
const norm = s => String(s || '').trim().toLowerCase();
const roomCode = () => { let c; do { c = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join(''); } while (rooms[c]); return c; };
const COLORS = ['#a83a2c', '#3c6e91', '#4b7d4a', '#a87b2c', '#6e4a87', '#3f7f78', '#a85a2c', '#8c3b66', '#5d6d7e', '#4f8f7f'];
const clamp = (v, a, b) => isNaN(v) ? a : Math.max(a, Math.min(b, v));

// ---------- 剧本模板 → 房间内可编辑副本 ----------
function buildScenario(id) {
  const s = JSON.parse(JSON.stringify(SCEN[id]));
  const d = DOCS[id] || { reads: {}, items: [] };
  s.items = s.items.map(i => ({ ...i, cat: i.cat || '剧本', read: i.read || d.reads[i.id] }));
  s.items.push(...JSON.parse(JSON.stringify(d.items)));
  // 旧版"航海图"由新的地图道具替代
  if (id === 'long') s.items = s.items.filter(i => i.id !== 'chart');
  s.items.push(...JSON.parse(JSON.stringify(COMMON.items)));
  s.enemies = s.enemies.map(e => ({ ...e, cat: '剧本' }));
  s.enemies.push(...COMMON.enemies.map(e => ({ ...e, cat: '通用图鉴' })));
  s.npcs = s.npcs.map(n => ({ ...n, cat: n.cat || '剧本' }));
  s.version = 3;
  applyZoneHints(s, id);
  s.hv = 1;
  return s;
}
// 把「区域提示」挂到每个地块上；只挂一次，之后 KP 的改动不会被覆盖
function applyZoneHints(sc, scenId) {
  const H = ZONE_HINTS[scenId] || {};
  sc.maps.forEach(m => {
    const byName = H[m.id] || {};
    m.zones.forEach(z => {
      const r = byName[z.name] || {};
      z.hint = r.h || z.hint || '';
      z.items = r.i ? r.i.slice() : (Array.isArray(z.items) ? z.items : []);
      z.optional = r.o ? r.o.slice() : (Array.isArray(z.optional) ? z.optional : []);
      z.checks = r.c ? r.c.slice() : (Array.isArray(z.checks) ? z.checks : []);
      z.npcs = r.n ? r.n.slice() : (Array.isArray(z.npcs) ? z.npcs : []);
      z.enemies = r.e ? r.e.slice() : (Array.isArray(z.enemies) ? z.enemies : []);
      z.timing = r.t || z.timing || '';
      if (z.memo == null) z.memo = '';
    });
  });
}
function S(room) {
  if (!room.scen || room.scen.version !== 3) room.scen = buildScenario(room.scenarioId);
  if (room.scen.hv !== 1) { applyZoneHints(room.scen, room.scenarioId); room.scen.hv = 1; }
  return room.scen;
}
function findItem(s, id) { return s.items.find(i => i.id === id); }

// ---------- 存档 ----------
const saveTimers = {};
function persist(room, now) {
  clearTimeout(saveTimers[room.id]);
  room.updated = Date.now();
  const run = () => store.save(room).catch(e => console.error('存档失败', room.id, e.message));
  if (now) return run();
  saveTimers[room.id] = setTimeout(run, 1200);
}

// ---------- 迷雾 ----------
function fogOf(room, mapId) {
  if (!room.fog) room.fog = {};
  if (!room.fog[mapId] || room.fog[mapId].length !== FOG_N) room.fog[mapId] = '0'.repeat(FOG_N);
  return room.fog[mapId];
}
function cellOf(x, y) { return Math.min(FOG_H - 1, Math.floor(y / 100 * FOG_H)) * FOG_W + Math.min(FOG_W - 1, Math.floor(x / 100 * FOG_W)); }
function rectCells(r) {
  const out = [];
  const x0 = Math.floor(r[0] / 100 * FOG_W), y0 = Math.floor(r[1] / 100 * FOG_H);
  const x1 = Math.ceil((r[0] + r[2]) / 100 * FOG_W), y1 = Math.ceil((r[1] + r[3]) / 100 * FOG_H);
  for (let y = Math.max(0, y0); y < Math.min(FOG_H, y1); y++) for (let x = Math.max(0, x0); x < Math.min(FOG_W, x1); x++) out.push(y * FOG_W + x);
  return out;
}
function revealSpawn(room, m) {
  const sp = m.spawn || [45, 18];
  const z = m.zones.find(z => z.rect && sp[0] >= z.rect[0] && sp[0] <= z.rect[0] + z.rect[2] && sp[1] >= z.rect[1] && sp[1] <= z.rect[1] + z.rect[3]);
  setCells(room, m.id, z ? rectCells(z.rect) : [cellOf(sp[0], sp[1])], true);
}
function setCells(room, mapId, cells, val) {
  const a = fogOf(room, mapId).split('');
  cells.forEach(c => { if (c >= 0 && c < FOG_N) a[c] = val ? '1' : '0'; });
  room.fog[mapId] = a.join('');
}

// 从敌人 KP 资料的纯文本里解析最大 HP（如 "STR 55 … · HP 11 · DB 0"）
function enemyHP(def) {
  const m = def && /HP\s*(\d+)/i.exec(String(def.kp || ''));
  return clamp(m ? +m[1] : 10, 1, 999);
}

// ---------- 视图过滤 ----------
function publicScenario(s, isKP, me) {
  const owned = new Set(me ? me.inv : []);
  // 玩家只拿到自己持有物品的阅读正文；其余物品不含 kp/lore/read/reveals
  const items = isKP ? s.items : s.items.map(({ kp, lore, read, reveals, ...r }) => (owned.has(r.id) && read ? { ...r, readable: true, read } : r));
  return {
    id: s.id, title: s.title, subtitle: s.subtitle, era: s.era, intro: s.intro, cover: s.cover,
    maps: s.maps.map(m => ({ id: m.id, name: m.name, img: m.img, zones: isKP ? m.zones : [] })),
    items: items.map(i => isKP ? { ...i, readable: !!i.read } : i),
    npcs: isKP ? s.npcs : [], enemies: isKP ? s.enemies : [], startItems: isKP ? (s.startItems || []) : undefined
  };
}
function playerOf(room, key) { return Object.values(room.players).find(p => p.key === key); }
function viewFor(room, key) {
  const isKP = key === room.kpKey;
  const me = isKP ? null : playerOf(room, key);
  // 覆盖恢复后，存档里可能没有这个在线的玩家；明确告知前端重新登录，避免崩溃
  if (!isKP && !me) return { room: { id: room.id }, me: { role: 'expired' } };
  const fog = fogOf(room, room.mapId);
  const players = Object.values(room.players).map(p => ({
    id: p.id, name: p.name, color: p.color, char: p.char, online: isOnline(room, p.key),
    inv: (isKP || (me && me.id === p.id)) ? p.inv : undefined
  }));
  // 遭遇追踪：玩家只拿到可见敌人 token 的公开字段；KP 额外拿到 refId 用于关联完整档案
  const visibleTokens = room.tokens.filter(t => isKP || (!t.hidden && (t.kind === 'pc' || (t.mapId === room.mapId && fog[cellOf(t.x, t.y)] === '1'))));
  const encounters = visibleTokens.filter(t => t.kind === 'enemy').map(t => {
    const def = S(room).enemies.find(e => e.id === t.refId);
    const base = {
      id: t.id, label: t.label, img: t.img, mapId: t.mapId, hidden: !!t.hidden,
      hp: t.hp || 0, hpMax: t.hpMax || enemyHP(def),
      desc: def ? String(def.desc || '').slice(0, 300) : '',
      tag: def ? String(def.tag || '').slice(0, 16) : '',
      status: Array.isArray(t.status) ? t.status : [], active: room.activeEnemy === t.id
    };
    return isKP ? { ...base, refId: t.refId } : base;
  });
  return {
    room: { id: room.id, kpName: room.kpName, mapId: room.mapId, clock: room.clock, scenarioId: room.scenarioId, fogW: FOG_W, fogH: FOG_H, storage: store.kind, needCode: !!room.joinCode, updated: room.updated || room.created || 0 },
    me: isKP ? { role: 'kp', name: room.kpName } : { role: 'player', id: me.id, name: me.name, color: me.color },
    scenario: publicScenario(S(room), isKP, me),
    players,
    fog: isKP ? room.fog : { [room.mapId]: fog },
    tokens: visibleTokens,
    encounters,
    messages: room.messages.filter(m => visible(m, isKP, me)).map(m => m.hidden && !isKP && (!me || m.pid !== me.id) ? mask(m) : m),
    canUndo: isKP ? (history[room.id] || []).length : 0
  };
}
function visible(m, isKP, me) { return isKP || !m.hidden || (me && m.pid === me.id) || m.kind === 'dice' || m.kind === 'check'; }
function mask(m) { return { id: m.id, t: m.t, kind: 'system', text: `${m.name || ''} 进行了一次暗骰……` }; }
function isOnline(room, key) { return [...(clients[room.id] || [])].some(c => c.key === key); }

// ---------- 推送 ----------
function send(res, ev, data) { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { } }
function broadcastFull(room) {
  (clients[room.id] || new Set()).forEach(c => send(c.res, 'full', viewFor(room, c.key)));
  persist(room);
}
function broadcastMsg(room, msg) {
  (clients[room.id] || new Set()).forEach(c => {
    const isKP = c.key === room.kpKey; const me = playerOf(room, c.key);
    if (!msg.hidden || isKP || (me && me.id === msg.pid)) send(c.res, 'msg', msg);
    else send(c.res, 'msg', mask(msg));
  });
}
function broadcastEvent(room, ev, data, onlyPlayers) { (clients[room.id] || new Set()).forEach(c => { if (!onlyPlayers || c.key !== room.kpKey) send(c.res, ev, data); }); }

// ---------- 撤回 ----------
function snapshot(room) {
  const h = history[room.id] = history[room.id] || [];
  h.push(JSON.stringify({ tokens: room.tokens, messages: room.messages, players: room.players, mapId: room.mapId, clock: room.clock, fog: room.fog, scen: room.scen, activeEnemy: room.activeEnemy || '' }));
  if (h.length > 40) h.shift();
}
function undo(room) {
  const s = (history[room.id] || []).pop();
  if (!s) return false;
  const o = JSON.parse(s); const keep = room.players;
  Object.assign(room, { tokens: o.tokens, messages: o.messages, mapId: o.mapId, clock: o.clock, fog: o.fog, activeEnemy: o.activeEnemy || '' });
  if (o.scen) room.scen = o.scen;
  for (const id in keep) { if (o.players[id]) { o.players[id].key = keep[id].key; o.players[id].pass = keep[id].pass; } else o.players[id] = keep[id]; }
  room.players = o.players;
  return true;
}
function addMsg(room, m) {
  const msg = { id: rid(4), t: Date.now(), ...m };
  room.messages.push(msg);
  if (room.messages.length > 600) room.messages.shift();
  broadcastMsg(room, msg); persist(room);
  return msg;
}

// ---------- 角色卡技能查找 ----------
function charSkill(char, name) {
  if (!char) return null;
  const attrs = { 力量: 'STR', 体质: 'CON', 体型: 'SIZ', 敏捷: 'DEX', 外貌: 'APP', 智力: 'INT', 灵感: 'INT', 意志: 'POW', 教育: 'EDU', 知识: 'EDU', 幸运: 'LUK', 运气: 'LUK', 理智: 'SAN', SAN: 'SAN', san: 'SAN' };
  const alias = { 侦察: '侦查', 图书馆: '图书馆使用', 图书: '图书馆使用', 克苏鲁: '克苏鲁神话', 神话: '克苏鲁神话', 斗殴: '格斗(斗殴)', 格斗: '格斗(斗殴)', 手枪: '射击(手枪)', 步枪: '射击(步枪/霰弹枪)', 霰弹枪: '射击(步枪/霰弹枪)', 开锁: '锁匠', 撬锁: '锁匠', 急救术: '急救', 心理: '心理学' };
  const up = name.toUpperCase();
  if (['STR', 'CON', 'SIZ', 'DEX', 'APP', 'INT', 'POW', 'EDU'].includes(up)) return char.attrs[up];
  if (up === 'LUK') return char.luck;
  if (attrs[name]) { const k = attrs[name]; return k === 'SAN' ? char.san : k === 'LUK' ? char.luck : char.attrs[k]; }
  const n = alias[name] || name;
  if (char.skills && char.skills[n] != null) return char.skills[n];
  const found = Object.keys(char.skills || {}).find(k => k.includes(n) || n.includes(k));
  return found ? char.skills[found] : null;
}

// ---------- 聊天 & 指令 ----------
function handleChat(room, actor, text, mode) {
  text = String(text || '').trim().slice(0, 4000);
  if (!text) return;
  const base = { pid: actor.id, name: actor.charName, color: actor.color, role: actor.role };
  const cmd = text.match(/^[.。](\w+)\s*([\s\S]*)$/);
  if (!cmd) {
    let kind = ['say', 'act', 'ooc'].includes(mode) ? mode : 'say';
    if (mode === 'narrate' && actor.isKP) kind = 'story';
    snapshot(room); addMsg(room, { ...base, kind, text }); return;
  }
  const c = cmd[1].toLowerCase(); let arg = cmd[2].trim();
  const char = actor.char;
  try {
    if (c === 'r' || c === 'rh') {
      const hidden = c === 'rh';
      const first = arg.split(/\s+/)[0] || '';
      const isExpr = /^([0-9dD%+\-*/()xX]|DB|db)+$/.test(first);
      const expr = isExpr ? first : '1d100';
      const reason = isExpr ? arg.slice(first.length).trim() : arg;
      const r = dice.roll(expr.replace(/db/gi, `(${char ? char.db || '0' : '0'})`));
      snapshot(room);
      addMsg(room, { ...base, kind: 'dice', hidden, text: `${reason ? '因【' + reason + '】' : ''}掷骰 ${expr} = ${r.total}`, detail: r.detail });
    } else if (/^r[abp]\d?h?$/.test(c) || c === 'rc' || c === 'rch') {
      const hidden = c.endsWith('h');
      let bonus = 0, penalty = 0;
      const bp = c.match(/^r([bp])(\d)?/);
      if (bp) { if (bp[1] === 'b') bonus = +(bp[2] || 1); else penalty = +(bp[2] || 1); }
      let diff = 1;
      if (/^困难/.test(arg)) { diff = 2; arg = arg.replace(/^困难/, ''); }
      else if (/^极难/.test(arg)) { diff = 5; arg = arg.replace(/^极难/, ''); }
      const mm = arg.match(/^(.+?)\s*(\d+)?$/);
      if (!mm) throw new Error('格式：.ra 技能名 [数值]');
      const skill = mm[1].trim();
      const val = mm[2] != null ? +mm[2] : charSkill(char, skill);
      if (val == null) throw new Error(`角色卡中没有技能「${skill}」，请写成 .ra ${skill} 50`);
      const r = dice.check(val, { bonus, penalty, diff });
      snapshot(room);
      addMsg(room, { ...base, kind: 'check', hidden, level: r.level, text: `${skill}${diff === 2 ? '（困难）' : diff === 5 ? '（极难）' : ''} 检定：D100=${r.roll}/${val} 【${r.label}】`, detail: r.detail });
    } else if (c === 'sc') {
      const mm = arg.match(/^([^/\s]+)\/([^\s]+)\s*(\d+)?/);
      if (!mm) throw new Error('格式：.sc 成功损失/失败损失，例如 .sc 1/1d6');
      const san = mm[3] != null ? +mm[3] : (char ? char.san : null);
      if (san == null) throw new Error('需要角色卡，或在末尾写当前理智值');
      const r = dice.check(san, {});
      const ok = r.success;
      const lossExpr = ok ? mm[1] : mm[2];
      const loss = r.level === 'fumble' ? dice.max(lossExpr) : dice.roll(lossExpr).total;
      const after = Math.max(0, san - loss);
      snapshot(room);
      if (char && mm[3] == null) char.san = after;
      let extra = '';
      if (loss >= 5) extra = ' ⚠ 单次损失≥5：请进行智力检定（.ra 智力），成功则陷入临时疯狂！';
      if (after === 0) extra = ' ☠ 理智归零——永久疯狂。';
      addMsg(room, { ...base, kind: 'check', level: ok ? 'success' : 'fail', text: `理智检定 D100=${r.roll}/${san} 【${ok ? '成功' : r.level === 'fumble' ? '大失败' : '失败'}】 损失 ${lossExpr}=${loss}，理智 ${san}→${after}${extra}`, detail: r.detail });
      broadcastFull(room);
    } else if (c === 'en') {
      const skill = arg.replace(/\s*\d+$/, '').trim();
      const val = /\d+$/.test(arg) ? +arg.match(/\d+$/)[0] : charSkill(char, skill);
      if (val == null) throw new Error('未找到技能');
      const roll = dice.d(100);
      snapshot(room);
      if (roll > val || roll > 95) {
        const g = dice.d(10);
        if (char && char.skills[skill] != null) char.skills[skill] += g;
        addMsg(room, { ...base, kind: 'check', level: 'success', text: `${skill} 成长检定 D100=${roll}/${val} → 成长！+1D10=${g}，${skill} ${val + g}` });
        broadcastFull(room);
      } else addMsg(room, { ...base, kind: 'check', level: 'fail', text: `${skill} 成长检定 D100=${roll}/${val} → 未成长` });
    } else if (c === 'coc') {
      const s = () => dice.roll('3d6').total * 5, s2 = () => dice.roll('2d6+6').total * 5;
      const o = { 力量: s(), 体质: s(), 体型: s2(), 敏捷: s(), 外貌: s(), 智力: s2(), 意志: s(), 教育: s2(), 幸运: s() };
      snapshot(room);
      addMsg(room, { ...base, kind: 'dice', text: `COC7 属性：${Object.entries(o).map(([k, v]) => k + v).join(' ')}（总和${Object.values(o).reduce((a, b) => a + b, 0) - o.幸运}，不含幸运）` });
    } else if (c === 'ti' || c === 'li') {
      const tbl = c === 'ti' ? dice.TI : dice.LI; const i = dice.d(10) - 1;
      snapshot(room);
      addMsg(room, { ...base, kind: 'check', level: 'fail', text: `${c === 'ti' ? '临时疯狂·即时症状' : '临时疯狂·总结症状'} 1D10=${i + 1}：${tbl[i]}，持续 1D10=${dice.d(10)} ${c === 'ti' ? '轮' : '小时'}` });
    } else if (c === 'help') {
      addMsg(room, { ...base, kind: 'system', hidden: true, text: '指令：.r 3d6+2 原因 | .rh 暗骰 | .ra 侦查 [值] | .ra 困难侦查 | .rb/.rp 奖励/惩罚骰（.rb2）| .rah 暗检定 | .sc 1/1d6 | .en 技能 | .coc | .ti/.li' });
    } else throw new Error('未知指令，输入 .help 查看');
  } catch (e) {
    addMsg(room, { ...base, kind: 'system', hidden: true, text: '⚠ ' + e.message });
  }
}

function actorOf(room, key) {
  if (key && key === room.kpKey) return { id: 'kp', role: 'kp', name: room.kpName, charName: 'KP · ' + room.kpName, color: '#e0b44c', isKP: true };
  const p = playerOf(room, key);
  if (!p) return null;
  return { id: p.id, role: 'player', name: p.name, charName: p.char ? p.char.name : p.name, color: p.color, char: p.char, p };
}

function placeNewPC(room, pid) {
  const p = room.players[pid];
  const n = room.tokens.filter(t => t.kind === 'pc').length;
  const sc = S(room);
  const m = sc.maps.find(m => m.id === room.mapId);
  const sp = (m && m.spawn) || [45, 18];
  room.tokens.push({ id: 'pc_' + pid, kind: 'pc', owner: pid, label: p.char.name, img: p.char.avatar, color: p.color, mapId: room.mapId, x: sp[0] + (n % 4) * 4, y: sp[1] + Math.floor(n / 4) * 6, pos: {} });
  if (m) revealSpawn(room, m); // 出生点所在区域自动揭示
}

function doAction(room, key, a) {
  const actor = actorOf(room, key);
  if (!actor) throw new Error('身份无效，请重新进入房间');
  const kpOnly = () => { if (!actor.isKP) throw new Error('只有 KP 可以执行此操作'); };
  const sc = S(room);
  const pname = p => p.char ? p.char.name : p.name;
  switch (a.type) {
    case 'chat': return handleChat(room, actor, a.text, a.mode);
    case 'char.save': {
      const pid = actor.isKP ? a.pid : actor.id;
      const p = room.players[pid]; if (!p) throw new Error('无此玩家');
      snapshot(room);
      const first = !p.char;
      p.char = sanitizeChar(a.char);
      if (first) {
        (sc.startItems || []).forEach(i => p.inv.push(i));
        placeNewPC(room, pid);
        addMsg(room, { kind: 'system', text: `调查员「${p.char.name}」（${p.char.occupation || '无职业'}）加入了调查。` });
      } else {
        const t = room.tokens.find(t => t.id === 'pc_' + pid); if (t) { t.label = p.char.name; t.img = p.char.avatar; }
      }
      return broadcastFull(room);
    }
    case 'avatar.set': {
      const pid = actor.isKP ? a.pid : actor.id; const p = room.players[pid];
      if (!p || !p.char) throw new Error('请先建卡');
      const av = cleanAvatar(a.avatar); if (!av) throw new Error('头像格式无效');
      p.char.avatar = av;
      const t = room.tokens.find(t => t.id === 'pc_' + pid); if (t) t.img = av;
      return broadcastFull(room);
    }
    case 'token.move': {
      const t = room.tokens.find(t => t.id === a.id); if (!t) return;
      if (!actor.isKP && t.owner !== actor.id) throw new Error('只能移动自己的棋子');
      snapshot(room);
      t.x = clamp(+a.x, 0, 100); t.y = clamp(+a.y, 0, 100);
      if (t.pos) t.pos[t.mapId] = { x: t.x, y: t.y };
      return broadcastFull(room);
    }
    case 'token.add': {
      kpOnly(); snapshot(room);
      const kind = a.kind === 'enemy' ? 'enemy' : a.kind === 'item' ? 'item' : 'npc';
      const t = { id: 'tk_' + rid(4), kind, refId: a.refId, label: String(a.label || '?').slice(0, 30), img: String(a.img || '').startsWith('/assets/') ? a.img : '', color: kind === 'enemy' ? '#8b0000' : '#555', mapId: room.mapId, x: clamp(+a.x || 50, 0, 100), y: clamp(+a.y || 50, 0, 100), hidden: !!a.hidden };
      if (kind === 'enemy') {
        const def = sc.enemies.find(e => e.id === a.refId);
        const hp = enemyHP(def);
        t.hpMax = hp; t.hp = hp; t.status = [];
      }
      room.tokens.push(t);
      return broadcastFull(room);
    }
    case 'token.hp': {
      kpOnly(); const t = room.tokens.find(x => x.id === a.id && x.kind === 'enemy'); if (!t) return;
      snapshot(room);
      const max = t.hpMax || enemyHP(sc.enemies.find(e => e.id === t.refId));
      const before = t.hp || 0;
      if (a.delta != null) t.hp = clamp(before + clamp(+a.delta, -999, 999), 0, max);
      else if (a.hp != null) t.hp = clamp(+a.hp, 0, max);
      else if (a.full) t.hp = max;
      if (a.note && t.hp !== before) addMsg(room, { kind: 'system', text: a.note });
      return broadcastFull(room);
    }
    case 'token.status': {
      kpOnly(); const t = room.tokens.find(x => x.id === a.id && x.kind === 'enemy'); if (!t) return;
      snapshot(room);
      t.status = Array.isArray(t.status) ? t.status : [];
      const text = String(a.text || '').slice(0, 12);
      if (a.remove) t.status = t.status.filter(s => s !== text);
      else if (text && t.status.length < 8 && !t.status.includes(text)) t.status.push(text);
      return broadcastFull(room);
    }
    case 'token.turn': {
      kpOnly(); const t = room.tokens.find(x => x.id === a.id && x.kind === 'enemy'); if (!t) return;
      snapshot(room);
      const on = room.activeEnemy === a.id;
      room.activeEnemy = on ? '' : a.id;
      return broadcastFull(room);
    }
    case 'token.update': {
      kpOnly(); const t = room.tokens.find(t => t.id === a.id); if (!t) return; snapshot(room);
      if (a.hidden != null) t.hidden = !!a.hidden;
      if (a.label != null) t.label = String(a.label).slice(0, 30);
      return broadcastFull(room);
    }
    case 'token.remove': { kpOnly(); snapshot(room); room.tokens = room.tokens.filter(t => t.id !== a.id); return broadcastFull(room); }
    case 'map.set': {
      kpOnly(); const m = sc.maps.find(m => m.id === a.mapId); if (!m) return;
      snapshot(room); room.mapId = m.id; let n = 0;
      if (/^0+$/.test(fogOf(room, m.id))) revealSpawn(room, m); // 首次进入：揭示入口区域
      room.tokens.filter(t => t.kind === 'pc').forEach(t => {
        if (!t.pos) t.pos = {};
        t.pos[t.mapId] = { x: t.x, y: t.y }; t.mapId = m.id;
        const sp = m.spawn || [45, 18];
        const p = t.pos[m.id] || { x: sp[0] + (n % 4) * 4, y: sp[1] + Math.floor(n / 4) * 6 }; n++;
        t.x = p.x; t.y = p.y;
      });
      addMsg(room, { kind: 'system', text: `场景切换：${m.name}` });
      return broadcastFull(room);
    }
    case 'fog.cells': {
      kpOnly(); snapshot(room);
      const cells = (Array.isArray(a.cells) ? a.cells : []).slice(0, FOG_N).map(Number);
      setCells(room, a.mapId || room.mapId, cells, !!a.reveal);
      return broadcastFull(room);
    }
    case 'fog.zone': {
      kpOnly(); const m = sc.maps.find(m => m.id === (a.mapId || room.mapId)); const z = m && m.zones[+a.index];
      if (!z || !z.rect) throw new Error('该区域没有设定范围');
      snapshot(room); setCells(room, m.id, rectCells(z.rect), !!a.reveal);
      if (a.reveal && a.announce) addMsg(room, { kind: 'system', text: `迷雾散去：${z.name.replace(/^[\w\d]+\s/, '')}` });
      return broadcastFull(room);
    }
    case 'fog.all': {
      kpOnly(); snapshot(room); fogOf(room, room.mapId); room.fog[room.mapId] = (a.reveal ? '1' : '0').repeat(FOG_N); return broadcastFull(room);
    }
    case 'show': {
      kpOnly();
      const list = { npc: sc.npcs, enemy: sc.enemies, item: sc.items }[a.kind] || [];
      const o = list.find(x => x.id === a.refId); if (!o) return;
      snapshot(room);
      addMsg(room, { kind: 'show', name: 'KP · ' + room.kpName, role: 'kp', color: '#e0b44c', text: `展示：${o.name}`, img: o.img, desc: o.desc || '' });
      broadcastEvent(room, 'show', { kind: a.kind, name: o.name, img: o.img, desc: o.desc || '' }, true);
      return broadcastFull(room);
    }
    case 'item.give': {
      kpOnly();
      const it = findItem(sc, a.itemId); if (!it) throw new Error('无此道具');
      const targets = a.pid === '*' ? Object.values(room.players).filter(p => p.char) : [room.players[a.pid]].filter(Boolean);
      if (!targets.length) throw new Error('没有可发放的玩家');
      snapshot(room);
      targets.forEach(p => p.inv.push(it.id));
      addMsg(room, { kind: 'system', text: `${targets.map(pname).join('、')} 获得了【${it.name}】${it.read ? '（可阅读）' : ''}` });
      applyReveals(room, sc, it);
      return broadcastFull(room);
    }
    case 'item.remove': {
      kpOnly(); const p = room.players[a.pid]; if (!p) return; snapshot(room);
      const id = p.inv.splice(+a.index, 1)[0]; const it = findItem(sc, id);
      addMsg(room, { kind: 'system', text: `${pname(p)} 失去了道具【${it ? it.name : id}】` });
      return broadcastFull(room);
    }
    case 'item.pass': {
      const from = actor.isKP ? room.players[a.from] : actor.p; const to = room.players[a.pid];
      if (!from || !to || from === to) return; const id = from.inv[+a.index]; if (!id) return;
      snapshot(room); from.inv.splice(+a.index, 1); to.inv.push(id);
      const it = findItem(sc, id);
      addMsg(room, { kind: 'system', text: `${pname(from)} 把【${it ? it.name : id}】交给了 ${pname(to)}` });
      return broadcastFull(room);
    }
    case 'stat.set': {
      kpOnly(); const p = room.players[a.pid]; if (!p || !p.char) return; snapshot(room);
      if (['hp', 'mp', 'san', 'luck'].includes(a.field)) p.char[a.field] = clamp(Math.round(+a.value), 0, 99);
      return broadcastFull(room);
    }
    case 'clock.set': {
      kpOnly(); snapshot(room); room.clock = String(a.text || '').slice(0, 40);
      addMsg(room, { kind: 'clock', text: room.clock });
      return broadcastFull(room);
    }
    case 'room.setcode': {
      // KP 随时设置 / 取消「房间口令」；只影响新加入的参加者
      kpOnly(); snapshot(room);
      const c = String(a.code || '').trim();
      if (c && c.length < 3) throw new Error('房间口令至少 3 个字符（留空即取消）');
      room.joinCode = c ? hash(room.id, c) : '';
      return broadcastFull(room);
    }
    case 'msg.delete': { kpOnly(); snapshot(room); room.messages = room.messages.filter(m => m.id !== a.id); return broadcastFull(room); }
    case 'undo': { kpOnly(); if (!undo(room)) throw new Error('没有可以撤回的操作（服务器重启后撤回记录会清空）'); return broadcastFull(room); }
    case 'kick': { kpOnly(); snapshot(room); delete room.players[a.pid]; room.tokens = room.tokens.filter(t => t.owner !== a.pid); return broadcastFull(room); }
    case 'doc.share': {
      const it = findItem(sc, a.itemId); if (!it || !it.read) throw new Error('该道具不可阅读');
      if (!actor.isKP && !actor.p.inv.includes(it.id)) throw new Error('你没有这份资料');
      snapshot(room);
      addMsg(room, { kind: 'doc', pid: actor.id, name: actor.charName, color: actor.color, role: actor.role, itemId: it.id, text: it.read.title, meta: it.read.meta || '', body: it.read.body, img: it.img });
      return;
    }
    case 'zone.save': {
      // KP 在「区域提示卡」里编辑提示、绑定道具与备忘；只作用于本房间
      kpOnly();
      const m = sc.maps.find(x => x.id === (a.mapId || room.mapId));
      const z = m && m.zones[+a.index];
      if (!z) throw new Error('区域不存在');
      snapshot(room); patchZone(sc, z, a.patch || {});
      return broadcastFull(room);
    }
    case 'zone.give': {
      // 一键把某区域的绑定 / 可选道具发给指定玩家或全员
      kpOnly();
      const ids = Array.isArray(a.itemIds) ? a.itemIds.slice(0, 30) : [];
      const its = ids.map(id => findItem(sc, id)).filter(Boolean);
      if (!its.length) throw new Error('没有可发放的道具');
      const targets = a.pid === '*' ? Object.values(room.players).filter(p => p.char) : [room.players[a.pid]].filter(Boolean);
      if (!targets.length) throw new Error('没有可发放的玩家');
      snapshot(room);
      targets.forEach(p => its.forEach(it => p.inv.push(it.id)));
      addMsg(room, { kind: 'system', text: `${targets.map(pname).join('、')} 获得了 ${its.length} 件物品：${its.map(i => i.name).join('、')}` });
      its.forEach(it => applyReveals(room, sc, it));
      return broadcastFull(room);
    }
    case 'admin.save': { kpOnly(); snapshot(room); adminSave(room, sc, a); return broadcastFull(room); }
    case 'admin.delete': {
      kpOnly(); const list = adminList(sc, a.kind); const i = list.findIndex(x => x.id === a.id);
      if (i < 0) throw new Error('未找到条目');
      if (a.kind === 'map' && sc.maps.length <= 1) throw new Error('至少保留一张地图');
      snapshot(room); list.splice(i, 1);
      if (a.kind === 'map' && room.mapId === a.id) room.mapId = sc.maps[0].id;
      return broadcastFull(room);
    }
    case 'admin.meta': {
      kpOnly(); snapshot(room);
      ['title', 'subtitle', 'era', 'intro'].forEach(k => { if (a[k] != null) sc[k] = String(a[k]).slice(0, k === 'intro' ? 4000 : 80); });
      if (Array.isArray(a.startItems)) sc.startItems = a.startItems.filter(id => findItem(sc, id)).slice(0, 20);
      return broadcastFull(room);
    }
    case 'admin.reset': {
      kpOnly(); snapshot(room); room.scen = buildScenario(room.scenarioId);
      return broadcastFull(room);
    }
    default: throw new Error('未知操作');
  }
}

// ---------- 地图道具：发放即揭示 ----------
function applyReveals(room, sc, it) {
  if (!Array.isArray(it.reveals)) return;
  const names = [];
  it.reveals.forEach(r => {
    const m = sc.maps.find(m => m.id === r.map); if (!m) return;
    (r.zones || []).forEach(i => { const z = m.zones[i]; if (z && z.rect) { setCells(room, m.id, rectCells(z.rect), true); } });
    names.push(m.name);
  });
  if (names.length) addMsg(room, { kind: 'system', text: `借助【${it.name}】，${names.join('、')} 的部分区域已在地图上标出。` });
}

// ---------- KP 后台：编辑剧本设定 ----------
function adminList(sc, kind) {
  const l = { item: sc.items, npc: sc.npcs, enemy: sc.enemies, map: sc.maps }[kind];
  if (!l) throw new Error('未知类型');
  return l;
}
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const strArr = (v, n, max) => Array.isArray(v) ? v.slice(0, max).map(x => str(x, n)).filter(Boolean) : null;
function hintFields(sc, p, old) {
  old = old || {};
  const pick = (v, fb) => v == null ? fb : str(v, 4000);
  const ids = (v, fb, list) => Array.isArray(v)
    ? [...new Set(v.slice(0, 30))].filter(id => list.find(x => x.id === id))
    : fb;
  return {
    hint: pick(p.hint, old.hint || ''),
    timing: pick(p.timing, old.timing || ''),
    memo: pick(p.memo, old.memo || ''),
    checks: strArr(p.checks, 300, 20) || (old.checks || []),
    items: ids(p.items, old.items || [], sc.items),
    optional: ids(p.optional, old.optional || [], sc.items),
    npcs: ids(p.npcs, old.npcs || [], sc.npcs),
    enemies: ids(p.enemies, old.enemies || [], sc.enemies)
  };
}
function patchZone(sc, z, p) {
  Object.assign(z, hintFields(sc, p, z));
  if (p.note != null) z.note = str(p.note, 2000);
  if (p.diff != null) z.diff = str(p.diff, 12);
}
function cleanImg(v, fallback) {
  v = String(v || '');
  if ((v.startsWith('/assets/') || v.startsWith('/uploads/')) && !v.includes('..')) return v;
  return fallback || '';
}
function adminSave(room, sc, a) {
  const list = adminList(sc, a.kind);
  const d = a.data || {};
  let o = list.find(x => x.id === a.id);
  const isNew = !o;
  if (isNew) { o = { id: (a.kind === 'map' ? 'm_' : a.kind === 'npc' ? 'n_' : a.kind === 'enemy' ? 'e_' : 'i_') + rid(3) }; list.push(o); }
  if (a.kind === 'map') {
    o.name = str(d.name || o.name || '新地图', 40);
    o.img = cleanImg(d.img, o.img || '/assets/ui/paper.jpg');
    o.spawn = Array.isArray(d.spawn) ? [clamp(+d.spawn[0], 0, 100), clamp(+d.spawn[1], 0, 100)] : (o.spawn || [50, 50]);
    if (Array.isArray(d.zones)) {
      const prev = o.zones || [];
      o.zones = d.zones.slice(0, 60).map((z, i) => ({
        name: str(z.name, 40), diff: str(z.diff, 12), note: str(z.note, 2000),
        x: clamp(+z.x, 0, 100), y: clamp(+z.y, 0, 100),
        rect: Array.isArray(z.rect) && z.rect.length === 4 ? z.rect.map(v => clamp(+v, 0, 100)) : undefined,
        ...hintFields(sc, z, prev.find(p => p.name === str(z.name, 40)) || prev[i])
      }));
    }
    if (!o.zones) o.zones = [];
    fogOf(room, o.id);
    return o;
  }
  o.name = str(d.name || o.name || '未命名', 40);
  o.img = cleanImg(d.img, o.img || '/assets/common/d_page.jpg');
  o.desc = str(d.desc, 600);
  o.kp = str(d.kp, 3000);
  o.cat = str(d.cat || o.cat || '自定义', 12);
  if (a.kind === 'npc' || a.kind === 'enemy') { o.lore = str(d.lore, 3000); o.tag = str(d.tag, 16); }
  if (a.kind === 'item') {
    if (d.read && (d.read.title || d.read.body)) o.read = { title: str(d.read.title, 80), meta: str(d.read.meta, 200), body: str(d.read.body, 12000) };
    else delete o.read;
    if (Array.isArray(d.reveals)) {
      o.reveals = d.reveals.filter(r => sc.maps.find(m => m.id === r.map)).map(r => ({ map: r.map, zones: (r.zones || []).map(Number).filter(n => n >= 0 && n < 60) })).filter(r => r.zones.length);
      if (!o.reveals.length) delete o.reveals;
    }
  }
  return o;
}

function cleanAvatar(av) {
  av = String(av || '');
  if (av.startsWith('/assets/') && !av.includes('..')) return av;
  if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(av) && av.length < 160000) return av;
  return null;
}
function sanitizeChar(c) {
  c = c || {};
  const num = (v, d = 0) => { const n = Math.round(+v); return isNaN(n) ? d : clamp(n, 0, 999); };
  const attrs = {};
  ['STR', 'CON', 'SIZ', 'DEX', 'APP', 'INT', 'POW', 'EDU'].forEach(k => attrs[k] = num(c.attrs && c.attrs[k], 50));
  const skills = {};
  Object.entries(c.skills || {}).slice(0, 120).forEach(([k, v]) => { skills[String(k).slice(0, 20)] = num(v); });
  return {
    name: String(c.name || '无名调查员').slice(0, 20), occupation: String(c.occupation || '').slice(0, 20),
    age: num(c.age, 30), gender: String(c.gender || '').slice(0, 6), bio: String(c.bio || '').slice(0, 800),
    avatar: cleanAvatar(c.avatar) || '/assets/avatars/inv_detective.jpg', attrs, skills,
    hp: num(c.hp), hpMax: num(c.hpMax), mp: num(c.mp), mpMax: num(c.mpMax), san: num(c.san), sanMax: num(c.sanMax, 99),
    luck: num(c.luck, num(c.attrs && c.attrs.LUK, 50)), mov: num(c.mov, 8), db: String(c.db || '0').replace(/[^0-9d+\-]/gi, '').slice(0, 6) || '0', build: String(c.build || '0').slice(0, 4)
  };
}

// ---------- 云端记录 / 存档导入导出 ----------
function recordOf(room) {
  const sc = S(room);
  return {
    id: room.id, title: sc.title, kp: room.kpName, scenarioId: room.scenarioId,
    storage: store.kind, updated: room.updated || room.created || 0, created: room.created || 0,
    clock: room.clock, map: (sc.maps.find(m => m.id === room.mapId) || {}).name || '',
    players: Object.values(room.players).map(p => ({ name: p.name, char: p.char ? p.char.name : '', ready: !!p.char })),
    messages: room.messages.length, tokens: room.tokens.length,
    needCode: !!room.joinCode, zones: sc.maps.reduce((n, m) => n + m.zones.length, 0)
  };
}
// 收集房间里引用到的上传图片，随存档一起打包
async function collectUploads(obj) {
  const names = new Set();
  const walk = v => {
    if (typeof v === 'string') { const m = v.match(/^\/uploads\/([A-Za-z0-9_.-]+)$/); if (m) names.add(m[1]); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(obj);
  const out = {};
  for (const n of names) {
    let buf = null, type = 'image/jpeg';
    if (store.loadUpload) { const r = await store.loadUpload(n); if (r) { buf = r.buf; type = r.type; } }
    else { const f = path.join(UPLOAD_DIR, n); if (fs.existsSync(f)) { buf = fs.readFileSync(f); type = MIME[path.extname(f)] || 'image/jpeg'; } }
    if (buf) out['/uploads/' + n] = { type, b64: buf.toString('base64') };
  }
  return out;
}
// 导入时把打包的图片写回当前存档后端
async function restoreUploads(map) {
  for (const [url, o] of Object.entries(map || {})) {
    const name = path.basename(String(url));
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || !o || !o.b64) continue;
    const buf = Buffer.from(String(o.b64), 'base64');
    if (!buf.length || buf.length > 3e6) continue;
    let ext = String(o.type || 'image/jpeg').replace(/^image\//, '');
    if (ext === 'jpeg') ext = 'jpg';
    if (!['jpg', 'png', 'webp'].includes(ext)) ext = 'jpg';
    if (store.saveUpload) await store.saveUpload(name, buf, ext);
    else { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); fs.writeFileSync(path.join(UPLOAD_DIR, name), buf); }
  }
}
// 递归剔除原型污染字段
function cleanSave(v) {
  if (Array.isArray(v)) { v.forEach(cleanSave); return v; }
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') { delete v[k]; continue; }
      cleanSave(v[k]);
    }
  }
  return v;
}
function saveFile(room, uploads) {
  return {
    format: 'coc-trpg-save', version: 1, exportedAt: new Date().toISOString(),
    storage: store.kind,
    note: '暗夜调查局 · 完整房间存档。含玩家身份凭据与 KP 暗号散列，请妥善保管，不要公开分享。',
    room, uploads: uploads || {}
  };
}

// ---------- 进入房间（含存档恢复） ----------
function enterRoom(b) {
  const room = rooms[String(b.roomId || '').trim().toUpperCase()];
  if (!room) throw Object.assign(new Error('房间不存在（房间号是 6 位字母数字）'), { code: 404 });
  const name = String(b.name || '').trim().slice(0, 16);
  if (!name) throw new Error('请填写昵称');
  const pass = String(b.pass || '');
  // KP 回归
  if (norm(name) === norm(room.kpName)) {
    if (hash(room.id, pass) !== room.kpPass) throw new Error('这个名字是本房间 KP 的名字，暗号不正确');
    return { room, key: room.kpKey, role: 'kp' };
  }
  // 玩家回归：同房间 + 同昵称
  const old = Object.values(room.players).find(p => norm(p.name) === norm(name));
  if (old) {
    if (old.pass && old.pass !== hash(room.id, pass)) throw new Error('该昵称已在本房间存在，暗号不正确');
    if (!old.pass && pass) old.pass = hash(room.id, pass);
    return { room, key: old.key, role: 'player', restored: true };
  }
  // 新参加者需要房间口令（KP 设置）；已存在的玩家凭昵称 + 自己的暗号即可重入
  if (room.joinCode && room.joinCode !== hash(room.id, String(b.joinCode || '').trim())) throw new Error('房间口令不正确，请向 KP 索取');
  if (Object.keys(room.players).length >= 10) throw new Error('房间已满（最多 10 名玩家）');
  const pid = 'p' + rid(3); const n = Object.keys(room.players).length;
  room.players[pid] = { id: pid, key: rid(), name, pass: pass ? hash(room.id, pass) : '', color: COLORS[n % COLORS.length], char: null, inv: [] };
  addMsg(room, { kind: 'system', text: `玩家 ${name} 进入了房间。` });
  broadcastFull(room); persist(room, true);
  return { room, key: room.players[pid].key, role: 'player' };
}

// ---------- 简单限流 ----------
const rate = {};
function limited(ip, kind, max, win) {
  if (/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) && !process.env.STRICT_RATE) return false; // 本机不限流（测试/单机）
  const k = ip + kind, now = Date.now();
  const r = rate[k] = (rate[k] || []).filter(t => now - t < win); r.push(now);
  return r.length > max;
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.md': 'text/markdown; charset=utf-8', '.webmanifest': 'application/manifest+json' };
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req, max = 1e6) {
  return new Promise((ok, no) => { let b = ''; req.on('data', d => { b += d; if (b.length > max) { req.destroy(); no(new Error('请求过大')); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (p === '/healthz') return json(res, 200, { ok: true, rooms: Object.keys(rooms).length, storage: store.kind });
    if (p === '/api/scenarios') return json(res, 200, Object.values(SCEN).map(s => ({ id: s.id, title: s.title, subtitle: s.subtitle, era: s.era, cover: s.cover, intro: s.intro })));
    if (p === '/api/room/create' && req.method === 'POST') {
      if (limited(ip, 'create', 20, 3600e3)) return json(res, 429, { error: '创建房间过于频繁，请稍后再试' });
      const b = await body(req);
      if (!SCEN[b.scenarioId]) return json(res, 400, { error: '无此剧本' }); const s = buildScenario(b.scenarioId);
      const name = String(b.name || '').trim().slice(0, 16) || '守秘人';
      if (String(b.pass || '').length < 3) return json(res, 400, { error: 'KP 暗号至少 3 个字符（用于找回 KP 身份）' });
      const jc = String(b.joinCode || '').trim();
      if (jc && jc.length < 3) return json(res, 400, { error: '房间口令至少 3 个字符（留空则不设）' });
      const id = roomCode();
      const room = rooms[id] = { id, scen: s, scenarioId: s.id, kpKey: rid(), kpName: name, kpPass: '', joinCode: '', players: {}, tokens: [], messages: [], mapId: s.maps[0].id, clock: s.startClock, fog: {}, activeEnemy: '', created: Date.now() };
      room.kpPass = hash(id, b.pass);
      if (jc) room.joinCode = hash(id, jc);
      s.maps.forEach(m => fogOf(room, m.id));
      addMsg(room, { kind: 'system', text: `房间已创建。剧本：《${s.title}》。KP：${name}。地图默认被迷雾覆盖，KP 可在「迷雾」工具中揭示区域。` });
      addMsg(room, { kind: 'story', name: 'KP · ' + name, role: 'kp', color: '#e0b44c', text: s.intro });
      await persist(room, true);
      return json(res, 200, { roomId: id, key: room.kpKey, role: 'kp' });
    }
    if (p === '/api/room/join' && req.method === 'POST') {
      if (limited(ip, 'join', 40, 600e3)) return json(res, 429, { error: '尝试过于频繁，请稍后再试' });
      const b = await body(req);
      try { const r = enterRoom(b); return json(res, 200, { roomId: r.room.id, key: r.key, role: r.role, restored: !!r.restored }); }
      catch (e) { return json(res, e.code || 400, { error: e.message }); }
    }
    if (p === '/api/room/info') {
      const room = rooms[String(u.searchParams.get('id') || '').toUpperCase()];
      if (!room) return json(res, 404, { error: '房间不存在' });
      return json(res, 200, { id: room.id, title: S(room).title, kp: room.kpName, needCode: !!room.joinCode, players: Object.values(room.players).map(p => p.name + (p.char ? '（' + p.char.name + '）' : '')) });
    }
    // 公开的云端记录摘要：任何设备都能查，不含任何身份凭据
    if (p === '/api/room/record') {
      const room = rooms[String(u.searchParams.get('id') || '').toUpperCase()];
      if (!room) return json(res, 404, { error: '该房间号没有云端记录' });
      return json(res, 200, recordOf(room));
    }
    // KP 导出完整存档（含上传图片）
    if (p === '/api/room/export' && req.method === 'POST') {
      const b = await body(req); const room = rooms[b.room];
      if (!room || b.key !== room.kpKey) return json(res, 403, { error: '只有本房间的 KP 可以导出完整存档' });
      const uploads = await collectUploads(room);
      return json(res, 200, saveFile(JSON.parse(JSON.stringify(room)), uploads));
    }
    // 从 JSON 文件恢复房间（可带到另一台服务器 / 另一台设备）
    if (p === '/api/room/import' && req.method === 'POST') {
      if (limited(ip, 'import', 20, 3600e3)) return json(res, 429, { error: '导入过于频繁，请稍后再试' });
      const b = await body(req, 16e6);
      const d = b.data;
      if (!d || d.format !== 'coc-trpg-save' || !d.room || typeof d.room !== 'object') return json(res, 400, { error: '不是有效的暗夜调查局存档文件' });
      const r = cleanSave(JSON.parse(JSON.stringify(d.room)));
      const id = String(r.id || '').toUpperCase();
      if (!/^[A-Z2-9]{6}$/.test(id)) return json(res, 400, { error: '存档里的房间号无效' });
      if (!SCEN[r.scenarioId] || !r.scen || typeof r.scen !== 'object') return json(res, 400, { error: '存档里的剧本数据无效' });
      if (rooms[id] && !b.overwrite) return json(res, 409, { error: `房间 ${id} 已存在。若要覆盖，请先确认（需要该房间当前的 KP 凭据）。` });
      if (b.overwrite) {
        const cur = rooms[String(b.room || '').toUpperCase()];
        if (!cur || b.key !== cur.kpKey) return json(res, 403, { error: '覆盖需要目标房间当前的 KP 凭据' });
        r.id = cur.id;
        // 房间号变化时，暗号散列会失效；覆盖一律沿用当前房间的身份凭据
        r.kpKey = cur.kpKey; r.kpName = cur.kpName; r.kpPass = cur.kpPass; r.joinCode = cur.joinCode || '';
        // 按昵称沿用当前在线玩家的会话 key，避免恢复后大家被踢下线
        const oldKeys = {};
        Object.values(cur.players || {}).forEach(p => oldKeys[norm(p.name)] = p.key);
        Object.values(r.players || {}).forEach(p => { const k = oldKeys[norm(p.name)]; if (k) p.key = k; });
      }
      // 必要字段兜底
      r.players = (r.players && typeof r.players === 'object') ? r.players : {};
      r.tokens = Array.isArray(r.tokens) ? r.tokens : [];
      r.activeEnemy = String(r.activeEnemy || '');
      r.messages = Array.isArray(r.messages) ? r.messages : [];
      r.fog = (r.fog && typeof r.fog === 'object') ? r.fog : {};
      r.joinCode = String(r.joinCode || '');
      r.kpPass = String(r.kpPass || '');
      r.kpName = String(r.kpName || '守秘人');
      r.kpKey = String(r.kpKey || rid());
      r.updated = Date.now();
      r.created = r.created || Date.now();
      await restoreUploads(d.uploads);
      rooms[r.id] = r;
      if (b.overwrite) broadcastFull(r);
      await persist(r, true);
      return json(res, 200, { roomId: r.id, players: Object.keys(r.players).length, storage: store.kind, restored: true });
    }
    // 玩家角色卡导出 / 导入（轻量，可带到别的房间或服务器）
    if (p === '/api/room/char/export' && req.method === 'POST') {
      const b = await body(req); const room = rooms[b.room];
      if (!room || !actorOf(room, b.key)) return json(res, 403, { error: '身份无效' });
      const p2 = (b.key === room.kpKey && b.pid && room.players[b.pid]) ? room.players[b.pid] : playerOf(room, b.key);
      if (!p2 || !p2.char) return json(res, 400, { error: '该玩家还没有建卡' });
      return json(res, 200, { format: 'coc-trpg-char', version: 1, exportedAt: new Date().toISOString(), name: p2.name, char: p2.char, inv: p2.inv || [] });
    }
    if (p === '/api/room/char/import' && req.method === 'POST') {
      const b = await body(req, 2e6); const room = rooms[b.room];
      if (!room || !actorOf(room, b.key)) return json(res, 403, { error: '身份无效' });
      const d = b.data;
      if (!d || d.format !== 'coc-trpg-char' || !d.char || typeof d.char !== 'object') return json(res, 400, { error: '不是有效的角色卡文件' });
      const target = (b.key === room.kpKey && b.pid && room.players[b.pid]) ? room.players[b.pid] : playerOf(room, b.key);
      if (!target) return json(res, 400, { error: '没有可写入的玩家' });
      snapshot(room);
      target.char = sanitizeChar(cleanSave(d.char));
      const valid = new Set(S(room).items.map(i => i.id));
      target.inv = Array.isArray(d.inv) ? d.inv.filter(x => valid.has(x)).slice(0, 200) : [];
      const t = room.tokens.find(t => t.owner === target.id);
      if (t) { t.label = target.char.name; t.img = target.char.avatar; }
      addMsg(room, { kind: 'system', text: `${target.name} 导入了角色卡「${target.char.name}」（${target.inv.length} 件道具）。` });
      broadcastFull(room);
      return json(res, 200, { ok: true, name: target.char.name, items: target.inv.length });
    }
    if (p === '/api/events') {
      const room = rooms[u.searchParams.get('room')]; const key = u.searchParams.get('key');
      if (!room || !actorOf(room, key)) return json(res, 403, { error: '身份无效或房间不存在' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 3000\n\n');
      const c = { res, key };
      const wasOnline = isOnline(room, key);
      (clients[room.id] = clients[room.id] || new Set()).add(c);
      send(res, 'full', viewFor(room, key));
      if (!wasOnline) (clients[room.id]).forEach(o => o !== c && send(o.res, 'full', viewFor(room, o.key)));
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ping); clients[room.id].delete(c);
        if (!isOnline(room, key)) clients[room.id].forEach(o => send(o.res, 'full', viewFor(room, o.key)));
      });
      return;
    }
    if (p === '/api/action' && req.method === 'POST') {
      if (limited(ip, 'act', 300, 60e3)) return json(res, 429, { error: '操作过于频繁' });
      const b = await body(req); const room = rooms[b.room];
      if (!room) return json(res, 404, { error: '房间不存在' });
      try { doAction(room, b.key, b.action || {}); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/upload' && req.method === 'POST') {
      const b = await body(req, 3e6); const room = rooms[b.room];
      if (!room || b.key !== room.kpKey) return json(res, 403, { error: '只有 KP 可以上传图片' });
      const m = String(b.data || '').match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return json(res, 400, { error: '仅支持 JPG / PNG / WEBP 图片' });
      const buf = Buffer.from(m[2], 'base64'); if (buf.length > 2.2e6) return json(res, 400, { error: '图片过大（上限约 2MB）' });
      const name = room.id + '_' + rid(5) + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
      if (store.saveUpload) { await store.saveUpload(name, buf, m[1]); }
      else { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); fs.writeFileSync(path.join(UPLOAD_DIR, name), buf); }
      return json(res, 200, { url: '/uploads/' + name });
    }
    if (p.startsWith('/uploads/')) {
      const name = path.basename(p);
      if (store.loadUpload) { const r = await store.loadUpload(name); if (!r) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': r.type, 'Cache-Control': 'public, max-age=604800' }); return res.end(r.buf); }
      const f = path.join(UPLOAD_DIR, name);
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'image/webp', 'Cache-Control': 'public, max-age=604800' }); return fs.createReadStream(f).pipe(res);
    }
    if (p === '/api/doc') {
      const room = rooms[u.searchParams.get('room')]; const key = u.searchParams.get('key'); const which = u.searchParams.get('which');
      if (!room || !actorOf(room, key)) return json(res, 403, { error: '无权限' });
      if (which === 'kp' && key !== room.kpKey) return json(res, 403, { error: '只有 KP 可以阅读故事书' });
      const s = SCEN[room.scenarioId];
      const f = path.join(ROOT, 'docs', (which === 'kp' ? s.docs.kp : s.docs.player) + '.md');
      res.writeHead(200, { 'Content-Type': MIME['.md'], 'Cache-Control': 'no-store' }); return fs.createReadStream(f).pipe(res);
    }
    // 静态文件
    let f = path.normalize(path.join(PUB, p === '/' ? 'index.html' : decodeURIComponent(p)));
    if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
    fs.stat(f, (err, st) => {
      if (err || !st.isFile()) f = path.join(PUB, 'index.html');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': f.includes(path.sep + 'assets' + path.sep) ? 'public, max-age=604800' : 'no-cache' });
      fs.createReadStream(f).pipe(res);
    });
  } catch (e) { console.error(e); json(res, 500, { error: e.message }); }
});

(async () => {
  try { rooms = await store.loadAll(); } catch (e) { console.error('读取存档失败：', e.message); rooms = {}; }
  for (const id in rooms) { const r = rooms[id]; if (!r.fog) r.fog = {}; if (r.kpPass == null) r.kpPass = ''; if (r.joinCode == null) r.joinCode = ''; }
  server.listen(PORT, '0.0.0.0', () => {
    const ips = Object.values(require('os').networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal).map(n => n.address);
    console.log(`\n  暗夜调查局 · COC 跑团平台已启动  （${store.kind}，已载入 ${Object.keys(rooms).length} 个房间）`);
    console.log(`  本机访问:   http://localhost:${PORT}`);
    ips.forEach(ip => console.log(`  局域网访问: http://${ip}:${PORT}`));
    console.log('');
  });
})();
process.on('SIGTERM', async () => { await Promise.all(Object.values(rooms).map(r => store.save(r).catch(() => { }))); process.exit(0); });
