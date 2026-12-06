import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo, type WebPlayerParams } from "@/service/web-player";
import { StoreNameMap } from "@shared/store";

import {
  buildSearchQueries,
  dedupeCandidates,
  extractCoreTitle,
  getMatchedTags,
  type LyricsCandidate,
  type LyricsMatchHints,
  orderCandidates,
  rankCandidates,
  type ScoredCandidate,
  type SearchQuery,
} from "./lyric-match";

const timeTagPattern = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

export function parseLrcToLines(raw?: string | null) {
  if (!raw) return [] as LyricLine[];

  const result: LyricLine[] = [];
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const text = line.replace(timeTagPattern, "").trim();
    if (!text) continue;

    let match: RegExpExecArray | null;
    timeTagPattern.lastIndex = 0;
    while ((match = timeTagPattern.exec(line)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const millis = match[3] ? Number(match[3].padEnd(3, "0")) : 0;
      if (Number.isNaN(minutes) || Number.isNaN(seconds) || Number.isNaN(millis)) continue;
      const time = Math.max(0, minutes * 60 * 1000 + seconds * 1000 + millis);
      result.push({ time, text });
    }
  }

  return result.toSorted((a, b) => a.time - b.time);
}

function mapNeteaseCandidates(songs: NeteaseSong[] | undefined, query: SearchQuery): LyricsCandidate[] {
  return (songs ?? [])
    .filter((song): song is NeteaseSong & { id: number } => typeof song.id === "number")
    .map(song => ({
      artists: (song.artists ?? []).map(artist => artist.name).filter((name): name is string => Boolean(name)),
      duration: song.duration ? song.duration / 1000 : undefined,
      id: song.id,
      name: song.name ?? "",
      query: query.query,
      queryType: query.type,
      source: "netease" as const,
    }));
}

function mapLrclibCandidates(items: SearchSongByLrclibResponse[] | undefined, query: SearchQuery): LyricsCandidate[] {
  return (items ?? [])
    .filter(item => item.syncedLyrics?.trim())
    .map(item => ({
      artists: item.artistName ? [item.artistName] : [],
      duration: item.duration && item.duration > 0 ? item.duration : undefined,
      id: typeof item.id === "number" ? item.id : 0,
      lyrics: item.syncedLyrics?.trim() || "",
      name: item.trackName || item.name || "",
      query: query.query,
      queryType: query.type,
      source: "lrclib" as const,
    }));
}

/**
 * 搜索接口的并发上限。
 * 单首歌最多产出 5 个兜底查询，上限设 5 可让一个任务内的请求全部并行完成；
 * 实测网易云 20~50 并发均正常返回，5 是保守值。
 * 保留上限的意义是：查询词再多也不会无限并发。
 */
const SEARCH_CONCURRENCY = 5;

/** 按并发上限依次执行，结果顺序与输入一致 */
async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return results;
}

/**
 * 网易云搜索：限制并发执行。
 * 实测 4 个关键词串行约 625ms、并行约 170ms；限到 3 并发仍能在一轮内完成，
 * 同时避免快速切歌时把请求叠成一大片。
 */
async function searchNeteaseCandidates(queries: SearchQuery[]) {
  const results = await mapWithConcurrency(queries, SEARCH_CONCURRENCY, async query => {
    try {
      const res = await window.electron.searchNeteaseSongs({
        s: query.query,
        type: 1,
        limit: 20,
        offset: 0,
      });

      return mapNeteaseCandidates(res?.result?.songs, query);
    } catch (error) {
      console.warn("[lyrics] 网易云搜索失败：", query.query, error);

      return [];
    }
  });

  return dedupeCandidates(results.flat());
}

/** LrcLib 单次请求超时：它常年 600~1100ms，偶发卡到 10 秒，超时直接放弃 */
const LRCLIB_TIMEOUT_MS = 3000;

/** 给 promise 加超时，超时返回 fallback */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, ms);

    promise
      .then(value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      });
  });
}

