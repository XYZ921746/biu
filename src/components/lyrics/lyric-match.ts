/**
 * 歌词自动匹配的纯逻辑：
 * - 原始完整歌名永远是 q0，兜底 query 只用于 q0 失败/低置信时
 * - 标签过滤只发生在括号段和标题末尾独立标签段
 * - 歌名命中后先取相似度 Top5，再按时长差选择
 */

export interface LyricsMatchHints {
  /** 歌手 / UP 主名称 */
  artist?: string;
  /** 目标时长（秒） */
  duration?: number;
  /** 原始完整标题 */
  title: string;
}

export type SearchQueryType = "bracket" | "main" | "mainArtist" | "original" | "unbracketed";

export interface SearchQuery {
  query: string;
  type: SearchQueryType;
}

export interface LyricsCandidate {
  artists: string[];
  duration?: number;
  id: number;
  lyrics?: string;
  name: string;
  query: string;
  queryType: SearchQueryType;
  source: "lrclib" | "netease";
  tLyrics?: string;
}

export interface ScoredCandidate {
  artistMatch: boolean;
  candidate: LyricsCandidate;
  coreName: string;
  durationDiff?: number;
  /** 用完整核心名算的相似度，仅用于同分时的二级排序 */
  fullNameSimilarity: number;
  nameSimilarity: number;
  queryPriority: number;
  sourcePriority: number;
  versionMatch: boolean;
}

/** 可过滤标签：只从括号段或标题末尾独立标签段删除，不做全局替换 */
const FILTERABLE_TAGS = [
  "hi-res",
  "hires",
  "4k",
  "8k",
  "1080p",
  "720p",
  "2160p",
  "60fps",
  "mv",
  "feat",
  "prod",
  "日推",
  "日推歌单",
  "循环歌单",
  "歌单",
  "官方",
  "高清",
  "超清",
  "无损",
  "本家投稿",
  "投稿",
  "画质",
  "录音棚",
  "百万豪装录音棚",
  "大声听",
  "高音质",
  "中字",
  "字幕",
  "双语",
  "动态歌词",
  "歌词版",
  "试听",
  "合集",
  "剪辑",
  "混剪",
  "片段",
  "音源",
] as const;

/** 版本词：决定歌词版本，不参与普通标签过滤 */
const VERSION_WORDS = [
  "live",
  "remix",
  "伴奏",
  "纯音乐",
  "女声",
  "男声",
  "dj版",
  "dj",
  "翻唱",
  "cover",
  "完整版",
  "现场",
  "现场版",
  "钢琴版",
  "吉他版",
  "acoustic",
  "instrumental",
  "remaster",
  "remastered",
  "demo",
  "慢速",
  "加速",
  "8d",
  "环绕",
] as const;

const QUERY_PRIORITY: Record<SearchQueryType, number> = {
  original: 5,
  bracket: 4,
  main: 3,
  unbracketed: 2,
  mainArtist: 1,
};

const SOURCE_PRIORITY: Record<LyricsCandidate["source"], number> = {
  netease: 2,
  lrclib: 1,
};

interface BracketMeta {
  bracket: string;
  priority: number;
}

interface BracketSegment {
  bracket: string;
  content: string;
  end: number;
  priority: number;
  start: number;
}

/** group 1-7 分别对应：【】〈〉《》「」『』[] （）() */
const BRACKET_PATTERN =
  /【([^】]*)】|〈([^〉]*)〉|《([^》]*)》|「([^」]*)」|『([^』]*)』|[[［]([^\]］]*)[\]］]|[（(]([^）)]*)[）)]/g;

const BRACKET_META: Record<number, BracketMeta> = {
  1: { bracket: "【】", priority: 3 },
  2: { bracket: "〈〉", priority: 1 },
  3: { bracket: "《》", priority: 1 },
  4: { bracket: "「」", priority: 1 },
  5: { bracket: "『』", priority: 1 },
  6: { bracket: "[]", priority: 4 },
  7: { bracket: "()", priority: 2 },
};

