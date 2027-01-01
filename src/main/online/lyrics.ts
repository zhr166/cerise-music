import { inflate } from 'node:zlib';
import { promisify } from 'node:util';
import { field, json, list, request, str, url } from '@main/online/http.js';
import type { Json } from '@main/online/http.js';
import { decryptQrc } from '@main/online/qrc-cipher.js';
import type {
  LyricsProvider,
  LyricsSearchResult,
  OnlineLyricsCandidate,
  OnlineLyricsPayload,
} from '@shared/online-api.js';
const unzip = promisify(inflate);
const providers: LyricsProvider[] = ['netease', 'qq', 'kugou', 'lrclib', 'amll'];
const artists = (value: Json): string =>
  list(value)
    .map((x) => str(field(x, 'name')))
    .join(' / ');
const clean = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const AMLL_API = 'https://api.amll.dev';
const AMLL_MIRRORS = [
  'https://amll-ttml-db.gbclstudio.cn',
  'https://amll.mirror.dimeta.top/api/db',
  'https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main',
  'https://amlldb.bikonoo.com',
  'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main',
];
const amllTokens = (text: string): string[] => clean(text).split(' ').filter(Boolean);
const containsAmllTokens = (haystack: string[], needle: string[]): boolean => {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    if (needle.every((token, offset) => haystack[start + offset] === token)) return true;
  }
  return false;
};
const namesFrom = (value: Json): string[] =>
  list(value)
    .map((name) => str(name).trim())
    .filter(Boolean);
const pickAmllName = (names: string[], queryTokens: string[]): string => {
  let picked = names[0] ?? '';
  let bestScore = 0;
  for (const name of names) {
    const tokens = amllTokens(name);
    if (!tokens.length || !containsAmllTokens(queryTokens, tokens)) continue;
    const score = tokens.length * 1000 + name.length;
    if (score > bestScore) {
      picked = name;
      bestScore = score;
    }
  }
  return picked;
};
const pickAmllArtists = (names: string[], queryTokens: string[]): string => {
  const matched = names.filter((name) => containsAmllTokens(queryTokens, amllTokens(name)));
  return (matched.length > 0 ? matched : names.slice(0, 1)).join(' / ');
};
const amllCandidate = (
  id: string,
  titleNames: string[],
  artistNames: string[],
  albumNames: string[],
  queryTokens: string[],
): OnlineLyricsCandidate => ({
  provider: 'amll',
  id,
  title: pickAmllName(titleNames, queryTokens),
  artist: pickAmllArtists(artistNames, queryTokens),
  album: albumNames[0] ?? '',
  duration_ms: 0,
});
const metadataValues = (entry: Json, key: string): string[] =>
  list(field(entry, 'metadata'))
    .filter((pair) => str(field(pair, '0')) === key)
    .flatMap((pair) => namesFrom(field(pair, '1')));
const get = (endpoint: string, params: Record<string, string> = {}): Promise<Json> =>
  json(url(endpoint, params), {
    headers: endpoint.includes('qq.com')
      ? { Referer: 'https://y.qq.com/' }
      : endpoint.includes('163.com')
        ? { Referer: 'https://music.163.com/' }
        : {},
  });