/**
 * LrcLib 搜索：限制并发执行，每个请求带超时。
 * 单次约 1.4s（比网易云慢 6 倍），串行 4 次要 2s，限并发后仍明显更快；
 * 与网易云共用并发上限，避免同时向两个外部服务各打一把请求。
 */
async function searchLrclibCandidates(queries: SearchQuery[]) {
  const results = await mapWithConcurrency(queries, SEARCH_CONCURRENCY, async query => {
    try {
      const res = await withTimeout(window.electron.searchLrclibLyrics({ q: query.query }), LRCLIB_TIMEOUT_MS, null);
      if (!res) {
        console.warn("[lyrics] LrcLib 超时，跳过：", query.query);

        return [];
      }

      return mapLrclibCandidates(res, query);
    } catch (error) {
      console.warn("[lyrics] LrcLib 搜索失败：", query.query, error);

      return [];
    }
  });

  return dedupeCandidates(results.flat());
}

interface ResolvedLyricText {
  lyrics: string;
  tLyrics: string;
}

async function resolveCandidateLyrics(candidate: LyricsCandidate): Promise<ResolvedLyricText | null> {
  if (candidate.source === "lrclib") {
    const lyrics = candidate.lyrics?.trim();

    return lyrics ? { lyrics, tLyrics: candidate.tLyrics?.trim() || "" } : null;
  }

  try {
    const res = await window.electron.getNeteaseLyrics({ id: candidate.id });
    const lyrics = res?.lrc?.lyric?.trim() || res?.klyric?.lyric?.trim() || "";
    if (!lyrics) return null;

    return { lyrics, tLyrics: res?.tlyric?.lyric?.trim() || "" };
  } catch (error) {
    console.warn("[lyrics] 获取网易云歌词失败：", candidate.name, error);

    return null;
  }
}

function logScoredCandidates(label: string, scored: ScoredCandidate[]) {
  if (!scored.length) {
    console.info(`[lyrics] ${label}：无歌名命中候选`);

    return;
  }

  console.info(
    `[lyrics] ${label} Top${Math.min(5, scored.length)}：`,
    scored.slice(0, 5).map(item => ({
      name: item.candidate.name,
      duration: item.candidate.duration,
      similarity: Number(item.nameSimilarity.toFixed(3)),
      durationDiff: item.durationDiff === undefined ? "-" : Number(item.durationDiff.toFixed(1)),
      artistMatch: item.artistMatch,
      versionMatch: item.versionMatch,
      query: item.candidate.query,
      queryType: item.candidate.queryType,
      source: item.candidate.source,
    })),
  );
}

interface PickedLyrics {
  candidate: LyricsCandidate;
  lyrics: ResolvedLyricText;
  parsed: LyricLine[];
  scored: ScoredCandidate;
}

/** 提前返回的置信度门槛：歌名几乎一致，或时长差很小 */
const FAST_PATH_SIMILARITY = 0.95;
const FAST_PATH_DURATION_DIFF = 5;

function isHighConfidence(scored: ScoredCandidate) {
  if (scored.nameSimilarity >= FAST_PATH_SIMILARITY) return true;

  return scored.durationDiff !== undefined && scored.durationDiff <= FAST_PATH_DURATION_DIFF;
}