const FILTERABLE_TAG_SET = new Set(FILTERABLE_TAGS.map(tag => normalizeText(tag)));
const VERSION_WORD_SET = new Set(VERSION_WORDS.map(word => normalizeText(word)));

// 明确对应的简繁/异体字形；只折叠已确认映射，不做模糊少字匹配。
const GLYPH_ALIASES: Record<string, string> = {
  线: "線",
  裡: "里",
  裏: "里",
  麪: "面",
  麵: "面",
  鬍: "胡",
  鬚: "须",
  須: "须",
  牀: "床",
  峯: "峰",
};

/** 全角转半角 + 小写 + 只保留字母/数字（含中日韩文字） */
function normalizeText(value?: string) {
  return (value ?? "")
    .replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/[线裡裏麪麵鬍鬚須牀峯]/g, char => GLYPH_ALIASES[char] ?? char);
}

/** 保留分隔符的归一化，用于判断拉丁标签的词边界 */
function normalizeTagText(value?: string) {
  return (value ?? "")
    .replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .toLowerCase();
}

/**
 * 这些短拉丁词常作为子串出现在无关英文单词里，必须整词匹配：
 * feat -> feather / feature，prod -> producer / prodigy，
 * live -> alive / deliver，cover -> recover / undercover，demo -> demons，dj -> adjust。
 * 其余标签（4k / 60fps / hi-res / remaster ...）保持子串匹配，
 * 否则 4K60FPS、Hi-Res Audio、Remastered 这类连写标签会漏判。
 * 中日韩标签天然没有词边界，不在此表内，仍按子串匹配。
 */
const WORD_BOUNDARY_PATTERNS: Record<string, string> = {
  "8d": "8d",
  cover: "cover",
  demo: "demo",
  dj: "dj",
  feat: "feat(?:uring)?",
  live: "live",
  prod: "prod",
};

/** 用 Set 判断是否走词边界分支，避免 `in` 命中对象原型链上的键 */
const WORD_BOUNDARY_TAG_SET = new Set(Object.keys(WORD_BOUNDARY_PATTERNS));

const WORD_BOUNDARY_REGEXPS = new Map<string, RegExp>();

function getWordBoundaryRegexp(normalizedTag: string) {
  const cached = WORD_BOUNDARY_REGEXPS.get(normalizedTag);
  if (cached) return cached;

  const regexp = new RegExp(`(?<![a-z0-9])${WORD_BOUNDARY_PATTERNS[normalizedTag]}(?![a-z0-9])`);
  WORD_BOUNDARY_REGEXPS.set(normalizedTag, regexp);

  return regexp;
}

/**
 * 判断一段文字里是否出现某个标签。
 * 中日韩标签没有词边界概念，按子串匹配；
 * 少数易混的短拉丁词按整词匹配，避免 live 命中 alive、prod 命中 producer。
 */
function containsTag(content: string | undefined, tag: string) {
  const normalizedTag = normalizeText(tag);
  if (!normalizedTag) return false;
  if (!WORD_BOUNDARY_TAG_SET.has(normalizedTag)) return normalizeText(content).includes(normalizedTag);

  return getWordBoundaryRegexp(normalizedTag).test(normalizeTagText(content));
}

function parseBracketSegments(title: string): BracketSegment[] {
  return [...title.matchAll(BRACKET_PATTERN)]
    .map(match => {
      const groupIndex = match.slice(1).findIndex(Boolean);
      const content = groupIndex >= 0 ? match[groupIndex + 1]?.trim() || "" : "";
      const meta = BRACKET_META[groupIndex + 1] ?? { bracket: "", priority: 9 };

      return {
        bracket: meta.bracket,
        content,
        end: (match.index ?? 0) + match[0].length,
        priority: meta.priority,
        start: match.index ?? 0,
      };
    })
    .filter(segment => segment.content);
}

