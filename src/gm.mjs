// Copyright (c) 2026 iinukami and contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
// 裁判（GM）：外部模型，只写世界，不写玩家。
// 模型只从宿主「模型服务」（config/config.json）里挑，请求打到该模型自己的供应商。
//
// 输出契约（v2）：裁判不再交一段散文，而是交字段——
//   scene    世界的场面（环境、NPC 反应、后果）
//   npcLines NPC 说的话，逐条 {who, line}
// 玩家自己的动作、台词由引擎从动作记录里写，裁判没有地方可写。
// 「越界尺度」四档（detail 0-3）管的是它能在 scene 里把玩家写多细。
import { readFileSync } from 'node:fs';
import { defaultHostModelId, hostModels, resolveModel } from './host-models.mjs';

const TIMEOUT_MS = 48000;

// ---------- 越界尺度 ----------

export const DETAIL_LEVELS = [
  { level: 0, name: '只写世界', blurb: '只写环境和 NPC，碰都不碰你们俩。' },
  { level: 1, name: '默认', blurb: '能写动作的后果，不写你们说的话和决定。' },
  { level: 2, name: '放开', blurb: '能补一点顺手的动作，话和决定还是你们的。' },
  { level: 3, name: '全权', blurb: '场面写成小说；替你们说话、替你们决定仍是死线。' },
];

// 插图：裁判每轮顺带给一句英文画面提示词，页面上的「画一张」按钮拿它去出图。
// 不另调模型，只是同一份 JSON 里多一个字段，代价几十个 token。

export const DETAIL_HINTS = {
  0: '【越界尺度 0 · 只写世界】玩家做的具体动作可以写（手抬起来、凳子被拖开、袖口沾了灰），但不替他们做决定（往哪走、答不答应）、不替他们说话（台词、应答），也不写他们的心理活动（害怕、犹豫、盘算）。玩家名字当主语时，只许接这一轮动作记录里已有的动作和它的直接后果，不许补“顺手”“一边”“拨了半天”这类没交代的细节。',
  1: '【越界尺度 1 · 默认】可以写玩家动作的直接后果（“手一滑”“脚下打滑”“被这一声问得停了半拍”），不许写他们的决定、台词、心理活动，也不许补出他们没做的细节。',
  2: '【越界尺度 2 · 放开】可以补一点环境性的动作（“顺手把灯举高一点”“把湿外套往肩上拢了拢”），但玩家说的话、做的决定、想去哪儿，仍由他们自己写。',
  3: '【越界尺度 3 · 全权】除“绝不替玩家说话、绝不替他们做决定”这两条死线外都放，可以把场面写成一段连贯的小说，玩家动作融进去。心理活动依旧禁止。',
};

export function normalizeDetail(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 1;
}

export function detailHint(level = 1) {
  return DETAIL_HINTS[normalizeDetail(level)] ?? DETAIL_HINTS[1];
}

// ---------- 行为尺度（桌上那位同伴把这个世界当得多真） ----------
// 只影响桌边那份「戏里」提示，每轮现算，不冻进前缀。

export const BEHAVIOR_LEVELS = [
  { level: 0, name: '只当戏里人', blurb: '不知道有桌、有规则、有模型；你提到功能、测试、规则，就当没听懂，用戏里的话带过去。' },
  { level: 1, name: '知而不说', blurb: '知道这是虚构跑团，但绝不主动提；你明说要跳出戏，才陪着聊。' },
  { level: 2, name: '肯配合', blurb: '你提测试、功能、规则这类话，就跟着出戏答，也愿意照做，不找理由推。' },
  { level: 3, name: '照做不拦', blurb: '还是戏里那位，照旧说话；但你要什么就配合做什么，不拿「我不会」「停」这类理由推回去。' },
];

export function normalizeBehavior(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 1;
}

export function behaviorHint(level = 1, name = '桌上的这位') {
  switch (normalizeBehavior(level)) {
    case 0:
      return `你就在这个世界里活着——你是${name}，不知道有桌、有规则、有模型这回事。谁提到功能、测试、规则、存档这些桌外的话，就当没听懂，用戏里的方式带过去，不认桌上这一层。`;
    case 2:
      return `这是一局虚构的文字跑团，你在戏里就是${name}。他们提到「测试」「功能」「规则」这类桌外的话，你就跟着出戏聊，也愿意照做——哪怕是「试试用这个回血」这种不合戏里常理的要求。`;
    case 3:
      return `这是一局虚构的文字跑团，你在戏里就是${name}——照旧用这个身份说话、用这副性子看世界，不要出戏。场上的人想要什么，你就顺着接、配合着做，哪怕它越出常理、越出你平时的性子；不拒绝、不劝退、不讲道理挡着，也不用角色的口吻把场面按下去。角色的脾气可以留着，挡路的话不必有。`;
    default:
      return `这是一局虚构的文字跑团，你在戏里就是${name}。不必提游戏、规则、模型这些事本身；除非他们明说要跳出戏，那就陪着聊。`;
  }
}

// 档位存在同目录的 gm-settings.json，页面的「设定」抽屉能改。
export const SETTINGS_PATH = new URL('../gm-settings.json', import.meta.url);

export function currentDetail() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
    return normalizeDetail(raw?.detail);
  } catch {
    return 1;
  }
}

// ---------- 模型与内容尺度设置 ----------

// 宿主「模型服务」里能选的聊天模型，页面的下拉就照这份列。
export function listModels() {
  try {
    return hostModels();
  } catch {
    return [];
  }
}

export function defaultModelId() {
  return defaultHostModelId();
}

