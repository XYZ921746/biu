import { beforeEach, describe, expect, test, vi } from "vitest";

import { getLyricsAuto, parseLrcToLines } from "@/components/lyrics/get-lyrics";
import {
  buildSearchQueries,
  dedupeCandidates,
  extractCoreTitle,
  getMatchedTags,
  type LyricsCandidate,
  orderCandidates,
  rankCandidates,
} from "@/components/lyrics/lyric-match";
import { getWebPlayerInfo } from "@/service/web-player";

vi.mock("@/service/web-player", () => ({
  getWebPlayerInfo: vi.fn(),
}));

vi.mock("@/service/ai-lyrics", () => ({
  getLyric: vi.fn(),
}));

const electronMock = {
  getNeteaseLyrics: vi.fn(),
  getStore: vi.fn(),
  searchLrclibLyrics: vi.fn(),
  searchNeteaseSongs: vi.fn(),
  setStore: vi.fn(),
};

const LRC = "[00:01.00]歌姬失格";

function candidate(partial: Partial<LyricsCandidate> & Pick<LyricsCandidate, "id" | "name">): LyricsCandidate {
  return {
    artists: [],
    duration: 300,
    query: partial.name,
    queryType: "original",
    source: "netease",
    ...partial,
  };
}

beforeEach(() => {
  (globalThis as any).window.electron = electronMock;
  vi.mocked(getWebPlayerInfo).mockResolvedValue({ data: { subtitle: { subtitles: [] } } } as any);
  electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: LRC } });
  electronMock.getStore.mockResolvedValue({});
  electronMock.searchLrclibLyrics.mockResolvedValue([]);
  electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
  electronMock.setStore.mockResolvedValue(undefined);
});

describe("parseLrcToLines", () => {
  test("兼容网易云冒号分隔的毫秒时间戳", () => {
    const lines = parseLrcToLines("[00:00.00] 作词 : ピノキオピー\n[00:05:32]みなさん\n[00:07:03]突然ですが");

    expect(lines).toEqual([
      { time: 0, text: "作词 : ピノキオピー" },
      { time: 5320, text: "みなさん" },
      { time: 7030, text: "突然ですが" },
    ]);
  });

  test("兼容点号毫秒与一行多个时间戳", () => {
    const lines = parseLrcToLines("[00:01.50][00:03.25]重复行");

    expect(lines).toEqual([
      { time: 1500, text: "重复行" },
      { time: 3250, text: "重复行" },
    ]);
  });

  test("忽略空行与没有时间戳的行", () => {
    expect(parseLrcToLines("[ar:歌手]\n\n[00:01.00]有效\n纯文本")).toEqual([{ time: 1000, text: "有效" }]);
  });
});