function removeBracketSegments(title: string, segments: BracketSegment[]) {
  let result = "";
  let cursor = 0;

  for (const segment of segments) {
    result += `${title.slice(cursor, segment.start)} `;
    cursor = segment.end;
  }

  return `${result}${title.slice(cursor)}`;
}

function isMeaningfulBracketContent(content?: string) {
  const value = content?.trim();
  if (!value || value.length < 2 || value.length > 30) return false;
  if (/^\d+(?:[.\-_]\d+)*$/.test(value)) return false;

  return normalizeText(value).length > 0;
}

function isFilterableTagContent(content?: string) {
  const normalized = normalizeText(content);
  if (!normalized) return false;
  if (FILTERABLE_TAG_SET.has(normalized)) return true;

  return FILTERABLE_TAGS.some(tag => containsTag(content, tag));
}

function isVersionWordContent(content?: string) {
  const normalized = normalizeText(content);
  if (!normalized) return false;
  if (VERSION_WORD_SET.has(normalized)) return true;

  return VERSION_WORDS.some(word => containsTag(content, word));
}

/** 标题中命中的可过滤标签，用于日志 */
export function getMatchedTags(title: string) {
  return FILTERABLE_TAGS.filter(tag => containsTag(title, tag));
}

/** 只删除末尾的独立标签段，例如 "歌名 4K 高清" -> "歌名" */
function removeTrailingTagSegments(title: string) {
  let result = title.trim();

  while (result) {
    const match = result.match(/(?:[\s\-–—|｜/／_·・~～]+)([^\s\-–—|｜/／_·・~～]+)$/);
    if (!match) break;

    const tail = match[1];
    const normalizedTail = normalizeText(tail);
    if (!FILTERABLE_TAG_SET.has(normalizedTail) && !(/[\p{Script=Han}]/u.test(tail) && isFilterableTagContent(tail)))
      break;

    result = result.slice(0, match.index ?? 0).trim();
  }

  const parts = result.split(/\s+/).filter(Boolean);
  return parts.length > 0 &&
    parts.every(
      part =>
        FILTERABLE_TAG_SET.has(normalizeText(part)) || (/[\p{Script=Han}]/u.test(part) && isFilterableTagContent(part)),
    )
    ? ""
    : result;
}

/** 用于比较的核心歌名：去掉标签/版本括号，保留有意义的别名括号 */
export function extractCoreTitle(title?: string) {
  const raw = title?.trim();
  if (!raw) return "";

  const segments = parseBracketSegments(raw);
  const outside = removeBracketSegments(raw, segments);
  const outsideNormalized = normalizeText(outside);

  // 整个标题几乎都在括号里（如《4K》《正式别名》）。
  // 有正式书名号时只取正式括号内容，忽略【Hi-res】[MV] 这类标签括号。
  if (outsideNormalized.length < 2) {
    const formalContents = segments
      .filter(segment => segment.priority === 1 && isMeaningfulBracketContent(segment.content))
      .map(segment => segment.content);
    const meaningfulContents = segments
      .filter(segment => isMeaningfulBracketContent(segment.content))
      .filter(
        segment =>
          segment.priority === 1 ||
          (!isFilterableTagContent(segment.content) && !isVersionWordContent(segment.content)),
      )
      .map(segment => segment.content);
    const contents = formalContents.length ? meaningfulContents : segments.map(segment => segment.content);

    return normalizeText(contents.join(" ")) || normalizeText(raw);
  }

  const keptContents = segments
    .filter(segment => isMeaningfulBracketContent(segment.content))
    .filter(segment => !isFilterableTagContent(segment.content))
    .filter(segment => !isVersionWordContent(segment.content))
    .map(segment => segment.content)
    .join(" ");

  const core = removeTrailingTagSegments(`${outside} ${keptContents}`);
  const normalized = normalizeText(core);

  return normalized.length >= 2 ? normalized : normalizeText(raw);
}