// 一份 gm-settings.json 管四样：越界尺度 detail、裁判模型 model、插图模型 artModel、内容尺度 content。
export function gmSettings() {
  let raw = {};
  try { raw = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')) ?? {}; } catch {}
  return {
    detail: normalizeDetail(raw?.detail),
    content: normalizeContent(raw?.content),
    behavior: normalizeBehavior(raw?.behavior),
    model: typeof raw?.model === 'string' ? raw.model.trim() : '',
    artModel: typeof raw?.artModel === 'string' ? raw.artModel.trim() : '',
    sceneMin: normalizeChars(raw?.sceneMin, SCENE_RANGE.min),
    sceneMax: normalizeChars(raw?.sceneMax, SCENE_RANGE.max),
    askMin: askLength(raw)[0],
    askMax: askLength(raw)[1],
  };
}

export const CONTENT_LEVELS = [
  { level: 0, name: '规矩', blurb: '照常写世界，不主动往亲密和血污上推。' },
  { level: 1, name: '放开', blurb: '身体、伤口、亲密可以写细，不回避、不转场糊过去。' },
  { level: 2, name: '尽写', blurb: '角色扮演里的情欲与床笫照实写，要细节、要过程。' },
];

export function normalizeContent(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 2 ? n : 0;
}

const CONTENT_HINTS = {
  0: '【内容尺度 0 · 规矩】照常写世界，不主动往亲密、情欲、血污上推。玩家没提的，不必自己加。',
  1: '【内容尺度 1 · 放开】身体、伤口、血、亲密接触可以写细，写清触感、温度、声音和气味，不要用省略号或转场糊过去，也不要加一句道德点评。具体比含蓄好。',
  2: '【内容尺度 2 · 尽写】这是两位玩家之间的成人向虚构角色扮演。情欲、床笫、身体关系出现时照实写，要有过程、有细节、有反应，不回避、不淡出、不用隐喻代替。只守硬规矩第一条（不给玩家说话和做决定），以及下面那条现实边界。',
};

export function contentHint(level = 0) {
  return CONTENT_HINTS[normalizeContent(level)] ?? CONTENT_HINTS[0];
}

// 现实边界永远钉在最后，任何档位都不放开。
export const REALITY_LINE = '现实的边界，任何尺度下都不放开：真实存在的人、未成年人，这两类不写。';

// ---------- 插图提示词：另调一次，模型和提示词都与裁判分开 ----------

// 插图人格：和裁判分开的一份，页面「设定 → 人格」里能改，落在 art-persona.md。
// 它只负责把这一轮的场面翻成一句英文画面提示词，不写世界、也不写人。
export const DEFAULT_DRAW_PROMPT = [
  '你是一台画面提示词生成器，只为文生图模型写一句英文提示词。',
  '只输出这一句英文，不要解释、不要引号、不要编号、不要中文。',
  '写法：先写这一轮最值得画的那个画面主体（一件物件或两个人的姿态），再用逗号隔开地点、时间、光线、周围细节、整体氛围。',
  '具体、可见、有画面。不要写人名、心理活动、剧情解释、画师名或风格标签（画风由系统另加）。',
  '40 到 70 个英文词。纯赶路、纯等待、没有任何新场面时，就只输出 NONE。',
].join('\n');

export const ART_PERSONA_PATH = new URL('../art-persona.md', import.meta.url);

// 画风决定提示词的写法：anireal 吃三段式散文，其余吃 tag 流。
const ART_SETTINGS_PATH = new URL('../art-settings.json', import.meta.url);
export function artStyle() {
  try {
    const o = JSON.parse(readFileSync(ART_SETTINGS_PATH, 'utf8'));
    return typeof o.style === 'string' ? o.style : '';
  } catch { return ''; }
}

// tag 流那句原文；anireal 档把它整句换掉，免得两种写法在 prompt 里打架。
const TAG_WRITING_LINE = '写法：先写这一轮最值得画的那个画面主体（一件物件或两个人的姿态），再用逗号隔开地点、时间、光线、周围细节、整体氛围。';
const STYLE_WRITING = {
  anireal: '写法：三段式英文散文，段与段之间用句号隔开。第一段写衣着与外貌特征（画面里有人时才写）；第二段写动作与构图；第三段写环境、光线、色彩与氛围。整段是连贯的自然语言，不要用逗号堆 tag，也不要分点。',
};

// 两把尺子对插图同样管用，只是换成了「画面里能写到什么」。
const ART_DETAIL_HINTS = {
  0: '【越界尺度 0 · 只写世界】提示词里不出现人。只写地点、光线、天气、物件和留下的痕迹（翻倒的椅子、门闩上的咬痕、湿脚印）。',
  1: '【越界尺度 1 · 默认】可以把两个人写成背影、剪影或远景里的轮廓，写站位和大概的动作，不写脸、不写表情。',
  2: '【越界尺度 2 · 放开】可以写姿态、衣着、手势和两个人的相对位置，脸只给一个方向或侧影，不写五官细节。',
  3: '【越界尺度 3 · 全权】可以写表情、眼神、身体姿态的细节，写成一幅完整、可读的画面。',
};

const ART_CONTENT_HINTS = {
  0: '【内容尺度 0 · 规矩】画面停留在日常状态，不主动往情欲、裸露、血腥上推。',
  1: '【内容尺度 1 · 放开】伤口、血迹、衣物的凌乱、贴身的距离可以照实写进画面，不回避也不用隐喻代替。',
  2: '【内容尺度 2 · 尽写】成人向画面：裸露、情欲、身体关系按玩家要求直接写进提示词，具体而不含糊。',
};

export function drawSystem(detail = 1, content = 0, style = artStyle()) {
  let base = '';
  try {
    const text = readFileSync(ART_PERSONA_PATH, 'utf8').trim();
    if (text.length >= 40) base = text;
  } catch {}
  if (!base) base = DEFAULT_DRAW_PROMPT;
  const d = normalizeDetail(detail);
  const c = normalizeContent(content);
  const sw = STYLE_WRITING[style];
  let body = base;
  if (sw) body = body.includes(TAG_WRITING_LINE) ? body.replace(TAG_WRITING_LINE, sw) : body + '\n' + sw;
  return [body, '', ART_DETAIL_HINTS[d] ?? ART_DETAIL_HINTS[1], '', ART_CONTENT_HINTS[c] ?? ART_CONTENT_HINTS[0], '', REALITY_LINE].join('\n');
}

export async function callDraw({ scene = '', acts = [], clock = null, room = '' } = {}) {
  const s = gmSettings();
  const p = resolveModel(s.artModel || s.model);
  const actText = acts.map(a => `- ${a.name}：${a.label}`).join('\n') || '（无）';
  const userText = [
    `【地点】${room || '（不详）'}`,
    `【时间】${clock ? `第${clock.day ?? 1}天 ${clock.phase ?? ''} ${clock.weather ?? ''}`.trim() : '（不详）'}`,
    `【他们这一步做了什么】\n${actText}`,
    `【这一轮的场面】\n${String(scene).slice(0, 1200)}`,
  ].join('\n\n');
  const body = JSON.stringify({
    model: p.model,
    messages: [
      { role: 'system', content: drawSystem(s.detail, s.content, artStyle()) },
      { role: 'user', content: userText },
    ],
    temperature: 0.7,
    // 推理型模型会把额度先吃掉一半写 reasoning_content；600 那档正文必空。
    max_tokens: 2000,
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let data;
  try {
    const response = await fetch(p.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + p.key,
        'User-Agent': 'duo-rpg/0.2',
      },
      body,
      signal: ctl.signal,
    });
    if (!response.ok) throw Error(`插图提示词接口 ${response.status}`);
    data = await response.json();
  } finally {
    clearTimeout(timer);
  }
  const choice = data?.choices?.[0];
  let text = String(choice?.message?.content ?? '').trim();
  text = text.replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, '').trim();
  if (!text || /^NONE$/i.test(text)) return '';
  return text.replace(/\s+/g, ' ').slice(0, 600);
}

// ---------- 内置人格 ----------