describe("查询词生成", () => {
  test("原始完整歌名永远是 q0，标签只影响兜底 query", () => {
    const title = "歌姬失格【Hi-res】在百万豪装录音棚大声听 4k画质 【本家投稿】[MV]";
    const queries = buildSearchQueries(title, "ピノキオピー");

    expect(queries[0]).toEqual({ query: title, type: "original" });
    expect(queries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(queries).toContainEqual({ query: "歌姬失格 ピノキオピー", type: "mainArtist" });
    expect(queries.some(query => query.type !== "original" && /Hi-res/i.test(query.query))).toBe(false);
    expect(queries.some(query => query.type !== "original" && /百万豪装|4k画质|本家投稿|MV/.test(query.query))).toBe(
      false,
    );
  });

  test("含 feat 或 prod 的标题保留去标签后的兜底词", () => {
    for (const credit of ["feat.", "prod."]) {
      const title = `【本家投稿】東京真中 - フォーモ ${credit} 重音テト`;
      expect(buildSearchQueries(title, "東京真中")).toContainEqual({
        query: `東京真中 - フォーモ ${credit} 重音テト`,
        type: "main",
      });
      expect(extractCoreTitle(title)).not.toContain("本家投稿");
    }
    expect(buildSearchQueries("【MV】AMV 主题曲")).toContainEqual({ query: "AMV 主题曲", type: "main" });
    expect(buildSearchQueries("【MV】歌名 AMV")).toContainEqual({ query: "歌名 AMV", type: "main" });
  });

  test("整首标题都是标签时，仍保留原始查询，不生成标签兜底词", () => {
    const title = "【Hi-res】在百万豪装录音棚大声听 4k画质 【本家投稿】[MV]";

    expect(buildSearchQueries(title, "歌手")).toEqual([{ query: title, type: "original" }]);
  });

  test("日推歌单 / 循环歌单作为标签过滤，不进入兜底 query", () => {
    const dailyQueries = buildSearchQueries("歌姬失格【日推歌单】", "歌手");
    expect(dailyQueries[0]).toEqual({ query: "歌姬失格【日推歌单】", type: "original" });
    expect(dailyQueries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(dailyQueries.some(query => query.type !== "original" && query.query.includes("日推歌单"))).toBe(false);

    const loopQueries = buildSearchQueries("歌姬失格 循环歌单", "歌手");
    expect(loopQueries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(loopQueries.some(query => query.type !== "original" && query.query.includes("循环歌单"))).toBe(false);
  });

  test("《正式别名》括号内容作为有效副标题优先", () => {
    expect(buildSearchQueries("《正式别名》")).toEqual([
      { query: "《正式别名》", type: "original" },
      { query: "正式别名", type: "bracket" },
    ]);
  });

  test("版本词不单独优先，但保留在去括号 query 里", () => {
    const queries = buildSearchQueries("歌姬失格（Live版）", "歌手");

    expect(queries.some(query => query.type === "bracket" && query.query.includes("Live"))).toBe(false);
    expect(queries.some(query => query.type === "unbracketed" && query.query.includes("Live"))).toBe(true);

    const accompanimentQueries = buildSearchQueries("歌姬失格（伴奏）", "歌手");
    expect(accompanimentQueries.some(query => query.type === "bracket" && query.query.includes("伴奏"))).toBe(false);
    expect(accompanimentQueries.some(query => query.type === "unbracketed" && query.query.includes("伴奏"))).toBe(true);
  });

  test("多个括号时正式书名号优先于【】标签", () => {
    const bracketQueries = buildSearchQueries("【初音ミク】《歌姬失格》")
      .filter(query => query.type === "bracket")
      .map(query => query.query);

    expect(bracketQueries[0]).toBe("歌姬失格");
  });

  test("歌名本身叫《4K》《MV》时不能被当标签过滤", () => {
    expect(extractCoreTitle("《4K》")).toBe("4k");
    expect(buildSearchQueries("《4K》")).toContainEqual({ query: "4K", type: "bracket" });

    expect(extractCoreTitle("《MV》")).toBe("mv");
    expect(buildSearchQueries("《MV》")).toContainEqual({ query: "MV", type: "bracket" });
  });

  test("主标题存在时，正式括号里的 4K/MV 仍按标签处理", () => {
    const queries = buildSearchQueries("歌姬失格《4K》[MV]");

    expect(queries[0]).toEqual({ query: "歌姬失格《4K》[MV]", type: "original" });
    expect(queries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(queries.some(query => query.type === "bracket")).toBe(false);
  });

  test("全角/半角、大小写与连字符归一化", () => {
    expect(extractCoreTitle("Ｈｉ－Ｒｅｓ")).toBe("hires");
    expect(extractCoreTitle("歌姬失格【Ｈｉ－Ｒｅｓ】")).toBe("歌姬失格");
    expect(extractCoreTitle("GEKIJOU SHIKKAKU")).toBe("gekijoushikkaku");
  });

  test("命中标签可记录到日志", () => {
    expect(getMatchedTags("【Hi-res】歌姬失格 4K 高清")).toEqual(expect.arrayContaining(["hi-res", "4k", "高清"]));
  });
});

describe("候选排序与时长选择", () => {
  test("候选第 1 个时长差大、第 3 个时长完全匹配时选第 3 个", () => {
    const candidates = [
      candidate({ id: 1, name: "歌姬失格", duration: 200 }),
      candidate({ id: 2, name: "歌姬失格", duration: 250 }),
      candidate({ id: 3, name: "歌姬失格", duration: 301 }),
      candidate({ id: 4, name: "歌姬失格", duration: 302 }),
    ];
    const scored = rankCandidates(candidates, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(3);
  });

  test("时长相同或非常接近时，歌名相似度更高者优先", () => {
    const title = "歌姬失格（正式别名）";
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 301 }),
      candidate({ id: 2, name: "歌姬失格（正式别名）", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(2);
  });

  test("多个候选时长相同，版本标签匹配者优先", () => {
    const title = "歌姬失格（Live版）";
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 301 }),
      candidate({ id: 2, name: "歌姬失格（Live版）", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(2);
  });

  test("全部已知时长都相差过大时，无时长候选优先，歌名一致的超限候选兜底", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 500 }),
      candidate({ id: 2, name: "歌姬失格", duration: 100 }),
      candidate({ id: 3, name: "歌姬失格", duration: undefined }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    // 歌名完全一致，时长对不上更可能是 B 站与平台记录差异，仍可兜底
    expect(orderCandidates(scored, 301).map(item => item.candidate.id)).toEqual([3, 1, 2]);
  });

  test("无时长候选优先于时长差超过上限的候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: undefined }),
      candidate({ id: 2, name: "歌姬失格", duration: 500 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([1, 2]);
  });

  test("歌名完全一致但时长超限时仍可兜底", () => {
    // B 站与平台记录的时长可能不同（如回る空うさぎ 176s vs 平台 175s、
    // 或视频含前奏导致 200s+），歌名一致就不该因为时长放弃
    const scored = rankCandidates(
      [candidate({ id: 1, name: "回る空うさぎ - Arrange ver. -", artists: ["まふまふ"], duration: 175 })],
      { artist: "まふまふ", duration: 260, title: "回る空うさぎ - Arrange ver. - ／まふまふ【歌ってみた】" },
    );
    const ordered = orderCandidates(scored, 260);

    expect(ordered.map(item => item.candidate.id)).toEqual([1]);
  });

  test("歌名勉强过线时不因时长兜底而放宽", () => {
    // Happy 只有 0.843 相似度，时长差 94 秒，必须继续拒绝
    const scored = rankCandidates([candidate({ id: 1, name: "Happy", duration: 75.6 })], {
      artist: "ゆーり(Yuri)",
      duration: 170,
      title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
    });

    expect(scored).toHaveLength(0);
  });

  test("LrcLib 缺少 id 时按歌名/歌手/时长去重，不误合并", () => {
    const first = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: 0,
      name: "歌姬失格",
      source: "lrclib",
    });
    const another = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: 0,
      name: "别的歌",
      source: "lrclib",
    });
    const duplicate = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: 0,
      name: "歌姬失格",
      source: "lrclib",
    });
    const differentDuration = candidate({
      artists: ["ピノキオピー"],
      duration: 280,
      id: 0,
      name: "歌姬失格",
      source: "lrclib",
    });

    expect(dedupeCandidates([first, another, duplicate, differentDuration])).toHaveLength(3);
  });

  test("有时长且有效的候选优先于无时长候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: undefined }),
      candidate({ id: 2, name: "歌姬失格", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([2, 1]);
  });

  test("时长差超过 15 秒的候选被排除", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 100 }),
      candidate({ id: 2, name: "歌姬失格", duration: 280 }),
      candidate({ id: 3, name: "歌姬失格", duration: 310 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([3]);
  });

  test("15 秒以内的候选保留，按最接近时长优先", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 288 }),
      candidate({ id: 2, name: "歌姬失格", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([2, 1]);
  });

  test("标签名候选不能因为命中标签就被当作歌名命中", () => {
    const scored = rankCandidates(
      [candidate({ id: 1, name: "MV" }), candidate({ id: 2, name: "录音棚" }), candidate({ id: 3, name: "歌姬失格" })],
      { title: "录音棚 歌姬失格" },
    );

    expect(scored.map(item => item.candidate.id)).toEqual([3]);
  });

  test("歌名自身带 feat. 时不能被标签过滤误杀", () => {
    const scored = rankCandidates(
      [
        candidate({
          artists: ["東京真中"],
          duration: 143,
          id: 3419957257,
          name: "フォーモ feat. 重音テト",
        }),
      ],
      { duration: 143, title: "【本家投稿】東京真中 - フォーモ feat. 重音テト" },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].candidate.id).toBe(3419957257);
  });

  test("歌名本身就叫 4K 时仍能命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "4K" })], { title: "《4K》" });

    expect(scored).toHaveLength(1);
  });

  test("全角歌名与半角候选可命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "abc" })], { title: "ＡＢＣ" });

    expect(scored).toHaveLength(1);
  });

  test("简繁字形歌名可命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "世界線", duration: 189 })], {
      duration: 189,
      title: "【本家投稿】世界线 - クワガタP feat. 初音ミク",
    });

    expect(scored).toHaveLength(1);
    expect(scored[0].candidate.id).toBe(1);
  });

  test("短歌名 + feat. 长标注仍能命中", () => {
    // 千本桜(3 字) 对 千本桜feat初音ミク(10 字) 时，占比不足 1/3，
    // 需要先剥离 feat. 标注再比较，否则会被相似度门槛挡掉
    const scored = rankCandidates([candidate({ id: 1, name: "千本桜", duration: 252.5 })], {
      artist: "黒うさP",
      duration: 252.5,
      title: "【本家投稿】千本桜 feat. 初音ミク",
    });

    expect(scored).toHaveLength(1);
    expect(scored[0].candidate.id).toBe(1);
  });

  test("剥离 feat. 标注不会放过短英文词", () => {
    // 反向确认：提取歌名写法不能把 HAPPY SABUN 变成 Happy 的命中依据
    const scored = rankCandidates([candidate({ id: 1, name: "Happy", duration: 75.6 })], {
      artist: "ゆーり(Yuri)",
      duration: 170,
      title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
    });

    expect(scored).toHaveLength(0);
  });

  test("连字符歌名生成纯主歌名兜底查询", () => {
    expect(buildSearchQueries("力量 - 王力宏", "")).toContainEqual({ query: "力量", type: "main" });
    expect(buildSearchQueries("戏子浪花（抖音版）- 李章辉", "")).toContainEqual({ query: "戏子浪花", type: "main" });
    expect(buildSearchQueries("说话 feat. 周杰伦", "")).toContainEqual({ query: "说话", type: "main" });
    expect(buildSearchQueries("春兰菇凉（小妹 cover）- Habrtibt", "")).toContainEqual({
      query: "春兰菇凉",
      type: "main",
    });
  });

  test("时长 1 秒差候选在短歌时长内优先", () => {
    const candidates = [
      candidate({ id: 1, name: "歌姬失格", duration: 188 }),
      candidate({ id: 2, name: "歌姬失格", duration: 200 }),
      candidate({ id: 3, name: "歌姬失格", duration: 190 }),
    ];
    const scored = rankCandidates(candidates, { duration: 189, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 189);

    expect(ordered[0].candidate.id).toBe(1);
  });

  test("比较歌名时忽略方括号演唱者与圆括号译名", () => {
    // 【GUMI】是演唱者、（便携化妆镜）是中文译名，都不该稀释歌名本体
    const scored = rankCandidates(
      [candidate({ id: 1, name: "コンパクトミラー", artists: ["kiwano"], duration: 201 })],
      { artist: "GUMI", duration: 200, title: "【GUMI】コンパクトミラ（便携化妆镜）" },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].nameSimilarity).toBeGreaterThan(0.9);
  });

  test("「歌手 - 歌名」里的歌名部分单独参与比较", () => {
    const scored = rankCandidates(
      [candidate({ id: 1, name: "ウレシイ差分", artists: ["ゆーり(Yuri)"], duration: 169.5 })],
      {
        artist: "ゆーり(Yuri)",
        duration: 170,
        title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
      },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].artistMatch).toBe(true);
  });

  test("短英文词不能靠长标题里的子串拿到命中分", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "Happy", duration: 75.6 })], {
      artist: "ゆーり(Yuri)",
      duration: 170,
      title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
    });

    expect(scored).toHaveLength(0);
  });

  test("单字歌名不能被长度过滤掉", () => {
    for (const title of ["【MV】Ado - 唱", "【MV】唱", "唱"]) {
      const scored = rankCandidates([candidate({ id: 1, name: "唱", artists: ["Ado"] })], {
        artist: "Ado",
        duration: 200,
        title,
      });

      expect(scored, title).toHaveLength(1);
    }
  });

  test("歌手名本身不能当成歌名参与比较", () => {
    const scored = rankCandidates(
      [candidate({ id: 1, name: "唱", artists: ["Ado"] }), candidate({ id: 2, name: "Ado", artists: ["某人"] })],
      { artist: "Ado", duration: 200, title: "【MV】Ado - 唱" },
    );

    expect(scored[0].candidate.name).toBe("唱");
  });

  test("圆括号里的英文原名可作为别名，但需要歌手对得上", () => {
    const title = "【原创】晴天 (Sunny Day)";

    const withArtist = rankCandidates([candidate({ id: 1, name: "Sunny Day", artists: ["某人"] })], {
      artist: "某人",
      duration: 200,
      title,
    });
    expect(withArtist).toHaveLength(1);

    // 歌手对不上时，不能靠括号里的译名/原名拿满分（避免 AI 翻唱版抢走原曲）
    const withoutArtist = rankCandidates([candidate({ id: 1, name: "【AI爱莉】便携化妆镜" })], {
      artist: "GUMI",
      duration: 200,
      title: "【GUMI】コンパクトミラ（便携化妆镜）",
    });
    expect(withoutArtist).toHaveLength(0);
  });

  test("拉丁标签按整词匹配，单词歌名不会被 feat/prod/live/cover 子串误判", () => {
    for (const title of ["【本家投稿】Feather", "【本家投稿】Producer", "【本家投稿】Prodigy"]) {
      expect(buildSearchQueries(title, "UP主").filter(query => query.type !== "original")).not.toHaveLength(0);
    }

    expect(getMatchedTags("【本家投稿】Alive")).not.toContain("live");
    expect(getMatchedTags("【本家投稿】Recover")).not.toContain("cover");
    expect(getMatchedTags("【本家投稿】Demons")).not.toContain("demo");
    expect(getMatchedTags("【本家投稿】Undercover")).not.toContain("cover");
  });

  test("拉丁标签仍能命中真正的独立标签", () => {
    expect(getMatchedTags("歌姬失格【Hi-res】[MV]")).toEqual(expect.arrayContaining(["hi-res", "mv"]));
    expect(getMatchedTags("歌姬失格 4K 高清")).toEqual(expect.arrayContaining(["4k", "高清"]));
    expect(buildSearchQueries("歌姬失格（Live版）", "歌手").some(query => query.type === "unbracketed")).toBe(true);
  });
});