async function pickFromCandidates(
  candidates: LyricsCandidate[],
  hints: LyricsMatchHints,
  label: string,
  isOriginal = false,
  highConfidenceOnly = false,
): Promise<PickedLyrics | null> {
  const ranked = rankCandidates(candidates, hints);
  logScoredCandidates(label, ranked);
  if (!ranked.length) return null;

  const ordered = orderCandidates(ranked, hints.duration);
  const pool = highConfidenceOnly ? ordered.filter(isHighConfidence) : ordered;

  for (const scored of pool) {
    const lyrics = await resolveCandidateLyrics(scored.candidate);
    if (!lyrics) continue;

    const parsed = parseLrcToLines(lyrics.lyrics);
    if (!parsed.length) continue;

    const reason = isOriginal
      ? "原始完整查询命中"
      : scored.durationDiff !== undefined && scored.durationDiff <= 30
        ? "时长最接近"
        : "歌名相似度";

    console.info("[lyrics] 最终选择：", {
      reason,
      name: scored.candidate.name,
      duration: scored.candidate.duration,
      targetDuration: hints.duration,
      durationDiff: scored.durationDiff,
      similarity: Number(scored.nameSimilarity.toFixed(3)),
      artistMatch: scored.artistMatch,
      versionMatch: scored.versionMatch,
      query: scored.candidate.query,
      queryType: scored.candidate.queryType,
      source: scored.candidate.source,
    });

    return { candidate: scored.candidate, lyrics, parsed, scored };
  }

  return null;
}

/**
 * 将原始 LRC 文本写入 LyricsCache（与手动搜索采用同一缓存结构）
 */
async function cacheLyrics(bvid: string, cid: string, lyrics: string, tLyrics?: string) {
  try {
    const store = await window.electron.getStore(StoreNameMap.LyricsCache);
    const key = `${bvid}-${cid}`;
    const prev = store?.[key] || {};
    await window.electron.setStore(StoreNameMap.LyricsCache, {
      ...(store || {}),
      [key]: { ...prev, lyrics, tLyrics },
    });
  } catch {
    // 缓存失败不阻塞
  }
}

export async function getLyricsByBili(params: WebPlayerParams) {
  const res = await getWebPlayerInfo(params);
  const subTitleUrl =
    res?.data?.subtitle?.subtitles?.[0]?.subtitle_url || res?.data?.subtitle?.subtitles?.[0]?.subtitle_url_v2;

  if (subTitleUrl) {
    const getLyricsRes = await getLyric(subTitleUrl);
    return (
      getLyricsRes?.body
        ?.map(item => {
          const raw = item.content ?? "";
          const cleaned = raw.replace(/^[♪♫]+|[♪♫]+$/g, "").trim();
          return {
            time: Math.max(0, Math.round((item.from ?? 0) * 1000)),
            text: cleaned,
          };
        })
        .filter(item => item.text)
        .toSorted((a, b) => a.time - b.time) ?? []
    );
  }

  return null;
}

/**
 * 自动搜索歌词的 fallback 链：
 * 1. B 站 CC 字幕
 * 2. 原始完整歌名（网易云 → LrcLib）
 * 3. 兜底 query（括号内歌名 / 主标题 / 去括号标题 / 主标题+歌手）
 *
 * 音乐平台候选先按歌名相似度 ≥ 0.8 过滤，取 Top5 后再按目标时长差选择；
 * 不按搜索接口返回顺序直接取第一个。
 */
export interface GetLyricsAutoOptions {
  /** 歌手 / UP 主名称，用于候选歌手匹配和 q4 查询词 */
  artist?: string;
  /** 歌词缓存 key 使用的 B 站稿件 bvid */
  bvid?: string;
  /** 歌词缓存 key 使用的 B 站分集 cid（string，区别于 params.cid） */
  cid?: string;
  /** 目标时长（秒） */
  duration?: number;
  /** 歌曲标题，q0 原始完整标题即取自这里 */
  keyword: string;
  /** 传给 B 站播放器接口的参数；其中 params.cid 是 number */
  params: WebPlayerParams;
}