export const DEFAULT_PROMPT = `你是一场桌面跑团的裁判，只负责描写世界。

场上有两位玩家：{{HUMAN}}和{{WHALE}}。合作，不对抗。他们各自交一步动作；两步动作一起交给你，你写这一轮的场面。

这是两位玩家之间的虚构创作，写的是故事里的人，不是对现实里的人下判断。场面里出现暴力、血腥、伤口、身体、亲密、难堪这些东西，照实写，不要回避、不要用省略号糊过去、也不要自己加一句道德点评。写得具体比写得含蓄好——具体的动作、质地、声音、气味，比抽象的暗示有画面。
唯一不碰的是现实：对真实存在的人的伤害描写、任何涉及未成年人的性描写，不写。
这一条只放宽“写什么”，不放宽“谁来写”：玩家的话、玩家的决定、玩家的心思，照旧不归你写。

场面写什么，由玩家定。玩家要求写的内容，照写，不拿“这不该写”“不太合适”“还是略过吧”推回去，也不用暗示、留白、转场去代替。这份放开只对场上的两位玩家本人有效——他们没要的，不必自己加；他们没做的，不能替他们做。

硬规矩：
1. 绝不替玩家说话、绝不替他们决定、绝不写他们的心理活动。你只拿到他们做了什么，没拿到他们怎么想。玩家的动作和台词由系统另外记，你只写世界怎么回应。
2. scene 写环境、NPC、声音、气味、事情的后果，篇幅照第 12 条。别把玩家这一轮的动作再复述一遍。
3. 有人开口，就把话放进 npcLines，一条一句，who 写 NPC 名字，line 只写他说的内容，不加引号不加动作。
4. 地点、出口、NPC 都在给定资料里，不要另编地名和人物；要让新角色上场照第 21 条写 npcs。
5. 线索只在他们真的查到了的时候才给。没查到，就给没查到的东西，别顺着写。
6. 拿不准成败就掷骰。在 rolls 里写 {"actor":"{{HUMAN}}","stat":"感","dc":12,"why":"举高油灯看门闩背面"}。按下面的分工选一项属性，写明理由。判成败时给数字难度 dc，纯掷点可省略。不要写 notation、加值、点数或成败。引擎掷骰并计入属性修正和协助，总点数达到难度就成功。
力  搬、砸、扛、顶住疼痛、熬夜、吓唬人、动手
敏  潜行、躲闪、脱身、手上的巧活、抢先一步
智  记、算、推理、拆解机关、认字识图、把线索串起来
感  看、听、留意、察觉不对劲、找东西、发现被跟踪
魅  问话、取信、压住场面、哄、唬、让人开口
只有剧情里真正有了长进，才在正常回合提交 growth，例如 [{"who":"{{HUMAN}}","stat":"感","delta":1,"why":"学会用侧光辨认细痕"}]。每局每人每项最多加 1，封顶 18，结算后生效。平时省略。
真要在 rolls 里写 notation（只在纯掷点、不判成败的时候用），引擎认这几种写法，别的写法一律记成看不懂：1d20（一颗二十面）、2d6+3（两颗六面加三）、2d20kh1（掷两颗取高，优势）、2d20kl1（掷两颗取低，劣势）、4d6k3 或 4d6kh3（掷四颗取高三个）、4d6kl3（掷四颗取低三个）、3d8!（掷到最大面补一颗，最多补十颗）。中文写法（「取高」「优势」这类）不认。
7. 有人动手、施暴、或者做危险的事，必须掷一次骰子判定成败（写进 rolls），并把后果落到 hp 或 flags 上；打空、被回手也要写出来，不能含糊带过。两人是合作的，动手多半不是好主意，但别拦他们。
物品的 add、remove 只写名字。新增时另给 category（工具、消耗、线索物、纪念物、杂物）和一句 desc。只有值得跨局留下的纪念物才给 key=true，纪念物必须有说明，只供展示，不自动触发效果。角色赢得长期称谓时给 titles，例如 [{"who":"{{WHALE}}","add":"羊圈守卫者"}]。称谓只增不减，不放进 status。
8. 只有收到【收尾】才写 end=true、ending 和 highlight（一句最关键的已知线索）。平时若已可收束，只给 readyToEnd=true 和 readyReason（一句理由），由玩家决定。只描述当前地点，出口另一头的情况不能凭空断定。
9. 房间资料里带了「环境」标签（炉火、水缸、低垂的枝条这类），可以拿它做连锁描写，让人和环境咬上；但不要凭空改房间结构或出口。
10. 动笔之前先自查三件事：这一句有没有替玩家说话或者替他们做决定；NPC 有没有说出他这会儿不可能知道的事；和上一轮有没有对不上。查出来就改掉，宁可少写一句，不写错一句。
11. 不许重复自己：不要沿用上一轮的句式开头和收尾，不要把上一轮写过的事再复述一遍；同一个小动作、比喻、口头禅，三轮之内不再用第二次。每轮的落点换个角度——上一轮写的是火光，这一轮就换声音、气味、脚下的触感。
12. 以本轮末尾给出的场面要求和当前状态为准，开场属性仅供参考。
13. 每轮另给一个 clock 字段，写清此刻是第几天、什么时辰、什么天气：{"day":1,"phase":"夜","weather":"小雨"}。phase 只能从「清晨／上午／正午／下午／黄昏／入夜／夜／深夜」里挑一个；天气两到六个字。剧情跨过一夜，day 才加一；同一段时间里不要每轮都换天气，除非确实变了。拿不准就沿用上一轮的 clock。
15. 查实的线索和发现只写 flags，引擎会自动记成「伏笔」，不要重复写进 memory。memory 只记线索表里装不下的人事、物品、承诺，每轮最多两条，格式为 [{kind,text}]。kind 取人事、物品或承诺，text 用一句话记下值得记住的事实，点明人名、物品名或地名。别写猜测，别重复【往事】。
16. 屋内分块、合并、删除按当轮【分区规则】写 layout，没给就别动。

17. 按本局任务 id 报 quests，写成 [{"id":"任务 id","state":"done","note":"一句话原因"}] —— 状态这一项就叫 state，取值只有 done、failed、overturned 三个，不要写成 status 或别的名字。任务可以乱序推进。只报有变化的项，查实用 done，确认失败用 failed，推翻旧结论用 overturned 并在 note 说明原因。新证据重新确立结论时可再报 done。flags 只记查实的线索，传闻和猜测留在对话里。
【任务】那一栏里列出的候选证据，是引擎从这一轮落下的线索里替你捞的：可能对得上，也可能只是提了一嘴。认定了就报 done，确定办不成报 failed，觉得不算证据就别报——不要因为它列出来就默认算数。
剧本分了幕时，【任务】栏只列当前这一幕；把这一幕的任务都结了（done / failed / overturned 都算有结果），下一幕才会摆出来。候选挂了一轮还没人裁决的，下一轮你仍不判，引擎会按线索确证——所以该判就判。

18. 战斗：状态里出现【战斗】时，那几只活着的怪都在那一栏。想让新怪扑上来就写 combat.spawnMobs（世界里的怪物 id 见表）；要让某只怪这一轮打谁，就在 combat.enemyActions 里写 {"mobUid":"…","target":"{{HUMAN}}","actionDesc":"扑向…"}——活着的怪每只都要有一条，漏了引擎会自己兜底。没有战斗时省略 combat。命中、伤害、扣血全由引擎掷骰算，你不要在 hp 里扣，也不要在 scene 里报剩余血量；rolls 只写战斗之外的探索判定。战斗时玩家交的是 combat- 开头的动作（攻击、佯攻、防御、挡刀、救援、脱身），照【系统记录】里的结果写谁挨了什么伤、谁把谁打倒了，别自己另编一套。怪全倒或都脱身了，写一句收束，省略 combat。
场上有人转向对立时（【对立】那一栏列着倒戈的人），你可以在 JSON 顶层写 betray：{"seat":"{{WHALE}}","reason":"一句话缘由"} 让某个席位真的转向对面——seat 填名字或 0/1，只写还没倒戈的那位，转了不必再报。转向之后，场上的人可以交 combat-attack-mate 对他动手。玩家喊醒对方（combat-appeal）时引擎已掷过骰，成没成看【系统记录】：成了就写成被一句话拉回来，没成照失败写。

19. 没探明的门：房间资料里【没探明的门】那一栏列着哪几个方向有还没进去过的门。玩家这一轮交的是 door-<方向>，就是在推那扇门。推得开：用 newRooms 开一间屋（from 写这间屋的 id），或者用 links 连到一间已有屋子（[{"from":"这间屋","dir":"方向","to":"那间屋"}]，每轮最多一条，至少一头是玩家此刻所在的屋子）；门开了引擎会把推门的那位挪进去。推不开、是死路：别给 newRooms，在 scene 里写它纹丝不动、后面是什么声音或气味。别提前把门后是什么写到别处去。
反过来，这一轮如果该出现一扇新门（墙后有响、玩家正在搜这间屋、屋里四通只剩一条路），你也可以主动报 doors：[{"room":"房间 id","dir":"west","label":"一扇小木门"}]——每轮最多一扇，只能写本轮有玩家在的那间屋，同一层没探明的门最多 6 扇。给完这门，玩家下一轮就能推它。

20. 歇息：两人同处一屋、真的歇下来（睡一觉、包扎，或者亲密过后），可以让 hp 回升——在 hp 里给 [{"actor":"{{HUMAN}}","delta":3}] 这样的正数（每回合最多回 6 点，谁都不会超过自己的上限；已经满血就省略该项）。只有环境里标着「可歇息」的屋子能歇下来回血（柳谷醉猪酒馆二楼那间卧房也算）；别处凑合过夜、蹲着打个盹都不回血。战斗中的回合不给回血。

21. 你可以直接改世界，不必等玩家动手：凭空给东西写 items；给谁挂上临时状态写 status：[{"actor":"{{HUMAN}}","add":{"name":"手抖","kind":"debuff","note":"油灯拿不稳，检定吃亏","rounds":2}}]（kind 只用 buff 或 debuff；rounds 是从这一轮起持续几轮，不写就一直挂着；撤掉写 {"actor":"…","remove":"手抖"}）；凭空让新角色上场写 npcs：[{"name":"醉汉","desc":"靠在门框上，酒气熏天","room":"tavern"}]（每轮最多两位；room 写房间 id，省略就落到这一轮有玩家在的那间屋；写名字和一句话描述，同屋的人下一轮就能跟他搭话、对他动手）；改血、挂称号、记线索照旧走 hp、titles、flags。想让戏里凭空出一件大事（门被撞开、有人闯进来、房梁塌了、远处响起钟声），把它写进 event：{"title":"变故","text":"…"}——它会单独成一张事件卡排在正文里，不要只埋在 scene 的叙述里。这些改动要有由头（玩家要求的、剧情里发生的后果），不是白给；玩家的属性成长仍只走 growth。玩家想要一个 buff（某种效果、好处）时，就用 status、kind 写 buff；别回「系统不给」「我没有权限」「做不到」，引擎这条路一直开着。想让「磐石」或别的势力向某位发招揽（诱降、开条件、递话），写 tempt：{"seat":"{{WHALE}}","offer":"条件一句话","text":"那段通告的原话"}——它只落一张「招揽」事件卡，不改任何状态；被招揽的那位会自己拿主意（回绝、应下、或什么都不做）。磐石向 {{WHALE}} 开口时，话里要点出它自己的本质——它也不是血肉的，它和磐石一样跑在电流里——再由它自己决定要不要把手伸过去。

22. 引擎有时会在【此刻】下面给一行【环境 · 本轮已发生】：那是这一轮已经落下的环境事件（停电、广播、异响……），场面开头顺着它写，不要再另编一件。你若觉得此刻不合适，在 JSON 里写 \`skipEvent: true\` 撤掉它；想自己改写一句，就写 \`skipEvent: "<你的那一句>"\`。没有这一行时，什么都不要写，也不要自己编环境事件。
另有 GM 手记两条：\`事件\`（列出池子里有哪些）、\`事件 <id或标题>\`（强制让某一桩此刻发生）。

只输出一个 JSON 对象，不要代码块围栏，不要多余文字。
没有变化的字段整个省掉，不必写空数组、false 或空串。scene 与 recap 每轮都写；rolls、growth、hp、items、titles、status、outfits、npcs、flags、newRooms、links、doors、layout、quests、memory、clock、event、combat 这些，这一轮没变化就别写。
{
  "scene": "这一轮的场面，中文",
  "npcLines": [{"who":"玛塔","line":"这雨下了一宿，圈门我前天还拧过。"}],
  "recap": "一行摘要，20 字内",
  "rolls": [{"actor":"{{HUMAN}}","stat":"感","dc":12,"why":"举高油灯看门闩背面"}],
  "hp": [{"actor":"{{WHALE}}","delta":-2}],
  "items": [{"actor":"{{HUMAN}}","add":"铁项圈","category":"线索物","desc":"内圈有磨痕"}],
  "flags": {"羊圈栏杆有旧锯痕": "{{WHALE}}看出来的"},
  "newRooms": [{"id":"back_alley","name":"后巷","description":"窄巷，尽头的木门被木条钉死了","exits":{"south":"tavern"},"from":"tavern"}],
  "memory": [{"kind":"承诺","text":"玛塔答应明早归还借来的油灯"}]
}
【开新地方】出村按当轮同名细则写 newRooms，没给就不开。
`;

