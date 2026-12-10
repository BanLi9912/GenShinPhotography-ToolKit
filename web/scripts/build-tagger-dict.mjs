/**
 * 生成 web/public/tagger-dict/zh-aliases.json（Danbooru 中英角色/作品/别名词表）。
 *
 * 合并策略（后覆盖前）：
 * 1. 开源社区 Danbooru 中文词表（amenorira/danbooru-tags-data-zh：character/copyright/general，
 *    通过 GitHub/jsDelivr 拉取，离线或超时自动跳过不影响产出）；
 * 2. 内置热门二游与二次元精选角色/作品/昵称别名表（覆盖原神/星铁/明日方舟/鸣潮/绝区零/
 *    崩坏3/Vocaloid/东方/蔚蓝档案/Fate 与高价值二次元细粒度特征词，确保社区昵称如
 *    芙芙/木偶/草神/42姐/蒂蒂/流萤/鲨鱼妹 稳定收录）。
 *
 * 用法：node scripts/build-tagger-dict.mjs [--offline]
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(here, "../public/tagger-dict/zh-aliases.json");
const offline = process.argv.includes("--offline");

/** 常见作品 Danbooru tag → 规范中文名 */
const COPYRIGHT_MAP = {
  genshin_impact: ["原神", ["Genshin Impact", "GI"]],
  "honkai:_star_rail": ["崩坏：星穹铁道", ["星穹铁道", "崩铁", "星铁", "HSR"]],
  honkai_impact_3rd: ["崩坏3", ["崩3", "HI3"]],
  "honkai_(series)": ["崩坏系列", ["崩坏"]],
  arknights: ["明日方舟", ["方舟"]],
  wuthering_waves: ["鸣潮", ["WuWa"]],
  zenless_zone_zero: ["绝区零", ["ZZZ"]],
  vocaloid: ["Vocaloid", ["V家"]],
  touhou: ["东方Project", ["东方", "车万"]],
  blue_archive: ["蔚蓝档案", ["BA", "碧蓝档案"]],
  azur_lane: ["碧蓝航线", ["舰B"]],
  "fate_(series)": ["Fate", ["型月", "FGO"]],
  "fate/grand_order": ["Fate/Grand Order", ["FGO"]],
  "girls'_frontline": ["少女前线", ["少前"]],
  "girls'_frontline_2:_exilium": ["少女前线2：追放", ["少前2"]],
  "reverse:1999": ["重返未来：1999", ["1999"]],
  umamusume: ["赛马娘", ["马娘"]],
  granblue_fantasy: ["碧蓝幻想", ["GBF"]],
  "punishing:_gray_raven": ["战双帕弥什", ["战双"]],
  "snowbreak:_containment_zone": ["尘白禁区", ["尘白"]],
  "project_sekai": ["世界计划", ["PJSK", "烤"]],
  "bocchi_the_rock!": ["孤独摇滚！", ["孤独摇滚"]],
  "sousou_no_frieren": ["葬送的芙莉莲", ["芙莉莲"]],
  "bang_dream!": ["BanG Dream!", ["邦邦"]],
  "bang_dream!_it's_mygo!!!!!": ["BanG Dream! It's MyGO!!!!!", ["MyGO"]],
  "bang_dream!_ave_mujica": ["Ave Mujica", ["母鸡卡"]],
  "chainsaw_man": ["电锯人", ["链锯人"]],
  "neon_genesis_evangelion": ["新世纪福音战士", ["EVA"]],
  "madoka_magica": ["魔法少女小圆", ["小圆"]],
  "puella_magi_madoka_magica": ["魔法少女小圆", ["小圆"]],
  "love_live!": ["Love Live!", ["拉拉"]],
  "hololive": ["hololive", []],
  "nijisanji": ["彩虹社", ["Nijisanji"]],
  "nier:_automata": ["尼尔：机械纪元", ["尼尔"]],
  "persona_5": ["女神异闻录5", ["P5"]],
  "cyberpunk:_edgerunners": ["赛博朋克：边缘行者", ["边缘行者"]],
  "lycoris_recoil": ["莉可丽丝", []],
  "spy_x_family": ["间谍过家家", []],
  "oshi_no_ko": ["我推的孩子", []],
  "original": ["原创", ["OC"]],
};