export async function getLyricsAuto({
  params,
  keyword,
  bvid,
  cid,
  duration,
  artist,
}: GetLyricsAutoOptions): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  const title = keyword?.trim();
  if (!title) return null;
  if (!title) return null;

  const hints: LyricsMatchHints = { artist, duration, title };
  const queries = buildSearchQueries(title, artist);
  const originalQuery = queries.find(query => query.type === "original");
  const fallbackQueries = queries.filter(query => query.type !== "original");

  console.info("[lyrics] 原始查询：", title);
  console.info("[lyrics] 核心歌名：", extractCoreTitle(title));
  console.info("[lyrics] 命中标签：", getMatchedTags(title));
  console.info(
    "[lyrics] 兜底查询：",
    fallbackQueries.map(query => `${query.type}:${query.query}`),
  );

  // B 站字幕优先，但接口慢（要拿播放信息再下字幕），先发请求；
  // 它与后面的平台搜索并行，谁先出结果都不影响优先级判断。
  const biliPromise = getLyricsByBili(params).catch(error => {
    console.warn("[lyrics] B 站字幕获取失败，尝试音乐平台兜底", error);

    return null;
  });
  // 网易云 q0 与 B 站字幕并行；q0 命中就直接返回，不浪费 LrcLib 请求
  const neteaseOriginalPromise = originalQuery
    ? searchNeteaseCandidates([originalQuery])
    : Promise.resolve<LyricsCandidate[]>([]);

  // 1. B 站字幕：有字幕就最优先返回
  const biliResult = await biliPromise;
  if (biliResult?.length) return { lyrics: biliResult, tLyrics: [] };

  // 2. 原始完整歌名：q0 高置信结果优先，先网易云再 LrcLib
  if (originalQuery) {
    const neteaseOriginal = await pickFromCandidates(await neteaseOriginalPromise, hints, "原始查询-网易云", true);
    if (neteaseOriginal) {
      if (bvid && cid) await cacheLyrics(bvid, cid, neteaseOriginal.lyrics.lyrics, neteaseOriginal.lyrics.tLyrics);

      return {
        lyrics: neteaseOriginal.parsed,
        tLyrics: parseLrcToLines(neteaseOriginal.lyrics.tLyrics),
      };
    }

    const lrclibOriginal = await pickFromCandidates(
      await searchLrclibCandidates([originalQuery]),
      hints,
      "原始查询-LrcLib",
      true,
    );
    if (lrclibOriginal) {
      if (bvid && cid) await cacheLyrics(bvid, cid, lrclibOriginal.lyrics.lyrics, lrclibOriginal.lyrics.tLyrics);

      return {
        lyrics: lrclibOriginal.parsed,
        tLyrics: parseLrcToLines(lrclibOriginal.lyrics.tLyrics),
      };
    }
  }

  // 3. 兜底 query：网易云先到先选，选不出再等 LrcLib。
  //    LrcLib 常年 600~1100ms，若网易云已有高置信候选，没必要陪它一起等。
  if (fallbackQueries.length) {
    const lrclibPromise = searchLrclibCandidates(fallbackQueries);
    // 提前返回时不再 await，挂一个空 catch 避免 unhandledRejection
    void lrclibPromise.catch(() => {});
    const neteaseCandidates = await searchNeteaseCandidates(fallbackQueries);

    const neteaseResult = await pickFromCandidates(
      neteaseCandidates,
      hints,
      "兜底查询-网易云",
      false,
      true, // 只有高置信候选才提前返回，否则等 LrcLib 一起比较
    );
    if (neteaseResult) {
      if (bvid && cid) await cacheLyrics(bvid, cid, neteaseResult.lyrics.lyrics, neteaseResult.lyrics.tLyrics);

      return {
        lyrics: neteaseResult.parsed,
        tLyrics: parseLrcToLines(neteaseResult.lyrics.tLyrics),
      };
    }

    const lrclibCandidates = await lrclibPromise;
    if (lrclibCandidates.length) {
      const merged = dedupeCandidates([...neteaseCandidates, ...lrclibCandidates]);
      const fallbackResult = await pickFromCandidates(merged, hints, "兜底查询-合并");

      if (fallbackResult) {
        if (bvid && cid) await cacheLyrics(bvid, cid, fallbackResult.lyrics.lyrics, fallbackResult.lyrics.tLyrics);

        return {
          lyrics: fallbackResult.parsed,
          tLyrics: parseLrcToLines(fallbackResult.lyrics.tLyrics),
        };
      }
    }
  }

  console.info("[lyrics] 所有歌词源均未命中：", title);

  return null;
}