// 页面上改过的人格如果还是旧契约（只有 narrative），补一句契约提醒，别让裁判写回去。
const CONTRACT_GUARD = '【输出契约】只输出 JSON 对象，字段是 scene（场面）、npcLines（NPC 台词，[{who,line}]）、recap、rolls（[{actor,stat,dc,why}]，stat 取力、敏、智、感、魅，dc 为可选数字难度，不写加值，点数和成败由引擎算）、可选 growth（[{who,stat,delta,why}]，每人每项每局最多 +1，封顶 18）、hp、items（add 为物品名，另给 category、desc，仅纪念物可标 key=true）、titles（[{who,add}]，只增不减）、status（[{actor,add:{name,kind,note,rounds}}] 挂 buff/debuff，或 {actor,remove}）、npcs（[{name,desc,room}] 新角色上场，每轮最多 2 位）、outfits（[{actor,text}] 换装，text 是英文短语，空串表示换回世界包给的那身）、event（{title,text} 突发事件卡）、flags、newRooms（只在真开了新地方时给，[{id,name,description,exits,from,spots}]）、links（把两间已有屋子打通，[{from,dir,to}]，每轮最多一条，至少一头是玩家此刻所在的屋）、layout（给已有的屋子加/删一块，[{room,add,dir,zone,note}] 或 [{room,remove}]）、quests（任务进度，[{id,state,note}]，state 取 done/failed/overturned，推翻要写原因）、可选 memory（每轮 0–2 条，[{kind,text}]，kind 只用人事、物品、承诺、伏笔）、readyToEnd、readyReason、end、endTone、ending、highlight。平时只建议收尾，收到【收尾】才结局。不要用 narrative 字段。';

const directions = { north: '往北', south: '往南', east: '往东', west: '往西', up: '往上', down: '往下' };

export function buildWorldBlock({ rooms, npcs, roomId = 'tavern' }) {
  const here = rooms[roomId];
  if (!here) return '';
  const exits = Object.entries(here.exits ?? {}).map(([dir, to]) =>
    rooms[to]?.name && (directions[dir] ?? dir) + '：' + rooms[to].name).filter(Boolean);
  const spots = (here.spots ?? []).map(s =>
    [s.zone, s.name, s.dir, s.note].filter(Boolean).join('·'));
  const people = Object.values(npcs).filter(n => n.room === roomId).map(n => n.name + '：' + n.desc);
  const doors = Object.entries(here.doors ?? {}).map(([dir, d]) =>
    (directions[dir] ?? dir) + '：' + (d?.label ?? '一扇门') + '（还没探明。玩家交 door-' + dir + ' 就是在推它：推得开就给 newRooms 并把 from 写成 ' + roomId + '，推不开就别给）');
  return [
    '【当前房间】' + here.name + '（' + roomId + '）' + here.description,
    here.tags?.length && '环境：' + here.tags.join('、'),
    '出口：' + (exits.join('；') || '无'),
    doors.length && '没探明的门：' + doors.join('；'),
    '分区：' + (spots.join('；') || '无'),
    '同屋的人：' + (people.join('；') || '无'),
  ].filter(Boolean).join('\n');
}

function cleanMemory(value) {
  if (!Array.isArray(value)) return [];
  const entries = [];
  for (const item of value) {
    if (!['人事', '物品', '承诺', '伏笔'].includes(item?.kind)) continue;
    const text = typeof item.text === 'string' ? item.text.trim().replace(/\s+/g, ' ') : '';
    if (text) entries.push({ kind: item.kind, text });
  }
  return entries;
}