/**
 * 生成查询词：
 * q0 原始完整标题（始终第一个）
 * q1 括号内有效文字（非标签、非版本词优先）
 * q2 去掉括号段后的主标题
 * q3 去掉括号符号、保留内部有效文字
 * q4 主标题 + 歌手
 */
export function buildSearchQueries(title?: string, artist?: string): SearchQuery[] {
  const raw = title?.trim();
  if (!raw) return [];

  const queries: SearchQuery[] = [];
  const push = (value?: string, type: SearchQueryType = "bracket") => {
    const text = value?.trim().replace(/\s+/g, " ");
    const normalized = normalizeText(text);

    if (!text || text.length < 2 || !normalized) return;

    // 原始完整查询永远保留；它和去括号后的 q1 归一化结果可能相同，但不能互相去重
    if (type !== "original") {
      const existing = queries.find(query => query.type !== "original" && normalizeText(query.query) === normalized);
      if (existing) {
        if (QUERY_PRIORITY[type] > QUERY_PRIORITY[existing.type]) existing.type = type;

        return;
      }
    }

    queries.push({ query: text, type });
  };

  // q0：正常搜索永远先用完整原始标题
  push(raw, "original");

  const segments = parseBracketSegments(raw);
  const outside = removeBracketSegments(raw, segments);
  const titleIsBracketOnly = normalizeText(outside).length < 2;

  // q1：括号内有意义的文字；标题只有括号内容时，正式书名号里的标签/版本词可保留，
  // 其他括号里的标签、版本词不单独优先搜
  const bracketCandidates = segments
    .filter(segment => isMeaningfulBracketContent(segment.content))
    .filter(segment => !isFilterableTagContent(segment.content) || (titleIsBracketOnly && segment.priority === 1))
    .filter(segment => !isVersionWordContent(segment.content) || (titleIsBracketOnly && segment.priority === 1))
    .toSorted((a, b) => a.priority - b.priority || a.start - b.start);

  bracketCandidates.forEach(segment => push(segment.content, "bracket"));

  // q2：去掉所有括号段后的主标题
  const mainTitle = removeTrailingTagSegments(outside);
  if (normalizeText(mainTitle).length >= 2) push(mainTitle, "main");

  // q3：去掉括号符号但保留内部有效文字（标签段整体丢弃）
  let unbracketed = "";
  let cursor = 0;

  for (const segment of segments) {
    unbracketed += raw.slice(cursor, segment.start);
    unbracketed +=
      !isFilterableTagContent(segment.content) && isMeaningfulBracketContent(segment.content)
        ? ` ${segment.content} `
        : " ";
    cursor = segment.end;
  }
  unbracketed += raw.slice(cursor);

  const unbracketedTitle = removeTrailingTagSegments(unbracketed);
  if (normalizeText(unbracketedTitle).length >= 2) push(unbracketedTitle, "unbracketed");

  // 主歌名：去掉连字符分隔的歌手/归属信息，例如 "力量 - 王力宏" -> "力量"。
  // q0 的完整标题仍保留，这里只多生成一个纯主歌名的兜底查询，不改搜索顺序。
  const songNameOnly = removeTrailingTagSegments(outside.replace(/\s*[-–—\uff0d]\s*[^–—\uff0d-]*$/, "").trim());

  // 主歌名：去掉 feat./ft./prod. 参与者标注，例如 "说话 feat. 周杰伦" -> "说话"。
  const featRemoved = outside.replace(/\s+(?:feat\.?|ft\.?|prod\.?)\s+[\p{L}\p{N}].*$/iu, "").trim();

  for (const name of [songNameOnly, featRemoved]) {
    if (name && name !== mainTitle && name.length < mainTitle.length && normalizeText(name).length >= 2) {
      push(name, "main");
    }
  }

  // q4：主标题 + 歌手；歌名在括号里时退回括号内歌名
  const primaryTitle = mainTitle || bracketCandidates[0]?.content || "";
  if (artist?.trim() && normalizeText(primaryTitle).length >= 2) {
    push(`${primaryTitle} ${artist.trim()}`, "mainArtist");
  }

  return queries;
}