/** 精选热门角色（含社区常用昵称/别名；合并开源词表后以本表补充别名） */
const CURATED_CHARACTERS = [
  // 原神
  ["furina_(genshin_impact)", "芙宁娜", ["芙芙", "水神", "芙卡洛斯"], "原神"],
  ["focalors_(genshin_impact)", "芙卡洛斯", ["水神", "大芙芙"], "原神"],
  ["sandrone_(genshin_impact)", "桑多涅", ["木偶"], "原神"],
  ["columbina_(genshin_impact)", "哥伦比娅", ["少女"], "原神"],
  ["arlecchino_(genshin_impact)", "阿蕾奇诺", ["仆人"], "原神"],
  ["nahida_(genshin_impact)", "纳西妲", ["草神", "小吉祥草王"], "原神"],
  ["raiden_shogun", "雷电将军", ["雷神", "影", "雷电影"], "原神"],
  ["hu_tao_(genshin_impact)", "胡桃", ["堂主", "往生堂堂主"], "原神"],
  ["ganyu_(genshin_impact)", "甘雨", ["椰羊"], "原神"],
  ["keqing_(genshin_impact)", "刻晴", ["阿晴", "玉衡星"], "原神"],
  ["zhongli_(genshin_impact)", "钟离", ["岩王帝君", "摩拉克斯", "老爷子"], "原神"],
  ["venti_(genshin_impact)", "温迪", ["风神", "巴巴托斯"], "原神"],
  ["xiao_(genshin_impact)", "魈", ["降魔大圣"], "原神"],
  ["wanderer_(genshin_impact)", "流浪者", ["散兵", "阿帽"], "原神"],
  ["scaramouche_(genshin_impact)", "散兵", ["流浪者", "国崩"], "原神"],
  ["tartaglia_(genshin_impact)", "达达利亚", ["公子"], "原神"],
  ["kaedehara_kazuha", "枫原万叶", ["万叶"], "原神"],
  ["kamisato_ayaka", "神里绫华", ["绫华", "大小姐"], "原神"],
  ["kamisato_ayato", "神里绫人", ["绫人"], "原神"],
  ["yae_miko", "八重神子", ["神子", "屑狐狸"], "原神"],
  ["yelan_(genshin_impact)", "夜兰", ["兰姐"], "原神"],
  ["shenhe_(genshin_impact)", "申鹤", [], "原神"],
  ["nilou_(genshin_impact)", "妮露", [], "原神"],
  ["navia_(genshin_impact)", "娜维娅", ["大小姐"], "原神"],
  ["clorinde_(genshin_impact)", "克洛琳德", [], "原神"],
  ["neuvillette_(genshin_impact)", "那维莱特", ["水龙王", "龙王"], "原神"],
  ["wriothesley_(genshin_impact)", "莱欧斯利", ["公爵"], "原神"],
  ["mavuika_(genshin_impact)", "玛薇卡", ["火神"], "原神"],
  ["citlali_(genshin_impact)", "茜特菈莉", ["黑曜石奶奶"], "原神"],
  ["xilonen_(genshin_impact)", "希诺宁", [], "原神"],
  ["skirk_(genshin_impact)", "丝柯克", [], "原神"],
  ["lumine_(genshin_impact)", "荧", ["荧妹", "旅行者"], "原神"],
  ["aether_(genshin_impact)", "空", ["空哥", "旅行者"], "原神"],
  ["mona_(genshin_impact)", "莫娜", [], "原神"],
  ["eula_(genshin_impact)", "优菈", [], "原神"],
  ["yoimiya_(genshin_impact)", "宵宫", [], "原神"],
  ["sangonomiya_kokomi", "珊瑚宫心海", ["心海"], "原神"],
  ["fischl_(genshin_impact)", "菲谢尔", ["皇女", "小艾咪"], "原神"],
  ["klee_(genshin_impact)", "可莉", [], "原神"],
  ["alhaitham_(genshin_impact)", "艾尔海森", ["海哥"], "原神"],
  // 崩坏：星穹铁道
  ["firefly_(honkai:_star_rail)", "流萤", ["萨姆"], "崩坏：星穹铁道"],
  ["kafka_(honkai:_star_rail)", "卡芙卡", ["卡妈"], "崩坏：星穹铁道"],
  ["silver_wolf_(honkai:_star_rail)", "银狼", [], "崩坏：星穹铁道"],
  ["acheron_(honkai:_star_rail)", "黄泉", [], "崩坏：星穹铁道"],
  ["robin_(honkai:_star_rail)", "知更鸟", ["鸟"], "崩坏：星穹铁道"],
  ["sunday_(honkai:_star_rail)", "星期日", ["周日哥"], "崩坏：星穹铁道"],
  ["sparkle_(honkai:_star_rail)", "花火", [], "崩坏：星穹铁道"],
  ["black_swan_(honkai:_star_rail)", "黑天鹅", [], "崩坏：星穹铁道"],
  ["ruan_mei_(honkai:_star_rail)", "阮·梅", ["阮梅"], "崩坏：星穹铁道"],
  ["jingliu_(honkai:_star_rail)", "镜流", [], "崩坏：星穹铁道"],
  ["fu_xuan_(honkai:_star_rail)", "符玄", ["太卜"], "崩坏：星穹铁道"],
  ["march_7th_(honkai:_star_rail)", "三月七", ["小三月"], "崩坏：星穹铁道"],
  ["stelle_(honkai:_star_rail)", "星", ["星妹", "开拓者", "穹妹"], "崩坏：星穹铁道"],
  ["caelus_(honkai:_star_rail)", "穹", ["穹哥", "开拓者"], "崩坏：星穹铁道"],
  ["herta_(honkai:_star_rail)", "黑塔", ["大黑塔"], "崩坏：星穹铁道"],
  ["the_herta_(honkai:_star_rail)", "大黑塔", ["黑塔"], "崩坏：星穹铁道"],
  ["castorice_(honkai:_star_rail)", "遐蝶", [], "崩坏：星穹铁道"],
  ["feixiao_(honkai:_star_rail)", "飞霄", [], "崩坏：星穹铁道"],
  ["aventurine_(honkai:_star_rail)", "砂金", [], "崩坏：星穹铁道"],
  ["dan_heng_(honkai:_star_rail)", "丹恒", ["饮月"], "崩坏：星穹铁道"],
  ["blade_(honkai:_star_rail)", "刃", ["阿刃"], "崩坏：星穹铁道"],
  ["bronya_(honkai:_star_rail)", "布洛妮娅", ["大鸭鸭"], "崩坏：星穹铁道"],
  ["seele_(honkai:_star_rail)", "希儿", [], "崩坏：星穹铁道"],
  ["topaz_(honkai:_star_rail)", "托帕", [], "崩坏：星穹铁道"],
  // 崩坏3
  ["elysia_(honkai_impact)", "爱莉希雅", ["爱莉", "粉色妖精小姐", "真我"], "崩坏3"],
  ["kiana_kaslana", "琪亚娜", ["草履虫", "终焉"], "崩坏3"],
  ["raiden_mei", "雷电芽衣", ["芽衣"], "崩坏3"],
  ["bronya_zaychik", "布洛妮娅", ["板鸭"], "崩坏3"],
  ["fu_hua", "符华", ["班长", "识宝"], "崩坏3"],
  ["theresa_apocalypse", "德丽莎", ["学园长"], "崩坏3"],
  // 明日方舟
  ["amiya_(arknights)", "阿米娅", ["兔兔"], "明日方舟"],
  ["surtr_(arknights)", "史尔特尔", ["42", "42姐"], "明日方舟"],
  ["skadi_(arknights)", "斯卡蒂", ["蒂蒂", "虎鲸"], "明日方舟"],
  ["skadi_the_corrupting_heart_(arknights)", "浊心斯卡蒂", ["红蒂", "蒂蒂"], "明日方舟"],
  ["texas_(arknights)", "德克萨斯", ["德狗"], "明日方舟"],
  ["lappland_(arknights)", "拉普兰德", ["拉狗"], "明日方舟"],
  ["exusiai_(arknights)", "能天使", ["阿能"], "明日方舟"],
  ["w_(arknights)", "W", ["维什戴尔"], "明日方舟"],
  ["wis'adel_(arknights)", "维什戴尔", ["W", "异格W"], "明日方舟"],
  ["kal'tsit_(arknights)", "凯尔希", ["老女人"], "明日方舟"],
  ["ch'en_(arknights)", "陈", ["老陈", "陈sir"], "明日方舟"],
  ["specter_(arknights)", "幽灵鲨", ["鲨鲨"], "明日方舟"],
  ["gladiia_(arknights)", "歌蕾蒂娅", [], "明日方舟"],
  ["muelsyse_(arknights)", "缪尔赛思", ["缪缪", "水精灵"], "明日方舟"],
  ["virtuosa_(arknights)", "塑心", ["阿尔图罗"], "明日方舟"],
  ["shu_(arknights)", "黍", ["黍姐"], "明日方舟"],
  ["ling_(arknights)", "令", ["令姐"], "明日方舟"],
  ["dusk_(arknights)", "夕", [], "明日方舟"],
  ["nian_(arknights)", "年", [], "明日方舟"],
  ["suzuran_(arknights)", "铃兰", ["我们的光"], "明日方舟"],
  ["eyjafjalla_(arknights)", "艾雅法拉", ["小羊"], "明日方舟"],
  ["mostima_(arknights)", "莫斯提马", ["小莫"], "明日方舟"],
  ["mudrock_(arknights)", "泥岩", [], "明日方舟"],
  ["doctor_(arknights)", "博士", ["刀客塔"], "明日方舟"],
  // 鸣潮
  ["jinhsi_(wuthering_waves)", "今汐", ["令尹"], "鸣潮"],
  ["changli_(wuthering_waves)", "长离", [], "鸣潮"],
  ["camellya_(wuthering_waves)", "椿", [], "鸣潮"],
  ["shorekeeper_(wuthering_waves)", "守岸人", [], "鸣潮"],
  ["carlotta_(wuthering_waves)", "珂莱塔", [], "鸣潮"],
  ["phoebe_(wuthering_waves)", "菲比", [], "鸣潮"],
  ["zani_(wuthering_waves)", "赞妮", [], "鸣潮"],
  ["cantarella_(wuthering_waves)", "坎特蕾拉", [], "鸣潮"],
  ["cartethyia_(wuthering_waves)", "卡提希娅", [], "鸣潮"],
  ["yinlin_(wuthering_waves)", "吟霖", [], "鸣潮"],
  ["rover_(wuthering_waves)", "漂泊者", ["女漂", "男漂"], "鸣潮"],
  ["zhezhi_(wuthering_waves)", "折枝", [], "鸣潮"],
  ["xiangli_yao_(wuthering_waves)", "相里要", [], "鸣潮"],
  ["jiyan_(wuthering_waves)", "忌炎", [], "鸣潮"],
  ["encore_(wuthering_waves)", "安可", [], "鸣潮"],
  // 绝区零
  ["ellen_joe", "艾莲·乔", ["艾莲", "鲨鱼妹"], "绝区零"],
  ["hoshimi_miyabi", "星见雅", ["雅"], "绝区零"],
  ["zhu_yuan", "朱鸢", [], "绝区零"],
  ["jane_doe_(zenless_zone_zero)", "简·杜", ["简", "鼠鼠"], "绝区零"],
  ["burnice_white", "柏妮思", [], "绝区零"],
  ["tsukishiro_yanagi", "月城柳", ["柳"], "绝区零"],
  ["astra_yao", "耀嘉音", ["嘉音"], "绝区零"],
  ["evelyn_chevalier", "伊芙琳", [], "绝区零"],
  ["nicole_demara", "妮可", [], "绝区零"],
  ["anby_demara", "安比", [], "绝区零"],
  ["belle_(zenless_zone_zero)", "铃", ["绳匠"], "绝区零"],
  ["wise_(zenless_zone_zero)", "哲", ["绳匠"], "绝区零"],
  // Vocaloid
  ["hatsune_miku", "初音未来", ["初音", "Miku", "公主殿下", "葱娘"], "Vocaloid"],
  ["kagamine_rin", "镜音铃", ["铃"], "Vocaloid"],
  ["kagamine_len", "镜音连", ["连"], "Vocaloid"],
  ["megurine_luka", "巡音流歌", ["巡音"], "Vocaloid"],
  ["kasane_teto", "重音Teto", ["重音テト", "Teto"], "Vocaloid"],
  // 东方Project
  ["hakurei_reimu", "博丽灵梦", ["灵梦", "红白"], "东方Project"],
  ["kirisame_marisa", "雾雨魔理沙", ["魔理沙", "黑白"], "东方Project"],
  ["remilia_scarlet", "蕾米莉亚·斯卡蕾特", ["蕾米", "大小姐"], "东方Project"],
  ["flandre_scarlet", "芙兰朵露·斯卡蕾特", ["芙兰", "二小姐"], "东方Project"],
  ["izayoi_sakuya", "十六夜咲夜", ["咲夜"], "东方Project"],
  ["komeiji_koishi", "古明地恋", ["恋恋"], "东方Project"],
  ["komeiji_satori", "古明地觉", ["觉"], "东方Project"],
  ["konpaku_youmu", "魂魄妖梦", ["妖梦"], "东方Project"],
  ["saigyouji_yuyuko", "西行寺幽幽子", ["幽幽子"], "东方Project"],
  ["yakumo_yukari", "八云紫", ["紫妈"], "东方Project"],
  ["fujiwara_no_mokou", "藤原妹红", ["妹红"], "东方Project"],
  // 蔚蓝档案 / Fate / 热门番剧
  ["hoshino_(blue_archive)", "小鸟游星野", ["星野", "大叔"], "蔚蓝档案"],
  ["shiroko_(blue_archive)", "砂狼白子", ["白子"], "蔚蓝档案"],
  ["hina_(blue_archive)", "空崎日奈", ["日奈"], "蔚蓝档案"],
  ["yuuka_(blue_archive)", "早濑优香", ["优香", "100kg"], "蔚蓝档案"],
  ["aris_(blue_archive)", "天童爱丽丝", ["爱丽丝"], "蔚蓝档案"],
  ["mika_(blue_archive)", "圣园未花", ["未花"], "蔚蓝档案"],
  ["kisaki_(blue_archive)", "龙华妃咲", ["妃咲"], "蔚蓝档案"],
  ["artoria_pendragon_(fate)", "阿尔托莉雅·潘德拉贡", ["呆毛王", "Saber", "吾王"], "Fate"],
  ["jeanne_d'arc_(alter)_(fate)", "贞德〔Alter〕", ["黑贞"], "Fate"],
  ["frieren", "芙莉莲", ["老太婆"], "葬送的芙莉莲"],
  ["fern_(sousou_no_frieren)", "菲伦", [], "葬送的芙莉莲"],
  ["gotoh_hitori", "后藤一里", ["波奇", "波奇酱", "小孤独"], "孤独摇滚！"],
  ["yorha_no._2_type_b", "2B", ["寄叶二号B型"], "尼尔：机械纪元"],
  ["ayanami_rei", "绫波丽", ["绫波零"], "新世纪福音战士"],
  ["souryuu_asuka_langley", "明日香", ["惣流·明日香"], "新世纪福音战士"],
  ["kaname_madoka", "鹿目圆", ["小圆", "圆神"], "魔法少女小圆"],
  ["akemi_homura", "晓美焰", ["吼姆拉", "黑长直"], "魔法少女小圆"],
];