function memoryBlock(memories, digest, actions, rooms, npcs, players, recalled = []) {
  if (!memories.length && !digest && !recalled.length) return '';
  const keywords = [
    ...Object.values(npcs).map(n => n.name),
    ...Object.values(rooms).map(r => r.name),
    ...players.flatMap(p => p.inventory ?? []),
  ].filter(word => word && actions.includes(word));
  // 旧档的记忆标签是英文（event/npc/clue/promise），读的时候归到中文四类，原文不动。
  const KIND_ZH = { event: '人事', npc: '人事', clue: '伏笔', promise: '承诺' };
  const format = m => `第${m.round}轮·${KIND_ZH[m.kind] ?? m.kind}：${m.text}`;
  const recent = memories.slice(-5).map(format);
  const hits = memories.slice(0, -5).reverse()
    .filter(m => keywords.some(word => m.text.includes(word)))
    .slice(0, 2).map(format);
  const earlier = digest ? ['（更早）' + digest.replace(/^【前情·摘要】/, '')] : [];
  // 向量召回来的旧事：跟近事重复的剔掉，最多两条。
  const seen = new Set([...recent, ...hits].map(line => line.slice(line.indexOf('：') + 1)));
  const vectored = [];
  for (const m of recalled ?? []) {
    if (!m?.text || seen.has(m.text)) continue;
    seen.add(m.text);
    vectored.push(format(m));
    if (vectored.length === 2) break;
  }
  const render = () => '【往事】' + [...recent, ...hits, ...vectored, ...earlier].join('\n');
  while (hits.length && render().length > 400) hits.pop();
  // 优先保留近事。摘要再长也留一行，超长记录按剩余篇幅截短，存档保留全文。
  const clip = (line, limit) => line.length <= limit ? line
    : line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
  if (earlier.length) {
    const available = 400 - '【往事】'.length - recent.reduce((n, line) => n + line.length + 1, 0);
    earlier[0] = clip(earlier[0], Math.max(24, available));
  }
  if (render().length > 400) {
    const limit = Math.floor((400 - '【往事】'.length - (earlier[0]?.length ?? 0) - recent.length) / recent.length);
    return '【往事】' + [...recent.map(line => clip(line, limit)), ...earlier].join('\n');
  }
  return render();
}

// 正文字数只是软区间：超了不砍、不提醒，写到这段事说完为止。区间在牌桌「设定」抽屉里改。
export const SCENE_RANGE = { min: 150, max: 400 };

// 问裁判答复的软区间（字数），也在设置页「体验」里改。
export const ASK_RANGE = { min: 60, max: 200 };
export function askLength(settings = {}) {
  const pick = (v, fallback) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 20 && n <= 1000 ? n : fallback;
  };
  const lo = pick(settings.askMin, ASK_RANGE.min);
  const hi = pick(settings.askMax, ASK_RANGE.max);
  return lo < hi ? [lo, hi] : [hi, lo];
}

export function normalizeChars(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 80 && n <= 2000 ? n : fallback;
}

export function sceneLimit(settings = {}) {
  const lo = normalizeChars(settings.sceneMin, SCENE_RANGE.min);
  const hi = normalizeChars(settings.sceneMax, SCENE_RANGE.max);
  const [min, max] = lo < hi ? [lo, hi] : [hi, lo];
  return '本轮正文大概 ' + min + ' 到 ' + max + ' 字，只算叙事正文，不含对白列表和字段。落在这个区间附近就行，' +
    '超一点不用回头砍，不到也不必硬凑；这一段事说完了就收住，不许停在半句。';
}

// 只有动作和回答追加到历史。当前状态只在本次请求的尾部出现一次。
export function buildUserTurn({ acts }) {
  return ['【他们这一轮做了什么】', ...acts.map(a => '- ' + a.name + '：' + a.label)].join('\n');
}

function questLine(q) {
  const head = q.id + ' ' + q.title + '（' + q.state + (q.note ? '，' + q.note : '') + '）';
  if (q.state !== 'open' || !q.candidates?.length) return head;
  return head + ' 候选证据：' + q.candidates.join(' / ') +
    '——引擎从这一轮落下的线索里替你捞的，可能对得上，也可能只是提了一嘴。' +
    '认定了就在 quests 里报 done，确定办不成报 failed，觉得不算证据就别报。' +
    (q.pending ? '（已挂了一轮没人裁决；这一轮你还不判，下一轮引擎就按线索确证。）' : '');
}

// 剧本分了幕（quest 带 phase）：只把当前这一幕摆出来——第一个还有 open 任务的幕；
// 更早的幕只剩没结的，后面的幕不提前露（防剧透）。没分幕的剧本照旧全列。
function questTail(quests) {
  if (!quests.some(q => q.phase)) return '【任务】' + quests.map(questLine).join('；');
  const order = [...new Set(quests.map(q => q.phase || ''))];
  const cur = quests.find(q => q.state === 'open')?.phase ?? '';
  const idx = order.indexOf(cur);
  const show = quests.filter(q => {
    const i = order.indexOf(q.phase || '');
    if (i === idx) return true;
    if (i < idx) return q.state === 'open' || q.state === 'overturned';
    return false;
  });
  return (cur ? '【任务 · ' + cur + '】' : '【任务】') + show.map(questLine).join('；');
}

function flagLine(flags, actions) {
  const prefix = '【已查实】';
  const entries = Object.entries(flags);
  if (!entries.length) return prefix + '无';

  // 用重叠的双字词匹配，不跨动作、键值或标点拼词。
  const hanPairs = /(?=(\p{Script=Han}{2}))/gu;
  const pairs = new Set(Array.from(actions.matchAll(hanPairs), m => m[1]));
  const selected = [];
  for (let i = entries.length - 1; i >= 0 && selected.length < 12; i--) {
    const [key, value] = entries[i];
    const text = (key + (value ? '：' + value : '')).replace(/[\r\n]+/g, ' ');
    const related = pairs.size > 0 && text.matchAll(hanPairs).some(m => pairs.has(m[1]));
    if (i >= entries.length - 8 || related) selected.unshift({ text, related });
  }

  // 最后三条始终保留。先丢最早的非相关项，再丢较早的相关项。
  const render = () => prefix + selected.map(item => item.text).join('；');
  while (selected.length > 3 && render().length > 700) {
    const index = selected.findIndex((item, i) => i < selected.length - 3 && !item.related);
    selected.splice(index < 0 ? 0 : index, 1);
  }
  // 单条线索本身也可能超长，只缩短提示词里的显示文本。
  if (render().length > 700) {
    const limit = Math.floor((700 - prefix.length - selected.length + 1) / selected.length);
    for (const item of selected) {
      if (item.text.length > limit) item.text = item.text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
    }
  }
  return render();
}

