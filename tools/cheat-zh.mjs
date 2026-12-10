/**
 * 金手指描述汉化。
 *
 * libretro-database 的 cht 描述是英文，且大量重复使用固定句式
 * （Infinite Lives / Max Money / Start With 9 Lives…）。这里用
 * 「常用整句 + 构词规则 + 名词表」做离线映射，不依赖任何在线翻译：
 *  - 能完整翻译的返回中文；
 *  - 含有无法识别的英文内容时原样返回英文，避免出现中英混杂的怪句子。
 *
 * 只处理描述文本，不碰 code，也不改游戏名（游戏名要参与 ROM 自动匹配）。
 */

const EXACT = {
    // 高频通用
    "infinite lives": "无限生命",
    "infinite life": "无限生命",
    "unlimited lives": "无限生命",
    "invincibility": "无敌",
    "invincible": "无敌",
    "invulnerability": "无敌",
    "untouchable": "无敌",
    "immunity": "免疫",
    "hit anywhere": "任意命中",
    "hit anywhere p1": "P1 任意命中",
    "hit anywhere both players": "双方任意命中",
    "lives": "生命数",
    "level modifier": "等级修改",
    "enable code (must be on)": "启用码（必须开启）",
    "master code": "主码",
    "master code--must be entered": "主码（必须输入）",
    "anti dma": "防 DMA 校验",
    "no enemies": "无敌人",
    "no random battle": "无随机战斗",
    "no random battles": "无随机战斗",
    "jump in midair": "空中跳跃",
    "jump up some walls": "跳上部分墙壁",
    "walk through walls": "穿墙",
    "walk thru walls": "穿墙",
    "walk through monsters": "穿怪",
    "walk through enemies": "穿敌",
    "walk anywhere": "任意穿行",
    "regional lockout bypass": "绕过区域锁",
    "freeze time": "冻结时间",
    "freeze timer": "冻结计时",
    "stop timer": "停止计时",
    "faster timer": "计时加速",
    "max score": "分数最大",
    "skip intro screens": "跳过开场画面",
    "skip intro screen": "跳过开场画面",
    "skip intro": "跳过开场",
    "one hit kills": "一击必杀",
    "one hit kill": "一击必杀",
    "1-hit kill": "一击必杀",
    "1-hit win": "一击获胜",
    "super jump": "超级跳",
    "mega jump": "超级跳",
    "moon jump": "月球跳",
    "super jumps off": "关闭超级跳",
    "jump higher": "跳得更高",
    "level select": "关卡选择",
    "stage select": "舞台选择",
    "enable level select": "解锁关卡选择",
    "quick level gain": "快速升级",
    "max money": "金钱最大",
    "max gold": "金币最大",
    "max hp": "HP 最大",
    "max mp": "MP 最大",
    "max attack": "攻击最大",
    "max defense": "防御最大",
    "max agility": "敏捷最大",
    "max speed": "速度最大",
    "max strength": "力量最大",
    "max luck": "运气最大",
    "max experience": "经验最大",
    "max health": "生命最大",
    "max population": "人口最大",
    "max food": "食物最大",
    "max rice": "大米最大",
    "max land": "土地最大",
    "max horses": "马匹最大",
    "max soldiers": "士兵最大",
    "max cannons": "火炮最大",
    "max hospitals": "医院最大",
    "max industry": "工业最大",
    "max commerce": "商业最大",
    "max agriculture": "农业最大",
    "max materials": "材料最大",
    "max flood control": "防洪最大",
    "max loyalty": "忠诚最大",
    "max movement": "移动力最大",
    "max enemies": "敌人数量最大",
    "no health p2": "P2 无生命",
    "enable national dex [press select]": "解锁全国图鉴 [按 Select]",
    "complete pokedex": "完成图鉴",
    "no species restriction at battle tower": "对战塔无种族限制",
    "always your turn": "总是你的回合",
    "opponent can't attack": "对手无法攻击",
    "infinite safari time": "狩猎区时间无限",
    "access fly map [press select]": "解锁飞行地图 [按 Select]",
    "fly anywhere on map": "地图任意飞行",
    "access secret power": "解锁秘密之力",
    "have cut ability": "获得居合斩",
    "have dive [press r+select]": "获得潜水 [R+Select]",
    "have flash [press l+select]": "获得闪光 [L+Select]",
    "have rock smash ability": "获得碎岩",
    "have surf ability [press select]": "获得冲浪 [按 Select]",
    "waterfall": "攀瀑",
    "receive balance badge": "获得平衡徽章",
    "receive dynamo badge": "获得电力徽章",
    "receive feather badge": "获得羽毛徽章",
    "receive heat badge": "获得烈焰徽章",
    "receive knuckle badge": "获得拳击徽章",
    "receive mind badge": "获得心灵徽章",
    "receive rain badge": "获得雨滴徽章",
    "receive stone badge": "获得岩石徽章",
    "fre daycare": "免费培育屋",
    "items cost 1$": "道具价格 1 元",
    "100% catch rate": "100% 捕获率",
    "exp share": "学习装置",
    "access birchs bag": "打开小田卷博士的包",
    "access deco shop [press l+a+select]": "进入装饰商店 [L+A+Select]",
    "access mod shop [press l+a+select]": "进入 MOD 商店 [L+A+Select]",
    "free mod shop items": "MOD 商店道具免费",
    "mystic ticket": "神秘船票",
    "aurora ticket": "极光船票",
    "have old sea map": "获得古老海图",
    "infinite wynaut eggs": "小果然蛋无限",
    "install match call [press select+r+up]": "安装对战寻呼 [Select+R+上]",
    "install pokenav [press select+r+down]": "安装宝可梦导航 [Select+R+下]",
    "maximum hearts": "爱心最大",
    "maximum sale price": "售价最高",
    "maximum score": "分数最高",
    "receive bp [hold select]": "获得 BP [按住 Select]",
    "receive symbol": "获得象征",

    // 高频长句 / 不规则句式
    "infinite time (try gs)": "无限时间（试试 GameShark）",
    "infinite time (seconds)": "无限时间（秒）",
    "infinite time (minutes)": "无限时间（分钟）",
    "infinite lives - destroys meanies": "无限生命（消灭小怪）",
    "character modifier": "角色修改",
    "stage modifier": "舞台修改",
    "hp": "生命值",
    "team 1 score modifier (p1)": "队伍 1 分数修改（P1）",
    "team 2 score modifier (p2/cpu)": "队伍 2 分数修改（P2/CPU）",
    "team 1 score modifier": "队伍 1 分数修改",
    "team 2 score modifier": "队伍 2 分数修改",
    "immunity to arrows": "免疫箭矢",
    "no death from fall": "摔落不死",
    "no g-force": "无视重力",
    "lives (alt)": "生命数（替代）",
    "freeze time continue": "冻结续关时间",
    "invincibility (disable hit detection)": "无敌（关闭受击判定）",
    "level": "等级",
    "slot 1": "槽位 1",
    "slot 2": "槽位 2",
    "slot 3": "槽位 3",
    "slot 4": "槽位 4",
    "slot 5": "槽位 5",
    "slot 6": "槽位 6",
    "slot 7": "槽位 7",
    "slot 8": "槽位 8",
    "slot 9": "槽位 9",
    "slot 10": "槽位 10",

    // Pokemon 系列（绿宝石/火红/红蓝宝石）
    "skip trainer battles": "跳过训练家战斗",
    "mini exp gain after battle": "战斗后获得少量经验",
    "medium exp gain after battle": "战斗后获得中量经验",
    "max exp gain after battle": "战斗后获得最大经验",
    "1-hit double battle kill (instant win)": "双打一击必杀（立即获胜）",
    "have all pokeballs (activate only one cheat)": "获得全部精灵球（只启用一个金手指）",
    "have all tms/hms (activate only one cheat)": "获得全部技能机/秘传机（只启用一个金手指）",
    "berry blender max direct hits": "树果混合器最大连击",
    "berry blender max lvl gold (beauty)": "树果混合器金色满级（美丽）",
    "berry blender max lvl gold (cool)": "树果混合器金色满级（酷）",
    "berry blender max lvl gold (cute)": "树果混合器金色满级（可爱）",
    "berry blender max lvl gold (smart)": "树果混合器金色满级（聪明）",
    "berry blender max lvl gold (tough)": "树果混合器金色满级（强壮）",
    "berry blender maximum feel": "树果混合器口感最大",
    "berry blender no misses": "树果混合器无失误",
    "berry blender quick blend": "树果混合器快速混合",
    "berry blender re-battle activator": "树果混合器再战激活",
    "master (must be on for money cheat)": "主码（金钱码必须先开启）",
    "weak opponents": "对手变弱",
    "wild pkmn easily caught": "野生宝可梦易捕获",
    "wild pokemon easily caught": "野生宝可梦易捕获",
    "complete pokedex (buggy. save game before using it)": "完成图鉴（有 bug，使用前先存档）",
    "hold r for quick lvl up (start holding r when foe faints)": "按住 R 快速升级（对手倒下时开始按住 R）",
    "ride bike over water": "骑自行车过水",
    "have all badges": "获得全部徽章",
    "faster text display": "文字显示加速",
    "quick egg hatch": "快速孵化",
    "fast hatching": "快速孵化",
    "free daycare": "免费培育屋",
    "free day care": "免费培育屋",
    "have all pokeballs": "获得全部精灵球",
    "have all tms/hms": "获得全部技能机/秘传机",
    "1 hit kill": "一击必杀",
    "infinite cash": "无限金钱",
    "quick level gain (daycare)": "快速升级（培育屋）",
    "access all fly to areas": "解锁全部飞行地点",
    "have running shoes": "获得跑步鞋",
    "max hearts in contests": "华丽大赛爱心最大",
    "infinite pc items": "PC 道具无限",
    "infinite berries": "树果无限",
    "infinite key items": "重要道具无限",
    "infinite tm/hm": "技能机/秘传机无限",
    "trainers eyes complete": "训练家之眼完成",

    // 德语条目（数据库里有少量德文描述）
    "unendlich leben": "无限生命",
    "unendlich energie": "无限能量",
    "unendlich zeit": "无限时间",
    "unendlich gesundheit": "无限生命",
    "unbesiegbar": "无敌",
};