function createBigrams(value: string) {
  const bigrams = new Set<string>();

  if (value.length === 1) {
    bigrams.add(value);

    return bigrams;
  }

  for (let index = 0; index < value.length - 1; index += 1) {
    bigrams.add(value.slice(index, index + 2));
  }

  return bigrams;
}

function diceCoefficient(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const aBigrams = createBigrams(a);
  const bBigrams = createBigrams(b);
  let intersection = 0;

  aBigrams.forEach(bigram => {
    if (bBigrams.has(bigram)) intersection += 1;
  });

  return (2 * intersection) / (aBigrams.size + bBigrams.size);
}

/**
 * 比较用的歌名候选写法：
 * - 括号外的正文（`【GUMI】コンパクトミラ（便携化妆镜）` → `コンパクトミラ`）
 * - "歌手 - 歌名" 用分隔符切开后、且不是歌手名的那几段（`ゆーり - ウレシイ差分` → `ウレシイ差分`）
 * - 正式别名括号的内容（`《歌姬失格》` → `歌姬失格`）
 * 正文为空时，退而使用所有括号内容。
 *
 * 【】[] 里通常是演唱者/UP 主/标签，（）里常是中文译名或 feat. 名，
 * 这些只当补充信息，不能作为独立写法 —— 否则「Happy」能靠 HAPPY SABUN 的子串拿到高分，
 * 「【AI爱莉】便携化妆镜」也能靠中文译名拿到满分。
 */
const TITLE_SPLIT_PATTERN = /\s+[-–—|｜/／]\s+/;

/** 标题末尾的参与者标注：`歌名 feat. 歌手` / `歌名 prod. 制作人` */
const CREDIT_SUFFIX_PATTERN = /\s+(?:feat\.?|ft\.?|prod\.?)\s+[\p{L}\p{N}].*$/iu;

/** priority 1 的括号（《》〈〉「」『』）是正式歌名引用 */
const FORMAL_BRACKET_PRIORITY = 1;

/** 单字歌名（如 Ado 的《唱》）必须保留，不能因为长度被丢掉 */
const MIN_TITLE_VARIANT_LENGTH = 1;

/** 正文写法达到这个分数后，不再用括号里的译名/原名参与比较 */
const SECONDARY_VARIANT_SKIP_THRESHOLD = 0.8;

function getTitleVariants(title?: string, artist?: string): string[] {
  const raw = title?.trim();
  if (!raw) return [];

  const segments = parseBracketSegments(raw);
  const outside = removeBracketSegments(raw, segments);
  const outsideNormalized = normalizeText(outside);
  const variants = new Set<string>();
  const artistNormalized = normalizeText(artist);

  if (outsideNormalized.length >= MIN_TITLE_VARIANT_LENGTH) {
    variants.add(outsideNormalized);
    for (const part of outside.split(TITLE_SPLIT_PATTERN)) {
      const normalized = normalizeText(part);
      if (normalized.length < MIN_TITLE_VARIANT_LENGTH) continue;
      // "歌手 - 歌名" 里的歌手段不能当成歌名，否则歌手同名歌曲会拿满分
      if (artistNormalized && normalized === artistNormalized) continue;

      variants.add(normalized);
    }

    // `千本桜 feat. 初音ミク` 去掉参与者标注后才是平台收录的歌名。
    // 短歌名（3 个汉字）对上长标题时会被占比门槛拦掉，所以写法侧也要剥一次。
    const withoutCredit = normalizeText(outside.replace(CREDIT_SUFFIX_PATTERN, ""));
    if (withoutCredit.length >= MIN_TITLE_VARIANT_LENGTH) variants.add(withoutCredit);
  }

  // 正式别名括号的内容就是歌名本身，始终参与比较
  for (const segment of segments) {
    if (segment.priority !== FORMAL_BRACKET_PRIORITY) continue;
    if (!isMeaningfulBracketContent(segment.content)) continue;

    const normalized = normalizeText(segment.content);
    if (normalized.length >= MIN_TITLE_VARIANT_LENGTH) variants.add(normalized);
  }

  // 正文为空时，其余括号内容也作为歌名（如《4K》、【MV】这类整首标题都在括号里的情况）
  if (!variants.size) {
    for (const segment of segments) {
      if (!isMeaningfulBracketContent(segment.content)) continue;

      const normalized = normalizeText(segment.content);
      if (normalized.length >= MIN_TITLE_VARIANT_LENGTH) variants.add(normalized);
    }
  }

  return [...variants];
}