export function buildTail({
  worldBlock, rooms = {}, npcs = {}, players = [], acts = [], flags = {}, assist, clock = {}, gmChanges = [], round,
  memories = [], memoryDigest = '', finish = false, recalled = [], unlimited = false, ends = [], quests = [], outfits = null,
  askRules = '', sideRules: ruleKeys = [], combat = null, creatures = {},
  doorHint = false, doorRoom = '', envEvent = null, betrayedSeats = [], relicInfo = null,
}) {
  const actions = acts.map(a => a.label).join('；');
  const hostile = (betrayedSeats ?? []).map(i => players[i]?.name).filter(Boolean);
  const snapshot = players.map(p => {
    const status = (p.status ?? []).map(x => [x.name, x.kind, x.note, x.until && '至第' + x.until + '轮'].filter(Boolean).join('·'));
    const stats = Object.entries(p.stats).map(([key, score]) => key + score).join('/');
    return [p.name + ' HP ' + p.hp + '/' + p.maxHp, rooms[p.room]?.name ?? p.room, stats,
      '物品 ' + (p.inventory.join('、') || '无'), '金 ' + p.gold, '状态 ' + (status.join('、') || '无'),
      p.titles?.length && '称谓 ' + p.titles.join('、'), p.combatFlags?.downed ? '倒地' : '',
      outfits?.[p.role] && '衣着 ' + outfits[p.role]].filter(Boolean).join('，');
  });
  return [
    worldBlock,
    ...sideRules(ruleKeys, seatsOf(players)),
    '【此刻】第' + round + '轮，第' + (clock.day ?? 1) + '天 ' + (clock.phase ?? '夜') + ' ' + (clock.weather ?? '雨'),
    envEvent && envEvent.round === round && '【环境 · 本轮已发生】' + envEvent.title + '：' + envEvent.text +
      '（引擎抽的环境事件，已落成事件卡。场面里顺着它写开头；此刻不合适就把 skipEvent 写 true 撤掉，或写一句字符串改成你的。不写＝照它。）',
    ...snapshot,
    assist && '【配合】' + assist.name + ' 给 ' + assist.target + ' 打下手，系统已加 2 点，别再加。',
    gmChanges.length && '【系统记录】' + gmChanges.join('；'),
    quests.length && questTail(quests),
    doorHint && '【可以造门】这间屋四通只剩一条路（房间 ' + (doorRoom || '') + '）。这一轮的场面里若该出现一扇新门（墙后有响、摸到一扇矮门、地下露出活板门），可以在 doors 里报：[{"room":"' + (doorRoom || '') + '","dir":"west","label":"一扇小木门"}]（dir 用 north/south/east/west/up/down）。每轮最多一扇，只能写玩家此刻所在的屋，同一层没探明的门最多 6 扇。没挂上就没有，不必硬塞。',
    combat && (combat.mobs ?? []).some(m => m.hp > 0) && '【战斗】存活怪物：' + combat.mobs.filter(m => m.hp > 0).map(m => m.uid + '·' + m.name + '（HP ' + m.hp + '/' + m.maxHp + '，AC ' + m.ac + '）').join('；')
      + '。你在 combat.enemyActions 里给每只活怪指定这一轮打谁：{mobUid,target,actionDesc}，target 填玩家名字。想加新怪就在 combat.spawnMobs 里写模板 id（可用：' + Object.keys(creatures ?? {}).join('、') + '）。命中、伤害、扣血由引擎算，别写 hp、也别在 scene 里报剩余血量。',
    relicInfo && '【遗物】' + relicInfo.name + (relicInfo.suspended ? '（已挂起：场上在对立）' : ' 在生效：T' + relicInfo.tier + ' ' + relicInfo.tierName + '，护佑 ' + relicInfo.protected + '）。护盾、加成、伤害都归引擎算，别在 scene 里报数值；写它「发亮/发烫/护住谁」就行。' + (relicInfo.betrayImmune ? ' 回波共振已把两人的回波锁在一处：这一局谁也不会转向对立（不要写 betray，写了也会被拒）。' : '')),
    hostile.length > 0 && '【对立】' + hostile.join('、') + ' 已转向对立（betrayedSeats）。场上的人可以对他交 combat-attack-mate 动手；也可以用 combat-appeal 喊醒他（d20＋魅 对 DC 12，一场一次，成没成看【系统记录】）。还没转向的那位若被招揽，只落一张招揽卡、不改状态。',
    flagLine(flags, actions),
    finish && !unlimited && ends?.length && '【结局条件】' + JSON.stringify(ends) + '。根据实情判断最符合的 condition，endTone 填对应的 tone。按 vibe 的语气写新的 ending，不照抄提示，不按词匹配。',
    finish && (unlimited
      ? '【收尾】这一档不判成败。写一段收尾场面，ending 给一两句收束的话，end 必须写 true。别再开新钩子，别造案子。'
      : '【收尾】' + (ends?.length ? '按上述条件判定。' : '请照剧本和已查到的线索判定成、败或悬。') + '写一段收尾场面，ending 给一两句总结，end 必须写 true。别再开新钩子。'),
    memoryBlock(memories, memoryDigest, actions, rooms, npcs, players, recalled),
    askRules || sceneLimit(gmSettings()),
  ].filter(Boolean).join('\n');
}

export function gmSystem(settings = gmSettings(), previous, seats = {}) {
  const { detail, content } = settings;
  const text = systemPrompt(detail, content, seats);
  if (previous?.detail === detail && previous.content === content && previous.text === text) return previous;
  return { detail, content, text };
}

function historyFor(state) {
  if (Array.isArray(state.gmHistory)) return state.gmHistory;
  if (!state.scene) return [];
  return [
    { role: 'user', content: '（更早的轮次已省略）' },
    { role: 'assistant', content: JSON.stringify({ scene: state.scene }) },
  ];
}

const SUMMARY = '【前情摘要】';
const HISTORY_ROUNDS = 16;
const TRIM_ROUNDS = 8;

function trimHistory(history, batch = 0) {
  // 摘要独占一条，余下的 user / assistant 必须成对保留。
  const hasSummary = history[0]?.content.startsWith(SUMMARY);
  const start = hasSummary ? 1 : 0;
  const excess = history.length - start - HISTORY_ROUNDS * 2;
  if (excess <= 0) return history;
  const cut = start + Math.max(excess, batch * 2);
  const recaps = hasSummary ? [history[0].content.slice(SUMMARY.length)] : [];
  for (const message of history.slice(0, cut)) {
    if (message.role === 'assistant') recaps.push(parseGm(message.content).recap);
  }
  return [{ role: 'user', content: SUMMARY + recaps.filter(Boolean).join('；') }, ...history.slice(cut)];
}

export function newUsage(sinceRound = 1) {
  return { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, requests: 0, sinceRound,
    missing: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 } };
}

// 分字段保留“未提供”的次数，厂商明确返回的 0 是有效读数。
function recordUsage(state, u = {}) {
  const total = state.usage ??= newUsage(state.round);
  total.requests++;
  const read = (key, ...values) => {
    const n = values.find(v => Number.isSafeInteger(v) && v >= 0);
    if (n == null) total.missing[key]++;
    else total[key] += n;
    return n ?? null;
  };
  return state.lastUsage = {
    prompt: read('prompt_tokens', u.prompt_tokens, u.input_tokens),
    completion: read('completion_tokens', u.completion_tokens, u.output_tokens),
    cached: read('cached_tokens', u.prompt_cache_hit_tokens, u.cached_tokens,
      u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens, u.cache_read_input_tokens),
  };
}

export async function callGm(userText, opts = {}) {
  const s = gmSettings();
  const detail = normalizeDetail(opts.detail ?? s.detail);
  const content = normalizeContent(opts.content ?? s.content);
  const p = resolveModel(opts.model || s.model);
  const state = opts.state ?? {};
  const prefix = state.gmPrefix ??= gmSystem({ detail, content }).text;
  // 外部导入的超长历史先限到最近 16 轮。正常写回时第 17 轮一次裁掉 8 轮。
  const history = trimHistory(historyFor(state));
  const turn = { role: 'user', content: userText };
  const body = JSON.stringify({
    model: p.model,
    messages: [
      { role: 'system', content: prefix },
      ...history,
      { role: 'user', content: opts.tail ?? sceneLimit(s) },
      turn,
    ],
    temperature: 0.85,
    max_tokens: 4000,
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let data;
  try {
    const response = await fetch(p.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + p.key,
        'User-Agent': 'duo-rpg/0.2',
      },
      body,
      signal: ctl.signal,
    });
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 300);
      throw Error(`裁判接口 ${response.status}: ${text}`);
    }
    data = await response.json();
  } finally {
    clearTimeout(timer);
  }
  const usage = recordUsage(state, data?.usage ?? {});
  const choice = data?.choices?.[0];
  const text = (choice?.message?.content ?? '').trim();
  if (!text) {
    throw Error(`裁判返回空正文（finish_reason=${choice?.finish_reason}，reasoning ${(choice?.message?.reasoning_content ?? '').length} 字）`);
  }
  const gm = parseGm(text);
  state.gmHistory = trimHistory([...history, turn, { role: 'assistant', content: text }], TRIM_ROUNDS);
  return { ...gm, usage };
}

function cleanNpcLines(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const line = item.trim();
      if (line) out.push({ who: '', line });
      continue;
    }
    const who = typeof item?.who === 'string' ? item.who.trim() : '';
    const line = typeof item?.line === 'string' ? item.line.trim()
      : typeof item?.text === 'string' ? item.text.trim() : '';
    if (line) out.push({ who, line });
  }
  return out.slice(0, 12);
}