const POKEMON_STATS = {
    1: "第 1 只宝可梦能力全满",
    2: "第 2 只宝可梦能力全满",
    3: "第 3 只宝可梦能力全满",
    4: "第 4 只宝可梦能力全满",
    5: "第 5 只宝可梦能力全满",
    6: "第 6 只宝可梦能力全满",
};

// 名词表：值可以是字符串或函数（接收匹配到的数字）。
const NOUNS = {
    health: "生命",
    lives: "生命数",
    life: "生命",
    energy: "能量",
    time: "时间",
    ammo: "弹药",
    money: "金钱",
    gold: "金币",
    coins: "金币",
    credits: "点数",
    bombs: "炸弹",
    fuel: "燃料",
    missiles: "导弹",
    grenades: "手雷",
    bullets: "子弹",
    balls: "球",
    keys: "钥匙",
    hp: "HP",
    mp: "MP",
    pp: "PP",
    magic: "魔法",
    power: "力量",
    hearts: "爱心",
    shield: "护盾",
    shields: "护盾",
    oxygen: "氧气",
    air: "空气",
    food: "食物",
    population: "人口",
    strength: "力量",
    agility: "敏捷",
    speed: "速度",
    luck: "运气",
    experience: "经验",
    exp: "经验",
    weapons: "武器",
    weapon: "武器",
    armor: "护甲",
    continues: "续关",
    continue: "续关",
    enemies: "敌人",
    enemy: "敌人",
    timer: "计时器",
    score: "分数",
    items: "道具",
    item: "道具",
    "hit points": "生命值",
    character: "角色",
    stage: "舞台",
};