/** 高价值二次元细粒度视觉特征词（仅当用户开启细粒度特征词开关时使用；刻意避开 1girl/solo/highres 等低信息量词） */
const CURATED_GENERALS = {
  twintails: ["双马尾", []],
  ponytail: ["马尾", []],
  braid: ["麻花辫", ["编发"]],
  twin_braids: ["双麻花辫", []],
  hime_cut: ["姬发式", ["公主切"]],
  ahoge: ["呆毛", []],
  drill_hair: ["螺旋双马尾", ["钻头卷"]],
  heterochromia: ["异色瞳", ["鸳鸯眼"]],
  cat_ears: ["猫耳", ["兽耳"]],
  fox_ears: ["狐耳", ["兽耳"]],
  wolf_ears: ["狼耳", ["兽耳"]],
  rabbit_ears: ["兔耳", ["兽耳"]],
  elf: ["精灵", ["尖耳"]],
  pointy_ears: ["尖耳", ["精灵耳"]],
  horns: ["犄角", ["恶魔角"]],
  halo: ["光环", ["头顶光环"]],
  angel_wings: ["天使羽翼", ["白翼"]],
  demon_wings: ["恶魔羽翼", ["蝠翼"]],
  sailor_collar: ["水手服", ["JK制服"]],
  serafuku: ["水手服", []],
  school_uniform: ["校服", ["制服"]],
  gothic_lolita: ["哥特萝莉", ["哥特裙"]],
  lolita_fashion: ["洛丽塔", ["Lo裙"]],
  maid: ["女仆装", ["女仆"]],
  kimono: ["和服", []],
  yukata: ["浴衣", []],
  china_dress: ["旗袍", ["中式服装"]],
  hanfu: ["汉服", []],
  wedding_dress: ["婚纱", []],
  armor: ["铠甲", ["盔甲"]],
  cloak: ["斗篷", ["披风"]],
  hoodie: ["连帽衫", ["卫衣"]],
  sweater: ["毛衣", []],
  thighhighs: ["过膝袜", ["长筒袜"]],
  pantyhose: ["连裤袜", ["丝袜"]],
  black_pantyhose: ["黑丝", []],
  white_thighhighs: ["白丝", []],
  choker: ["颈环", ["项圈"]],
  ribbon: ["丝带", ["蝴蝶结"]],
  hair_ribbon: ["发带", ["头饰蝴蝶结"]],
  beret: ["贝雷帽", []],
  witch_hat: ["魔女帽", ["尖顶帽"]],
  crown: ["皇冠", ["王冠"]],
  glasses: ["眼镜", []],
  eyepatch: ["眼罩", []],
  katana: ["武士刀", ["太刀"]],
  sword: ["长剑", ["刀剑"]],
  scythe: ["镰刀", []],
  staff: ["法杖", []],
  umbrella: ["雨伞", ["阳伞"]],
  lantern: ["灯笼", ["提灯"]],
  cherry_blossoms: ["樱花", []],
  snowflakes: ["雪花", ["飘雪"]],
  petals: ["花瓣", []],
  starry_sky: ["星空", []],
  stained_glass: ["彩绘玻璃", ["花窗"]],
  torii: ["鸟居", []],
  ruins: ["废墟", []],
  fireflies: ["萤火虫", []],
  rain: ["雨景", ["下雨"]],
  reflection: ["倒影", ["水面反光"]],
  cyberpunk: ["赛博朋克", []],
  steampunk: ["蒸汽朋克", []],
  chibi: ["Q版", ["二头身"]],
  watercolor: ["水彩", []],
};