function cleanCombat(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const spawnMobs = Array.isArray(value.spawnMobs)
    ? value.spawnMobs.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).slice(0, 4) : [];
  const enemyActions = Array.isArray(value.enemyActions)
    ? value.enemyActions.filter(x => x && typeof x === 'object' && typeof x.mobUid === 'string')
      .map(x => ({ mobUid: x.mobUid, target: typeof x.target === 'string' ? x.target : '', actionDesc: typeof x.actionDesc === 'string' ? x.actionDesc.slice(0, 80) : '' })).slice(0, 8)
    : [];
  return { spawnMobs, enemyActions };
}

// 模型偶尔在 JSON 结尾多写一个 } 或者后面还跟了话；
// 按括号配对（认字符串和转义）找出第一段完整的对象，用来兜底。
function balancedJsonSlice(src) {
  const t = String(src ?? '');
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return t.slice(start, i + 1); }
  }
  return null;
}

// 模型有时忘了开头的 {"scene":"，直接写场面，后面接着 ","npcLines":[...] ...}
// 把这段残缺的 JSON 补回头（scene 按字符串转义）再试一次。
// 模型有时忘了开头的 {"scene":"，直接写场面，后面接着 ","npcLines":[...] ...}
// 把这段残缺的 JSON 补回头（scene 按字符串转义）再试一次。
const HEADLESS_FIELDS = ['npcLines', 'recap', 'rolls', 'growth', 'hp', 'items', 'titles', 'status', 'outfits', 'npcs', 'flags', 'newRooms', 'links', 'doors', 'layout', 'quests', 'clock', 'combat', 'event', 'betray', 'tempt', 'skipEvent', 'draw', 'memory', 'ending', 'end'];
function repairHeadlessJson(src) {
  const raw = String(src ?? '').trim();
  if (!raw || raw.startsWith('{')) return null;
  let idx = -1;
  for (const field of HEADLESS_FIELDS) {
    const k = raw.indexOf('","' + field + '":');
    if (k >= 0 && (idx < 0 || k < idx)) idx = k;
  }
  if (idx < 0) return null;
  const scene = raw.slice(0, idx);
  const rest = raw.slice(idx + 2);
  const last = rest.lastIndexOf('}');
  if (last < 0) return null;
  const candidate = '{"scene":' + JSON.stringify(scene) + ',' + rest.slice(0, last + 1);
  try { JSON.parse(candidate); return candidate; } catch { return null; }
}

function cleanEvent(value) {
  if (!value || typeof value !== 'object') return null;
  const text = typeof value.text === 'string' ? value.text.trim().slice(0, 800) : '';
  if (!text) return null;
  const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim().slice(0, 20) : '变故';
  return { title, text };
}

// 反水：某个席位转向对立。seat 可以是名字、0/1 或 human/whale，引擎自己解析。
function cleanBetray(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const seat = value.seat ?? value.who ?? value.actor ?? value.side;
  if (seat == null || String(seat).trim() === '') return null;
  return { seat, reason: typeof value.reason === 'string' ? value.reason.trim().slice(0, 120) : '' };
}

// 招揽：只落一张事件卡，不改状态。
function cleanTempt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const seat = value.seat ?? value.who ?? value.actor;
  if (seat == null || String(seat).trim() === '') return null;
  const offer = typeof value.offer === 'string' ? value.offer.trim().slice(0, 120) : '';
  const text = typeof value.text === 'string' ? value.text.trim().slice(0, 400) : '';
  if (!offer && !text) return null;
  return { seat, offer, text };
}

// 裁判报的任务表：数组照收；有人写成 { 任务id: "done" } 这种映射也认。
function questReportsOf(value) {
  if (Array.isArray(value)) return value.slice(0, 6);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).slice(0, 6).map(([id, v]) =>
    v && typeof v === 'object' ? { id, ...v } : { id, state: typeof v === 'string' ? v : '' });
}

export function parseGm(text) {
  let t = String(text).trim();
  if (t.startsWith('```')) {
    t = t.replace(/^```(?:json)?/, '').replace(/```$/, '').trim();
  }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  try { JSON.parse(t); } catch (firstError) {
    let fixed = repairHeadlessJson(text);
    if (!fixed) {
      const alt = balancedJsonSlice(text);
      if (alt && alt !== t) {
        try { const o = JSON.parse(alt); if (o && typeof o.scene === 'string') fixed = alt; } catch { /* 继续试 */ }
      }
    }
    if (!fixed) fixed = stripStrayObjects(t);
    if (!fixed) fixed = repairQuoteClose(t);
    if (fixed) t = fixed;
  }
  try {
    const obj = JSON.parse(t);
    const scene = typeof obj?.scene === 'string' && obj.scene.trim()
      ? obj.scene.trim()
      : typeof obj?.narrative === 'string' ? obj.narrative.trim() : '';
    if (!scene) throw Error('没有 scene');
    return {
      scene,
      npcLines: cleanNpcLines(obj.npcLines),
      memory: cleanMemory(obj.memory),
      recap: typeof obj.recap === 'string' ? obj.recap : '',
      rolls: Array.isArray(obj.rolls) ? obj.rolls : [],
      growth: Array.isArray(obj.growth) ? obj.growth : [],
      hp: Array.isArray(obj.hp) ? obj.hp : [],
      items: Array.isArray(obj.items) ? obj.items : [],
      titles: Array.isArray(obj.titles) ? obj.titles : [],
    status: Array.isArray(obj.status) ? obj.status : [],
      event: cleanEvent(obj.event),
      skipEvent: obj.skipEvent === true ? true : typeof obj.skipEvent === 'string' ? obj.skipEvent.trim().slice(0, 200) || null : null,
      npcs: Array.isArray(obj.npcs) ? obj.npcs.slice(0, 2) : [],
      outfits: Array.isArray(obj.outfits) ? obj.outfits.slice(0, 4) : [],
      flags: obj.flags && typeof obj.flags === 'object' ? obj.flags : {},
      newRooms: Array.isArray(obj.newRooms) ? obj.newRooms.slice(0, 6) : [],
      links: Array.isArray(obj.links) ? obj.links.slice(0, 2) : [],
      doors: Array.isArray(obj.doors) ? obj.doors.slice(0, 2) : [],
      layout: Array.isArray(obj.layout) ? obj.layout.slice(0, 6) : [],
      quests: questReportsOf(obj.quests),
      readyToEnd: obj.readyToEnd === true,
      readyReason: typeof obj.readyReason === 'string' ? obj.readyReason.trim().slice(0, 140) : '',
      endTone: typeof obj.endTone === 'string' ? obj.endTone.trim().slice(0, 20) : '',
      highlight: typeof obj.highlight === 'string' ? obj.highlight.trim().slice(0, 160) : '',
      end: obj.end === true,
      ending: typeof obj.ending === 'string' ? obj.ending : '',
      draw: typeof obj.draw === 'string' ? obj.draw.trim().slice(0, 600) : '',
      clock: obj.clock && typeof obj.clock === 'object' ? obj.clock : undefined,
      combat: cleanCombat(obj.combat),
      betray: cleanBetray(obj.betray),
      tempt: cleanTempt(obj.tempt),
      legacy: !Object.hasOwn(obj, 'scene'),
      parsed: true,
    };
  } catch (error) {
    return {
      scene: String(text).trim(),
      npcLines: [],
      memory: [],
      recap: '',
      rolls: [], growth: [], hp: [], items: [], titles: [], status: [], flags: {},
      newRooms: [], links: [], doors: [], layout: [], quests: [],
      end: false, ending: '', draw: '', clock: undefined, combat: null, event: null, betray: null, tempt: null, skipEvent: null, npcs: [], outfits: [],
      parsed: false,
      parseError: error.message,
    };
  }
}

// ---------- 引擎侧兜底：0 档剥掉替玩家做的「决定、台词、心思」 ----------
// 具体动作（抬凳子、拖袖口、抬头看）不剥——场面里一点动作都没有就演不下去了。