/** 歌名相似度：完全相等 1；包含关系 0.8~1；其他用 bigram Dice */
function nameSimilarity(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;

  // 短串至少要占长串三分之一，否则 "Happy" 这种短词出现在长标题里就能白拿 0.8 分
  if (shorter.length >= 2 && longer.includes(shorter) && shorter.length * 3 >= longer.length) {
    return 0.8 + 0.2 * (shorter.length / longer.length);
  }

  return diceCoefficient(a, b);
}

/**
 * 次优先写法：圆括号里的原名/译名（`晴天 (Sunny Day)` 的 `Sunny Day`）。
 * 平台常用英文名收录同一首歌，所以它要参与比较；
 * 但它单独作为主写法会引入误判（「Happy」靠 HAPPY SABUN 拿分），
 * 因此只在正文写法都没对上、且括号内容与候选名精确相等时才使用。
 */
function getSecondaryTitleVariants(title?: string, artist?: string): string[] {
  const raw = title?.trim();
  if (!raw) return [];

  const artistNormalized = normalizeText(artist);

  return (
    parseBracketSegments(raw)
      .filter(segment => segment.priority !== FORMAL_BRACKET_PRIORITY)
      .filter(segment => isMeaningfulBracketContent(segment.content))
      .filter(segment => !isFilterableTagContent(segment.content))
      .filter(segment => !isVersionWordContent(segment.content))
      .map(segment => normalizeText(segment.content))
      .filter(normalized => normalized.length >= MIN_TITLE_VARIANT_LENGTH)
      // 括号里是歌手名时不能当歌名，否则同名于歌手的歌曲会拿满分
      .filter(normalized => !artistNormalized || normalized !== artistNormalized)
  );
}

/**
 * 次优先写法只接受精确相等：别名/译名是同一首歌的另一个完整名字，不是它的片段。
 * allowSecondary 为 false（候选歌手对不上）时不启用次优先，
 * 避免「【AI爱莉】便携化妆镜」这类翻唱候选靠括号里的中文译名拿满分。
 */
function titleSimilarity(
  title: string | undefined,
  candidateName: string | undefined,
  artist?: string,
  options: { allowSecondary?: boolean } = {},
) {
  const titleVariants = getTitleVariants(title, artist);
  const candidateVariants = getTitleVariants(candidateName);
  if (!titleVariants.length || !candidateVariants.length) return 0;

  let best = 0;
  for (const a of titleVariants) {
    for (const b of candidateVariants) best = Math.max(best, nameSimilarity(a, b));
  }

  // 正文写法已经命中，或不允许次优先时，直接用正文分数
  if (best >= SECONDARY_VARIANT_SKIP_THRESHOLD || !options.allowSecondary) return best;

  const candidateSet = new Set(candidateVariants);
  for (const variant of getSecondaryTitleVariants(title, artist)) {
    // 必须精确相等：「晴天 (Sunny Day)」→ Sunny Day 成立，
    // 「ウレシイ差分（HAPPY SABUN）」→ Happy 不成立
    if (candidateSet.has(variant)) return 1;
  }

  return best;
}