/** 简单 CSV 行解析（支持引号内逗号） */
function parseCsvLine(line) {
  const cols = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuote && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuote = !inQuote;
      }
    } else if (ch === "," && !inQuote) {
      cols.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

async function fetchText(urls) {
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      return await res.text();
    } catch {
      /* try next mirror */
    }
  }
  return null;
}

function inferCopyrightZh(tag, notes, dict) {
  const m = /\(([^()]+)\)$/.exec(tag);
  if (m) {
    const raw = m[1].trim().toLowerCase();
    const known = COPYRIGHT_MAP[raw];
    if (known) return known[0];
    const fromDict = dict[raw];
    if (fromDict && fromDict.cat === "copyright") return fromDict.zh;
  }
  if (notes) {
    const bm = /《([^《》]{1,24})》/.exec(notes);
    if (bm) return bm[1].trim();
  }
  return undefined;
}

function mergeCsvIntoDict(csvText, cat, dict) {
  const lines = csvText.split(/\r?\n/);
  if (lines.length < 2) return 0;
  const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idxTag = header.indexOf("tag") >= 0 ? header.indexOf("tag") : 0;
  const idxZh = header.indexOf("zh") >= 0 ? header.indexOf("zh") : header.indexOf("cn") >= 0 ? header.indexOf("cn") : 1;
  const idxAliases = header.indexOf("aliases");
  const idxNotes = header.indexOf("notes");

  let added = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = parseCsvLine(line);
    const rawTag = (cols[idxTag] ?? "").trim().toLowerCase().replace(/\s+/g, "_");
    const zh = (cols[idxZh] ?? "").trim();
    if (!rawTag || !zh || /^\d+$/.test(zh)) continue;
    const aliasesRaw = idxAliases >= 0 ? (cols[idxAliases] ?? "").trim() : "";
    // 优先保留中文别名与短英文别名，剔除过长或明显无意义拼接词
    const allAliases = aliasesRaw
      ? aliasesRaw
          .split(/[|,，、/]+/)
          .map((s) => s.trim())
          .filter((s) => s && s !== zh && s.length <= 24)
      : [];
    const zhAliases = allAliases.filter((a) => /[\u4e00-\u9fff]/.test(a));
    const otherAliases = allAliases.filter((a) => !/[\u4e00-\u9fff]/.test(a));
    const aliases = Array.from(new Set([...zhAliases, ...otherAliases])).slice(0, 6);

    const entry = { zh, cat };
    if (aliases.length > 0) entry.aliases = aliases;
    if (cat === "character") {
      const notes = idxNotes >= 0 ? (cols[idxNotes] ?? "").trim() : "";
      const cp = inferCopyrightZh(rawTag, notes, dict);
      if (cp) entry.copyright = cp;
    }
    dict[rawTag] = entry;
    added += 1;
  }
  return added;
}