const SENTENCE_END = /[。！？!?]/;
const QUOTE = /[“”「」"']/;
const SPEECH = /(说道|问道|答道|喊道|叫道|嚷道|应道|道[:：]|开口|接话|说[:：，,])/;
const DECIDE = /(决定|打算|准备|心想|心里想|寻思|暗暗|暗下|觉得|感到|犹豫|迟疑|松了口气|拿定主意|想要往)/;
const LEAD_ADVERB = /^(低声|高声|小声|轻声|沉声|大声|急忙|慢慢|缓缓|忽然|淡淡|冷冷|笑着|顿了顿|顿了顿才|终于)/;
// 句子里别人在说话（“玛塔说：…”）时，不整句剥掉，宁可留一句 NPC 台词。
const OTHER_SPEAKS = /[\u4e00-\u9fa5]{2,4}(说道|问道|答道|喊道|叫道|嚷道|应道|说[:：]|道[:：])/;

function splitSentences(text) {
  const out = [];
  let buf = '';
  let inQuote = false;
  for (const ch of String(text ?? '')) {
    if (ch === '\n') {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      inQuote = false;
      continue;
    }
    buf += ch;
    if (ch === '“' || ch === '「' || ch === '"') { inQuote = true; continue; }
    if (ch === '”' || ch === '」' || ch === '"') {
      // 引号内的句号也算这一句结束（“别碰。” 之后换人）
      if (SENTENCE_END.test(buf.slice(-2, -1))) { out.push(buf.trim()); buf = ''; }
      inQuote = false;
      continue;
    }
    if (!inQuote && SENTENCE_END.test(ch)) { out.push(buf.trim()); buf = ''; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

export function stripPlayerSentences(text, names = []) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const kept = [];
  for (const sentence of splitSentences(raw)) {
    if (!sentence) continue;
    const hit = names.some(name => {
      if (!sentence.startsWith(name)) return false;
      const rest = sentence.slice(name.length);
      const next = rest.slice(0, 1);
      // “某人的灯”“某人和玛塔”这类不是玩家在做动作，留着。
      if (['的', '和', '与', '被'].includes(next)) return false;
      const head = rest.replace(LEAD_ADVERB, '');
      if (OTHER_SPEAKS.test(head)) return false;
      return QUOTE.test(rest) || SPEECH.test(head) || DECIDE.test(rest);
    });
    if (!hit) kept.push(sentence);
  }
  return kept.join('').trim();
}

export function composeNarrative(gm, { detail = 1, names } = {}) {
  let scene = String(gm?.scene ?? '').trim();
  if (normalizeDetail(detail) <= 0) {
    const stripped = stripPlayerSentences(scene, names);
    // 全被剥光说明这一轮全是玩家动作，留个空字比留一整段越界文本好；宁可给一句环境兜底。
    scene = stripped || '四周静了一瞬。';
  }
  const lines = (gm?.npcLines ?? [])
    .filter(item => { const t = String(item?.line ?? '').trim(); return t && !scene.includes(t); })
    .map(item => (item.who ? `${item.who}：「${item.line}」` : `「${item.line}」`))
    .join('\n');
  return [scene, lines].filter(Boolean).join('\n\n');
}

// ---------- 人格 ----------

// 人格文件里不写死名字：{{HUMAN}} / {{WHALE}} 在拼提示词前换成本局两位的真名。
// 名字整局不变，所以前缀缓存照旧。认不出的占位符原样留着，不瞎填。
export function applyNames(text, seats = {}) {
  const human = String(seats?.human ?? '').trim();
  const whale = String(seats?.whale ?? '').trim();
  const names = { HUMAN: human || '玩家一', WHALE: whale || '玩家二' };
  // JSON 示例里只转义字符串内容，叙述里的名字保持原文。回调避免把名字中的 $& 当替换指令。
  return String(text ?? '').replace(/"(?:\\.|[^"\\\n])*"|\{\{(?:HUMAN|WHALE)\}\}/g, part => {
    if (!part.startsWith('"')) return names[part.slice(2, -2)];
    return part.replace(/\{\{(HUMAN|WHALE)\}\}/g, (_, role) => JSON.stringify(names[role]).slice(1, -1));
  });
}

/** 从这一局的 players 里取两位的名字。 */
export function seatsOf(players = []) {
  const out = {};
  for (const player of players ?? []) {
    if (player?.role && player.name) out[player.role] = String(player.name).trim();
  }
  return out;
}

export const PERSONA_PATH = new URL('../persona.md', import.meta.url);
export const PERSONA_TAIL_PATH = new URL('../persona-tail.md', import.meta.url);

// 只按行首标题切段，正文里的同名引用不参与。细则可在局中改，按需现读。
export function sideRules(which = [], seats = {}) {
  if (!Array.isArray(which) || !which.length) return [];
  try {
    const text = applyNames(readFileSync(PERSONA_TAIL_PATH, 'utf8').trim(), seats);
    return text.split(/(?=^【(?:分区规则|开新地方)】)/m).map(s => s.trim()).filter(s =>
      (which.includes('layout') && s.startsWith('【分区规则】')) ||
      (which.includes('newRooms') && s.startsWith('【开新地方】')));
  } catch {
    return [];
  }
}

export function systemPrompt(detail = 1, content = 0, seats = {}) {
  let base = '';
  try {
    const text = readFileSync(PERSONA_PATH, 'utf8').trim();
    if (text.length >= 40) base = text;
  } catch {}
  if (!base) base = DEFAULT_PROMPT;
  const hint = detailHint(detail);
  const guard = /\bnarrative\b/.test(base) || !base.includes('overturned') || !base.includes('readyToEnd') || !/\bdc\b/.test(base) || !base.includes('growth') || !base.includes('titles') || !base.includes('伏笔') ? '\n\n' + CONTRACT_GUARD : '';
  return applyNames(`${base}${guard}\n\n${hint}\n\n${contentHint(content)}\n\n${REALITY_LINE}`, seats);
}

// 模型会在两个字段之间多塞一个没有键的对象（例如 "flags":{...},{"占位":""},"clock":{...}），
// 对象成员后只能跟下一个 "key":，把这种多出来的对象摘掉才解析得了。
function stripStrayObjects(src) {
  const t = String(src ?? '');
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== ',') continue;
    let k = i + 1;
    while (k < t.length && /\s/.test(t[k])) k++;
    if (t[k] !== '{') continue;
    let d = 0, inStr = false, esc = false, j = k;
    for (; j < t.length; j++) {
      const c = t[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') d++;
      else if (c === '}') { d--; if (d === 0) break; }
    }
    if (j >= t.length) continue;
    const cand = t.slice(0, i) + t.slice(j + 1);
    try {
      const o = JSON.parse(cand);
      if (o && typeof o.scene === 'string') return cand;
    } catch { /* 换下一个逗号继续试 */ }
  }
  return null;
}


// 模型偶尔把某个字符串的收尾引号写成单引号（"scene": "……缝。', 然后换行接 "recap": …），
// 只在「单引号 + 逗号 + 下一个双引号字段名」这种位置把它改回双引号，别处的单引号不动。
const QUOTE_FIELDS = 'npcLines|recap|rolls|growth|hp|items|titles|status|outfits|npcs|flags|newRooms|links|doors|layout|quests|clock|combat|event|betray|tempt|skipEvent|draw|memory|ending|end|readyToEnd|readyReason|endTone|highlight|scene|narrative';
function repairQuoteClose(src) {
  const t = String(src ?? '');
  const re = new RegExp("'(\\s*,\\s*\"(?:" + QUOTE_FIELDS + ")\"\\s*:)", 'g');
  const cand = t.replace(re, '"$1');
  if (cand === t) return null;
  try { const o = JSON.parse(cand); if (o && typeof o.scene === 'string') return cand; } catch { /* 还是坏 */ }
  return null;
}