async function amllText(path: string): Promise<string> {
  let lastError: unknown;
  for (const base of AMLL_MIRRORS) {
    try {
      return await (await request(`${base}/${path}`)).text();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('AMLL 歌词源不可用');
}
async function amllApiSearch(
  keyword: string,
  queryTokens: string[],
): Promise<OnlineLyricsCandidate[]> {
  const v = await get(`${AMLL_API}/v1/lyrics/search`, { q: keyword, pageSize: '60' });
  const items = field(v, 'data', 'items');
  if (!Array.isArray(items)) throw new Error('AMLL 搜索返回结构异常');
  return items.flatMap((item) => {
    const id = str(field(item, 'filename'));
    if (!id) return [];
    return [
      amllCandidate(
        id,
        namesFrom(field(item, 'musicNames')),
        namesFrom(field(item, 'artistNames')),
        namesFrom(field(item, 'albumNames')),
        queryTokens,
      ),
    ];
  });
}
async function amllIndexSearch(
  keyword: string,
  queryTokens: string[],
): Promise<OnlineLyricsCandidate[]> {
  const text = await amllText('metadata/raw-lyrics-index.jsonl');
  const terms = clean(keyword).split(' ').filter(Boolean);
  const scored: { score: number; item: OnlineLyricsCandidate }[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let v: Json;
    try {
      v = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const titleNames = metadataValues(v, 'musicName');
    const artistNames = metadataValues(v, 'artists');
    const title = titleNames.join(' / ');
    const artist = artistNames.join(' / ');
    const points = terms.map((term) =>
      clean(title).includes(term) ? 3 : clean(artist).includes(term) ? 2 : 0,
    );
    if (!points.length || points.includes(0)) continue;
    const id = str(field(v, 'rawLyricFile'));
    if (!id) continue;
    scored.push({
      score:
        points.reduce<number>((total, point) => total + point, 0) +
        (clean(title) === clean(keyword) ? 10 : 0),
      item: amllCandidate(id, titleNames, artistNames, metadataValues(v, 'album'), queryTokens),
    });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 60)
    .map(({ item }) => item);
}
async function amllLyrics(id: string): Promise<string> {
  const params = /^\d+$/.test(id) ? { id } : { filename: id };
  // 单首歌词走接口取回，失败时才回退到镜像直链。
  try {
    const v = await get(`${AMLL_API}/v1/lyrics/get`, params);
    const lyrics = str(field(v, 'data', 'lyrics'));
    if (lyrics.trim()) return lyrics;
  } catch {
    // Fall back to the mirrored raw files below.
  }
  return await amllText(`raw-lyrics/${id}`);
}
async function searchSource(
  keyword: string,
  provider: LyricsProvider,
): Promise<OnlineLyricsCandidate[]> {
  let values: Json[];
  const candidate = (
    x: Json,
    id: string,
    title: string,
    artist: string,
    album: string,
    duration: number,
    numeric_id: string | null = null,
  ): OnlineLyricsCandidate => ({
    provider,
    id: str(field(x, id)),
    title: str(field(x, title)),
    artist,
    album,
    duration_ms: duration,
    numeric_id,
  });
  switch (provider) {
    case 'netease': {
      const v = await get('https://music.163.com/api/search/get/web', {
        s: keyword,
        type: '1',
        limit: '30',
      });
      if (Number(field(v, 'code')) !== 200) throw new Error('平台拒绝搜索请求');
      return list(field(v, 'result', 'songs')).map((x) =>
        candidate(
          x,
          'id',
          'name',
          artists(field(x, 'artists')),
          str(field(x, 'album', 'name')),
          Number(field(x, 'duration')),
        ),
      );
    }
    case 'qq': {
      const v = await json('https://u.y.qq.com/cgi-bin/musicu.fcg', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          comm: {
            ct: '11',
            cv: '1003006',
            v: '1003006',
            os_ver: '15',
            phonetype: '24122RKC7C',
            tmeAppID: 'qqmusiclight',
            nettype: 'NETWORK_WIFI',
          },
          req_0: {
            module: 'music.search.SearchCgiService',
            method: 'DoSearchForQQMusicLite',
            param: {
              query: keyword,
              search_type: 0,
              num_per_page: 30,
              page_num: 1,
              remoteplace: 'search.android.keyboard',
              search_id: String(
                10000000000000000n + ((BigInt(Date.now()) * 123456789n) % 1000000000000000n),
              ),
              highlight: 0,
              nqc_flag: 0,
              page_id: 1,
              grp: 1,
            },
          },
        }),
      });
      values = list(field(v, 'req_0', 'data', 'body', 'item_song'));
      if (!values.length) {
        const legacy = await get('https://c.y.qq.com/soso/fcgi-bin/client_search_cp', {
          format: 'json',
          w: keyword,
          p: '1',
          n: '30',
        });
        const songs = field(legacy, 'data', 'song', 'list');
        if (Number(field(legacy, 'code')) !== 0 || !Array.isArray(songs))
          throw new Error('QQ 搜索失败，请稍后重试');
        values = songs.map((x) => ({
          mid: field(x, 'songmid'),
          id: field(x, 'songid'),
          title: field(x, 'songname'),
          singer: field(x, 'singer'),
          album: { name: field(x, 'albumname') },
          interval: field(x, 'interval'),
        }));
      }
      return values.map((x) =>
        candidate(
          x,
          'mid',
          'title',
          artists(field(x, 'singer')),
          str(field(x, 'album', 'name')),
          Number(field(x, 'interval')) * 1000,
          str(field(x, 'id')),
        ),
      );
    }
    case 'kugou': {
      const v = await get('http://mobilecdn.kugou.com/api/v3/search/song', {
        keyword,
        page: '1',
        pagesize: '30',
        format: 'json',
      });
      if (Number(field(v, 'status')) !== 1) throw new Error('酷狗搜索失败');
      return list(field(v, 'data', 'info')).map((x) =>
        candidate(
          x,
          'hash',
          'songname',
          str(field(x, 'singername')),
          str(field(x, 'album_name')),
          Number(field(x, 'duration')) * 1000,
        ),
      );
    }
    case 'lrclib': {
      let v = await get('https://lrclib.net/api/search', { q: keyword });
      if (!list(v).length && clean(keyword) !== keyword)
        v = await get('https://lrclib.net/api/search', { q: clean(keyword) });
      if (!Array.isArray(v)) throw new Error('LRCLIB 返回结构异常');
      return v
        .slice(0, 30)
        .map((x) =>
          candidate(
            x,
            'id',
            'trackName',
            str(field(x, 'artistName')),
            str(field(x, 'albumName')),
            Number(field(x, 'duration')) * 1000,
          ),
        );
    }
    case 'amll': {
      const queryTokens = amllTokens(keyword);
      // 全量索引约 1.5 MB，GitHub 直链常超过请求超时；优先使用官方搜索接口，
      // 接口不可用或没有结果时再退回镜像索引。
      try {
        const fromApi = await amllApiSearch(keyword, queryTokens);
        if (fromApi.length > 0) return fromApi;
      } catch {
        // Fall back to the mirrored index below.
      }
      return await amllIndexSearch(keyword, queryTokens);
    }
  }
}
export async function searchLyrics(keyword: string, provider: string): Promise<LyricsSearchResult> {
  if (typeof keyword !== 'string' || !keyword.trim() || Buffer.byteLength(keyword) > 500)
    throw new Error('请输入有效搜索关键词');
  if (provider !== 'all' && !providers.includes(provider as LyricsProvider))
    throw new Error('不支持的歌词来源');
  const selected = providers.filter((p) => provider === 'all' || p === provider);
  const results = await Promise.allSettled(selected.map((p) => searchSource(keyword.trim(), p)));
  const response: LyricsSearchResult = { candidates: [], errors: [] };
  results.forEach((result) => {
    if (result.status === 'fulfilled')
      response.candidates.push(...result.value.filter((x) => x.id));
    else
      response.errors.push(
        result.reason instanceof Error ? result.reason.message : String(result.reason),
      );
  });
  return response;
}
async function decodeQrc(raw: string): Promise<string> {
  if (raw.startsWith('[')) return raw;
  if (!raw || raw.length % 16 || !/^[a-f\d]+$/i.test(raw)) throw new Error('无效 QRC 数据');
  let text = (
    await unzip(decryptQrc(Buffer.from(raw, 'hex')), { maxOutputLength: 4 * 1024 * 1024 })
  ).toString('utf8');
  if (text.includes('LyricContent=')) {
    const match = /LyricContent="([^"]*)"/.exec(text);
    if (!match) throw new Error('无效 QRC XML');
    text = match[1]!;
  }
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}
async function qqLyrics(mid: string): Promise<OnlineLyricsPayload> {
  const v = await json('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { Referer: 'https://y.qq.com/', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      comm: { ct: 24, cv: 4747474, format: 'json', g_tk: 5381 },
      req_0: {
        module: 'music.musichallSong.PlayLyricInfo',
        method: 'GetPlayLyricInfo',
        param: {
          songMid: mid,
          crypt: 1,
          qrc: 1,
          qrc_t: 0,
          lrc_t: 0,
          trans: 1,
          trans_t: 0,
          roma: 1,
          roma_t: 0,
          type: 1,
        },
      },
    }),
  });
  if (Number(field(v, 'code')) !== 0 || Number(field(v, 'req_0', 'code')) !== 0)
    throw new Error('逐字歌词请求失败');
  const data = field(v, 'req_0', 'data');
  const content = await decodeQrc(str(field(data, 'lyric')));
  const optional = async (key: string): Promise<string | null> => {
    const raw = str(field(data, key));
    if (!raw) return null;
    return (await decodeQrc(raw)).trim() || null;
  };
  return {
    content,
    format: /^\[\d+,\d+\]/m.test(content) ? 'qrc' : 'lrc',
    translation: await optional('trans'),
    romanization: await optional('roma'),
  };
}
async function qqWordLyrics(id: string): Promise<OnlineLyricsPayload> {
  const xml = await (
    await request(
      url('https://c.y.qq.com/qqmusic/fcgi-bin/lyric_download.fcg', {
        version: '15',
        miniversion: '82',
        lrctype: '4',
        musicid: id,
      }),
      { headers: { Referer: 'https://y.qq.com/' } },
    )
  ).text();
  const extract = async (tag: string): Promise<string | null> => {
    const match = new RegExp(
      `<${tag}\\s[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`,
    ).exec(xml);
    return match ? decodeQrc(match[1]!.trim()) : null;
  };
  const content = await extract('content');
  if (!content) throw new Error('没有 QRC 歌词');
  return {
    content,
    format: 'qrc',
    translation: await extract('contentts'),
    romanization: await extract('contentroma'),
  };
}
export async function fetchLyrics(item: OnlineLyricsCandidate): Promise<OnlineLyricsPayload> {
  if (
    !item ||
    typeof item.id !== 'string' ||
    item.id.length > 200 ||
    !/^[a-z\d_.-]+$/i.test(item.id) ||
    item.id.includes('..')
  )
    throw new Error('无效的歌曲 ID');
  const p: OnlineLyricsPayload = {
    content: '',
    format: 'lrc',
    translation: null,
    romanization: null,
  };
  switch (item.provider) {
    case 'amll':
      p.content = await amllLyrics(item.id);
      p.format = 'ttml';
      break;
    case 'netease': {
      const v = await get('https://music.163.com/api/song/lyric', {
        id: item.id,
        lv: '-1',
        yv: '-1',
        tv: '-1',
        rv: '-1',
      });
      p.content = str(field(v, 'yrc', 'lyric'));
      if (p.content) p.format = 'yrc';
      else p.content = str(field(v, 'lrc', 'lyric'));
      p.translation = str(field(v, 'tlyric', 'lyric')) || null;
      p.romanization = str(field(v, 'romalrc', 'lyric')) || null;
      break;
    }
    case 'qq': {
      try {
        const result = await qqLyrics(item.id);
        if (result.content.trim()) return result;
      } catch {
        /* Legacy endpoints remain supported by the original adapter. */
      }
      if (typeof item.numeric_id === 'string' && /^\d+$/.test(item.numeric_id)) {
        try {
          return await qqWordLyrics(item.numeric_id);
        } catch {
          /* Fall back to line lyrics. */
        }
      }
      const v = await get('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg', {
        songmid: item.id,
        format: 'json',
        nobase64: '1',
      });
      p.content = str(field(v, 'lyric'));
      p.translation = str(field(v, 'trans')) || null;
      break;
    }
    case 'lrclib': {
      const v = await get(`https://lrclib.net/api/get/${item.id}`);
      p.content = str(field(v, 'syncedLyrics')) || str(field(v, 'plainLyrics'));
      break;
    }
    case 'kugou': {
      const v = await get('https://lyrics.kugou.com/search', {
        hash: item.id,
        ver: '1',
        client: 'pc',
        man: 'yes',
      });
      const x = list(field(v, 'candidates'))[0];
      if (!x) throw new Error('此歌曲没有歌词');
      const data = await get('https://lyrics.kugou.com/download', {
        id: str(field(x, 'id')),
        accesskey: str(field(x, 'accesskey')),
        fmt: 'krc',
        ver: '1',
        client: 'pc',
        charset: 'utf8',
      });
      const bytes = Buffer.from(str(field(data, 'content')), 'base64');
      if (bytes.subarray(0, 4).toString() !== 'krc1') throw new Error('无效 KRC 数据');
      const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
      const payload = bytes.subarray(4).map((byte, index) => byte ^ key[index % 16]!);
      p.content = (await unzip(payload, { maxOutputLength: 4 * 1024 * 1024 })).toString('utf8');
      p.format = 'krc';
      break;
    }
    default:
      throw new Error('不支持的歌词来源');
  }
  if (!p.content.trim()) throw new Error('此歌曲没有可用歌词');
  return p;
}