async function main() {
  const dict = {};

  // 1. 先塞入作品规范表，便于角色推断作品名
  for (const [tag, [zh, aliases]] of Object.entries(COPYRIGHT_MAP)) {
    dict[tag] = aliases.length > 0 ? { zh, aliases, cat: "copyright" } : { zh, cat: "copyright" };
  }

  // 2. 尝试在线拉取开源 Danbooru 中文角色/作品表（amenorira/danbooru-tags-data-zh）
  if (!offline) {
    const remoteSources = [
      {
        cat: "copyright",
        urls: [
          "https://cdn.jsdelivr.net/gh/amenorira/danbooru-tags-data-zh@main/tags/copyright.csv",
          "https://raw.githubusercontent.com/amenorira/danbooru-tags-data-zh/main/tags/copyright.csv",
        ],
      },
      {
        cat: "character",
        urls: [
          "https://cdn.jsdelivr.net/gh/amenorira/danbooru-tags-data-zh@main/tags/character.csv",
          "https://raw.githubusercontent.com/amenorira/danbooru-tags-data-zh/main/tags/character.csv",
        ],
      },
    ];
    for (const src of remoteSources) {
      const text = await fetchText(src.urls);
      if (text) {
        const n = mergeCsvIntoDict(text, src.cat, dict);
        console.log(`[build-tagger-dict] imported ${n} ${src.cat} entries from remote CSV`);
      } else {
        console.log(`[build-tagger-dict] remote ${src.cat} CSV unavailable, using curated set`);
      }
    }
  }

  // 3. 叠加精选作品表（保证中文规范名和常用简称优先）
  for (const [tag, [zh, aliases]] of Object.entries(COPYRIGHT_MAP)) {
    const prev = dict[tag];
    const mergedAliases = Array.from(new Set([...(aliases ?? []), ...(prev?.aliases ?? [])])).filter(
      (a) => a && a !== zh,
    );
    dict[tag] =
      mergedAliases.length > 0
        ? { zh, aliases: mergedAliases.slice(0, 6), cat: "copyright" }
        : { zh, cat: "copyright" };
  }

  // 4. 叠加精选热门角色与昵称别名
  for (const [tag, zh, aliases, copyright] of CURATED_CHARACTERS) {
    const prev = dict[tag];
    const mergedAliases = Array.from(new Set([...aliases, ...(prev?.aliases ?? [])])).filter(
      (a) => a && a !== zh,
    );
    const entry = { zh, cat: "character" };
    if (mergedAliases.length > 0) entry.aliases = mergedAliases.slice(0, 6);
    if (copyright) entry.copyright = copyright;
    dict[tag] = entry;
  }

  // 5. 叠加高价值二次元细粒度通用特征词
  for (const [tag, [zh, aliases]] of Object.entries(CURATED_GENERALS)) {
    dict[tag] =
      aliases.length > 0 ? { zh, aliases, cat: "general" } : { zh, cat: "general" };
  }

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(dict)}\n`, "utf8");
  const total = Object.keys(dict).length;
  console.log(`[build-tagger-dict] wrote ${total} entries to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