describe("getLyricsAuto 搜索流程", () => {
  test("q0 高置信命中时不再执行兜底搜索", async () => {
    const title = "【Hi-res】《歌姬失格》[MV] 在百万豪装录音棚大声听 4k画质";
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 1, name: "歌姬失格", duration: 301_000 }] },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: title,
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledTimes(1);
    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledWith({
      s: title,
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.searchLrclibLyrics).not.toHaveBeenCalled();
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 结果歌名带 feat. 时不会被过滤误杀", async () => {
    const title = "【本家投稿】東京真中 - フォーモ feat. 重音テト";

    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          {
            id: 3419957257,
            name: "フォーモ feat. 重音テト",
            artists: [{ name: "東京真中" }],
            duration: 143_000,
          },
        ],
      },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: title,
      bvid: "BV1",
      cid: "1",
      duration: 143,
      artist: "東京真中",
    });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledTimes(1);
    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 3419957257 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 无结果后，优先使用括号内歌名 q1", async () => {
    const title = "【Hi-res】《歌姬失格》[MV] 在百万豪装录音棚大声听 4k画质";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === title ? { result: { songs: [] } } : { result: { songs: [{ id: 2, name: "歌姬失格", duration: 301_000 }] } },
    );

    const result = await getLyricsAuto({ params: { cid: 1 }, keyword: title, bvid: "BV1", cid: "1", duration: 301 });

    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(1, {
      s: title,
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(2, {
      s: "歌姬失格",
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("含 feat 的原始查询无结果时使用去标签查询", async () => {
    const title = "【本家投稿】東京真中 - フォーモ feat. 重音テト";
    const fallback = "東京真中 - フォーモ feat. 重音テト";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === fallback
        ? { result: { songs: [{ id: 7, name: "フォーモ feat. 重音テト", duration: 143_000 }] } }
        : { result: { songs: [] } },
    );

    const result = await getLyricsAuto({ params: { cid: 1 }, keyword: title, duration: 143, artist: "東京真中" });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledWith({ s: fallback, type: 1, limit: 20, offset: 0 });
    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 7 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 只有低置信结果时继续用兜底 query", async () => {
    const title = "歌姬失格 4K";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === title
        ? { result: { songs: [{ id: 1, name: "完全无关", duration: 301_000 }] } }
        : { result: { songs: [{ id: 2, name: "歌姬失格", duration: 301_000 }] } },
    );

    const result = await getLyricsAuto({ params: { cid: 1 }, keyword: title, bvid: "BV1", cid: "1", duration: 301 });

    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(1, {
      s: title,
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(2, {
      s: "歌姬失格",
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("网易云 q0 无结果时使用 LrcLib q0", async () => {
    electronMock.searchLrclibLyrics.mockResolvedValue([
      { artistName: "ピノキオピー", duration: 301, id: 9, syncedLyrics: LRC, trackName: "歌姬失格" },
    ]);

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 多个候选中选时长最接近的", async () => {
    const fetchedIds: number[] = [];
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          { id: 1, name: "歌姬失格", duration: 200_000 },
          { id: 2, name: "歌姬失格", duration: 250_000 },
          { id: 3, name: "歌姬失格", duration: 301_000 },
        ],
      },
    });
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => {
      fetchedIds.push(id);

      return { lrc: { lyric: LRC } };
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(fetchedIds).toEqual([3]);
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });
});
