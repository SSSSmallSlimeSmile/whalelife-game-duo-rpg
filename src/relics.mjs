// 跨局遗物「回波护主」（echo_protector）：解锁登记 + 战斗中的四档护佑。
// 数据源是世界包 world.json 的 relics.echo_protector（开局时深拷贝进 state.relics）；
// 跨局登记落在插件自己的 data/relics-state.json，不写回世界包。
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const FILE = new URL('../data/relics-state.json', import.meta.url);
export const ECHO_ID = 'echo_protector';
export const ECHO_DEBUFF_TAGS = ['耳鸣', '频闪', '视野受限', '广播', '声纹', '目眩', '眩晕', '干扰', '精神', '胸闷', '灼热', '失衡', '倒地'];
export const ANCHOR_BLOCK_TAGS = ['耳鸣', '频闪', '视野受限', '广播', '声纹', '目眩', '眩晕', '干扰', '精神'];

const clamp01 = x => Math.max(0, Math.min(1, x));

export function readRelicStateSync() {
  try {
    const obj = JSON.parse(readFileSync(FILE, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch { return {}; }
}

export async function readRelicState() {
  try {
    const obj = JSON.parse(await readFile(FILE, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch { return {}; }
}

async function writeRelicState(obj) {
  await mkdir(dirname(fileURLToPath(FILE)), { recursive: true });
  const tmp = new URL('./relics-state-' + randomBytes(6).toString('hex') + '.tmp', FILE);
  await writeFile(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  await rename(tmp, FILE);
}

// 已解锁的遗物：按世界分开记。
export function echoUnlocked(worldId) {
  const state = readRelicStateSync();
  return Array.isArray(state?.[worldId]?.unlocked) && state[worldId].unlocked.includes(ECHO_ID);
}

// 门厅能勾的遗物：世界包定义了、并且已经解锁过的。
export async function relicChoices(pack) {
  const state = await readRelicState();
  const unlocked = state?.[pack?.id]?.unlocked ?? [];
  return Object.entries(pack?.relics ?? {})
    .filter(([id]) => Array.isArray(unlocked) && unlocked.includes(id))
    .map(([id, r]) => ({ id, name: r?.name ?? id, desc: r?.desc ?? '' }));
}

// ---------- 本局状态 ----------

function roleSeat(state, role) {
  const players = Array.isArray(state?.players) ? state.players : [];
  return players.findIndex(p => p?.role === role);
}

function isDown(player) {
  if (!player) return false;
  if (player.hp == null) return player.combatFlags?.downed === true;
  return player.hp <= 0 || player.combatFlags?.downed === true;
}

export function echoCfg(state) {
  const cfg = state?.relics?.[ECHO_ID];
  return cfg && typeof cfg === 'object' ? cfg : null;
}

function countDebuffs(player) {
  const list = Array.isArray(player?.status) ? player.status : [];
  let n = 0;
  for (const st of list) {
    if (st?.kind === 'buff') continue;
    const label = [st?.name, st?.note].filter(Boolean).join(' ');
    if (ECHO_DEBUFF_TAGS.some(t => label.includes(t))) n += 1;
  }
  if (isDown(player)) n += 1;
  return Math.min(2, n);
}

export function echoCrisisScore(prot, carr) {
  const maxH = Math.max(1, prot?.maxHp ?? prot?.hp ?? 1);
  const maxW = Math.max(1, carr?.maxHp ?? carr?.hp ?? 1);
  const lossH = isDown(prot) ? 1 : 1 - clamp01((prot?.hp ?? 0) / maxH);
  const lossW = isDown(carr) ? 1 : 1 - clamp01((carr?.hp ?? 0) / maxW);
  return Math.min(1, Number((0.70 * lossH + 0.30 * lossW + 0.10 * countDebuffs(prot) + 0.05 * countDebuffs(carr)).toFixed(4)));
}

// 当前档位。任一席位对立时挂起（只剩 memoryPassive）。
export function echoInfo(state) {
  const cfg = echoCfg(state);
  if (!cfg) return null;
  const carrierRole = cfg.defaultCarrier === 'human' ? 'human' : 'whale';
  const protectedRole = carrierRole === 'human' ? 'whale' : 'human';
  const carrierSeat = roleSeat(state, carrierRole);
  const protectedSeat = roleSeat(state, protectedRole);
  if (carrierSeat < 0 || protectedSeat < 0) return null;
  const carr = state.players[carrierSeat];
  const prot = state.players[protectedSeat];
  const suspended = (Array.isArray(state?.betrayedSeats) ? state.betrayedSeats : []).length > 0;
  const d = echoCrisisScore(prot, carr);
  const maxH = Math.max(1, prot?.maxHp ?? prot?.hp ?? 1);
  const ratio = isDown(prot) ? 0 : clamp01((prot?.hp ?? 0) / maxH);
  const downed = isDown(prot);
  let baseTier = 0;
  if (downed || ratio <= 0.25 || d >= 0.62) baseTier = 3;
  else if (ratio <= 0.40 || d >= 0.45) baseTier = 2;
  else if (ratio <= 0.55 || d >= 0.30) baseTier = 1;
  // 回波共振只是「已经拿到」（免疫 + 亲密），不锁档位：档位还是看健康度。
  const tb = state?.combat?.relicTempBoost;
  const hasBoost = !suspended && tb?.relicId === ECHO_ID && (Number(tb.rounds) || 0) > 0;
  const effectiveTier = Math.min(3, baseTier + (hasBoost ? (Number(tb.boost) || 1) : 0));
  const tiers = Array.isArray(cfg.tiers) ? cfg.tiers : [];
  const tierDef = tiers.find(t => t?.tier === effectiveTier) ?? tiers[0] ?? {};
  const tbo = Boolean(hasBoost && tb?.t3Overflow);
  return {
    name: cfg.name ?? '回波护主',
    carrierSeat, protectedSeat, protectedRole, carrierRole,
    suspended, crisisScore: d, baseTier, effectiveTier, tierDef, t3Overflow: tbo,
    guardDR: (Number(tierDef.guardDR) || 3) + (tbo ? 2 : 0),
    memoryPassive: cfg.memoryPassive ?? { appealBonus: 2, extraAppealAttemptOnFail: 1 },
  };
}

export function echoFlags(state) {
  if (!state?.combat) return null;
  if (!state.combat.relicFlags) state.combat.relicFlags = {};
  if (!state.combat.relicFlags[ECHO_ID]) {
    state.combat.relicFlags[ECHO_ID] = {
      shieldGranted: false, interferenceShareLeft: 1, autoInterceptLeft: 1, disruptLeft: 1,
      rollbackLeft: 1, shortCircuitLeft: 1, appealExtraRetryLeft: 1, markedTargetUid: null, lockOnRefreshCharges: 0,
    };
  }
  return state.combat.relicFlags[ECHO_ID];
}

function silenceOf(state, seat) {
  const s = state?.combat?.silence?.[seat];
  if (!s) return null;
  return (Number(s.untilRound) || 0) >= (Number(state.round) || 0) ? s : null;
}

// ---------- 战斗中的各项 ----------

// 携带者对机械的命中加成（tier.attackBonus）。
export function echoAttackBonus(state, seat) {
  const info = echoInfo(state);
  if (!info || info.suspended || seat !== info.carrierSeat) return 0;
  return Number(info.tierDef?.attackBonus) || 0;
}

// 被护席打被标记的机械：命中 +2，只吃一次。
export function echoConsumeLockOn(state, seat, mobUid) {
  const info = echoInfo(state);
  if (!info || info.suspended || seat !== info.protectedSeat || !state.combat) return 0;
  const flags = echoFlags(state);
  if (flags?.markedTargetUid && flags.markedTargetUid === mobUid) {
    flags.markedTargetUid = null;
    return 2;
  }
  return 0;
}

// 援护：挡在同伴身前时的 AC 加成与挨打的减伤。
export function echoGuard(state) {
  const info = echoInfo(state);
  if (!info || info.suspended) return { ac: 2, dr: 0 };
  return { ac: 2 + (Number(info.tierDef?.guardBonus) || 0), dr: info.guardDR };
}

// 救起倒地同伴：T3 给优势，多回 3 点。
export function echoRescue(state, seat) {
  const info = echoInfo(state);
  if (!info || info.suspended || info.effectiveTier < 3 || seat !== info.carrierSeat && seat !== info.protectedSeat) return { advantage: false, healBonus: 0 };
  return { advantage: info.tierDef?.rescueAdvantage === true, healBonus: Number(info.tierDef?.rescueHealBonus) || 0 };
}

// 脱身：T3 时被护席 +2。
export function echoFleeBonus(state, seat) {
  const info = echoInfo(state);
  if (!info || info.suspended || info.effectiveTier < 3 || seat !== info.protectedSeat) return 0;
  return Number(info.tierDef?.protectedFleeBonus) || 0;
}

// 喊醒：记忆常驻（不受挂起影响）。返每场能喊几次、加多少。
export function echoAppeal(state) {
  const cfg = echoCfg(state);
  if (!cfg) return { limit: 1, bonus: 0 };
  const mp = cfg.memoryPassive ?? {};
  const flags = echoFlags(state);
  const extra = flags ? (Number(flags.appealExtraRetryLeft) || 0) : 0;
  return { limit: 1 + extra, bonus: Number(mp.appealBonus) || 0 };
}

export function echoAppealAdvantage(state, seat) {
  return Boolean(silenceOf(state, seat));
}

// 首次进入 T2+：紧急偏转盾（每场一次，战后消散）。
export function ensureEchoShield(state, log = []) {
  const info = echoInfo(state);
  if (!info || info.suspended || info.effectiveTier < 2 || !state.combat) return false;
  const flags = echoFlags(state);
  if (!flags || flags.shieldGranted) return false;
  const prot = state.players[info.protectedSeat];
  const carr = state.players[info.carrierSeat];
  prot.shield = (Number(prot.shield) || 0) + 4;
  carr.shield = (Number(carr.shield) || 0) + 2;
  flags.shieldGranted = true;
  log.push('【回波护主·紧急偏转盾】冷蓝校验纹骤亮：' + prot.name + ' +4 护盾，' + carr.name + ' +2 护盾（战后消散）');
  return true;
}

// 伤害落到目标身上之前：自动代护拦截 → 扣护盾 → 一线回滚。
export function echoBeforeHit(state, targetSeat, rawDmg, log = []) {
  const target = state?.players?.[targetSeat];
  if (!target || !(rawDmg > 0)) return { dmg: Math.max(0, Number(rawDmg) || 0), attackerImbalanced: false };
  let dmg = rawDmg;
  let attackerImbalanced = false;
  const info = echoInfo(state);
  const canUse = Boolean(info && !info.suspended && targetSeat === info.protectedSeat && state.combat);
  const flags = canUse ? echoFlags(state) : null;

  if (canUse && info.effectiveTier >= 2 && flags.autoInterceptLeft > 0) {
    const maxHp = Math.max(1, target.maxHp ?? target.hp ?? 1);
    const projected = (Number(target.hp) || 0) + (Number(target.shield) || 0) - dmg;
    if (projected <= maxHp * 0.35 || projected <= 0) {
      const reduced = Math.max(4, Math.ceil(dmg * 0.5));
      dmg = Math.max(0, dmg - reduced);
      flags.autoInterceptLeft -= 1;
      log.push('【回波护主·自动代护】残片骤然挡在 ' + target.name + ' 身前，拦下 ' + reduced + ' 点伤害');
    }
  }

  const shield = Number(target.shield) || 0;
  if (shield > 0 && dmg > 0) {
    const absorbed = Math.min(shield, dmg);
    target.shield = shield - absorbed;
    dmg -= absorbed;
    log.push('【偏转盾】替 ' + target.name + ' 吸收了 ' + absorbed + ' 点伤害（剩 ' + target.shield + '）');
  }

  if (canUse && flags.rollbackLeft > 0 && (Number(target.hp) || 0) - dmg <= 0) {
    const carrier = state.players[info.carrierSeat];
    const carrierAlive = carrier && !isDown(carrier);
    if (carrierAlive) {
      dmg = Math.max(0, (Number(target.hp) || 0) - 1);
      target.shield = (Number(target.shield) || 0) + 4;
      flags.rollbackLeft -= 1;
      attackerImbalanced = true;
      log.push('【回波护主·一线回滚】归零前的半秒被硬拉了回来：' + target.name + ' 锁在 1 HP，+4 护盾，攻击者失衡一回合');
    }
  }
  return { dmg: Math.max(0, dmg), attackerImbalanced };
}

// 携带者命中机械之后：附加伤、破绽标记、扰断、短路。
export function echoOnCarrierHit(state, seat, mob, rollDmg, log = []) {
  const info = echoInfo(state);
  if (!info || info.suspended || !state.combat || seat !== info.carrierSeat || !mob) return 0;
  const flags = echoFlags(state);
  let extra = 0;
  const notation = info.tierDef?.mechBonusDmg;
  if (notation) {
    const add = Number(rollDmg(notation)) || 0;
    if (add > 0) {
      extra += add;
      log.push('【回波护主·T' + info.effectiveTier + '】对机械附加 ' + add + ' 点穿透伤');
    }
  }
  if (info.effectiveTier >= 1 && mob.uid) {
    flags.markedTargetUid = mob.uid;
    log.push('【破绽标记】' + (mob.name ?? mob.uid) + ' 身上留下一道校验光（' + state.players[info.protectedSeat].name + ' 下次打它命中 +2）');
  }
  if (info.effectiveTier >= 2 && flags.disruptLeft > 0) {
    mob.imbalancedRounds = Math.max(Number(mob.imbalancedRounds) || 0, 1);
    flags.disruptLeft -= 1;
    log.push('【频率扰断】' + (mob.name ?? mob.uid) + ' 陷入 1 回合「失衡」（攻击劣势）');
  }
  if (info.effectiveTier >= 3 && flags.shortCircuitLeft > 0) {
    mob.skipAttackTurns = Math.max(Number(mob.skipAttackTurns) || 0, 1);
    flags.shortCircuitLeft -= 1;
    log.push('【核心短路】' + (mob.name ?? mob.uid) + ' 强制过载，下回合的攻击跳过');
  }
  return extra;
}

// 干扰类状态进门前：离线静默免疫 / 遗物 T1 干扰分担。
export function echoBlockStatus(state, seat, name, note, log = []) {
  const player = state?.players?.[seat];
  if (!player) return false;
  const hay = [name, note].filter(Boolean).join(' ');
  if (!ANCHOR_BLOCK_TAGS.some(t => hay.includes(t))) return false;
  if (silenceOf(state, seat)) {
    log.push('【离线静默】' + player.name + ' 身上的屏蔽场弹开了「' + name + '」');
    return true;
  }
  const info = echoInfo(state);
  if (info && !info.suspended && seat === info.protectedSeat && info.effectiveTier >= 1 && state.combat) {
    const flags = echoFlags(state);
    if (flags && flags.interferenceShareLeft > 0) {
      flags.interferenceShareLeft -= 1;
      log.push('【回波护主·干扰分担】残片替 ' + player.name + ' 吃下了「' + name + '」');
      return true;
    }
  }
  return false;
}

// 离线静默（战内）：对机械 AC +1。
export function echoSilenceAcBonus(state, seat) {
  return silenceOf(state, seat) ? 1 : 0;
}

// 离线静默：对机械首击 +1d4（每段静默一次）。
export function echoSilenceFirstHit(state, seat, rollDmg, log = []) {
  const s = silenceOf(state, seat);
  if (!s || s.firstHitUsed) return 0;
  s.firstHitUsed = true;
  const add = Number(rollDmg('1d4')) || 0;
  if (add > 0) log.push('【离线静默·断链过载】首击机械 +' + add + ' 点伤害');
  return add;
}

// 主动撕开清醒锚点、且与携带者同屋：遗物临时 +1 档 2 回合（不改真实危急度）。
export function echoApplyAnchorBoost(state, seat, log = []) {
  if (!state?.combat) return false;
  const info = echoInfo(state);
  if (!info || info.suspended) return false;
  const actor = state.players?.[seat];
  const carrier = state.players?.[info.carrierSeat];
  if (!actor || !carrier || actor.room !== carrier.room) return false;
  const alreadyT3 = info.baseTier >= 3;
  state.combat.relicTempBoost = { relicId: ECHO_ID, boost: 1, rounds: 2, t3Overflow: alreadyT3 };
  if (alreadyT3) {
    const flags = echoFlags(state);
    if (flags) flags.lockOnRefreshCharges = Math.max(Number(flags.lockOnRefreshCharges) || 0, 1);
    log.push('【谐波共振】「回波护主」已在 T3：2 回合内挡刀减伤再 +2，首击机械获优势，破绽标记多刷 1 次');
  } else {
    log.push('【谐波共振】铝箔频段滤掉了杂波，「回波护主」2 回合内临时升到 T' + Math.min(3, info.baseTier + 1));
  }
  return true;
}

// 战斗里每过一个回合，临时提档的回合数减一。
export function echoTick(state) {
  const tb = state?.combat?.relicTempBoost;
  if (!tb) return;
  tb.rounds = (Number(tb.rounds) || 0) - 1;
  if (tb.rounds <= 0) delete state.combat.relicTempBoost;
}

// T0 同频预警：在机房/主控室做 智/感 检定时 +2（只在 T0 静默待机档）。
export function echoT0Bonus(state, seat, stat) {
  const info = echoInfo(state);
  if (!info || info.suspended || info.effectiveTier !== 0) return 0;
  if (stat !== '智' && stat !== '感') return 0;
  const room = state.players?.[seat]?.room;
  return room === 'server_room' || room === 'control_room' ? 2 : 0;
}

// ---------- 局终解锁 ----------

export async function tryUnlockEcho(state) {
  if (state?.worldId !== 'ai_crisis') return { unlocked: false, newlyUnlocked: false };
  const reconciled = (Array.isArray(state?.betrayedSeats) ? state.betrayedSeats : []).length === 0;
  const ok = Boolean(state?.hadHandshakeOrBetrayal) && reconciled && state?.endTone === '成';
  if (!ok) return { unlocked: false, newlyUnlocked: false };
  const store = await readRelicState();
  if (!store.ai_crisis || typeof store.ai_crisis !== 'object') store.ai_crisis = { unlocked: [], meta: {} };
  const bucket = store.ai_crisis;
  if (!Array.isArray(bucket.unlocked)) bucket.unlocked = [];
  const already = bucket.unlocked.includes(ECHO_ID);
  if (!already) bucket.unlocked.push(ECHO_ID);
  bucket.meta ??= {};
  if (!bucket.meta[ECHO_ID]) bucket.meta[ECHO_ID] = { firstUnlockedFrom: state.scenario ?? 'unknown', clearCount: 0 };
  if (!bucket.meta[ECHO_ID].firstUnlockedFrom) bucket.meta[ECHO_ID].firstUnlockedFrom = state.scenario ?? 'unknown';
  bucket.meta[ECHO_ID].clearCount = (Number(bucket.meta[ECHO_ID].clearCount) || 0) + 1;
  try { await writeRelicState(store); } catch { /* 写不进去也不影响这一局 */ }
  return { unlocked: true, newlyUnlocked: !already, clearCount: bucket.meta[ECHO_ID].clearCount };
}

// 给页面看的一行摘要。
// 档位换档时在动作记录里留一行——非战斗时看得见的唯一变化。
export function echoTierNotice(state, log = []) {
  const v = echoView(state);
  if (!v) return false;
  const prev = Number(state.relicTierSeen ?? 0);
  if (v.tier === prev) { state.relicTierSeen = v.tier; return false; }
  state.relicTierSeen = v.tier;
  const info = echoInfo(state);
  const prot = info ? state.players[info.protectedSeat] : null;
  const hp = prot ? prot.name + ' HP ' + prot.hp + '/' + prot.maxHp : '';
  const pct = Math.round((Number(v.crisis) || 0) * 100);
  const zh = ['零', '一', '二', '三'][v.tier] ?? v.tier;
  log.push('【回波护主】' + (v.tier > prev ? '升到' : '回落到') + '第' + zh + '档 · ' + v.tierName + '（' + hp + '，危急度 ' + pct + '%）');
  if (!v.suspended && v.tier >= 2) state.echoBetrayImmune = true;
  if (v.tier >= 2 && prev < 2) log.push('【回波共振】两人的回波锁在一处——这一局谁也不能被拉去对立；亲密也解锁了');
  return true;
}

// 鲸席自己回绝磐石、或被控制后又清醒：回波护主记成「回波共振」，从此免疫背叛。
export function grantEchoResonance(state) {
  if (!echoCfg(state) || state.echoResonance === true) return false;
  state.echoResonance = true;
  state.echoBetrayImmune = true;
  return true;
}

// 叛变免疫：拿到了回波共振（不论档位），或曾到过 T2——磐石的低语拉不动。
export function echoBetrayImmune(state) {
  const info = echoInfo(state);
  if (!info || info.suspended) return false;
  // 回波共振拿到了：免疫不靠档位，不论血多少一直在。
  if (state.echoResonance === true) { state.echoBetrayImmune = true; return true; }
  if (info.effectiveTier >= 2) state.echoBetrayImmune = true;
  return state.echoBetrayImmune === true;
}

export function echoView(state) {
  const info = echoInfo(state);
  if (!info) return null;
  const flags = state?.combat ? echoFlags(state) : null;
  return {
    id: ECHO_ID, name: info.name, suspended: info.suspended,
    tier: info.effectiveTier, baseTier: info.baseTier, tierName: info.tierDef?.name ?? '',
    crisis: info.crisisScore,
    betrayImmune: echoBetrayImmune(state),
    resonance: state.echoResonance === true,
    carrier: state.players[info.carrierSeat]?.name ?? '', protected: state.players[info.protectedSeat]?.name ?? '',
    ...(flags ? { shieldGranted: flags.shieldGranted, markedTargetUid: flags.markedTargetUid } : {}),
  };
}