// 规则翻译后仍允许保留的拉丁词/缩写，避免误判为“没翻译完”。
const KEEP_WORDS = new Set(["hp", "mp", "pp", "exp", "bp", "dma", "tm", "hm", "p1", "p2", "mod", "pokenav", "gs"]);

function norm(s) {
    return String(s || "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

function splitPlayer(s) {
    let m = /^(.+?) p([12])$/.exec(s);
    if (m) return { base: m[1], p: m[2] };
    m = /^p([12]) (.+)$/.exec(s);
    if (m) return { base: m[2], p: m[1] };
    return null;
}

function translateNoun(raw) {
    const s = norm(raw);
    if (!s) return null;
    if (Object.prototype.hasOwnProperty.call(NOUNS, s)) return NOUNS[s];
    let m = /^(.+?) \[(\d)(?:st|nd|rd|th) position\]$/.exec(s);
    if (m && NOUNS[m[1]]) return `第 ${m[2]} 位${NOUNS[m[1]]}`;
    m = /^(.+) modifier(?: \[(.+)\])?$/.exec(s);
    if (m) {
        const base = translateNoun(m[1]);
        if (!base) return null;
        const suffix = m[2] ? `[${translateBracket(m[2]) || m[2]}]` : "";
        return `${base}修改${suffix}`;
    }
    return null;
}

function translateBracket(raw) {
    const s = norm(raw);
    const map = {
        larger: "增大",
        smaller: "减小",
        "1st position": "第 1 位",
        "2nd position": "第 2 位",
        "3rd position": "第 3 位",
        "4th position": "第 4 位",
        "5th position": "第 5 位",
        "6th position": "第 6 位",
    };
    return map[s] || null;
}

function hasUnknownLatin(s) {
    const words = String(s).match(/[A-Za-z]+/g) || [];
    return words.some((w) => !KEEP_WORDS.has(w.toLowerCase()));
}

export function translateCheatDesc(desc) {
    const original = String(desc || "").trim();
    if (!original) return original;

    const key = norm(original);
    if (EXACT[key]) return EXACT[key];

    // 1st/2nd… Pokemon Max Stats（绿宝石等宝可梦码库）
    let m = /^(\d)(?:st|nd|rd|th) pokemon(?: -)? max stats$/.exec(key);
    if (m && POKEMON_STATS[m[1]]) return POKEMON_STATS[m[1]];

    // 把 "Health P1" / "P1 Health" 拆成主体 + 玩家号，避免整句被当成名词。
    const sp = splitPlayer(key);
    const body = sp ? sp.base : key;
    const pfx = sp ? `P${sp.p} ` : "";

    // Infinite / Unlimited + 名词
    m = /^(?:infinite|unlimited) (.+)$/.exec(body);
    if (m) {
        const pos = /^(.+) \[(\d)(?:st|nd|rd|th) position\]$/.exec(m[1]);
        const noun = pos ? translateNoun(pos[1]) : translateNoun(m[1]);
        if (noun) return pos ? `第 ${pos[2]} 位 ${noun}无限` : `${pfx}无限${noun}`;
    }

    // Max / Maximum + 名词
    m = /^(?:max|maximum) (.+)$/.exec(body);
    if (m) {
        const noun = translateNoun(m[1]);
        if (noun) return `${pfx}最大${noun}`;
    }

    // No + 名词（只处理名词表内已知的，避免翻译长句时断章取义）
    m = /^no (.+)$/.exec(body);
    if (m) {
        const noun = translateNoun(m[1]);
        if (noun) return `${pfx}无${noun}`;
    }

    // Start With 9 Lives / Start with 1 life
    m = /^start with (\d+) (?:lives|life)$/.exec(body);
    if (m) return `初始 ${m[1]} 条命`;

    m = /^starting lives \((.+)\)$/.exec(body);
    if (m) return `初始生命（${m[1]}）`;

    // Start On Level 2
    m = /^start on level (\d+)$/.exec(body);
    if (m) return `从第 ${m[1]} 关开始`;

    // Level 99
    m = /^level (\d+)$/.exec(body);
    if (m) return `等级 ${m[1]}`;

    // 9999 Current HP / 9999 Maximum HP
    m = /^(\d+) (current|maximum) hp$/.exec(body);
    if (m) return `${m[2] === "current" ? "当前" : "最大"} HP ${m[1]}`;

    // X Modifier / PP [1st Position] 等复合名词
    const mod = translateNoun(body);
    if (mod) return pfx + mod;

    // 形如 "Fire" / "Lightning" 的单词条目往往是游戏内属性名，保留英文更安全。
    // 长句或含未识别英文的条目也保留英文，避免输出中英混杂的怪句子。
    if (hasUnknownLatin(key)) return original;
    return original;
}

export function translationCoverage(entries) {
    let total = 0;
    let translated = 0;
    for (const e of entries) {
        total++;
        if (translateCheatDesc(e.desc) !== String(e.desc || "").trim()) translated++;
    }
    return { total, translated };
}