function extractVersionTags(title?: string) {
  const tags = new Set<string>();
  if (!normalizeText(title)) return tags;

  VERSION_WORDS.forEach(word => {
    if (containsTag(title, word)) tags.add(normalizeText(word));
  });

  return tags;
}

function versionsMatch(target: Set<string>, candidate: Set<string>) {
  if (!target.size && !candidate.size) return true;
  if (!target.size || !candidate.size) return false;

  return [...target].some(tag => candidate.has(tag));
}

function artistMatches(targetArtist: string | undefined, artists: string[]) {
  const target = normalizeText(targetArtist);
  if (!target) return false;

  return artists.some(artist => {
    const name = normalizeText(artist);

    return Boolean(name) && (name.includes(target) || target.includes(name));
  });
}

function isValidDuration(value?: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function getDurationDiff(candidateDuration?: number, targetDuration?: number) {
  if (!isValidDuration(candidateDuration) || !isValidDuration(targetDuration)) return undefined;

  return Math.abs(candidateDuration - targetDuration);
}

function scoreCandidate(candidate: LyricsCandidate, hints: LyricsMatchHints): ScoredCandidate {
  const coreName = extractCoreTitle(candidate.name);

  const artistMatch = artistMatches(hints.artist, candidate.artists);

  return {
    artistMatch,
    candidate,
    coreName,
    durationDiff: getDurationDiff(candidate.duration, hints.duration),
    // 主分：标题各写法与候选各写法的最优相似度；
    // 副分：完整核心名相似度，用于同分时区分「正式别名」这类更贴合的候选。
    fullNameSimilarity: nameSimilarity(extractCoreTitle(hints.title), coreName),
    // 别名/译名兜底只在歌手对得上时启用，避免翻唱版抢走原曲歌词
    nameSimilarity: titleSimilarity(hints.title, candidate.name, hints.artist, { allowSecondary: artistMatch }),
    queryPriority: QUERY_PRIORITY[candidate.queryType],
    sourcePriority: SOURCE_PRIORITY[candidate.source],
    versionMatch: versionsMatch(extractVersionTags(hints.title), extractVersionTags(candidate.name)),
  };
}

function compareScored(a: ScoredCandidate, b: ScoredCandidate) {
  return (
    b.nameSimilarity - a.nameSimilarity ||
    b.fullNameSimilarity - a.fullNameSimilarity ||
    Number(b.artistMatch) - Number(a.artistMatch) ||
    Number(b.versionMatch) - Number(a.versionMatch) ||
    b.queryPriority - a.queryPriority ||
    b.sourcePriority - a.sourcePriority
  );
}

/** 候选名去掉所有标签后是否为空；只有"纯标签名"才需要特殊处理 */
function isTagOnlyName(name: string) {
  let stripped = normalizeText(name);
  if (!stripped) return true;

  for (const tag of FILTERABLE_TAGS) {
    const normalizedTag = normalizeText(tag);
    if (normalizedTag) stripped = stripped.split(normalizedTag).join("");
  }

  return stripped.length === 0;
}

/** 先按歌名命中过滤（相似度 ≥ 0.8），再按歌名/歌手/版本/来源排序 */
export function rankCandidates(candidates: LyricsCandidate[], hints: LyricsMatchHints) {
  const normalizedTitle = normalizeText(hints.title);

  return candidates
    .map(candidate => scoreCandidate(candidate, hints))
    .filter(scored => {
      if (scored.nameSimilarity < 0.8) return false;

      // 只有"纯标签名"（MV、录音棚等）才需要主标题完全等于它；
      // 歌名里带 feat./prod. 这类词但仍有实际歌名的候选不能误杀。
      if (isTagOnlyName(scored.coreName)) {
        return normalizedTitle === scored.coreName;
      }

      return true;
    })
    .toSorted(compareScored);
}

function compareBySelection(a: ScoredCandidate, b: ScoredCandidate) {
  return (
    b.nameSimilarity - a.nameSimilarity ||
    b.fullNameSimilarity - a.fullNameSimilarity ||
    Number(b.artistMatch) - Number(a.artistMatch) ||
    Number(b.versionMatch) - Number(a.versionMatch) ||
    b.queryPriority - a.queryPriority ||
    b.sourcePriority - a.sourcePriority ||
    (a.durationDiff ?? Number.POSITIVE_INFINITY) - (b.durationDiff ?? Number.POSITIVE_INFINITY)
  );
}

/** 时长差上限：超过这个值的候选默认不参与选择 */
const MAX_DURATION_DIFF = 15;

/**
 * 时长超限兜底要求的歌名相似度。
 * 歌名几乎完全一致时（如 1.000），时长对不上通常意味着 B 站与平台记录的时长不同，
 * 而不是选错了歌；此时放宽时长限制仍比没有歌词好。
 * 歌名只是勉强过线（如 0.843）时不放宽，避免 Happy 那类误匹配。
 */
const STRICT_TITLE_SIMILARITY = 0.95;

/**
 * 歌名相似度 Top5 -> 时长差排序。
 * 时长差在 2 秒内的候选视为同档优先；短歌容差 2 秒，长歌 10 秒。
 * 时长差超过 15 秒的候选只在歌名几乎完全一致时才作为最后兜底。
 */
export function orderCandidates(scored: ScoredCandidate[], targetDuration?: number) {
  const pool = scored.slice(0, 5);

  if (!isValidDuration(targetDuration)) return pool;

  const withDuration = pool.filter(item => item.durationDiff !== undefined);
  if (!withDuration.length) return pool;

  const tolerance = targetDuration >= 300 ? 10 : 2;
  const valid = withDuration.filter(item => (item.durationDiff as number) <= MAX_DURATION_DIFF);

  if (!valid.length) {
    const noDuration = pool.filter(item => item.durationDiff === undefined);
    // 时长全部超限时：先试时长未知的候选，再退到歌名几乎完全一致的超限候选
    const strictMatches = withDuration
      .filter(item => item.nameSimilarity >= STRICT_TITLE_SIMILARITY)
      .toSorted((a, b) => (a.durationDiff as number) - (b.durationDiff as number) || compareBySelection(a, b));

    return [...noDuration, ...strictMatches];
  }

  const withinTolerance = valid.filter(item => (item.durationDiff as number) <= tolerance);
  const durationPool = withinTolerance.length ? withinTolerance : valid;
  const minDiff = Math.min(...durationPool.map(item => item.durationDiff as number));
  const near = durationPool.filter(item => (item.durationDiff as number) <= minDiff + 2);
  const nearSet = new Set(near);

  // 有时长且在 15 秒内的候选优先尝试；无时长候选放在它们之后，
  // 只有所有有时长候选都不可用时才尝试无时长候选。
  const remainingValid = valid
    .filter(item => !nearSet.has(item))
    .toSorted((a, b) => (a.durationDiff as number) - (b.durationDiff as number) || compareBySelection(a, b));
  const noDuration = pool.filter(item => item.durationDiff === undefined);

  return [...near.toSorted(compareBySelection), ...remainingValid, ...noDuration];
}

function getCandidateKey(candidate: LyricsCandidate) {
  if (candidate.id > 0) return `${candidate.source}:${candidate.id}`;

  return `${candidate.source}:${normalizeText(candidate.name)}:${normalizeText(candidate.artists.join("/"))}:${candidate.duration ?? ""}`;
}

export function dedupeCandidates(candidates: LyricsCandidate[]) {
  const map = new Map<string, LyricsCandidate>();

  for (const candidate of candidates) {
    const key = getCandidateKey(candidate);
    if (!map.has(key)) map.set(key, candidate);
  }

  return [...map.values()];
}
