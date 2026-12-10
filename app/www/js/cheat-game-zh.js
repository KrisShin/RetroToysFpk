/*
 * 金手指码库的「游戏名」中文显示别名。
 *
 * 只影响 EmulatorJS「添加作弊 → 从数据库导入」下拉框的显示文字，
 * option.value 仍然是英文原名，ROM 自动匹配、码库查找都不受影响。
 *
 * 覆盖策略（离线，不依赖翻译服务）：
 *  1. 宝可梦各版本按版本名生成完整中文名；
 *  2. 常见系列用前缀匹配，显示「中文系列｜英文原名」；
 *  3. 高频经典游戏给出完整中文名；
 *  4. 未识别的标题原样显示英文。
 */
(function () {
  "use strict";

  // 完整中文名（不含英文原名，显示时会追加）
  var EXACT = {
    "Super Mario Bros.": "超级马里奥兄弟",
    "Super Mario Bros. 2": "超级马里奥兄弟 2",
    "Super Mario Bros. 3": "超级马里奥兄弟 3",
    "Super Mario World": "超级马里奥世界",
    "Super Mario 64": "超级马里奥 64",
    "Super Mario Land": "超级马里奥大陆",
    "Super Mario Land 2 - 6 Golden Coins": "超级马里奥大陆 2 - 六枚金币",
    "Mario Kart - Super Circuit": "马里奥赛车 - 超级赛道",
    "Mario & Luigi - Superstar Saga": "马里奥与路易吉 - 超级明星传奇",
    "Mario Party Advance": "马里奥派对 Advance",
    "Mario Golf - Advance Tour": "马里奥高尔夫 - 巡回赛",
    "Mario Tennis - Power Tour": "马里奥网球 - 力量巡回赛",
    "Mario vs Donkey Kong": "马里奥对大金刚",
    "Wario Land 4": "瓦里奥大陆 4",
    "WarioWare, Inc. - Mega Microgame$!": "瓦里奥制造",
    "Yoshi's Island - Super Mario Advance 3": "耀西岛",
    "The Legend of Zelda": "塞尔达传说",
    "Zelda II - The Adventure of Link": "塞尔达传说 II - 林克的冒险",
    "The Legend of Zelda - A Link to the Past": "塞尔达传说 - 众神的三角力量",
    "The Legend of Zelda - The Minish Cap": "塞尔达传说 - 缩小帽",
    "The Legend of Zelda - Link's Awakening": "塞尔达传说 - 梦见岛",
    "The Legend of Zelda - Oracle of Ages": "塞尔达传说 - 时空之章",
    "The Legend of Zelda - Oracle of Seasons": "塞尔达传说 - 大地之章",
    "Metroid": "银河战士",
    "Super Metroid": "超级银河战士",
    "Metroid Fusion": "银河战士 - 融合",
    "Metroid - Zero Mission": "银河战士 - 零点任务",
    "Kirby - Nightmare in Dream Land": "星之卡比 - 梦之泉物语",
    "Kirby & The Amazing Mirror": "星之卡比 - 镜之迷宫",
    "Sonic the Hedgehog": "刺猬索尼克",
    "Sonic the Hedgehog 2": "刺猬索尼克 2",
    "Sonic the Hedgehog 3": "刺猬索尼克 3",
    "Sonic Advance": "索尼克 Advance",
    "Sonic Advance 2": "索尼克 Advance 2",
    "Sonic Advance 3": "索尼克 Advance 3",
    "Castlevania": "恶魔城",
    "Castlevania III - Dracula's Curse": "恶魔城 III - 德古拉的诅咒",
    "Castlevania - Circle of the Moon": "恶魔城 - 月轮",
    "Castlevania - Harmony of Dissonance": "恶魔城 - 白夜协奏曲",
    "Castlevania - Aria of Sorrow": "恶魔城 - 晓月圆舞曲",
    "Mega Man 2": "洛克人 2",
    "Mega Man 3": "洛克人 3",
    "Mega Man Zero": "洛克人 Zero",
    "Mega Man Zero 2": "洛克人 Zero 2",
    "Mega Man Zero 3": "洛克人 Zero 3",
    "Mega Man Zero 4": "洛克人 Zero 4",
    "Mega Man Battle Network": "洛克人 EXE",
    "Final Fantasy": "最终幻想",
    "Final Fantasy III": "最终幻想 III",
    "Final Fantasy IV Advance": "最终幻想 IV Advance",
    "Final Fantasy V Advance": "最终幻想 V Advance",
    "Final Fantasy VI Advance": "最终幻想 VI Advance",
    "Final Fantasy Tactics Advance": "最终幻想战略版 Advance",
    "Final Fantasy I & II - Dawn of Souls": "最终幻想 I&II - 魂之黎明",
    "Chrono Trigger": "时空之轮",
    "EarthBound": "地球冒险",
    "Mother 3": "地球冒险 3",
    "Fire Emblem": "火焰纹章",
    "Fire Emblem - The Sacred Stones": "火焰纹章 - 圣魔之光石",
    "Advance Wars": "高级战争",
    "Advance Wars 2 - Black Hole Rising": "高级战争 2 - 黑洞升起",
    "Golden Sun": "黄金太阳",
    "Golden Sun - The Lost Age": "黄金太阳 - 失落的时代",
    "Harvest Moon - Friends of Mineral Town": "牧场物语 - 矿石镇的伙伴们",
    "Harvest Moon - More Friends of Mineral Town": "牧场物语 - 矿石镇的伙伴们 女版",
    "Rhythm Tengoku": "节奏天国",
    "Contra": "魂斗罗",
    "Super C": "超级魂斗罗",
    "Ninja Gaiden": "忍者龙剑传",
    "Double Dragon": "双截龙",
    "Street Fighter II": "街头霸王 II",
    "Streets of Rage": "怒之铁拳",
    "Golden Axe": "战斧",
    "Shinobi": "忍",
    "Donkey Kong Country": "大金刚国度",
    "Tetris": "俄罗斯方块",
    "Pac-Man": "吃豆人",
    "Bomberman": "炸弹人",
    "Prince of Persia": "波斯王子",
    "Doom": "毁灭战士",
    "Wolfenstein 3D": "德军总部 3D",
    "Duke Nukem 3D": "毁灭公爵 3D",
    "Rayman": "雷曼",
    "Crash Bandicoot": "古惑狼",
    "Spyro the Dragon": "小龙斯派罗",
    "Tony Hawk's Pro Skater": "托尼霍克职业滑板",
    "Need for Speed": "极品飞车",
    "The Simpsons": "辛普森一家",
    "Harry Potter": "哈利波特",
    "The Lord of the Rings": "指环王",
    "Star Wars": "星球大战",
    "Spider-Man": "蜘蛛侠",
    "Batman": "蝙蝠侠",
    "X-Men": "X战警",
    "Dragon Ball": "龙珠",
    "Naruto": "火影忍者",
    "One Piece": "海贼王",
    "Yu-Gi-Oh!": "游戏王",
    "Digimon": "数码宝贝",
    "Medabots": "徽章战士",
    "Beyblade": "战斗陀螺",
    "Doraemon": "哆啦A梦",
    "Crayon Shin-chan": "蜡笔小新",
    "Hamtaro": "哈姆太郎",
    "Inuyasha": "犬夜叉",
    "Shaman King": "通灵王",
    "Fullmetal Alchemist": "钢之炼金术师",
    "Kingdom Hearts": "王国之心",
    "Metal Slug": "合金弹头",
    "King of Fighters": "拳皇",
    "Fatal Fury": "饿狼传说",
    "Samurai Shodown": "侍魂",
    "Tekken": "铁拳",
    "Soulcalibur": "灵魂能力",
    "Virtua Fighter": "VR 战士",
    "Puyo Puyo": "魔法气泡",
    "Phantasy Star": "梦幻之星",
    "Shining Force": "光明力量",
    "Langrisser": "梦幻模拟战",
    "Ys": "伊苏",
    "Breath of Fire": "龙战士",
    "Secret of Mana": "圣剑传说",
    "Illusion of Gaia": "盖亚幻想记",
    "Terranigma": "天地创造",
    "Ogre Battle": "皇家骑士团",
    "Tactics Ogre": "皇家骑士团",
    "Front Mission": "前线任务",
    "Romance of the Three Kingdoms": "三国志",
    "Nobunaga's Ambition": "信长之野望",
    "Uncharted Waters": "大航海时代",
    "SimCity": "模拟城市",
    "Theme Park": "主题公园",
    "Lemmings": "旅鼠总动员",
    "Worms": "百战天虫",
    // 少量德语/西语独占标题，给出完整中文名
    "Die Alien Slime": "外星史莱姆",
    "Karlos und Schatze der Azteken": "卡洛斯与阿兹特克宝藏",
    "Maus, Die - Verrueckte Olympiade": "小老鼠 - 疯狂奥运会",
  };

  // 系列前缀：只显示「中文系列｜英文原名」，用于覆盖大量系列作品。
  var SERIES = [
    [/^pokemon\b/i, "宝可梦"],
    [/^super mario\b/i, "超级马里奥"],
    [/^(mario|dr\. mario)\b/i, "马里奥"],
    [/^(wario|warioware)\b/i, "瓦里奥"],
    [/^yoshi\b/i, "耀西"],
    [/^donkey kong\b/i, "大金刚"],
    [/^(the legend of zelda|zelda)\b/i, "塞尔达传说"],
    [/^metroid\b/i, "银河战士"],
    [/^kirby\b/i, "星之卡比"],
    [/^sonic\b/i, "索尼克"],
    [/^mega man\b/i, "洛克人"],
    [/^rockman\b/i, "洛克人·日语"],
    [/^castlevania\b/i, "恶魔城"],
    [/^akumajou\b/i, "恶魔城·日语"],
    [/^(final fantasy|ff)\b/i, "最终幻想"],
    [/^dragon (quest|warrior)\b/i, "勇者斗恶龙"],
    [/^fire emblem\b/i, "火焰纹章"],
    [/^advance wars\b/i, "高级战争"],
    [/^golden sun\b/i, "黄金太阳"],
    [/^(harvest moon|bokujo monogatari)\b/i, "牧场物语"],
    [/^(gyakuten saiban|ace attorney)\b/i, "逆转裁判"],
    [/^boktai\b/i, "我们的太阳"],
    [/^sword of mana\b/i, "圣剑传说"],
    [/^(tales of|phantasia)\b/i, "传说系列"],
    [/^breath of fire\b/i, "龙战士"],
    [/^shining (force|soul)\b/i, "光明系列"],
    [/^langrisser\b/i, "梦幻模拟战"],
    [/^front mission\b/i, "前线任务"],
    [/^(sd gundam|gundam|super robot(?! taisen))\b/i, "高达"],
    [/^(dragon ball|dbz)\b/i, "龙珠"],
    [/^(naruto|naruto shippuden)\b/i, "火影忍者"],
    [/^one piece\b/i, "海贼王"],
    [/^(yu-gi-oh|yugioh)\b/i, "游戏王"],
    [/^digimon\b/i, "数码宝贝"],
    [/^(medabots|medarot)\b/i, "徽章战士"],
    [/^beyblade\b/i, "战斗陀螺"],
    [/^doraemon\b/i, "哆啦A梦"],
    [/^crayon shin-chan\b/i, "蜡笔小新"],
    [/^(hamtaro|tottoko hamutaro)\b/i, "哈姆太郎"],
    [/^inuyasha\b/i, "犬夜叉"],
    [/^shaman king\b/i, "通灵王"],
    [/^fullmetal alchemist\b/i, "钢之炼金术师"],
    [/^kingdom hearts\b/i, "王国之心"],
    [/^(metal slug|slug)\b/i, "合金弹头"],
    [/^(king of fighters|kof)\b/i, "拳皇"],
    [/^fatal fury\b/i, "饿狼传说"],
    [/^samurai shodown\b/i, "侍魂"],
    [/^tekken\b/i, "铁拳"],
    [/^soulcalibur\b/i, "灵魂能力"],
    [/^virtua fighter\b/i, "VR 战士"],
    [/^dead or alive\b/i, "死或生"],
    [/^(street fighter|super street fighter)\b/i, "街头霸王"],
    [/^(the king of fighters|art of fighting)\b/i, "拳皇"],
    [/^(contra|super c)\b/i, "魂斗罗"],
    [/^double dragon\b/i, "双截龙"],
    [/^(kunio|nekketsu)\b/i, "热血系列"],
    [/^(ninja gaiden|ninja ryukenden)\b/i, "忍者龙剑传"],
    [/^(teenage mutant ninja turtles|tmnt)\b/i, "忍者神龟"],
    [/^(power rangers|super sentai)\b/i, "超级战队"],
    [/^(batman|superman|spider-man|x-men|iron man|hulk|avengers)\b/i, "超级英雄"],
    [/^harry potter\b/i, "哈利波特"],
    [/^(the lord of the rings|hobbit)\b/i, "指环王"],
    [/^star wars\b/i, "星球大战"],
    [/^(the simpsons|simpsons)\b/i, "辛普森一家"],
    [/^(looney tunes|bugs bunny|daffy duck|taz)\b/i, "乐一通"],
    [/^(tom and jerry|tom & jerry)\b/i, "猫和老鼠"],
    [/^spongebob\b/i, "海绵宝宝"],
    [/^(barbie|bratz)\b/i, "芭比"],
    [/^(disney|mickey|donald|aladdin|lion king|beauty and the beast)\b/i, "迪士尼"],
    [/^(tetris|puyo puyo|columns|puzzle)\b/i, "益智方块"],
    [/^(pac-man|pacman|ms\. pac-man)\b/i, "吃豆人"],
    [/^bomberman\b/i, "炸弹人"],
    [/^prince of persia\b/i, "波斯王子"],
    [/^tomb raider\b/i, "古墓丽影"],
    [/^doom\b/i, "毁灭战士"],
    [/^wolfenstein\b/i, "德军总部"],
    [/^duke nukem\b/i, "毁灭公爵"],
    [/^rayman\b/i, "雷曼"],
    [/^crash bandicoot\b/i, "古惑狼"],
    [/^spyro\b/i, "小龙斯派罗"],
    [/^(tony hawk|skate)\b/i, "滑板"],
    [/^(need for speed|gran turismo|ridge racer|top gear)\b/i, "竞速"],
    [/^romance of the three kingdoms\b/i, "三国志"],
    [/^nobunaga\b/i, "信长之野望"],
    [/^(genghis khan|uncharted waters)\b/i, "历史策略"],
    [/^(simcity|theme park|a-train|transport tycoon)\b/i, "模拟经营"],
    [/^lemmings\b/i, "旅鼠总动员"],
    [/^worms\b/i, "百战天虫"],
    [/^cannon fodder\b/i, "炮灰"],
    [/^ecco\b/i, "海豚历险记"],
    [/^altered beast\b/i, "兽王记"],
    [/^alex kidd\b/i, "阿历克斯"],
    [/^phantasy star\b/i, "梦幻之星"],
    [/^shining force\b/i, "光明力量"],
    [/^star wars\b/i, "星球大战"],
    [/^star trek\b/i, "星际迷航"],
    [/^space invaders\b/i, "太空侵略者"],
    [/^space quest\b/i, "太空任务"],
    [/^battletoads\b/i, "忍者蛙"],
    [/^power rangers\b/i, "恐龙战队"],
    [/^world cup\b/i, "世界杯"],
    [/^world heroes\b/i, "世界英雄"],
    [/^ninja\b/i, "忍者"],
    [/^legend\b/i, "传说"],
    [/^captain (america|commando)\b/i, "美国队长"],
    [/^captain tsubasa\b/i, "足球小将"],
    [/^nba\b/i, "NBA 篮球"],
    [/^nhl\b/i, "NHL 冰球"],
    [/^nfl\b/i, "NFL 橄榄球"],
    [/^fifa\b/i, "FIFA 足球"],
    [/^madden\b/i, "麦登橄榄球"],
    [/^metal gear\b/i, "合金装备"],
    [/^metal slug\b/i, "合金弹头"],
    [/^dizzy\b/i, "迪兹"],
    [/^alien\b/i, "异形"],
    [/^king's quest\b/i, "国王密使"],
    [/^monster\b/i, "怪物"],
    [/^magic\b/i, "魔法"],
    [/^fire pro\b/i, "火焰职业摔跤"],
    [/^top gear\b/i, "顶级齿轮"],
    [/^tom (and|&) jerry\b/i, "猫和老鼠"],
    [/^pocket\b/i, "口袋"],
    [/^pro (evolution|wrestling|soccer)\b/i, "职业系列"],
    [/^magical\b/i, "魔法"],
    [/^wwf\b/i, "世界摔跤"],
    [/^road rash\b/i, "暴力摩托"],
    [/^tecmo\b/i, "特库摩"],
    [/^game & watch\b/i, "游戏机"],
    [/^sd gundam\b/i, "SD 高达"],
    [/^cosmic\b/i, "宇宙"],
    [/^ganbare\b/i, "加油"],
    [/^crazy\b/i, "疯狂"],
    [/^bubble bobble\b/i, "泡泡龙"],
    [/^james bond\b/i, "007"],
    [/^bugs bunny\b/i, "兔八哥"],
    [/^asterix\b/i, "阿斯泰利克斯"],
    [/^(tintin|les aventures de tintin)\b/i, "丁丁历险记"],
    [/^sangokushi\b/i, "三国志·日语"],
    [/^pro yakyuu\b/i, "职业棒球·日语"],
    [/^jikkyou\b/i, "实况·日语"],
    [/^super robot taisen\b/i, "超级机器人大战·日语"],
    [/^(the smurfs|les schtroumpfs|die schlümpfe|schtroumpfs)\b/i, "蓝精灵"],
    [/^little nemo\b/i, "小尼莫"],
    [/^mickey\b/i, "米奇"],
    [/^mortal kombat\b/i, "真人快打"],
    [/^tiny toon\b/i, "兔宝宝"],
    [/^ultima\b/i, "创世纪"],
    [/^cyber\b/i, "赛博"],
    [/^dr\.? mario\b/i, "马里奥医生"],
    [/^operation\b/i, "行动"],
    [/^lost\b/i, "失落"],
    [/^shin\b/i, "真"],
    [/^arcade\b/i, "街机"],
    [/^jungle\b/i, "丛林"],
    [/^knight\b/i, "骑士"],
    [/^deep\b/i, "深海"],
    [/^wild\b/i, "荒野"],
    [/^nekketsu\b/i, "热血"],
    [/^kirby'?s?\b/i, "星之卡比"],
    [/^lunar\b/i, "露娜"],
    [/^thunder\b/i, "雷霆"],
    [/^famista\b/i, "家庭棒球"],
    [/^desert\b/i, "沙漠"],
    [/^mission\b/i, "任务"],
    [/^pinball\b/i, "弹珠"],
    [/^boulder\b/i, "巨石"],
    [/^alex\b/i, "阿历克斯"],
    [/^jack\b/i, "杰克"],
    [/^sword\b/i, "剑"],
    [/^kid\b/i, "小子"],
    [/^maze\b/i, "迷宫"],
  ];

  var POKE_VERSION = {
    emerald: "绿宝石",
    firered: "火红",
    "leaf green": "叶绿",
    leafgreen: "叶绿",
    ruby: "红宝石",
    sapphire: "蓝宝石",
    gold: "金",
    silver: "银",
    crystal: "水晶",
    red: "红",
    blue: "蓝",
    yellow: "黄",
    green: "绿",
    pinball: "弹珠台",
    "trading card game": "集换式卡牌",
    "mystery dungeon red rescue team": "不可思议迷宫 赤之救助队",
    "mystery dungeon blue rescue team": "不可思议迷宫 青之救助队",
    ranger: "护林员",
    dash: "冲刺",
    channel: "频道",
    box: "盒子",
    "puzzle challenge": "益智挑战",
    "puzzle league": "益智联盟",
    stadium: "竞技场",
    snap: "摄影",
    colosseum: "竞技场",
    "xd gale of darkness": "暗之旋风",
    "battle revolution": "战斗革命",
    "smaragd-edition": "绿宝石版",
    "rubin-edition": "红宝石版",
    "saphir-edition": "蓝宝石版",
    "feuerrote edition": "火红版",
    "blaue edition": "蓝版",
    "gelbe edition": "黄版",
    "goldene edition": "金版",
    "kristall-edition": "水晶版",
    "rote edition": "红版",
    "version bleue": "蓝版",
    "version jaune": "黄版",
    "version rouge": "红版",
    "version rubis": "红宝石版",
    "version saphir": "蓝宝石版",
    "version emeraude": "绿宝石版",
    "edicion amarilla": "黄版",
    "edicion azul": "蓝版",
    "edicion roja": "红版",
    "edicion rubi": "红宝石版",
    "edicion zafiro": "蓝宝石版",
    "edicion esmeralda": "绿宝石版",
    "versione argento": "银版",
    "versione blu": "蓝版",
    "versione cristallo": "水晶版",
    "versione gialla": "黄版",
    "versione oro": "金版",
    "versione rossa": "红版",
    "versione rubino": "红宝石版",
    "versione zaffiro": "蓝宝石版",
    "versione smeraldo": "绿宝石版",
    "gold silver version": "金/银版",
    "goldene kristall edition": "金/水晶版",
    "goldene edition": "金版",
    "kristall edition": "水晶版",
    "pinball - ruby sapphire": "弹珠台 红/蓝宝石版",
    "yellow version": "黄版",
    "crystal version": "水晶版",
    "mystery dungeon red rescue team": "不可思议迷宫 赤之救助队",
    "mystery dungeon blue rescue team": "不可思议迷宫 青之救助队",
    "mystery dungeon - red rescue team": "不可思议迷宫 赤之救助队",
    "mystery dungeon - blue rescue team": "不可思议迷宫 青之救助队",
    "gold silver": "金/银版",
    "aka": "红版",
    "ao": "蓝版",
    "midori": "绿版",
    "pikachu": "皮卡丘版",
    "kin": "金版",
  };

  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[._]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // 语种标记：只对特征足够明确的标题使用，避免把 "Die Hard" 之类的英文名误判成德语。
  function titleLanguage(name) {
    if (/[äöüß]/i.test(name) ||
        /\bund\s+(der|die|das)\b/i.test(name) ||
        /\b(schlümpfe|abenteuer|weltmeisterschaft|fussball|fußball|stein der weisen|suche nach|verrueckte)\b/i.test(name) ||
        /\bkarlos und\b/i.test(name) ||
        /^die\s+(alien|maus|schlümpfe)\b/i.test(name) ||
        /,\s*(der|die|das)\b/i.test(name) ||
        /\b(blaue|gelbe|goldene|kristall|rote|rubin|saphir|smaragd|feuerrote)\b.*edition/i.test(name)) {
      return "德语";
    }
    if (/[éèêàçœ]/i.test(name) ||
        /\b(sur la trace|le secret|les schtroumpfs|contre|version (bleue|jaune|rouge|rubis|saphir|emeraude))\b/i.test(name) ||
        (/\btintin\b/i.test(name) && /\b(le|la|les|du|des|au|aux)\b/i.test(name))) {
      return "法语";
    }
    if (/[ñ¿¡]/i.test(name) ||
        /\b(edición|edicion|versión)\b/i.test(name) ||
        /,\s*(la|el|los|las)\b/i.test(name)) {
      return "西语";
    }
    if (/\b(versione|edizione)\b/i.test(name)) return "意语";
    return "";
  }

  function pokemonLabel(name) {
    var m = /^(pokemon|pocket monsters)(?:\s*-\s*|\s+)(.+)$/i.exec(name);
    if (!m) return null;
    var japanese = /^pocket monsters/i.test(name);
    var rest = m[2].replace(/\s+version$/i, "").trim();
    var key = norm(rest);
    // 去掉 " - ENG1/2" 之类的 dump 标记
    key = key.replace(/\s*-\s*eng\d+$/, "");
    var v = POKE_VERSION[key];
    if (!v) {
      // "Edicion Amarilla - Edicion Especial Pikachu" 之类带副标题的条目：
      // 用最长的已知版本名做前缀/分词匹配。
      var keys = Object.keys(POKE_VERSION).sort(function (a, b) { return b.length - a.length; });
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        // 纯颜色名（red/gold/yellow…）只能用精确匹配，否则会把
        // "Mystery Dungeon - Red Rescue Team" 误判成红版。
        var prefixSafe = /edition|version|versione|edicion|kristall|pinball|mystery dungeon/.test(k);
        if (key === k || (prefixSafe && (key.indexOf(k + " ") === 0 || key.indexOf(" " + k + " ") >= 0))) {
          v = POKE_VERSION[k];
          break;
        }
      }
    }
    if (v) {
      var lang = japanese ? "日语" : titleLanguage(name);
      return "宝可梦 - " + (/版$/.test(v) ? v : v + "版") + (lang ? "·" + lang : "");
    }
    return japanese ? "宝可梦·日语" : "宝可梦";
  }

  window.RT_cheatGameLabel = function (name) {
    var raw = String(name || "");
    if (!raw) return raw;
    var lang = titleLanguage(raw);
    if (Object.prototype.hasOwnProperty.call(EXACT, raw)) {
      return EXACT[raw] + (lang ? "·" + lang : "") + "（" + raw + "）";
    }
    var poke = pokemonLabel(raw);
    if (poke) {
      // 只有识别到具体版本时才显示完整中文名；否则用系列前缀。
      if (poke.indexOf("版") >= 0) return poke + "（" + raw + "）";
      return poke + "｜" + raw;
    }
    var matchName = raw.replace(/^(the|a|an)\s+/i, "");
    for (var i = 0; i < SERIES.length; i++) {
      if (SERIES[i][0].test(raw) || SERIES[i][0].test(matchName)) {
        return SERIES[i][1] + (lang ? "·" + lang : "") + "｜" + raw;
      }
    }
    return raw;
  };
})();
