import type * as BackendModule from '@main/local-backend.js';
import type * as StreamModule from '@main/online/stream.js';
import type * as ArtworkModule from '@main/online/artwork.js';
import { get } from 'node:http';
import type * as AudioModule from '@main/online/audio.js';
import type { Json } from '@main/online/http.js';
import type * as CatalogModule from '@main/online/catalog.js';
import type {
  CatalogResults,
  MusicProvider,
  OnlinePage,
  OnlineTrack,
  OnlinePlaylist,
  OnlineRecommendationCollection,
  OnlineAlbum,
  OnlineArtist,
  OnlineRecommendationSection,
} from '@shared/music-catalog.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import fsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import type { AudioCacheStatus, LocalMethod, PreparedAudio } from '@shared/local-api.js';
import type * as Lyrics from '@main/online/lyrics.js';
import type * as Http from '@main/online/http.js';
import type * as Platforms from '@main/online/platforms.js';
import type * as Fallback from '@main/online/fallback.js';
import type { OnlineLyricsPayload } from '@shared/online-api.js';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@shared/'))
      return {
        url: pathToFileURL(resolve('src/shared', specifier.slice(8).replace(/\.js$/, '.ts'))).href,
        shortCircuit: true,
      };
    if (specifier.startsWith('@main/'))
      return {
        url: pathToFileURL(resolve('src/main', specifier.slice(6).replace(/\.js$/, '.ts'))).href,
        shortCircuit: true,
      };
    if (specifier.startsWith('@/'))
      return {
        url: pathToFileURL(resolve('src/renderer/src', `${specifier.slice(2)}.ts`)).href,
        shortCircuit: true,
      };
    return next(specifier, context);
  },
});
const lyrics = (await import(
  pathToFileURL(resolve('src/main/online/lyrics.ts')).href
)) as typeof Lyrics;
const http = (await import(pathToFileURL(resolve('src/main/online/http.ts')).href)) as typeof Http;
const platforms = (await import(
  pathToFileURL(resolve('src/main/online/platforms.ts')).href
)) as typeof Platforms;
const reply = (data: unknown): Promise<Response> => Promise.resolve(Response.json(data));
await test('platform rate limits carry a code that survives IPC, other failures do not', async (t) => {
  const { neRequest, qqRequest } = await import('@main/online/catalog.js');
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'test' };
  let response: () => Response;
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(response()));
  const netease = (code: number, message = '') => {
    response = () => Response.json({ code, message });
    return neRequest(c, '/api/test', {}).then(
      () => '',
      (error: Error) => error.message,
    );
  };
  assert.equal(await netease(405, 'busy'), 'RATE_LIMITED: 网易云请求失败（405）：busy');
  assert.match(await netease(-460, '操作频繁，请稍后再试'), /^RATE_LIMITED: /);
  assert.equal(await netease(301), '网易云请求失败（301）：');

  const qq = () =>
    qqRequest(c, 'module', 'method', {}).then(
      () => '',
      (error: Error) => error.message,
    );
  response = () => Response.json({ code: 0, req_0: { code: 429 } });
  assert.match(await qq(), /^RATE_LIMITED: /);
  response = () => Response.json({ code: 429, req_0: { code: 0 } });
  assert.equal(await qq(), 'RATE_LIMITED: QQ 音乐请求失败（429）');
  response = () => Response.json({ code: 0, req_0: { code: 0 } });
  assert.equal(await qq(), 'QQ 音乐请求失败（0）');
  response = () => new Response(null, { status: 429 });
  assert.equal(await qq(), 'RATE_LIMITED: 平台请求失败（HTTP 429）');
  response = () => new Response(null, { status: 503 });
  assert.equal(await qq(), '平台请求失败（HTTP 503）');
});
await test('personal artist cards fetch only the avatar, without artist songs or banners', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'test' };
  const requests = t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname === 'y.gtimg.cn')
      return new Response(null, {
        status: endpoint.pathname.endsWith('abc.jpg') ? 200 : 404,
        headers: { 'content-type': 'image/jpeg' },
      });
    assert.ok(endpoint.pathname.endsWith('/artist/head/info/get'));
    return reply({ code: 200, data: { artist: { avatar: 'portrait.jpg', cover: 'banner.jpg' } } });
  });
  assert.equal(await catalog('personalArtistCover', 'netease', '123', 1, c), 'portrait.jpg');
  assert.equal(
    await catalog('personalArtistCover', 'qq', 'abc', 1, c),
    'https://y.gtimg.cn/music/photo_new/T001R800x800M000abc.jpg',
  );
  assert.equal(await catalog('personalArtistCover', 'qq', 'missing', 1, c), '');
  assert.equal(requests.mock.callCount(), 3);
});
await test('only QQ Music artists have a banner, as NetEase covers are nearly square', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'test' };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.pathname.endsWith('/artist/head/info/get'))
      return reply({ code: 200, data: { artist: { avatar: 'portrait.jpg', cover: 'crop.jpg' } } });
    if (endpoint.pathname.endsWith('/artist/songs')) return reply({ code: 200, songs: [] });
    const { req_0: request } = JSON.parse(init?.body as string) as { req_0: { method: string } };
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data:
          request.method === 'GetSingerDetail'
            ? { singer_list: [{ pic: { big_black: 'wide.jpg' } }] }
            : { songList: [], totalNum: 0 },
      },
    });
  });
  const artist = async (provider: 'netease' | 'qq') =>
    (await catalog('artist', provider, '123', 1, c)) as { cover: string; banner: string };
  const netease = await artist('netease');
  assert.deepEqual([netease.cover, netease.banner], ['portrait.jpg', '']);
  assert.equal((await artist('qq')).banner, 'wide.jpg');
});
await test('personal genre queries isolate song styles from album types and mood tags', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'test' };
  const tag = (title: string, value: string) => ({
    creativeType: 'songTag',
    uiElement: { mainTitle: { title } },
    resources: [{ resourceType: 'melody_style', uiElement: { mainTitle: { title: value } } }],
  });
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname.includes('163.com')) {
      assert.ok(endpoint.pathname.endsWith('/song/play/about/block/page'));
      return reply({
        code: 200,
        data: {
          blocks: [{ creatives: [tag('心情', '轻松'), tag('曲风', '摇滚'), tag('场景', '酒吧')] }],
        },
      });
    }
    assert.equal(endpoint.hostname, 'u.y.qq.com');
    assert.equal(typeof init?.body, 'string');
    const request = JSON.parse(init?.body as string) as Json;
    const song = http.field(request, 'req_0', 'method') === 'get_song_detail_yqq';
    const data = song
      ? { track_info: { genre: 1 }, info: { genre: { content: [{ value: ' Rap/Hip Hop' }] } } }
      : { basicInfo: { albumType: 'Single', genre: '', genres: [{ name: 'Jazz' }] } };
    return reply({ code: 0, req_0: { code: 0, data } });
  });
  assert.deepEqual(await catalog('personalSongGenres', 'qq', 'abc', 1, c), ['Rap/Hip Hop']);
  assert.deepEqual(await catalog('personalAlbumGenres', 'qq', 'xyz', 1, c), ['Jazz']);
  assert.deepEqual(await catalog('personalSongGenres', 'netease', '123', 1, c), ['摇滚']);
  assert.deepEqual(await catalog('personalSongGenres', 'kugou', 'abc', 1, c), []);
});
const { closeCovers, coverSaved, recordCover } = await import('@main/online/cover-cache.js');
await test('online video covers resolve platform media separately from image covers', async (t) => {
  const { cacheVideoCover } = await import('@main/online/video-artwork.js');
  const data = await mkdtemp(join(tmpdir(), 'cerise-video-cover-'));
  t.after(async () => {
    await closeCovers(data);
    await rm(data, { recursive: true, force: true });
  });
  const bytes = Buffer.from('000000186674797069736f6d', 'hex');
  const vid = '013nB0VB44pnzC';
  const squareVid = '010cWQsP4b7gNl';
  const credentials = () =>
    Promise.resolve({ cookie: '', user_id: '', nickname: '', device_id: 'test' });
  const calls: string[] = [];
  const mp4 = (name: string) => ({
    mp4: [{ filetype: 30, freeflow_url: [`https://video.tencentmusic.com/${name}.mp4`] }],
  });
  t.mock.method(globalThis, 'fetch', (address: string, options: RequestInit) => {
    const endpoint = new URL(address);
    if (endpoint.hostname === 'u.y.qq.com') {
      assert.equal(typeof options.body, 'string');
      const body = JSON.parse(options.body as string) as Json;
      if (http.field(body, 'req_0', 'method') === 'GetAlbumDetail') {
        const album = http.str(http.field(body, 'req_0', 'param', 'albumMId'));
        calls.push(`qq album ${album}`);
        return reply({
          code: 0,
          req_0: {
            code: 0,
            data: {
              basicInfo:
                album === 'Album01'
                  ? { dynamicCoverVid: vid, headVideoVid: squareVid }
                  : { dynamicCoverVid: vid, headVideoVid: '' },
            },
          },
        });
      }
      assert.equal(http.field(body, 'req', 'method'), 'GetMvUrls');
      const vids = http.field(body, 'req', 'param', 'vids');
      calls.push(`qq video ${JSON.stringify(vids)}`);
      return reply({
        code: 0,
        req: { code: 0, data: { [vid]: mp4('portrait'), [squareVid]: mp4('square') } },
      });
    }
    if (endpoint.pathname === '/api/register/anonimous') {
      calls.push('netease guest');
      return Promise.resolve(
        Response.json({ code: 200 }, { headers: { 'Set-Cookie': 'MUSIC_A=guest; Path=/' } }),
      );
    }
    if (endpoint.pathname === '/api/songplay/dynamic-cover') {
      calls.push('netease song');
      assert.equal(new Headers(options.headers).get('Cookie'), 'os=pc; MUSIC_A=guest');
      const id = endpoint.searchParams.get('songId');
      return reply({
        code: 200,
        data: id === '42' ? { videoPlayUrl: 'http://dcover.music.126.net/ne.mp4' } : null,
      });
    }
    if (endpoint.hostname === 'kmrcdn.service.kugou.com') {
      const query = JSON.parse(endpoint.searchParams.get('data')!) as Json;
      const album = http.str(http.field(http.list(query)[0] ?? null, 'album_id'));
      calls.push(`kugou album ${album}`);
      assert.equal(endpoint.searchParams.get('appid'), '1005');
      assert.match(endpoint.searchParams.get('signature') ?? '', /^[a-f\d]{32}$/);
      return reply({
        status: 1,
        data: [
          album === '179652761'
            ? { dycover: { h264_url: 'http://kgv.stream.tencentmusic.com/kg.mp4' } }
            : { base: {} },
        ],
      });
    }
    assert.equal(endpoint.protocol, 'https:');
    assert.equal(options.redirect, 'error');
    calls.push(endpoint.pathname);
    return Promise.resolve(new Response(bytes));
  });
  for (const [provider, id, shape, expected, cached = expected] of [
    ['qq', 'Album01', 'square', 'qq-Album01-square.mp4'],
    ['qq', 'Album01', 'portrait', 'qq-Album01.mp4'],
    // 缺少方形版时退回竖版，并链接到方形路径供之后直接命中缓存。
    ['qq', 'Album02', 'square', 'qq-Album02.mp4', 'qq-Album02-square.mp4'],
    ['netease', '42', 'portrait', 'netease-42.mp4'],
    ['kugou', '179652761', 'portrait', 'kugou-179652761.mp4'],
  ] as const) {
    const path = await cacheVideoCover(data, provider, id, shape, credentials);
    assert.equal(path, `cache/online-video-covers/${expected}`);
    assert.deepEqual(await readFile(join(data, path)), bytes);
    const again = await cacheVideoCover(data, provider, id, shape, credentials);
    assert.equal(again, `cache/online-video-covers/${cached}`);
    assert.deepEqual(await readFile(join(data, again)), bytes);
  }
  assert.equal(await cacheVideoCover(data, 'netease', '43', 'square', credentials), null);
  assert.equal(await cacheVideoCover(data, 'kugou', '217574107', 'square', credentials), null);
  assert.deepEqual(calls, [
    'qq album Album01',
    `qq video ["${vid}","${squareVid}"]`,
    '/square.mp4',
    'qq album Album01',
    `qq video ["${vid}","${squareVid}"]`,
    '/portrait.mp4',
    'qq album Album02',
    `qq video ["${vid}"]`,
    '/portrait.mp4',
    'netease guest',
    'netease song',
    '/ne.mp4',
    'kugou album 179652761',
    '/kg.mp4',
    'netease song',
    'kugou album 217574107',
  ]);
});
await test('personal recommendations normalize daily songs, FM and collections across all providers', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=private', user_id: '123', nickname: '', device_id: 'device' };
  const neSong = {
    id: 1,
    name: 'Song',
    ar: [{ id: 2, name: 'Artist' }],
    al: { id: 3, name: 'Album', picUrl: 'https://p1.music.126.net/cover.jpg' },
    dt: 200000,
  };
  const qqSong = {
    mid: 'song',
    title: 'Song',
    singer: [{ mid: 'artist', name: 'Artist' }],
    album: { mid: 'album', name: 'Album' },
    interval: 200,
  };
  const kgSong = {
    hash: 'hash',
    songname: 'Song',
    singername: 'Artist',
    album_name: 'Album',
    duration: 200,
  };
  const modules: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname.includes('163.com')) {
      if (endpoint.pathname.endsWith('/songs'))
        return reply({ code: 200, data: { dailySongs: [neSong, neSong] } });
      if (endpoint.pathname.endsWith('/radio/get')) return reply({ code: 200, data: [neSong] });
      return reply({
        code: 200,
        recommend: [{ id: 1, name: 'For you', picUrl: 'cover', trackCount: 30 }],
      });
    }
    if (endpoint.hostname.includes('qq.com')) {
      const body = JSON.parse(init?.body as string) as Json;
      const module = http.str(http.field(body, 'req_0', 'module'));
      modules.push(module);
      const data =
        module === 'music.srfDissInfo.aiDissInfo'
          ? { songlist: [qqSong] }
          : module === 'music.radioProxy.MbTrackRadioSvr'
            ? { tracks: [qqSong] }
            : {
                List: [
                  {
                    Playlist: {
                      basic: {
                        tid: 10,
                        title: 'For you',
                        song_cnt: 30,
                        cover: { default_url: 'cover' },
                      },
                    },
                  },
                ],
              };
      return reply({ code: 0, req_0: { code: 0, data } });
    }
    assert.equal(endpoint.searchParams.get('userid'), '123');
    assert.equal(endpoint.searchParams.get('token'), 'private');
    if (endpoint.pathname.includes('personal_recommend')) {
      assert.equal(new Headers(init?.headers).get('x-router'), 'persnfm.service.kugou.com');
    }
    return reply({ status: 1, error_code: 0, data: { song_list: [kgSong] } });
  });
  for (const provider of ['netease', 'qq', 'kugou'] as const) {
    for (const kind of ['dailySongs', 'personalFm'] as const) {
      const result = (await catalog(kind, provider, '', 1, c)) as OnlineTrack[];
      assert.equal(result.length, 1);
      assert.equal(result[0]?.title, 'Song');
      assert.equal(result[0]?.provider, provider);
    }
    const result = (await catalog(
      'recommendedCollections',
      provider,
      '',
      1,
      c,
    )) as OnlineRecommendationCollection[];
    assert.equal(result.length, provider === 'kugou' ? 6 : provider === 'qq' ? 0 : 1);
    if (provider !== 'qq')
      assert.equal(result[0]?.kind, provider === 'kugou' ? 'songs' : 'playlist');
  }
  assert.ok(modules.includes('music.srfDissInfo.aiDissInfo'));
  assert.ok(modules.includes('music.radioProxy.MbTrackRadioSvr'));
});
await test('personal FM returns thirty unique songs across providers despite small or overlapping upstream batches', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=private', user_id: '123', nickname: '', device_id: 'device' };
  const calls = { netease: 0, qq: 0, kugou: 0 };
  const qqStarts: Json[] = [];
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname.includes('163.com')) {
      calls.netease++;
      // One song per reply, including a repeated song every sixth call.
      const id = calls.netease - Math.floor(calls.netease / 6);
      active++;
      peak = Math.max(peak, active);
      return Promise.resolve().then(() => {
        active--;
        return Response.json({ code: 200, data: [{ id, name: `Song ${id}` }] });
      });
    }
    if (endpoint.hostname.includes('qq.com')) {
      const body = JSON.parse(init?.body as string) as Json;
      qqStarts.push(http.field(body, 'req_0', 'param', 'firstplay'));
      assert.equal(http.field(body, 'req_0', 'param', 'num'), 30);
      const start = calls.qq++ * 4 + 1;
      return reply({
        code: 0,
        req_0: {
          code: 0,
          data: {
            tracks: Array.from({ length: 5 }, (_, i) => ({
              mid: `mid${start + i}`,
              title: `Song ${start + i}`,
            })),
          },
        },
      });
    }
    const start = calls.kugou++ * 15 + 1;
    return reply({
      status: 1,
      error_code: 0,
      data: {
        song_list: Array.from({ length: 18 }, (_, i) => ({
          hash: `hash${start + i}`,
          songname: `Song ${start + i}`,
        })),
      },
    });
  });
  for (const provider of ['netease', 'qq', 'kugou'] as const) {
    const items = (await catalog('personalFm', provider, '', 1, c)) as OnlineTrack[];
    assert.equal(items.length, 30, provider);
    assert.equal(new Set(items.map((song) => song.id)).size, 30, provider);
    assert.equal(items[0]?.title, 'Song 1');
  }
  assert.ok(peak <= 5);
  assert.ok(calls.netease > 30);
  assert.deepEqual(qqStarts, [1, ...Array.from({ length: calls.qq - 1 }, () => 0)]);
  assert.equal(calls.kugou, 2);
});

await test('station startup reads only one batch on every provider while full FM still targets thirty', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=private', user_id: '123', nickname: '', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    if (host.includes('163.com'))
      return reply({ code: 200, data: [{ id: 1, name: 'First song' }] });
    if (host.includes('qq.com'))
      return reply({
        code: 0,
        req_0: { code: 0, data: { tracks: [{ mid: 'song', title: 'First song' }] } },
      });
    return reply({
      status: 1,
      error_code: 0,
      data: {
        songs: Array.from({ length: 30 }, (_, i) => ({ hash: `h${i}`, songname: `Song ${i}` })),
      },
    });
  });
  for (const provider of ['netease', 'qq', 'kugou'] as const) {
    const before = mock.mock.callCount();
    const items = (await catalog('stationPreview', provider, '', 1, c)) as OnlineTrack[];
    assert.equal(mock.mock.callCount() - before, 1);
    assert.ok(items.length >= 1 && items.length <= 5);
  }
  await assert.rejects(catalog('stationPreview', 'qq', 'invalid', 1, c), /无效的电台/);
});

await test('QQ radio continuation never restarts the stream', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'qm_keyst=private', user_id: '123', nickname: '', device_id: 'device' };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Json;
    assert.equal(http.field(body, 'req_0', 'param', 'firstplay'), 0);
    const first = calls++ * 5;
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          tracks: Array.from({ length: 5 }, (_, i) => ({
            mid: `song${first + i}`,
            title: 'Radio song',
          })),
        },
      },
    });
  });
  const items = (await catalog('radioNext', 'qq', '', 1, c)) as OnlineTrack[];
  assert.equal(items.length, 30);
  assert.equal(calls, 6);
});

await test('personal FM stops on repeated or empty batches and bounds even slowly advancing streams', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=private', user_id: '123', nickname: '', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', () =>
    reply({ code: 200, data: [{ id: 1, name: 'Repeated' }] }),
  );
  const repeated = (await catalog('personalFm', 'netease', '', 1, c)) as OnlineTrack[];
  assert.equal(repeated.length, 1);
  assert.equal(mock.mock.callCount(), 15);
  mock.mock.mockImplementation(() => reply({ code: 200, data: [] }));
  assert.deepEqual(await catalog('personalFm', 'netease', '', 1, c), []);
  const before = mock.mock.callCount();
  let reads = 0;
  mock.mock.mockImplementation(() =>
    reply({ code: 200, data: [{ id: Math.floor(reads++ / 5) + 1, name: 'Slow stream' }] }),
  );
  const slow = (await catalog('personalFm', 'netease', '', 1, c)) as OnlineTrack[];
  assert.equal(mock.mock.callCount() - before, 60);
  assert.equal(slow.length, 12);
});

await test('native home recommendations preserve platform shelves and reject public or unsupported cards', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = {
    cookie: 'qm_keyst=private; MUSIC_U=netease',
    user_id: '123',
    nickname: '',
    device_id: 'device',
  };
  const neSong = {
    id: 1,
    name: 'Personal song',
    ar: [{ id: 2, name: 'Artist' }],
    al: { id: 3, name: 'Album' },
    dt: 200000,
  };
  const resource = (resourceType: string, resourceId: string, title: string) => ({
    resourceType,
    resourceId,
    uiElement: { mainTitle: { title }, image: { imageUrl: 'cover' } },
    resourceExtInfo:
      resourceType === 'song' ? { songData: neSong } : { artists: [{ id: 2, name: 'Artist' }] },
  });
  const block = (blockCode: string, title: string, resources: unknown[]) => ({
    blockCode,
    uiElement: { subTitle: { title } },
    creatives: [{ resources }],
  });
  const qqModules: string[] = [];
  const batches: number[][] = [];
  const ids = Array.from({ length: 21 }, (_, i) => i + 1);
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    assert.ok(new Headers(init?.headers).get('Cookie')?.includes('private'));
    if (endpoint.hostname.includes('163.com')) {
      assert.ok(endpoint.pathname.endsWith('/homepage/block/page'));
      return reply({
        code: 200,
        data: {
          blocks: [
            block('HOMEPAGE_BLOCK_STYLE_RCMD', '你的专属推荐', [
              resource('song', '1', 'Song'),
              resource('song', '1', 'Duplicate'),
              resource('list', '12', 'Personal playlist'),
              resource('album', '13', 'Personal album'),
              resource('video', '14', 'Video'),
            ]),
            block('HOMEPAGE_BLOCK_TOPLIST', '排行榜', [resource('list', '99', 'Public')]),
            block('HOMEPAGE_BLOCK_RECENT', '最近播放', [resource('song', '1', 'History')]),
            block('HOMEPAGE_BLOCK_NEW_ALBUM', '新碟上架', [
              resource('album', '100', 'Public album'),
            ]),
            block('PODCAST', '播客', [resource('podcast', '101', 'Podcast')]),
          ],
        },
      });
    }
    const body = JSON.parse(init?.body as string) as Json;
    assert.equal(http.field(body, 'comm', 'qq'), '123');
    assert.equal(http.field(body, 'comm', 'authst'), 'private');
    assert.equal(http.field(body, 'comm', 'ct'), 11);
    assert.equal(http.field(body, 'comm', 'cv'), 14090008);
    const module = http.str(http.field(body, 'req_0', 'module'));
    qqModules.push(module);
    if (module === 'music.recommend.RecommendFeed') {
      assert.equal(http.field(body, 'req_0', 'param', 'page'), 1);
      const songCards = ids.map((id) => ({ id, type: 200, subtype: 0 }));
      const playlistCard = {
        id: 40,
        type: 500,
        jumptype: 3003,
        subtype: 513,
        title: 'Your playlist',
        cover: 'cover',
      };
      return reply({
        code: 0,
        req_0: {
          code: 0,
          data: {
            retcode: 0,
            v_shelf: [
              {
                id: 'personal',
                title_template: '{String}，这些歌适合你',
                title_content: 'Private nickname',
                v_niche: [
                  {
                    v_card: [
                      ...songCards,
                      songCards[0],
                      playlistCard,
                      playlistCard,
                      { id: 41, type: 500, jumptype: 10014, subtype: 0, title: 'Unverified' },
                      { id: 42, type: 200, subtype: 999 },
                    ],
                  },
                ],
              },
              { id: 'history', title_template: '最近播放', v_niche: [{ v_card: [playlistCard] }] },
            ],
          },
        },
      });
    }
    assert.equal(module, 'music.trackInfo.UniformRuleCtrl');
    const batch = http.field(body, 'req_0', 'param', 'ids') as number[];
    batches.push(batch);
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          tracks: batch
            .filter((id) => id !== 21)
            .map((id) => ({
              id,
              mid: `mid${id}`,
              title: `Song ${id}`,
              singer: [{ mid: 'artist', name: 'Artist' }],
              album: { mid: 'album', name: 'Album' },
            })),
        },
      },
    });
  });
  const ne = (await catalog(
    'homeRecommendations',
    'netease',
    '',
    1,
    c,
  )) as OnlineRecommendationSection[];
  assert.equal(ne.length, 1);
  assert.equal(ne[0]?.title, '你的专属推荐');
  assert.deepEqual(
    ne[0]?.items.map((item) => item.kind),
    ['song', 'playlist', 'album'],
  );
  assert.equal(ne[0]?.items[0]?.kind === 'song' && ne[0].items[0].track.cover, 'cover');
  const qq = (await catalog(
    'homeRecommendations',
    'qq',
    '',
    1,
    c,
  )) as OnlineRecommendationSection[];
  assert.equal(qq.length, 1);
  assert.equal(qq[0]?.title, '这些歌适合你');
  assert.ok(!qq[0]?.title.includes('Private nickname'));
  assert.equal(qq[0]?.items.length, 21); // 20 resolved songs and one playlist.
  assert.equal(qq[0]?.items.at(-1)?.kind, 'playlist');
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [20, 1],
  );
  assert.ok(!qqModules.includes('music.playlist.PlaylistSquare'));
  assert.deepEqual(await catalog('homeRecommendations', 'kugou', '', 1, c), []);
});

await test('QQ home expands short playlist shelves to twelve unique recommendations using bounded first-screen reads', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'qm_keyst=private', user_id: '123', nickname: '', device_id: 'device' };
  let reads = 0;
  t.mock.method(globalThis, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Json;
    const module = http.str(http.field(body, 'req_0', 'module'));
    if (module === 'music.srfDissInfo.DissInfo') {
      assert.equal(http.field(body, 'req_0', 'param', 'disstid'), 1);
      return reply({
        code: 0,
        req_0: {
          code: 0,
          data: {
            songlist: [
              {
                mid: 'song',
                title: 'Actual playlist song',
                singer: [{ mid: 'artist', name: 'Artist' }],
              },
            ],
            total_song_num: 1,
          },
        },
      });
    }
    assert.equal(module, 'music.recommend.RecommendFeed');
    assert.equal(http.field(body, 'req_0', 'param', 'page'), 1);
    reads++;
    const first = (reads - 1) * 3 + 1;
    const ids = reads === 1 ? [1, 2, 3] : [first - 1, first, first + 1, first + 2];
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          retcode: 0,
          v_shelf: [
            {
              id: 9001,
              title_template: '今日为你推荐',
              v_niche: [
                {
                  v_card: ids.map((id) => ({
                    id,
                    type: 500,
                    jumptype: 3003,
                    subtype: 513,
                    title: `Playlist ${id}`,
                    cover: 'cover',
                  })),
                },
              ],
            },
          ],
        },
      },
    });
  });
  const sections = (await catalog(
    'homeRecommendations',
    'qq',
    '',
    1,
    c,
  )) as OnlineRecommendationSection[];
  assert.equal(reads, 4);
  assert.equal(sections.length, 1);
  assert.deepEqual(
    sections[0]?.items.map((item) => (item.kind === 'playlist' ? item.playlist.id : '')),
    Array.from({ length: 12 }, (_, i) => String(i + 1)),
  );
  // A feed card has no total, but its real playlist ID still opens the full track endpoint.
  const first = sections[0]?.items[0];
  assert.equal(first?.kind, 'playlist');
  if (first?.kind !== 'playlist') throw new Error('Expected a playlist card');
  const page = (await catalog('tracks', 'qq', first.playlist.id, 1, c)) as OnlinePage<OnlineTrack>;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.title, 'Actual playlist song');
});

await test('QQ home stops requesting when a repeated screen adds no usable cards', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'qm_keyst=private', user_id: '123', nickname: '', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', () =>
    reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          retcode: 0,
          v_shelf: [
            {
              id: 9001,
              title_template: '今日为你推荐',
              v_niche: [
                {
                  v_card: [1, 2, 3].map((id) => ({
                    id,
                    type: 500,
                    jumptype: 3003,
                    subtype: 513,
                    title: `Playlist ${id}`,
                  })),
                },
              ],
            },
          ],
        },
      },
    }),
  );
  const sections = (await catalog(
    'homeRecommendations',
    'qq',
    '',
    1,
    c,
  )) as OnlineRecommendationSection[];
  assert.equal(mock.mock.callCount(), 2);
  assert.equal(sections[0]?.items.length, 3);
});

await test('native home recommendations distinguish empty feeds, malformed data and session refusal', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'qm_keyst=private', user_id: '123', nickname: '', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', () =>
    reply({ code: 0, req_0: { code: 0, data: { retcode: 0, v_shelf: [] } } }),
  );
  assert.deepEqual(await catalog('homeRecommendations', 'qq', '', 1, c), []);
  mock.mock.mockImplementation(() => reply({ code: 0, req_0: { code: 0, data: { retcode: 0 } } }));
  await assert.rejects(catalog('homeRecommendations', 'qq', '', 1, c), /格式异常/);
  mock.mock.mockImplementation(() =>
    reply({ code: 0, req_0: { code: 0, data: { retcode: 1000 } } }),
  );
  await assert.rejects(catalog('homeRecommendations', 'qq', '', 1, c), /1000/);
  mock.mock.mockImplementation(() => reply({ code: 200, data: {} }));
  await assert.rejects(catalog('homeRecommendations', 'netease', '', 1, c), /格式异常/);
  mock.mock.mockImplementation(() => reply({ code: 301 }));
  await assert.rejects(catalog('homeRecommendations', 'netease', '', 1, c), /301/);
});

await test('Kugou keeps usable recommendation cards when VIP or individual cards are refused', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=private', user_id: '123', nickname: '', device_id: 'device' };
  t.mock.method(console, 'warn', () => {});
  const mock = t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.searchParams.get('card_id') === '3006')
      return reply({ status: 0, error_code: 20001 });
    return reply({
      status: 1,
      error_code: 0,
      data: { songs: [{ hash: 'h', songname: 'Personal song' }] },
    });
  });
  const items = (await catalog(
    'recommendedCollections',
    'kugou',
    '',
    1,
    c,
  )) as OnlineRecommendationCollection[];
  assert.equal(items.length, 5);
  assert.ok(items.some((item) => item.kind === 'songs' && item.id === '3014'));
  mock.mock.mockImplementation(() => reply({ status: 0, error_code: 20001 }));
  await assert.rejects(catalog('recommendedCollections', 'kugou', '', 1, c), /20001/);
});

await test('new releases rank artists across all playlists and keep their recent albums', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: '', user_id: '123', nickname: '', device_id: 'device' };
  const day = 86_400_000;
  const song = (id: number, artists: number[]) => ({
    id,
    name: `Song ${id}`,
    ar: artists.map((artist) => ({ id: artist, name: `Artist ${artist}` })),
    al: { id: 1, name: 'Album' },
  });
  const albums: Record<string, unknown[]> = {
    '7': [
      { id: 100, name: 'Fresh', publishTime: Date.now() - day },
      { id: 101, name: 'Old', publishTime: Date.now() - 400 * day },
    ],
    '8': [
      { id: 102, name: 'Recent', publishTime: Date.now() - 10 * day },
      { id: 100, name: 'Fresh', publishTime: Date.now() - day },
    ],
  };
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    requested.push(path);
    if (path.endsWith('/user/playlist'))
      return reply({ code: 200, playlist: [{ id: 10 }, { id: 11 }], more: false });
    if (path.endsWith('/playlist/detail')) {
      const tracks =
        requested.filter((x) => x.endsWith('/playlist/detail')).length === 1
          ? [song(1, [7]), song(2, [7])]
          : [song(3, [8]), song(4, [7, 9])];
      return reply({
        code: 200,
        playlist: { trackIds: tracks.map(({ id }) => ({ id })), tracks },
      });
    }
    const artist = path.split('/').at(-1) ?? '';
    return reply({ code: 200, hotAlbums: albums[artist] ?? [], more: false });
  });
  const result = (await catalog('newReleases', 'netease', '', 1, c)) as OnlineAlbum[];
  assert.deepEqual(
    result.map((album) => album.name),
    ['Fresh', 'Recent'],
  );
  assert.ok(requested.some((x) => x.endsWith('/artist/albums/9')));
  // Albums listed without artists name the artist they were queried for.
  assert.deepEqual(result[1]?.artists, [{ id: '8', name: 'Artist 8' }]);
});
await test('home shelves normalize followed artists and stations', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=private', user_id: '123', nickname: '', device_id: 'device' };
  const bodies: Json[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname.includes('163.com')) {
      return reply({ code: 200, data: [{ id: 3, name: 'Artist', picUrl: 'avatar' }] });
    }
    if (endpoint.hostname.includes('qq.com')) {
      const body = JSON.parse(init?.body as string) as Json;
      const module = http.str(http.field(body, 'req_0', 'module'));
      assert.equal(module, 'music.concern.RelationList');
      assert.equal(http.field(body, 'req_0', 'param', 'HostUin'), '123');
      return reply({ code: 0, req_0: { code: 0, data: { List: [{ MID: 'mid', Name: 'S' }] } } });
    }
    if (init?.body) bodies.push(JSON.parse(init.body as string) as Json);
    if (endpoint.pathname.includes('follow'))
      return reply({
        status: 1,
        error_code: 0,
        data: {
          lists: [
            { singerid: 0, nickname: 'User' },
            { singerid: 8, nickname: 'Singer' },
          ],
        },
      });
    return reply({ status: 1, error_code: 0, data: { song_list: [{ hash: 'h', songname: 'S' }] } });
  });
  const followed = await Promise.all(
    (['netease', 'qq', 'kugou'] as const).map(
      async (provider) => (await catalog('followedArtists', provider, '', 1, c)) as OnlineArtist[],
    ),
  );
  assert.deepEqual(
    followed.map((items) => items.map((artist) => artist.id)),
    [['3'], ['mid'], ['8']],
  );
  await catalog('personalFm', 'kugou', 'small', 1, c);
  assert.equal(http.field(bodies.at(-1) ?? null, 'mode'), 'small');
  await assert.rejects(catalog('personalFm', 'qq', 'small', 1, c), /无效的电台/);
});
await test('recommendations reject missing login and malformed or refused upstream responses', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: '', user_id: '', nickname: '', device_id: '' };
  const mock = t.mock.method(globalThis, 'fetch', () => reply({ code: 200, data: {} }));
  await assert.rejects(catalog('dailySongs', 'netease', '', 1, c), /连接音乐账号/);
  assert.equal(mock.mock.callCount(), 0);
  const signed = { ...c, user_id: '123' };
  await assert.rejects(catalog('dailySongs', 'netease', '', 1, signed), /数据格式异常/);
  mock.mock.mockImplementation(() =>
    reply({ code: 0, req_0: { code: 0, data: { code: 1000, songlist: [] } } }),
  );
  await assert.rejects(catalog('dailySongs', 'qq', '', 1, signed), /1000/);
  mock.mock.mockImplementation(() => reply({ status: 0, error_code: 20018 }));
  await assert.rejects(catalog('personalFm', 'kugou', '', 1, signed), /20018/);
});
await test('session renewal updates platform credentials without mutating the original', async (t) => {
  const { renewSession } = await import('@main/online/session.js');
  const previous = {
    cookie: 'MUSIC_U=old; qm_keyst=old; token=old',
    user_id: '123',
    nickname: 'name',
    device_id: 'device',
  };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const address = input instanceof Request ? input.url : String(input);
    if (address.includes('163.com')) {
      assert.ok(address.endsWith('/weapi/login/token/refresh'));
      return Promise.resolve(
        Response.json({ code: 200 }, { headers: { 'Set-Cookie': 'MUSIC_U=new; Path=/' } }),
      );
    }
    const body = JSON.parse(init?.body as string) as Record<string, Json>;
    if (address.includes('qq.com')) {
      assert.equal(http.field(body, 'req_0', 'module'), 'QQConnectLogin.LoginServer');
      return reply({
        code: 0,
        req_0: { code: 0, data: { musicid: '123', musickey: 'new', refresh_key: 'refresh' } },
      });
    }
    assert.ok(address.includes('/v5/login_by_token'));
    assert.equal(http.str(body['pk'] ?? null).length, 256);
    assert.equal(body['userid'], '123');
    return reply({ status: 1, error_code: 0, data: { userid: '123', token: 'new' } });
  });
  for (const provider of ['netease', 'qq', 'kugou'] as const) {
    const renewed = await renewSession(provider, previous);
    assert.ok(renewed);
    assert.notEqual(renewed.cookie, previous.cookie);
    assert.equal(previous.cookie, 'MUSIC_U=old; qm_keyst=old; token=old');
  }
});
await test('renewal refusals remain separate from network errors and another account is never accepted', async (t) => {
  const { renewSession } = await import('@main/online/session.js');
  const c = {
    cookie: 'MUSIC_U=old; qm_keyst=old; token=old',
    user_id: '123',
    nickname: '',
    device_id: 'device',
  };
  const mock = t.mock.method(globalThis, 'fetch', () => reply({ code: 301 }));
  assert.equal(await renewSession('netease', c), null);
  mock.mock.mockImplementation(() => reply({ status: 0, error_code: 20018 }));
  assert.equal(await renewSession('kugou', c), null);
  mock.mock.mockImplementation(() =>
    reply({ code: 0, req_0: { code: 0, data: { musicid: '999', musickey: 'new' } } }),
  );
  await assert.rejects(renewSession('qq', c), /其他账号/);
  mock.mock.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
  await assert.rejects(renewSession('netease', c), /fetch failed/);
  assert.equal(c.cookie, 'MUSIC_U=old; qm_keyst=old; token=old');
});
await test('renewal and validation HTTP requests are cancellable for every platform', async (t) => {
  const { renewSession } = await import('@main/online/session.js');
  const c = {
    cookie: 'MUSIC_U=old; qm_keyst=old; token=old',
    user_id: '123',
    nickname: '',
    device_id: 'device',
  };
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), {
        once: true,
      });
    });
  });
  for (const provider of ['netease', 'qq', 'kugou'] as const) {
    for (const operation of [renewSession, platforms.valid]) {
      const controller = new AbortController();
      const pending = operation(provider, c, controller.signal);
      controller.abort();
      assert.equal(signal?.aborted, true);
      await assert.rejects(pending, /cancelled/);
    }
  }
});
await test('QQ validity requires authenticated account data rather than a successful empty response', async (t) => {
  const c = { cookie: 'qm_keyst=old', user_id: '123', nickname: '', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', () => reply({ code: 0 }));
  await assert.rejects(platforms.valid('qq', c), /暂时无法确认/);
  mock.mock.mockImplementation(() => reply({ code: 0, req_0: { code: 104401 } }));
  assert.equal(await platforms.valid('qq', c), false);
  mock.mock.mockImplementation(() =>
    reply({ code: 0, req_0: { code: 0, data: { info: { nick: 'name' } } } }),
  );
  assert.equal(await platforms.valid('qq', c), true);
});

await test('account lifecycle renews, deduplicates expiry, preserves sessions on network failures and rejects stale replies', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-sessions-'));
  const file = join(directory, 'accounts.bin');
  const { writeFile } = await import('node:fs/promises');
  const fixture = { cookie: 'qm_keyst=old', user_id: '123', nickname: 'name', device_id: 'device' };
  const events: string[] = [];
  let validResult = true;
  let networkError = false;
  let renewCalls = 0;
  let checkSignal: AbortSignal | undefined;
  let renew: () => Promise<typeof fixture | null> = () => Promise.resolve(null);
  const globals = globalThis as unknown as Record<string, unknown>;
  globals['__sessionTest'] = {
    valid: () => {
      if (networkError) throw new Error('offline');
      return Promise.resolve(validResult);
    },
    renewSession: (_provider: string, _credentials: unknown, signal?: AbortSignal) => {
      checkSignal = signal;
      renewCalls++;
      return renew();
    },
    BrowserWindow: {
      getAllWindows: () => [
        { webContents: { send: (_channel: string, e: { name: string }) => events.push(e.name) } },
      ],
    },
    safeStorage: {
      decryptStringAsync: (bytes: Buffer) => Promise.resolve({ result: bytes.toString() }),
      isAsyncEncryptionAvailable: () => Promise.resolve(true),
      encryptStringAsync: (value: string) => Promise.resolve(Buffer.from(value)),
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const exports =
        specifier === 'electron'
          ? ['BrowserWindow', 'safeStorage', 'session']
          : specifier === '@main/online/platforms.js'
            ? [
                'valid',
                'kugou',
                'kugouClient',
                'kugouDev',
                'neteaseAccount',
                'neteaseQr',
                'qqAccount',
              ]
            : specifier === '@main/online/session.js'
              ? ['renewSession']
              : null;
      if (exports)
        return {
          shortCircuit: true,
          url: `data:text/javascript,${encodeURIComponent(exports.map((name) => `export const ${name} = globalThis.__sessionTest.${name};`).join('\n'))}`,
        };
      return next(specifier, context);
    },
  });
  t.mock.method(console, 'warn', () => {});
  const { OnlineAccounts } = await import('@main/online/accounts.js');
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const instances: InstanceType<typeof OnlineAccounts>[] = [];
  t.after(async () => {
    await Promise.all(instances.map((a) => a.close()));
    hooks.deregister();
    delete globals['__sessionTest'];
    await rm(directory, { recursive: true, force: true });
  });
  const fresh = async () => {
    events.length = 0;
    validResult = true;
    networkError = false;
    renewCalls = 0;
    renew = () => Promise.resolve(null);
    await writeFile(file, JSON.stringify({ qq: fixture }));
    const a = new OnlineAccounts(file);
    instances.push(a);
    await a.load();
    return a;
  };
  let accounts = await fresh();
  const pending = Promise.withResolvers<typeof fixture | null>();
  renew = () => pending.promise;
  const checks = [accounts.accounts(), accounts.accounts()];
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(renewCalls, 1);
  pending.resolve({ ...fixture, cookie: 'qm_keyst=new' });
  await Promise.all(checks);
  assert.equal((await accounts.catalogCredentials('qq')).cookie, 'qm_keyst=new');
  assert.equal(
    (JSON.parse(await readFile(file, 'utf8')) as { qq: { cookie: string } }).qq.cookie,
    'qm_keyst=new',
  );
  time += 3_600_000;
  await accounts.accounts();
  assert.equal(renewCalls, 1);
  await assert.rejects(accounts.withSession('qq', () => Promise.reject(new Error('104003'))));
  await accounts.accounts();
  assert.equal(renewCalls, 1);
  time += 3 * 3_600_000;
  await accounts.accounts();
  assert.equal(renewCalls, 2);

  accounts = await fresh();
  validResult = false;
  assert.equal((await accounts.accounts()).find((a) => a.provider === 'qq')?.expired, true);
  await accounts.accounts();
  assert.equal(events.filter((name) => name === 'online-music:session-expired').length, 1);
  await assert.rejects(
    accounts.withSession('qq', () => Promise.reject(new Error('104003'))),
    /SESSION_EXPIRED/,
  );
  await accounts.accounts();
  validResult = true;
  time += 3_600_001;
  assert.equal((await accounts.accounts()).find((a) => a.provider === 'qq')?.expired, false);
  assert.equal(events.filter((name) => name === 'online-music:session-expired').length, 1);

  accounts = await fresh();
  networkError = true;
  assert.equal((await accounts.accounts()).find((a) => a.provider === 'qq')?.expired, false);
  assert.equal(events.filter((name) => name === 'online-music:session-expired').length, 0);

  accounts = await fresh();
  renew = () => Promise.resolve({ ...fixture, cookie: 'qm_keyst=new' });
  let attempts = 0;
  await assert.rejects(
    accounts.withSession('qq', (c) => {
      attempts++;
      if (c.cookie === fixture.cookie) throw new Error('104003');
      return Promise.resolve('played');
    }),
    /104003/,
  );
  await accounts.accounts();
  assert.equal(attempts, 1);
  assert.equal((await accounts.catalogCredentials('qq')).cookie, 'qm_keyst=new');

  accounts = await fresh();
  const blocked = Promise.withResolvers<typeof fixture | null>();
  renew = () => blocked.promise;
  const failed = new Error('copyright restricted');
  await assert.rejects(
    accounts.withSession('qq', () => Promise.reject(failed)),
    (e) => e === failed,
  );
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(renewCalls, 1);
  // Source switching reads the cached snapshot without waiting for this renewal.
  assert.equal((await accounts.accounts(false)).find((a) => a.provider === 'qq')?.connected, true);
  await accounts.close();
  assert.equal(checkSignal?.aborted, true);
  blocked.resolve({ ...fixture, cookie: 'qm_keyst=too-late' });
  await new Promise<void>((done) => setImmediate(done));
  assert.equal((await accounts.catalogCredentials('qq')).cookie, fixture.cookie);

  accounts = await fresh();
  const stale = Promise.withResolvers<typeof fixture | null>();
  renew = () => stale.promise;
  const checking = accounts.accounts();
  await new Promise<void>((done) => setImmediate(done));
  await accounts.disconnect('qq');
  stale.resolve({ ...fixture, cookie: 'qm_keyst=stale' });
  await checking;
  assert.equal((await accounts.catalogCredentials('qq')).user_id, '');
});
await test('prefetch respects switches, retries failures and readiness, and refreshes long playback', async (t) => {
  function store<T extends object>(initial: T) {
    let state = initial;
    const listeners = new Set<(state: T, previous: T) => void>();
    return {
      getState: () => state,
      subscribe: (listener: (state: T, previous: T) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      patch: (patch: Partial<T>) => {
        const previous = state;
        state = { ...state, ...patch };
        for (const listener of listeners) listener(state, previous);
      },
    };
  }
  const current = { path: 'D:/current.flac' };
  const track = { provider: 'qq', id: 'next' };
  const queue = store({
    playlist: [current, { path: 'online://qq/next', online: track }],
    currentSongIndex: 0,
  });
  const player = store({
    metadata: current,
    mediaKind: 'audio',
    isAudioLoaded: true,
    audioLoadingCount: 0,
    repeatMode: 'off',
    currentTime: 0,
    playbackSessionId: 1,
    crossfadeEnabled: false,
    crossfadeSeconds: 5,
  });
  const settings = store({ enabled: false, autoSwitchSource: true, qualityFor: () => 'high' });
  const online: unknown[] = [];
  const local: string[] = [];
  let ready = true;
  let onlineError: Error | undefined;
  const eventHandlers = new Map<string, (event: { payload: unknown }) => void>();
  const queued: Record<string, unknown>[] = [];
  let adopted = 0;
  let origin = 'queued-page';
  let authoritative: Record<string, unknown> = {};
  let snapshotReads = 0;
  const bindings = {
    invokeLocal: (_method: string, args: Record<string, unknown>) => {
      queued.push({ ...args, method: _method });
      return Promise.resolve(true);
    },
    playbackHistory: () => ({ origin }),
    listenDesktopEvent: (name: string, handler: (event: { payload: unknown }) => void) => {
      eventHandlers.set(name, handler);
      return Promise.resolve(() => {});
    },
    useLibraryStore: {
      ...queue,
      getState: () => ({
        ...queue.getState(),
        setCurrentSongIndex: (currentSongIndex: number) => queue.patch({ currentSongIndex }),
      }),
    },
    usePlayerStore: {
      ...player,
      getState: () => ({
        ...player.getState(),
        setPlaybackSnapshot: (snapshot: { session_id: number }, metadata: { path: string }) =>
          player.patch({ metadata, playbackSessionId: snapshot.session_id }),
        requestLyricsForPath: () => Promise.resolve(),
      }),
    },
    useOnlineMusicSettings: settings,

    onlineMusicService: {
      prefetch: (value: unknown) => {
        online.push(value);
        return value !== null && onlineError
          ? Promise.reject(onlineError)
          : Promise.resolve(value === null || ready);
      },
    },
    audioService: {
      getPlaybackSnapshot: () => {
        snapshotReads++;
        return Promise.resolve(authoritative);
      },
      adoptSession: (session: number) => {
        adopted = session;
      },
      prefetch: (path: string) => {
        local.push(path);
        return Promise.resolve(ready);
      },
    },
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  globals['__audioPrefetchTestBindings'] = bindings;
  const dependencies = new Map([
    ['@/services/localService', 'invokeLocal'],
    ['@/hooks/playback/playbackLoading', 'playbackHistory'],
    ['@/services/eventService', 'listenDesktopEvent'],
    ['@/store/useLibraryStore', 'useLibraryStore'],
    ['@/store/usePlayerStore', 'usePlayerStore'],

    ['@/services/audioService', 'audioService'],
    ['@/features/online-music/useOnlineMusicSettings', 'useOnlineMusicSettings'],
    ['@/features/online-music/onlineMusicService', 'onlineMusicService'],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const name = dependencies.get(specifier);
      return name
        ? {
            url: `data:text/javascript,${encodeURIComponent(`export const ${name} = globalThis.__audioPrefetchTestBindings.${name};`)}`,
            shortCircuit: true,
          }
        : next(specifier, context);
    },
  });
  const cleanup: { stop?: () => void } = {};
  t.after(() => {
    cleanup.stop?.();
    hooks.deregister();
    delete globals['__audioPrefetchTestBindings'];
  });
  const runtime = (await import(
    pathToFileURL(resolve('src/renderer/src/features/online-music/startOnlineAudioPrefetch.ts'))
      .href
  )) as { startOnlineAudioPrefetch: () => () => void };
  const { preparedAudioQuality } = (await import(
    pathToFileURL(resolve('src/renderer/src/features/online-music/preparedAudioQuality.ts')).href
  )) as { preparedAudioQuality: Map<string, string> };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  cleanup.stop = runtime.startOnlineAudioPrefetch();
  const settle = async () => {
    t.mock.timers.tick(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  await settle();
  assert.ok(online.length > 0);
  assert.equal(online.filter((item) => item !== null).length, 0);
  settings.patch({ enabled: true });
  await settle();
  assert.ok(online.includes(track));
  eventHandlers.get('audio:prepared')!({ payload: { path: 'online://qq/next', quality: 'hires' } });
  assert.equal(preparedAudioQuality.get('online://qq/next'), 'hires');
  settings.patch({ autoSwitchSource: false });
  assert.equal(preparedAudioQuality.size, 0, 'new settings can prepare another quality');
  settings.patch({ autoSwitchSource: true });
  await settle();
  const second = { provider: 'qq', id: 'second' };
  const before = { provider: 'qq', id: 'before' };
  const neighbors = () => queued.findLast((args) => args['method'] === 'audio.warm')?.['targets'];
  const originalQueue = queue.getState();
  queue.patch({
    currentSongIndex: 1,
    playlist: [
      { path: 'online://qq/before', online: before },
      ...originalQueue.playlist,
      { path: 'online://qq/second', online: second },
    ],
  });
  await settle();
  assert.deepEqual(neighbors(), [
    { track: before, quality: 'high' },
    { track: second, quality: 'high' },
  ]);
  player.patch({ repeatMode: 'one' });
  await settle();
  assert.deepEqual(neighbors(), [
    { track, quality: 'high' },
    { track: before, quality: 'high' },
    { track: second, quality: 'high' },
  ]);
  assert.equal(local.pop(), current.path);
  queue.patch(originalQueue);
  player.patch({ repeatMode: 'off' });
  await settle();
  assert.deepEqual(neighbors(), []);
  const count = online.length;
  settings.patch({ enabled: false });
  await settle();
  assert.ok(online.slice(count).length > 0 && online.slice(count).every((item) => item === null));
  queue.patch({ playlist: [current, { path: 'D:/next.flac' }] });
  await settle();
  assert.deepEqual(local, ['D:/next.flac']);
  assert.equal(player.getState().isAudioLoaded, true);
  assert.equal(player.getState().metadata, current);
  t.mock.method(console, 'warn', () => {});
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const sourceCalls = () => online.filter((value) => value !== null).length;
  const beforeRetry = sourceCalls();
  onlineError = new Error('temporary network error');
  queue.patch({ playlist: [current, { path: 'online://qq/next', online: track }] });
  settings.patch({ enabled: true });
  t.mock.timers.tick(0);
  await flush();
  assert.equal(sourceCalls(), beforeRetry + 1);
  t.mock.timers.tick(1999);
  await flush();
  assert.equal(sourceCalls(), beforeRetry + 1, 'network errors must not use readiness polling');
  onlineError = undefined;
  ready = false;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(sourceCalls(), beforeRetry + 2, 'failed request was never retried');
  ready = true;
  t.mock.timers.tick(100);
  await flush();
  assert.equal(sourceCalls(), beforeRetry + 3, 'native preparation was assumed ready too soon');
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(sourceCalls(), beforeRetry + 3, 'ready preparation should not keep polling');
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(sourceCalls(), beforeRetry + 3, 'ready native queue must survive periodic refresh');
  const queuedCount = queued.length;
  queue.patch({ playlist: [...queue.getState().playlist] });
  await settle();
  assert.equal(queued.length, queuedCount, 'unchanged next track must not be cancelled');
  const cachedSourceCalls = sourceCalls();
  eventHandlers.get('audio:output-changed')?.({ payload: 'new-default' });
  await settle();
  assert.equal(queued.length, queuedCount, 'same-rate output changes must retain queued audio');
  assert.equal(
    sourceCalls(),
    cachedSourceCalls,
    'same-rate output changes must retain online cache',
  );
  eventHandlers.get('audio:output-reset')!({ payload: null });
  await settle();
  assert.ok(queued.length > queuedCount, 'output rebuild must refresh the native queue');
  assert.ok(sourceCalls() > cachedSourceCalls, 'output rebuild must prepare audio at the new rate');
  const queuedBeforeSetting = queued.filter((args) => args['method'] === 'audio.queueNext').length;
  player.patch({ crossfadeEnabled: true, crossfadeSeconds: 8 });
  await settle();
  assert.equal(queued.findLast((args) => args['method'] === 'audio.setCrossfade')?.['seconds'], 8);
  assert.equal(
    queued.filter((args) => args['method'] === 'audio.queueNext').length,
    queuedBeforeSetting,
    'live transition settings must keep queued audio',
  );
  player.patch({ crossfadeEnabled: false });
  await settle();
  ready = false;
  settings.patch({ autoSwitchSource: false });
  t.mock.timers.tick(0);
  await flush();
  let expected = sourceCalls();
  for (const delay of [100, 300, 1000, 2000, 2000, 2000]) {
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(sourceCalls(), expected);
    t.mock.timers.tick(1);
    await flush();
    expected++;
    assert.equal(sourceCalls(), expected);
  }
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(sourceCalls(), expected, 'retry attempts must be bounded');
  onlineError = new Error('platform unavailable');
  settings.patch({ autoSwitchSource: true });
  await settle();
  const firstFailure = sourceCalls();
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(2000);
    await flush();
  }
  assert.equal(sourceCalls(), firstFailure + 3, 'only three retries may request the platform');
  onlineError = undefined;
  settings.patch({ autoSwitchSource: false });
  t.mock.timers.tick(0);
  await flush();
  settings.patch({ enabled: false });
  const cancelled = sourceCalls();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(sourceCalls(), cancelled, 'disabled music must cancel scheduled retries');
  queue.patch({ playlist: [current, { path: 'D:/next.flac' }] });
  t.mock.timers.tick(0);
  await flush();
  const clearCount = online.filter((value) => value === null).length;
  ready = true;
  t.mock.timers.tick(100);
  await flush();
  assert.equal(
    online.filter((value) => value === null).length,
    clearCount,
    'polling local readiness must not cancel the decoder being prepared',
  );
  assert.equal(local.length, 3);
  const next = queued.findLast((args) => args['song'])!;
  assert.deepEqual(
    next['history'],
    { origin: 'queued-page' },
    'native needs fallback context before renderer acknowledgement',
  );
  origin = 'current-page';
  authoritative = {
    session_id: 2,
    path: 'D:/next.flac',
    metadata: { path: 'D:/next.flac' },
    token: next['token'],
    queue_index: 1,
  };
  const cancellations = queued.filter((args) => args['song'] === null).length;
  eventHandlers.get('audio:advanced')!({
    payload: { previous_session: 1, ...authoritative },
  });
  assert.equal(adopted, 2, 'advancement is adopted synchronously before terminal events');
  assert.equal(snapshotReads, 0, 'normal adoption must not wait on a snapshot IPC');
  await flush();
  assert.equal(
    queued.filter((args) => args['song'] === null).length,
    cancellations + 1,
    'adoption only invalidates once using the new session',
  );
  assert.equal(adopted, 2);
  assert.equal(queue.getState().currentSongIndex, 1);
  assert.equal(player.getState().metadata.path, 'D:/next.flac');
  await settle();
  assert.ok(
    queued.some((args) => args['session'] === 2 && args['song'] !== null),
    'same-track continuation must prepare the next repeat',
  );
  eventHandlers.get('audio:advanced')!({
    payload: { previous_session: 0, session_id: 1, token: next['token'] },
  });
  await flush();
  assert.equal(adopted, 2, 'stale advancement must reconcile the native session');
  const confirmation = queued.find((args) => args['method'] === 'audio.confirmAdvance');
  assert.deepEqual(confirmation?.['history'], { origin: 'current-page' });
  // An unknown token and a removed queue item still carry authoritative metadata.
  authoritative = {
    session_id: 4,
    path: 'D:/removed.flac',
    metadata: { path: 'D:/removed.flac' },
    token: 'unknown',
    queue_index: 5,
  };
  eventHandlers.get('audio:advanced')!({ payload: { previous_session: 2, ...authoritative } });
  await flush();
  assert.equal(adopted, 4);
  assert.equal(queue.getState().currentSongIndex, 1);
  assert.equal(player.getState().metadata.path, 'D:/removed.flac');
  player.patch({ audioLoadingCount: 1 });
  authoritative = {
    session_id: 5,
    path: 'D:/deferred.flac',
    metadata: { path: 'D:/deferred.flac' },
    token: 'deferred',
    queue_index: 8,
  };
  eventHandlers.get('audio:advanced')!({ payload: { previous_session: 4, ...authoritative } });
  assert.equal(adopted, 4);
  player.patch({ audioLoadingCount: 0 });
  await flush();
  assert.equal(adopted, 5);
  assert.equal(player.getState().metadata.path, 'D:/deferred.flac');
  const { createPlaybackSessionEvents } = (await import(
    pathToFileURL(resolve('src/renderer/src/features/player/runtime/playbackSessionEvents.ts')).href
  )) as {
    createPlaybackSessionEvents: () => {
      dispatch: (session: number, run: () => void) => void;
      dispose: () => void;
    };
  };
  const sessionEvents = createPlaybackSessionEvents();
  const terminals: string[] = [];
  sessionEvents.dispatch(6, () => terminals.push('ended'));
  sessionEvents.dispatch(6, () => terminals.push('error'));
  player.patch({ audioLoadingCount: 1, playbackSessionId: 6 });
  await flush();
  assert.deepEqual([...terminals], []);
  player.patch({ audioLoadingCount: 0 });
  await flush();
  assert.deepEqual([...terminals], ['ended', 'error']);
  sessionEvents.dispatch(5, () => terminals.push('stale'));
  sessionEvents.dispatch(7, () => terminals.push('disposed'));
  sessionEvents.dispose();
  player.patch({ playbackSessionId: 7 });
  await flush();
  assert.deepEqual([...terminals], ['ended', 'error']);
});
const fallback = (await import(
  pathToFileURL(resolve('src/main/online/fallback.ts')).href
)) as typeof Fallback;
const fallbackTrack: OnlineTrack = {
  provider: 'netease',
  id: 'original',
  media_id: '',
  album_id: '',
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  duration: 200,
  cover: '',
};

await test('fallback matches recording conservatively and deduplicates candidates', () => {
  const same = { ...fallbackTrack, provider: 'qq' as const, id: 'same' };
  assert.deepEqual(
    fallback.fallbackCandidates(fallbackTrack, [
      { ...same, id: 'live', title: 'Song (Live)' },
      { ...same, id: 'cover', artist: 'Other' },
      { ...same, id: 'long', duration: 210 },
      { ...same, id: 'unknown', duration: 0, album: 'Unknown album' },
      fallbackTrack,
      same,
      same,
    ]),
    [same],
  );
});
await test('expired source still switches to another platform without searching the expired platform', async () => {
  const original = { ...fallbackTrack, provider: 'qq' as const };
  const candidate = { ...fallbackTrack, id: 'available' };
  const searched: string[] = [];
  const loaded: string[] = [];
  const result = await fallback.loadWithFallback(original, {
    enabled: true,
    check: () => {},
    providers: () => Promise.resolve(['netease']),
    search: (provider) => {
      searched.push(provider);
      return Promise.resolve([candidate]);
    },
    load: (song) => {
      loaded.push(song.provider);
      return song === original
        ? Promise.reject(new Error('AUDIO_UNAVAILABLE: SESSION_EXPIRED: QQ 授权过期'))
        : Promise.resolve('playing');
    },
  });
  assert.equal(result, 'playing');
  assert.deepEqual(searched, ['netease']);
  assert.deepEqual(loaded, ['qq', 'netease']);
});

await test('error codes are read from the front of a message, through IPC and nesting', async () => {
  const { parseError } = await import('@shared/errors.js');
  const ipc = "Error invoking remote method 'local:invoke': ";
  assert.deepEqual(
    parseError(new Error(`${ipc}Error: AUDIO_UNAVAILABLE: SESSION_EXPIRED: 授权已过期`)),
    { codes: ['AUDIO_UNAVAILABLE', 'SESSION_EXPIRED'], text: '授权已过期' },
  );
  assert.deepEqual(parseError(new Error(`${ipc}TypeError: fetch failed`)), {
    codes: [],
    text: 'fetch failed',
  });
  assert.deepEqual(parseError('平台请求失败（HTTP 503）：QQ: busy'), {
    codes: [],
    text: '平台请求失败（HTTP 503）：QQ: busy',
  });
  assert.deepEqual(parseError(undefined), { codes: [], text: '' });
});
await test('a failed source switch keeps the original codes and hides those of the other platforms', async () => {
  const { parseError } = await import('@shared/errors.js');
  const candidate = { ...fallbackTrack, provider: 'qq' as const, id: 'candidate' };
  const failure = await fallback
    .loadWithFallback(fallbackTrack, {
      enabled: true,
      check: () => {},
      providers: () => Promise.resolve(['qq']),
      search: (provider) => Promise.resolve(provider === 'qq' ? [candidate] : []),
      load: (song) =>
        Promise.reject(
          new Error(
            song === fallbackTrack
              ? 'AUDIO_UNAVAILABLE: AUDIO_RESTRICTED: 平台未提供完整音频'
              : 'AUDIO_UNAVAILABLE: SESSION_EXPIRED: 授权已过期',
          ),
        ),
    })
    .catch((error: unknown) => error);
  assert.ok(fallback.isSourceFailure(failure));
  assert.deepEqual(parseError(failure), {
    codes: ['AUDIO_UNAVAILABLE', 'AUDIO_RESTRICTED', 'SOURCE_SWITCH_FAILED'],
    text: '平台未提供完整音频；自动换源失败（网易云音乐：未找到匹配版本；QQ 音乐：授权已过期）',
  });
});

await test('QQ CJK artist aliases match the same Netease recording without accepting other performers', () => {
  const original = {
    ...fallbackTrack,
    provider: 'qq' as const,
    id: '002JX5MK2mbFHY',
    title: '君こそ僕の世界だった',
    artist: '爱美 (愛美)',
    artists: [{ id: '000ZV5p63eAQ1W', name: '爱美 (愛美)' }],
    duration: 257,
  };
  const candidate = {
    ...original,
    provider: 'netease' as const,
    id: '2032473510',
    artist: '愛美',
    artists: [{ id: '725478', name: '愛美' }],
    duration: 257.805,
  };
  assert.deepEqual(fallback.fallbackCandidates(original, [candidate]), [candidate]);
  assert.deepEqual(fallback.fallbackCandidates(candidate, [original]), [original]);
  assert.deepEqual(
    fallback.fallbackCandidates(original, [
      { ...candidate, title: `${candidate.title} (Live)` },
      { ...candidate, artists: [{ id: 'other', name: '其他歌手' }] },
      { ...candidate, artists: [...candidate.artists, { id: 'other', name: '其他歌手' }] },
    ]),
    [],
  );
});

await test('fallback folds script variants, ignores soundtrack descriptions, and ranks metadata agreement', () => {
  const original = {
    ...fallbackTrack,
    title: '夢の聲',
    artist: '前島亜美',
    album: '專輯',
    duration: 260,
  };
  const exact = {
    ...original,
    provider: 'qq' as const,
    id: 'exact',
    title: '梦の声',
    artist: '前島亜美 (まえしまあみ)',
  };
  const offset = { ...exact, id: 'offset', duration: 265 };
  const soundtrack = { ...exact, id: 'soundtrack', title: '梦の声（动画片尾曲）', album: 'Other' };
  assert.deepEqual(fallback.fallbackCandidates(original, [soundtrack, offset, exact]), [
    exact,
    soundtrack,
    offset,
  ]);
  for (const version of [
    'Live',
    'Instrumental',
    'Remix',
    'TV Size',
    'Remastered',
    'Acoustic',
    'Radio Edit',
    'Sped Up',
  ]) {
    assert.deepEqual(
      fallback.fallbackCandidates(original, [{ ...exact, title: `${exact.title} (${version})` }]),
      [],
    );
  }
  assert.deepEqual(fallback.fallbackCandidates(original, [{ ...exact, duration: 271 }]), []);
  assert.deepEqual(
    fallback.fallbackCandidates({ ...original, duration: 30 }, [{ ...exact, duration: 34 }]),
    [],
  );
});

await test('unknown recording annotations cannot be erased by title aliases or fuzzy matching', () => {
  const original = { ...fallbackTrack, title: 'Love Story', artist: 'Taylor Swift', duration: 235 };
  for (const [annotation, duration] of [
    ["Taylor's Version", 236],
    ['Demo', 233],
    ['Piano Ver.', 238],
    ['Unreleased', 235],
  ] as const) {
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['【', '】'],
    ] as const) {
      const candidate = {
        ...original,
        provider: 'qq' as const,
        id: 'variant',
        title: `Love Story ${open}${annotation}${close}`,
        aliases: ['Love Story'],
        duration,
      };
      assert.deepEqual(fallback.fallbackCandidates(original, [candidate]), [], candidate.title);
      assert.deepEqual(fallback.fallbackCandidates(candidate, [original]), [], candidate.title);
    }
  }
  const annotated = { ...original, title: 'Love Story (Unknown Studio Cut)' };
  const identical = {
    ...annotated,
    provider: 'qq' as const,
    id: 'same',
    title: 'Love Story [Unknown Studio Cut]',
  };
  assert.deepEqual(fallback.fallbackCandidates(annotated, [identical]), [identical]);
  assert.deepEqual(
    fallback.fallbackCandidates(original, [
      { ...original, provider: 'qq', id: 'subtitle', subtitle: 'Demo' },
    ]),
    [],
  );
  const long = { ...original, title: 'Extraordinary Love Story (Studio Cut A)' };
  assert.deepEqual(
    fallback.fallbackCandidates(long, [
      { ...long, provider: 'qq', id: 'near', title: 'Extraordinary Love Story (Studio Cut B)' },
    ]),
    [],
  );
});

await test('only confirmed translations and soundtrack descriptions lose title annotations', () => {
  const original = { ...fallbackTrack, title: '右肩の蝶', artist: 'Roselia', duration: 276 };
  const translated = {
    ...original,
    provider: 'qq' as const,
    id: 'translated',
    title: '右肩の蝶 (右肩之蝶)',
    aliases: ['右肩之蝶'],
  };
  assert.deepEqual(fallback.fallbackCandidates(original, [translated]), [translated]);
  assert.deepEqual(fallback.fallbackCandidates(original, [{ ...translated, aliases: [] }]), []);
  const soundtrack = {
    ...original,
    provider: 'qq' as const,
    id: 'theme',
    title: '右肩の蝶 [动画片尾曲]',
  };
  assert.deepEqual(fallback.fallbackCandidates(original, [soundtrack]), [soundtrack]);
  assert.deepEqual(
    fallback.fallbackCandidates(original, [{ ...soundtrack, title: '右肩の蝶 (Demo 动画片尾曲)' }]),
    [],
  );
});

await test('QQ soundtrack subtitles support category words before or after the work name', () => {
  const original = { ...fallbackTrack, title: 'Love Story', artist: 'Taylor Swift', duration: 235 };
  for (const subtitle of [
    '《某剧》主题曲',
    '电视剧《某剧》片尾曲',
    '《某剧》电视剧插曲',
    '网剧《某剧》主题曲',
    '《某剧》网络剧片头曲',
    '电影《某片》推广曲',
    '手游《某游戏》主题曲',
    '《某游戏》网络游戏宣传曲',
    '动画片尾曲',
    '  电视剧 《某剧》 片尾曲  ',
    '电视剧《Live》片尾曲',
  ]) {
    const candidate = { ...original, provider: 'qq' as const, id: 'theme', subtitle };
    assert.deepEqual(fallback.fallbackCandidates(original, [candidate]), [candidate], subtitle);
    assert.deepEqual(fallback.fallbackCandidates(candidate, [original]), [original], subtitle);
  }
  for (const subtitle of [
    'Demo',
    "Taylor's Version",
    'Piano Ver.',
    '电视剧《某剧》片尾曲 (Piano Ver.)',
    'Demo 电视剧《某剧》主题曲',
    '电视剧《某剧》主题曲 Live',
    '某未知录音版本',
  ]) {
    const candidate = { ...original, provider: 'qq' as const, id: 'different', subtitle };
    assert.deepEqual(fallback.fallbackCandidates(original, [candidate]), [], subtitle);
  }
});

await test('character CV credits never collapse into the voice actor or character identity', () => {
  for (const credit of [
    '角色 (CV: 声优)',
    '角色（ＣＶ：声优）',
    '角色 (配音: 声优)',
    '角色 (Voice: Actor)',
    '角色 (声優: 声优)',
  ]) {
    const original = {
      ...fallbackTrack,
      title: 'Character Song',
      artist: credit,
      artists: [{ id: 'character', name: credit, aliases: ['声优', 'Actor', '角色'] }],
    };
    for (const artist of ['声优', 'Actor', '角色']) {
      const candidate = {
        ...original,
        provider: 'qq' as const,
        id: 'actor',
        artist,
        artists: [{ id: 'actor', name: artist, aliases: [credit] }],
      };
      assert.deepEqual(
        fallback.fallbackCandidates(original, [candidate]),
        [],
        `${credit} -> ${artist}`,
      );
      assert.deepEqual(
        fallback.fallbackCandidates(candidate, [original]),
        [],
        `${artist} -> ${credit}`,
      );
    }
    const same = { ...original, provider: 'qq' as const, id: 'same' };
    assert.deepEqual(fallback.fallbackCandidates(original, [same]), [same]);
  }
  const original = { ...fallbackTrack, artist: 'Artist (Another Artist)' };
  assert.deepEqual(
    fallback.fallbackCandidates(original, [
      { ...original, provider: 'qq', id: 'other', artist: 'Another Artist' },
    ]),
    [],
  );
  const credited = { ...fallbackTrack, artist: '角色 (CV: 声优甲)' };
  assert.deepEqual(
    fallback.fallbackCandidates(credited, [
      { ...credited, provider: 'qq', id: 'other', artist: '角色 (CV: 声优乙)' },
    ]),
    [],
  );
});

await test('QQ unavailable album entries recover via the same performers in another QQ edition', async () => {
  for (const [title, artist, badId, goodId, duration] of [
    ['右肩の蝶', 'Roselia', '002vlJsd1PlSVs', '001Aqf5n1UHC17', 276],
    ['ロミオとシンデレラ', "Poppin'Party", '003vVhnY0TKy0y', '0049YWVu22QXuP', 280],
  ] as const) {
    const original: OnlineTrack = {
      ...fallbackTrack,
      provider: 'qq',
      id: badId,
      album_id: '003GktVs0x0zue',
      title: `${title} (COVER版)`,
      artist,
      duration,
      album: 'ガルパ ボカロカバーコレクション',
    };
    const playable = {
      ...original,
      id: goodId,
      album_id: '003smVNk2F10Yh',
      title,
      duration: duration - 1,
    };
    const attempts: string[] = [];
    let accountReads = 0;
    const queries: string[] = [];
    const loaded = await fallback.loadWithFallback(original, {
      enabled: true,
      check: () => {},
      providers: () => {
        accountReads++;
        return Promise.resolve(['netease']);
      },
      search: (provider, keyword) => {
        assert.equal(provider, 'qq');
        queries.push(keyword);
        return Promise.resolve(keyword.includes('COVER') ? [original] : [original, playable]);
      },
      load: (track) => {
        attempts.push(track.id);
        return track.id === goodId
          ? Promise.resolve(track)
          : Promise.reject(new Error('AUDIO_UNAVAILABLE: 104003'));
      },
    });
    assert.equal(loaded.id, goodId);
    assert.equal(original.id, badId);
    assert.deepEqual(attempts, [badId, goodId]);
    assert.equal(
      accountReads,
      0,
      'same-platform recovery should not wait on other account validation',
    );
    assert.ok(queries.includes(`${title} ${artist}`));
  }
});

await test('cross-platform matching understands cover labels, translations and performer aliases', () => {
  const original = {
    ...fallbackTrack,
    provider: 'qq' as const,
    title: '右肩の蝶 (COVER版)',
    artist: 'Roselia',
    duration: 276,
    artists: [{ id: 'qq', name: 'Roselia', aliases: ['ロゼリア'] }],
  };
  const translated = {
    ...original,
    provider: 'netease' as const,
    id: 'translated',
    title: '右肩之蝶',
    aliases: ['右肩の蝶'],
    artist: 'ロゼリア',
    artists: [{ id: 'ne', name: 'ロゼリア' }],
    duration: 276.5,
  };
  const cover = { ...translated, id: 'cover', title: '右肩の蝶 (Cover)', duration: 276.5 };
  assert.equal(fallback.fallbackCandidates(original, [translated, cover]).length, 2);
  assert.deepEqual(
    fallback.fallbackCandidates(original, [
      { ...cover, artists: [{ id: 'other', name: '鏡音レン' }] },
      { ...cover, title: '右肩の蝶 (Live)' },
      { ...cover, duration: 118 },
    ]),
    [],
  );
});

await test('feature credits and joined artist fields represent the same set of performers', () => {
  const original = {
    ...fallbackTrack,
    title: 'Song (feat. Guest)',
    artist: 'Beyoncé',
    artists: [{ id: '1', name: 'Beyoncé' }],
  };
  const candidate = {
    ...original,
    provider: 'qq' as const,
    id: 'guest',
    title: 'Song',
    artist: 'Beyonce / Guest',
    artists: [
      { id: '2', name: 'Beyonce' },
      { id: '3', name: 'Guest' },
    ],
  };
  assert.deepEqual(fallback.fallbackCandidates(original, [candidate]), [candidate]);
  assert.deepEqual(
    fallback.fallbackCandidates(
      { ...original, title: 'Song', artists: [{ id: '1', name: 'Beyoncé & Guest' }] },
      [candidate],
    ),
    [candidate],
  );
  assert.deepEqual(
    fallback.fallbackCandidates(original, [
      { ...candidate, artists: [{ id: '2', name: 'Beyonce' }] },
    ]),
    [],
  );
});

await test('limited title typos and missing duration require strong supporting metadata', () => {
  const original = { ...fallbackTrack, title: 'Extraordinary Love Song' };
  const candidate = {
    ...original,
    provider: 'qq' as const,
    id: 'typo',
    title: 'Extraodinary Love Song',
    duration: 200.5,
  };
  assert.deepEqual(fallback.fallbackCandidates(original, [candidate]), [candidate]);
  assert.deepEqual(
    fallback.fallbackCandidates(original, [{ ...candidate, album: 'Different' }]),
    [],
  );
  const unknown = { ...candidate, id: 'unknown', title: original.title, duration: 0 };
  assert.deepEqual(fallback.fallbackCandidates(original, [unknown]), [unknown]);
  assert.deepEqual(fallback.fallbackCandidates(original, [{ ...unknown, album: '' }]), []);
  assert.deepEqual(
    fallback.fallbackCandidates({ ...original, title: 'Extraordinary Symphony 1' }, [
      { ...candidate, title: 'Extraordinary Symphony 2' },
    ]),
    [],
  );
});

await test('named mixes, language editions and numbered parts cannot cross-match', () => {
  for (const [left, right] of [
    ['Song (Night Remix)', 'Song (Day Remix)'],
    ['Song (Live Tokyo 2020)', 'Song (Live Osaka 2021)'],
    ['Song (English Version)', 'Song (Japanese Version)'],
    ['Song (Part I)', 'Song (Part II)'],
    ['Song (Sped Up)', 'Song (Slowed)'],
    ['Song - Night Remix', 'Song - Day Remix'],
  ]) {
    assert.deepEqual(
      fallback.fallbackCandidates({ ...fallbackTrack, title: left! }, [
        { ...fallbackTrack, provider: 'qq', id: 'other', title: right! },
      ]),
      [],
    );
  }
  const english = { ...fallbackTrack, title: 'Song (English Ver.)' };
  const sameLanguage = {
    ...fallbackTrack,
    provider: 'qq' as const,
    id: 'english',
    title: 'Song (English Version)',
  };
  assert.deepEqual(fallback.fallbackCandidates(english, [sameLanguage]), [sameLanguage]);
});

await test('broader queries continue after matching but unavailable IDs and never retry an ID', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const original = { ...fallbackTrack, title: 'Song (COVER版)' };
  const bad = { ...original, provider: 'qq' as const, id: 'bad' };
  const good = { ...bad, id: 'good', title: 'Song' };
  const attempts: string[] = [];
  const result = await fallback.loadWithFallback(original, {
    enabled: true,
    check: () => {},
    providers: () => Promise.resolve(['qq']),
    search: (provider, keyword) =>
      Promise.resolve(
        provider === original.provider
          ? [original]
          : keyword.includes('COVER')
            ? [bad, bad]
            : [bad, good],
      ),
    load: (track) => {
      attempts.push(track.id);
      return track.id === 'good'
        ? Promise.resolve('played')
        : Promise.reject(new Error('AUDIO_UNAVAILABLE: unavailable'));
    },
  });
  assert.equal(result, 'played');
  assert.deepEqual(attempts, ['original', 'bad', 'good']);
});

await test('title-only retry finds a recording when the combined artist query misses it', async () => {
  const keywords: string[] = [];
  const candidate = { ...fallbackTrack, provider: 'qq' as const, id: 'candidate' };
  assert.equal(
    await fallback.loadWithFallback(fallbackTrack, {
      enabled: true,
      check: () => {},
      providers: () => Promise.resolve(['qq']),
      search: (_provider, keyword) => {
        keywords.push(keyword);
        return Promise.resolve(keyword === fallbackTrack.title ? [candidate] : []);
      },
      load: (track) =>
        track === candidate
          ? Promise.resolve('played')
          : Promise.reject(new Error('AUDIO_UNAVAILABLE: original')),
    }),
    'played',
  );
  assert.deepEqual(keywords, ['Song Artist', 'Song']);
});

await test('fallback explains when no other platform is logged in', async () => {
  await assert.rejects(
    fallback.loadWithFallback(fallbackTrack, {
      enabled: true,
      check: () => {},
      providers: () => Promise.resolve(['netease']),
      search: () => Promise.resolve([]),
      load: () => Promise.reject(new Error('AUDIO_UNAVAILABLE: original')),
    }),
    /没有其他已登录且可用的平台/,
  );
});

await test('fallback respects switch, original success, and non-source errors', async () => {
  let searches = 0;
  const sourceError = new Error('AUDIO_UNAVAILABLE: unavailable');
  const options = {
    enabled: false,
    check: () => {},
    providers: () => Promise.resolve(['qq' as const]),
    search: () => {
      searches++;
      return Promise.resolve([]);
    },
    load: () => Promise.reject(sourceError),
  };
  await assert.rejects(fallback.loadWithFallback(fallbackTrack, options), sourceError);
  const outputError = new Error('Output unavailable');
  await assert.rejects(
    fallback.loadWithFallback(fallbackTrack, {
      ...options,
      enabled: true,
      load: () => Promise.reject(outputError),
    }),
    outputError,
  );
  assert.equal(
    await fallback.loadWithFallback(fallbackTrack, {
      ...options,
      enabled: true,
      load: () => Promise.resolve('original'),
    }),
    'original',
  );
  assert.equal(searches, 0);
});

await test('fallback tries other providers and stops on first playable recording', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const attempts: string[] = [];
  const result = await fallback.loadWithFallback(fallbackTrack, {
    enabled: true,
    check: () => {},
    providers: () => Promise.resolve(['netease', 'qq', 'kugou']),
    search: (provider) => Promise.resolve([{ ...fallbackTrack, provider, id: provider }]),
    load: (track) => {
      attempts.push(track.provider);
      return track.provider === 'kugou'
        ? Promise.resolve('played')
        : Promise.reject(new Error('AUDIO_UNAVAILABLE: unavailable'));
    },
  });
  assert.equal(result, 'played');
  assert.deepEqual(attempts, ['netease', 'netease', 'qq', 'kugou']);
});

await test('fallback preserves original failure after all candidates fail', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const originalError = new Error('AUDIO_UNAVAILABLE: original');
  await assert.rejects(
    fallback.loadWithFallback(fallbackTrack, {
      enabled: true,
      check: () => {},
      providers: () => Promise.resolve(['qq', 'kugou']),
      search: (provider) =>
        provider === 'qq' ? Promise.reject(new Error('offline')) : Promise.resolve([]),
      load: () => Promise.reject(originalError),
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.cause === originalError &&
      error.message.includes('QQ 音乐：搜索失败') &&
      error.message.includes('酷狗音乐：未找到匹配版本'),
  );
});

await test('switching tracks while searching prevents a stale candidate load', async () => {
  let stale = false;
  let attempts = 0;
  const superseded = new Error('superseded');
  await assert.rejects(
    fallback.loadWithFallback(fallbackTrack, {
      enabled: true,
      check: () => {
        if (stale) throw superseded;
      },
      providers: () => Promise.resolve(['qq']),
      search: () => {
        stale = true;
        return Promise.resolve([{ ...fallbackTrack, provider: 'qq' }]);
      },
      load: () => {
        attempts++;
        return Promise.reject(new Error('DECODE: invalid'));
      },
    }),
    superseded,
  );
  assert.equal(attempts, 1);
});
const textReply = (data: string, init?: ResponseInit): Promise<Response> =>
  Promise.resolve(new Response(data, init));
const candidate = {
  provider: 'netease',
  id: '123',
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  duration_ms: 1000,
};
await test('lyrics reject invalid input before making requests', async () => {
  await assert.rejects(lyrics.searchLyrics('', 'all'));
  await assert.rejects(lyrics.searchLyrics('Song', 'unknown'));
  await assert.rejects(lyrics.fetchLyrics({ ...candidate, id: '../secret' }));
  await assert.rejects(lyrics.fetchLyrics({ ...candidate, provider: 'unknown' }));
});
await test('one failed lyrics source does not hide other results', async (t) => {
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint.includes('music.163.com'))
      return reply({
        code: 200,
        result: {
          songs: [
            {
              id: 123,
              name: 'Song',
              artists: [{ name: 'Artist' }],
              album: { name: 'Album' },
              duration: 1000,
            },
          ],
        },
      });
    return textReply('Unavailable', { status: 503 });
  });
  const result = await lyrics.searchLyrics('Song', 'all');
  assert.deepEqual(result.candidates, [{ ...candidate, numeric_id: null }]);
  assert.equal(result.errors.length, 4);
});
await test('AMLL searches the public API and selects the names that matched', async (t) => {
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(endpoint.hostname, 'api.amll.dev');
    assert.equal(endpoint.pathname, '/v1/lyrics/search');
    assert.equal(endpoint.searchParams.get('q'), 'Idol / YOASOBI');
    assert.equal(endpoint.searchParams.get('pageSize'), '60');
    return reply({
      status: 200,
      data: {
        items: [
          {
            id: 1,
            filename: 'api.ttml',
            musicNames: ['Idol', 'Idol (Live)'],
            artistNames: ['YOASOBI', 'Guest'],
            albumNames: ['Idol', 'Idol (Live)'],
          },
        ],
      },
    });
  });
  const result = await lyrics.searchLyrics('Idol / YOASOBI', 'amll');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.candidates, [
    {
      provider: 'amll',
      id: 'api.ttml',
      title: 'Idol',
      artist: 'YOASOBI',
      album: 'Idol',
      duration_ms: 0,
    },
  ]);
});
await test('AMLL falls back to its index when the public API is unavailable', async (t) => {
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) =>
    (input instanceof Request ? input.url : String(input)).includes('api.amll.dev')
      ? textReply('Unavailable', { status: 503 })
      : textReply(
          [
            {
              rawLyricFile: '1.ttml',
              metadata: [
                ['musicName', ['Idol']],
                ['artists', ['YOASOBI']],
                ['album', ['Album']],
              ],
            },
            {
              rawLyricFile: '2.ttml',
              metadata: [
                ['musicName', ['Unrelated']],
                ['artists', ['Someone']],
              ],
            },
          ]
            .map((v) => JSON.stringify(v))
            .join('\n'),
        ),
  );
  const result = await lyrics.searchLyrics('Idol / YOASOBI', 'amll');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.id, '1.ttml');
});
await test('AMLL fetches lyrics from the public API and mirrored raw files', async (t) => {
  let apiUnavailable = false;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname === 'api.amll.dev') {
      assert.equal(endpoint.pathname, '/v1/lyrics/get');
      assert.equal(endpoint.searchParams.get('filename'), '1.ttml');
      if (apiUnavailable) return textReply('Unavailable', { status: 503 });
      return reply({ status: 200, data: { lyrics: '<tt>api</tt>' } });
    }
    return textReply('<tt>mirror</tt>');
  });
  const fromApi = await lyrics.fetchLyrics({ ...candidate, provider: 'amll', id: '1.ttml' });
  assert.equal(fromApi.format, 'ttml');
  assert.equal(fromApi.content, '<tt>api</tt>');

  apiUnavailable = true;
  const fromMirror = await lyrics.fetchLyrics({ ...candidate, provider: 'amll', id: '1.ttml' });
  assert.equal(fromMirror.format, 'ttml');
  assert.equal(fromMirror.content, '<tt>mirror</tt>');
});
await test('YRC lyrics retain translation and romanization', async (t) => {
  t.mock.method(globalThis, 'fetch', () =>
    reply({
      yrc: { lyric: '[0,1000](0,1000,0)Hello' },
      tlyric: { lyric: '[00:00]你好' },
      romalrc: { lyric: '[00:00]hello' },
    }),
  );
  const value = await lyrics.fetchLyrics(candidate);
  assert.equal(value.format, 'yrc');
  assert.equal(value.translation, '[00:00]你好');
  assert.equal(value.romanization, '[00:00]hello');
});
await test('KRC uses the XOR key and zlib decoder', async (t) => {
  const text = '[0,1000]<0,1000,0>Hello';
  const key = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
  const encoded = Buffer.concat([
    Buffer.from('krc1'),
    deflateSync(text).map((byte, index) => byte ^ key[index % 16]!),
  ]).toString('base64');
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) =>
    reply(
      (input instanceof Request ? input.url : String(input)).includes('/search')
        ? { candidates: [{ id: '1', accesskey: 'key' }] }
        : { content: encoded },
    ),
  );
  const value = await lyrics.fetchLyrics({ ...candidate, provider: 'kugou' });
  assert.equal(value.format, 'krc');
  assert.equal(value.content, text);
});
await test('imported lyrics preserve pronunciation, translation and lyric timing', async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier.startsWith('@/')
        ? {
            url: pathToFileURL(resolve('src/renderer/src', `${specifier.slice(2)}.ts`)).href,
            shortCircuit: true,
          }
        : next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { onlineLyricsText } = (await import(
    pathToFileURL(
      resolve('src/renderer/src/features/library/dialogs/song-edit/onlineLyricsText.ts'),
    ).href
  )) as { onlineLyricsText: (payload: OnlineLyricsPayload) => string };
  const { parseLyrics } = (await import(
    pathToFileURL(resolve('src/renderer/src/utils/lyrics/parseLyrics.ts')).href
  )) as {
    parseLyrics: (options: { rawText: string }) => {
      lines: Array<{
        text: string;
        translation: string | null;
        romanization?: string | null;
        role: string;
        words: unknown[];
      }>;
    };
  };
  const language = Buffer.from(
    JSON.stringify({
      content: [
        { type: 0, lyricContent: [['ko', 'é'], ['hi']] },
        { type: 1, lyricContent: [['声音'], [], ['火焰']] },
      ],
    }),
  ).toString('base64');

  for (const payload of [
    {
      format: 'yrc',
      content: '[1005,900](1005,400,0)声',
      translation: '[00:01.00]声音',
      romanization: '[00:01.01]koé\n[00:02.00]unmatched',
    },
    {
      format: 'qrc',
      content: '[1005,900]声(1005,400)',
      translation: '[00:01.00]声音',
      romanization: '[1005,900]ko(1005,200)é(1205,200)',
    },
    {
      format: 'krc',
      content: `[language:${language}]\n[1005,900]<0,400,0>声\n[2000,100]\n[3000,900]<0,400,0>火`,
      translation: null,
      romanization: null,
    },
  ] as const) {
    const document = parseLyrics({ rawText: onlineLyricsText(payload) });
    const [first, instrumental, last] = document.lines;
    assert.ok(first);
    assert.equal(first.text, '声');
    assert.equal(first.translation, '声音');
    assert.equal(first.romanization, 'koé');
    assert.deepEqual(first.words, [{ start_time_ms: 1005, end_time_ms: 1405, text: '声' }]);
    if (payload.format === 'krc') {
      assert.equal(document.lines.length, 3);
      assert.ok(instrumental && last);
      assert.equal(instrumental.role, 'timing-marker');
      assert.equal(last.romanization, 'hi');
      assert.equal(last.translation, '火焰');
    } else {
      assert.equal(document.lines.length, 1);
    }
  }

  const lines = parseLyrics({
    rawText: onlineLyricsText({
      format: 'lrc',
      content: '[00:01.00][00:03.00]声\r\n[00:04.00]火',
      translation: '[00:01.00][00:03.00]声音',
      romanization: '[00:01.00][00:03.00]koé\r\n[00:04.00]//',
    }),
  }).lines;
  assert.deepEqual(
    lines.map((line) => line.romanization),
    ['koé', 'koé', undefined],
  );
  assert.deepEqual(
    lines.map((line) => line.translation),
    ['声音', '声音', null],
  );
});
await test('cookie merging keeps values containing equals and ignores cookie attributes', () => {
  const raw = http.mergeCookies(
    'NMTID=previous; MUSIC_U=old',
    ['MUSIC_U=new==; Path=/; HttpOnly'],
    { cookie: '__csrf=csrf; Path=/; Domain=music.163.com' },
  );
  assert.equal(http.cookie(raw, 'MUSIC_U'), 'new==');
  assert.equal(http.cookie(raw, 'NMTID'), 'previous');
  assert.equal(http.cookie(raw, '__csrf'), 'csrf');
  assert.equal(http.cookie(raw, 'Path'), '');
});
await test('QQ account requires music authorization and respects WeChat login identity', () => {
  const c = { cookie: 'uin=o123; p_skey=web-only', user_id: '', nickname: '', device_id: 'device' };
  assert.equal(platforms.qqAccount(c), null);
  const account = platforms.qqAccount({
    ...c,
    cookie: 'uin=o123; wxuin=456; login_type=2; qm_keyst=secret',
  });
  assert.equal(account?.user_id, '456');
  assert.ok(account?.nickname);
});
await test('QQ rate limits remain distinct from account expiry', async (t) => {
  const c = { cookie: 'qm_keyst=secret', user_id: '123', nickname: 'name', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', () => reply({ code: 2001 }));
  await assert.rejects(platforms.valid('qq', c), /暂时无法确认/);
  mock.mock.mockImplementation(() => reply({ code: 104401 }));
  assert.equal(await platforms.valid('qq', c), false);
});
await test('incomplete Netease account responses are not treated as expired sessions', async (t) => {
  const c = { cookie: 'MUSIC_U=secret', user_id: '123', nickname: 'name', device_id: 'device' };
  const mock = t.mock.method(globalThis, 'fetch', () => reply({ code: 200 }));
  await assert.rejects(platforms.valid('netease', c), /暂时无法确认/);
  mock.mock.mockImplementation(() => reply({ code: 200, account: null, profile: null }));
  assert.equal(await platforms.valid('netease', c), false);
});
const catalogModule = (await import(
  pathToFileURL(resolve('src/main/online/catalog.ts')).href
)) as typeof CatalogModule;
await test('cancelled QQ search never requests the legacy endpoint', async (t) => {
  const controller = new AbortController();
  const reason = new Error('cancelled search');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => {
    requests++;
    controller.abort(reason);
    return Promise.reject(reason);
  });
  await assert.rejects(
    catalogModule.catalog(
      'search',
      'qq',
      'Song',
      1,
      { cookie: '', user_id: '', nickname: '', device_id: 'device' },
      controller.signal,
    ),
    reason,
  );
  assert.equal(requests, 1);
});

await test('QQ legacy search receives cancellation after modern search fails', async (t) => {
  const controller = new AbortController();
  const reason = new Error('cancelled legacy search');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => {
    requests++;
    if (requests === 1) return Promise.reject(new Error('modern endpoint failed'));
    assert.ok(init?.signal);
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(reason), { once: true });
      controller.abort(reason);
    });
  });
  await assert.rejects(
    catalogModule.catalog(
      'search',
      'qq',
      'Song',
      1,
      { cookie: '', user_id: '', nickname: '', device_id: 'device' },
      controller.signal,
    ),
    reason,
  );
  assert.equal(requests, 2);
});

await test('catalog retains translated song titles, artist aliases, and version subtitles for matching', () => {
  const track = catalogModule.track('netease', {
    id: 1,
    name: '右肩の蝶',
    tns: ['右肩之蝶'],
    alia: ['右肩上的蝴蝶'],
    dt: 276500,
    ar: [{ id: 2, name: 'Roselia', alias: ['ロゼリア'], alia: ['ロゼリア'] }],
    al: { id: 3, name: 'ガルパ ボカロカバーコレクション' },
  });
  assert.deepEqual(track.aliases, ['右肩上的蝴蝶', '右肩之蝶']);
  assert.deepEqual(track.artists?.[0]?.aliases, ['ロゼリア']);
  const qq = catalogModule.track('qq', {
    mid: 'mid',
    title: 'Song',
    name: 'Song (Live)',
    subtitle: 'Live',
    interval: 200,
  });
  assert.deepEqual(qq.aliases, ['Song (Live)']);
  assert.equal(qq.subtitle, 'Live');
  assert.deepEqual(fallback.fallbackCandidates({ ...fallbackTrack, title: 'Song' }, [qq]), []);
});

await test('tracks keep their disc and number on every platform', () => {
  const place = (provider: MusicProvider, input: Json) => {
    const { disc_number, track_number } = catalogModule.track(provider, input);
    return [disc_number, track_number];
  };
  // QQ counts discs from zero and numbers the tracks on across them.
  assert.deepEqual(place('qq', { songInfo: { mid: 'a', index_cd: 0, index_album: 17 } }), [1, 17]);
  assert.deepEqual(place('qq', { songInfo: { mid: 'b', index_cd: 1, index_album: 18 } }), [2, 18]);
  assert.deepEqual(place('qq', { songInfo: { mid: 'c', index_cd: 2, index_album: 31 } }), [3, 31]);
  assert.deepEqual(place('qq', { mid: 'd' }), [1, 0]);
  assert.deepEqual(place('netease', { id: 1, cd: '01', no: 13 }), [1, 13]);
  assert.deepEqual(place('netease', { id: 2, cd: '2', no: 1 }), [2, 1]);

  const kugou = (extend?: Json) => ({
    base: { album_audio_id: 1, audio_name: 'Song', album_id: 2 },
    audio_info: { hash: 'hash', duration: 1000 },
    ...(extend !== undefined && { extend }),
  });
  assert.deepEqual(place('kugou', kugou({ disc: 1, sort: 13 })), [1, 13]);
  assert.deepEqual(place('kugou', kugou({ disc: 2, sort: 1 })), [2, 1]);
  assert.deepEqual(place('kugou', kugou()), [1, 0]);
  // Elsewhere, a sort is not a place in the album.
  assert.deepEqual(place('kugou', { hash: 'hash', songname: 'Song', sort: 5 }), [1, 0]);
});

await test('refreshing a Kugou track keeps its place in the same album', async (t) => {
  t.mock.method(globalThis, 'fetch', () =>
    reply({
      status: 1,
      error_code: 0,
      data: { lists: [{ FileHash: 'HASH', SongName: 'Song', AlbumID: '2' }], total: 1 },
    }),
  );
  const refresh = async (album_id: string) => {
    const { id, disc_number, track_number } = await catalogModule.refreshTrack(
      {
        ...fallbackTrack,
        provider: 'kugou',
        id: 'hash',
        album_id,
        disc_number: 2,
        track_number: 3,
      },
      { cookie: '', user_id: '', nickname: '', device_id: '' },
    );
    return [id, disc_number, track_number];
  };
  assert.deepEqual(await refresh('2'), ['hash', 2, 3]);
  assert.deepEqual(await refresh('1'), ['hash', 1, 0]);
});

await test('catalog searches send requests and normalize results for all three providers', async (t) => {
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint.includes('163.com'))
      return reply({
        code: 200,
        result: {
          songs: [
            {
              id: 1,
              name: 'Song',
              ar: [{ id: 2, name: 'Artist' }],
              al: { id: 3, name: 'Album' },
              dt: 1000,
            },
          ],
          songCount: 31,
        },
      });
    if (endpoint.includes('qq.com'))
      return reply({
        code: 0,
        req_0: {
          code: 0,
          data: {
            body: {
              song: {
                list: [
                  {
                    mid: 'song',
                    title: 'Song',
                    singer: [{ mid: 'artist', name: 'Artist' }],
                    album: { mid: 'album', name: 'Album' },
                    interval: 1,
                  },
                ],
              },
            },
            meta: { sum: 31, nextpage: 2 },
          },
        },
      });
    return reply({
      status: 1,
      error_code: 0,
      data: {
        lists: [
          { Hash: 'hash', SongName: 'Song', SingerName: 'Artist', AlbumID: 'album', Duration: 1 },
        ],
        total: 31,
      },
    });
  });
  for (const provider of ['qq', 'netease', 'kugou'] as const) {
    const result = (await catalogModule.catalog(
      'search',
      provider,
      'Song',
      1,
      c,
    )) as OnlinePage<OnlineTrack>;
    assert.equal(result.items[0]?.title, 'Song');
    assert.equal(result.has_more, true);
  }
});
await test('QQ owned playlists preserve favorite directory IDs and stored credentials', async (t) => {
  const c = { cookie: 'qm_keyst=private', user_id: '123', nickname: 'name', device_id: 'device' };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('Cookie'), c.cookie);
    const endpoint = input instanceof Request ? input.url : String(input);
    return endpoint.includes('musicu.fcg')
      ? reply({
          code: 0,
          req_0: {
            code: 0,
            data: { v_playlist: [{ dirId: 201, dirName: '我喜欢', songNum: 42 }] },
          },
        })
      : reply({ code: 0, data: { cdlist: [] } });
  });
  const result = (await catalogModule.catalog(
    'playlists',
    'qq',
    '',
    1,
    c,
  )) as OnlinePage<OnlinePlaylist>;
  assert.equal(result.items[0]?.id, 'dir:201');
  assert.equal(result.items[0]?.count, 42);
});
await test('catalog rejects failed responses instead of returning successful empty data', async (t) => {
  t.mock.method(globalThis, 'fetch', () => reply({ code: 301 }));
  await assert.rejects(
    catalogModule.catalog('search', 'netease', 'Song', 1, {
      cookie: '',
      user_id: '',
      nickname: '',
      device_id: 'device',
    }),
    /301/,
  );
  await assert.rejects(
    catalogModule.catalog('playlists', 'qq', '', 1, {
      cookie: '',
      user_id: '',
      nickname: '',
      device_id: 'device',
    }),
    /请先连接账号/,
  );
});
await test('NetEase and Kugou track pages carry the playlist title and cover', async (t) => {
  const c = { cookie: '', user_id: '123', nickname: '', device_id: 'device' };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint.includes('kugou.com'))
      return reply({
        status: 1,
        error_code: 0,
        data: { listname: 'Mix', pic: 'https://img.kugou.com/{size}/a.jpg', info: [] },
      });
    return reply({
      code: 200,
      playlist: {
        name: 'Daily',
        coverImgUrl: 'https://p1.music.126.net/a.jpg',
        trackIds: [{ id: 1 }],
        tracks: [{ id: 1, name: 'Song' }],
      },
    });
  });
  const ne = (await catalogModule.catalog(
    'tracks',
    'netease',
    '123',
    1,
    c,
  )) as CatalogResults['tracks'];
  const kg = (await catalogModule.catalog(
    'tracks',
    'kugou',
    '123',
    1,
    c,
  )) as CatalogResults['tracks'];
  assert.deepEqual(ne.playlist, { name: 'Daily', cover: 'https://p1.music.126.net/a.jpg' });
  assert.deepEqual(kg.playlist, { name: 'Mix', cover: 'https://img.kugou.com/600/a.jpg' });
});
await test('QQ playlist details send numeric IDs and preserve pagination', async (t) => {
  const c = { cookie: 'qm_keyst=private', user_id: '123', nickname: 'name', device_id: 'device' };
  const params: Json[] = [];
  t.mock.method(globalThis, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    assert.equal(typeof init?.body, 'string');
    const body = JSON.parse(init!.body as string) as Json;
    params.push(http.field(body, 'req_0', 'param'));
    assert.equal(new Headers(init?.headers).get('Cookie'), c.cookie);
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          dirinfo: { title: 'Updated', picurl: '//y.gtimg.cn/new.jpg' },
          songlist: [{ mid: 'song', title: 'Song', interval: 1 }],
          total_song_num: 101,
        },
      },
    });
  });
  const ordinary = (await catalogModule.catalog(
    'tracks',
    'qq',
    '9209322001',
    2,
    c,
  )) as OnlinePage<OnlineTrack>;
  const liked = (await catalogModule.catalog(
    'tracks',
    'qq',
    'dir:201',
    1,
    c,
  )) as CatalogResults['tracks'];
  assert.deepEqual(liked.playlist, { name: 'Updated', cover: 'https://y.gtimg.cn/new.jpg' });
  assert.equal(http.field(params[0]!, 'disstid'), 9209322001);
  assert.equal(http.field(params[0]!, 'dirid'), 0);
  assert.equal(http.field(params[0]!, 'song_begin'), 50);
  assert.equal(http.field(params[1]!, 'disstid'), 0);
  assert.equal(http.field(params[1]!, 'dirid'), 201);
  assert.equal(ordinary.has_more, true);
  assert.equal(liked.items[0]?.id, 'song');
});
await test('QQ playlist IDs reject invalid and unsafe values before requesting', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', () => reply({}));
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  for (const id of ['abc', '0', '-1', '1e3', '9007199254740993', 'dir:bad', 'dir:0']) {
    await assert.rejects(catalogModule.catalog('tracks', 'qq', id, 1, c), /无效的 QQ 歌单标识/);
  }
  await assert.rejects(catalogModule.catalog('tracks', 'qq', 'dir:201', 1, c), /请先连接/);
  assert.equal(mock.mock.callCount(), 0);
});
const audioModule = (await import(
  pathToFileURL(resolve('src/main/online/audio.ts')).href
)) as typeof AudioModule;
await test('online audio resolves QQ media filenames and probes the selected address', async (t) => {
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  const rawTrack = {
    mid: 'song',
    file: { media_mid: 'media' },
    volume: { gain: -10.2, peak: 0.98, lra: 3.7 },
  };
  const song = catalogModule.track('qq', { musicData: rawTrack });
  const loudness = { lufs: -18.04 + 10.2, peak: 0.98 };
  let detailRequests = 0;
  let filename = 'M500media.mp3';
  t.mock.method(globalThis, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    if (!init?.body) return Promise.resolve(new Response(new Uint8Array([1]), { status: 206 }));
    const body = JSON.parse(init.body as string) as Json;
    if (http.field(body, 'req_0', 'method') === 'get_song_detail_yqq') {
      detailRequests++;
      return reply({ code: 0, req_0: { code: 0, data: { track_info: rawTrack } } });
    }
    const param = http.field(body, 'req_0', 'param');
    assert.ok(http.list(http.field(param, 'filename')).includes(filename));
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          sip: ['https://stream.qqmusic.qq.com/'],
          midurlinfo: [{ result: 0, purl: 'audio.mp3', filename }],
        },
      },
    });
  });
  const stream = await audioModule.resolveAudio(song, 'standard', c);
  assert.equal(stream.url, 'https://stream.qqmusic.qq.com/audio.mp3');
  assert.deepEqual(stream.loudness, loudness);
  assert.equal(detailRequests, 0);
  // Search results carry no volume; the song detail supplies it.
  const { volume: _volume, ...searched } = song;
  assert.deepEqual((await audioModule.resolveAudio(searched, 'standard', c)).loudness, loudness);
  assert.equal(detailRequests, 1);
  filename = 'F000media.flac';
  const lossless = await audioModule.resolveAudio(song, 'lossless', c);
  assert.deepEqual(lossless.loudness, { lufs: -18 + 10.2, peak: 0.98 });
  assert.equal(lossless.quality, 'lossless');
  filename = 'RS01media.flac';
  assert.equal((await audioModule.resolveAudio(song, 'hires', c)).quality, 'hires');
  filename = 'M500media.mp3';
  const ordinary = await audioModule.resolveAudio(song, 'lossless', c);
  assert.deepEqual(ordinary.loudness, loudness);
  assert.equal(ordinary.temporaryFallback, false);
});
await test('quality ids get a name and lossy formats stay as they are', async () => {
  const { audioQualityLabel } = (await import(
    pathToFileURL(resolve('src/renderer/src/features/online-music/audioQuality.ts')).href
  )) as { audioQualityLabel: (quality: string) => string };
  assert.equal(audioQualityLabel('hires'), '高解析度无损 · FLAC');
  assert.equal(audioQualityLabel('unknown'), '平台未提供音质信息');
  assert.equal(audioQualityLabel('MP3 · 320 kbps'), 'MP3 · 320 kbps');
});
await test('online audio refuses trial-only tracks and unsafe track IDs', async (t) => {
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  const song = {
    provider: 'netease',
    id: '123',
    media_id: '',
    album_id: '',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 10,
  } as OnlineTrack;
  let freeTrialInfo: Json = { start: 0, end: 30 };
  let peak: Json = 0.6692;
  t.mock.method(globalThis, 'fetch', () =>
    reply({
      code: 200,
      data: [
        { code: 200, url: 'https://example.com/track.mp3', freeTrialInfo, gain: -3.6346, peak },
      ],
    }),
  );
  await assert.rejects(audioModule.resolveAudio(song, 'standard', c), /完整音频/);
  await assert.rejects(audioModule.resolveAudio({ ...song, id: '../123' }, 'standard', c), /无效/);
  freeTrialInfo = null;
  assert.deepEqual((await audioModule.resolveAudio(song, 'standard', c)).loudness, {
    lufs: -18 + 3.6346,
    peak,
  });
  peak = null;
  assert.equal((await audioModule.resolveAudio(song, 'standard', c)).loudness, undefined);
});

await test('Dolby audio accepts full NetEase Dolby streams and rejects fallback and trial responses', async (t) => {
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  const song: OnlineTrack = {
    provider: 'netease',
    id: '123',
    media_id: '',
    album_id: '',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 10,
  };
  let address = 'https://example.com/123.mp4';
  let level = 'dolby';
  let freeTrialInfo: Json = null;
  t.mock.method(globalThis, 'fetch', () =>
    reply({
      code: 200,
      data: [{ code: 200, url: address, freeTrialInfo, level, gain: 0, peak: 0.9 }],
    }),
  );
  const [spec, ...rest] = await audioModule.resolveDolbyAudio(song, c);
  assert.equal(spec?.url, address);
  assert.equal(spec?.quality, audioModule.dolbySourceQuality);
  assert.equal(spec?.loudness, undefined);
  assert.deepEqual(rest, []);
  level = 'hires';
  assert.deepEqual(await audioModule.resolveDolbyAudio(song, c), []);
  level = 'dolby';
  freeTrialInfo = { start: 0, end: 5 };
  assert.deepEqual(await audioModule.resolveDolbyAudio(song, c), []);
  freeTrialInfo = null;
  for (address of ['http://[malformed', 'ftp://example.com/123.mp4'])
    assert.deepEqual(
      await audioModule.resolveDolbyAudio(song, c),
      [],
      'an invalid address is no candidate, so playback falls back to the selected quality',
    );
});

await test('Dolby audio requests QQ DD+ JOC (D003, then D001) and ignores ordinary streams returned by vkey', async (t) => {
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  const song: OnlineTrack = {
    provider: 'qq',
    id: 'song',
    media_id: 'media',
    album_id: '',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 10,
  };
  let purls = ['M500media.mp3'];
  let sip = ['https://stream.example.com/'];
  const mock = t.mock.method(
    globalThis,
    'fetch',
    (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as Json;
      assert.equal(http.field(body, 'req_0', 'method'), 'UrlGetVkey');
      assert.deepEqual(http.list(http.field(body, 'req_0', 'param', 'filename')).slice(0, 5), [
        'D003mediamedia.mp4',
        'D003media.mp4',
        'D003songsong.mp4',
        'D003song.mp4',
        'D001mediamedia.mp4',
      ]);
      return reply({
        code: 0,
        req_0: {
          code: 0,
          data: {
            sip,
            midurlinfo: purls.map((purl) => ({ result: 0, purl })),
          },
        },
      });
    },
  );
  assert.deepEqual(await audioModule.resolveDolbyAudio(song, c), []);
  purls = [
    'http://[malformed',
    'D003mediamedia.mp4',
    'D003mediamedia.mp4',
    'M500media.mp3',
    'D001mediamedia.mp4',
  ];
  const candidates = await audioModule.resolveDolbyAudio(song, c);
  assert.deepEqual(
    candidates.map((candidate) => candidate.url),
    [
      'https://stream.example.com/D003mediamedia.mp4',
      'https://stream.example.com/D001mediamedia.mp4',
    ],
    'every distinct JOC candidate is kept, best first, past a malformed address',
  );
  assert.equal(candidates[0]?.quality, audioModule.dolbySourceQuality);
  sip = ['http://[malformed', 'https://a.example.com/', 'https://b.example.com/'];
  purls = ['D001mediamedia.mp4', 'D003mediamedia.mp4'];
  assert.deepEqual(
    (await audioModule.resolveDolbyAudio(song, c)).map((candidate) => candidate.url),
    [
      'https://a.example.com/D003mediamedia.mp4',
      'https://b.example.com/D003mediamedia.mp4',
      'https://a.example.com/D001mediamedia.mp4',
      'https://b.example.com/D001mediamedia.mp4',
    ],
    'each file is offered on every valid CDN host, D003 first whatever the response order',
  );
  sip = ['http://[malformed'];
  purls = ['https://full.example.com/D003mediamedia.mp4?vkey=1'];
  assert.deepEqual(
    (await audioModule.resolveDolbyAudio(song, c)).map((candidate) => candidate.url),
    ['https://full.example.com/D003mediamedia.mp4?vkey=1'],
    'an absolute address needs no CDN host',
  );
  assert.deepEqual(await audioModule.resolveDolbyAudio({ ...song, provider: 'kugou' }, c), []);
  assert.equal(mock.mock.callCount(), 4);
});
const streamModule = (await import(
  pathToFileURL(resolve('src/main/online/stream.ts')).href
)) as typeof StreamModule;
const artworkModule = (await import(
  pathToFileURL(resolve('src/main/online/artwork.ts')).href
)) as typeof ArtworkModule;
/** Reads the loopback proxy with node:http, since the global fetch is mocked for the platform. */
function loopback(
  url: string,
  range?: string,
): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((done, fail) => {
    get(url, { headers: range ? { Range: range } : {} }, (response) => {
      const parts: Buffer[] = [];
      response.on('data', (part: Buffer) => parts.push(part));
      response.on('end', () =>
        done({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(parts),
        }),
      );
      response.on('error', fail);
    }).on('error', fail);
  });
}
function rangedPlatform(t: TestContext, bytes: Buffer) {
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Accept-Encoding'), 'identity');
    const range = headers.get('Range')!;
    if (endpoint.includes('expired')) return Promise.resolve(new Response(null, { status: 404 }));
    const start = Number(/^bytes=(\d+)-/.exec(range)![1]);
    const end = Math.min(start + 512 * 1024, bytes.length);
    return Promise.resolve(
      new Response(new Uint8Array(bytes.subarray(start, end)), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}` },
      }),
    );
  });
}
await test('QQ skips a 404 high-quality URL and reports the readable bitrate', async (t) => {
  const song = {
    provider: 'qq',
    id: 'song',
    media_id: 'media',
    album_id: 'album',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 10,
  } as OnlineTrack;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (init?.body)
      return reply({
        code: 0,
        req_0: {
          code: 0,
          data: {
            sip: ['https://stream.test/'],
            midurlinfo: [
              { result: 0, filename: 'M800media.mp3', purl: 'missing.mp3' },
              { result: 0, filename: 'M500media.mp3', purl: 'available.mp3' },
            ],
          },
        },
      });
    const endpoint = input instanceof Request ? input.url : String(input);
    return Promise.resolve(
      new Response(new Uint8Array([1]), { status: endpoint.includes('missing') ? 404 : 206 }),
    );
  });
  const spec = await audioModule.resolveAudio(song, 'high', {
    cookie: '',
    user_id: '',
    nickname: '',
    device_id: 'device',
  });
  assert.equal(spec.url, 'https://stream.test/available.mp3');
  assert.equal(spec.quality, 'MP3 · 128 kbps');
  assert.equal(spec.temporaryFallback, true);
});
await test('QQ audio skips malformed and unreachable addresses without dropping the rest', async (t) => {
  const song = { ...fallbackTrack, provider: 'qq', id: 'song', media_id: 'media' } as OnlineTrack;
  let sip = ['http://[malformed', 'https://down.test/', 'https://stream.test/'];
  let infos = [
    { result: 0, filename: 'M800media.mp3', purl: 'http://[malformed' },
    { result: 0, filename: 'M500media.mp3', purl: 'available.mp3' },
  ];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (init?.body) return reply({ code: 0, req_0: { code: 0, data: { sip, midurlinfo: infos } } });
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint.includes('down.test')) return Promise.reject(new TypeError('fetch failed'));
    // Headers arrive, then the connection drops while the body is discarded.
    if (endpoint.includes('dropped.test'))
      return Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              throw new TypeError('terminated');
            },
          }),
          { status: 206 },
        ),
      );
    return Promise.resolve(new Response(new Uint8Array([1]), { status: 206 }));
  });
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  assert.equal(
    (await audioModule.resolveAudio(song, 'high', c)).url,
    'https://stream.test/available.mp3',
  );
  sip = ['http://[malformed'];
  infos = [{ result: 0, filename: 'M800media.mp3', purl: 'https://full.test/M800media.mp3' }];
  assert.equal(
    (await audioModule.resolveAudio(song, 'high', c)).url,
    'https://full.test/M800media.mp3',
    'an absolute address needs no CDN host',
  );
  sip = ['https://dropped.test/', 'https://stream.test/'];
  infos = [{ result: 0, filename: 'M500media.mp3', purl: 'available.mp3' }];
  assert.equal(
    (await audioModule.resolveAudio(song, 'high', c)).url,
    'https://stream.test/available.mp3',
    'a host that drops after its headers gives way to the next one',
  );
  infos.unshift({ result: 0, filename: 'F000media.flac', purl: 'https://down.test/42.flac' });
  const fallback = await audioModule.resolveAudio(song, 'lossless', c);
  assert.equal(fallback.temporaryFallback, true);
  assert.equal(fallback.quality, 'MP3 · 128 kbps');
  sip = ['https://down.test/'];
  await assert.rejects(audioModule.resolveAudio(song, 'high', c), /无法连接 QQ 音频服务器/);
});
await test(
  'opened streams remain cancellable during pending native reads until adoption',
  { timeout: 1000 },
  async (t) => {
    for (const prefetched of [false, true]) {
      const reason = new Error('native load cancelled');
      let pendingSignal: AbortSignal | undefined;
      t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => {
        const range = new Headers(init?.headers).get('Range');
        if (range === 'bytes=0-524287')
          return Promise.resolve(
            new Response(new Uint8Array(524288), {
              status: 206,
              headers: { 'Content-Range': 'bytes 0-524287/1048576' },
            }),
          );
        pendingSignal = init!.signal!;
        return new Promise<Response>((_resolve, reject) => {
          pendingSignal!.addEventListener('abort', () => reject(reason), { once: true });
        });
      });
      const loading = new AbortController();
      const spec = { url: 'https://test/audio', referer: '' };
      const open = (signal: AbortSignal) =>
        new streamModule.AudioStream(spec, () => Promise.resolve(spec), signal).open();
      let stream: StreamModule.AudioStream;
      if (prefetched) {
        const slot = new streamModule.PrefetchSlot();
        await slot.prepare('track', open);
        stream = await slot.take('track', loading.signal)!;
      } else stream = await open(loading.signal);
      // Opening the first range is complete, but the native decoder is still reading.
      const read = stream.chunk(1);
      const cancelled = assert.rejects(read, reason);
      assert.equal(pendingSignal?.aborted, false);
      loading.abort();
      assert.equal(pendingSignal?.aborted, true);
      await cancelled;
      stream.close();
    }
  },
);

await test('decoder-owned streams survive cancellation of the next load, including URL refresh', async (t) => {
  for (const prefetched of [false, true]) {
    let expired = false;
    let refreshSignal: AbortSignal | undefined;
    const bytes = Buffer.alloc(512 * 1024 * 2, 42);
    t.mock.method(globalThis, 'fetch', (input: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      if (expired && String(input).endsWith('/original'))
        return Promise.resolve(new Response(null, { status: 403 }));
      const start = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range')!)![1]);
      const end = Math.min(start + 512 * 1024, bytes.length);
      return Promise.resolve(
        new Response(new Uint8Array(bytes.subarray(start, end)), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}` },
        }),
      );
    });
    const loading = new AbortController();
    const open = (signal: AbortSignal) =>
      new streamModule.AudioStream(
        { url: 'https://test/original', referer: '' },
        (signal) => {
          signal.throwIfAborted();
          refreshSignal = signal;
          return Promise.resolve({ url: 'https://test/refreshed', referer: '' });
        },
        signal,
      ).open();
    let stream: StreamModule.AudioStream;
    if (prefetched) {
      const slot = new streamModule.PrefetchSlot();
      await slot.prepare('track', open);
      stream = await slot.take('track', loading.signal)!;
    } else stream = await open(loading.signal);
    stream.adopt();
    loading.abort();
    expired = true;
    // Reading an uncached chunk proves cancellation did not just leave cached bytes readable.
    assert.deepEqual(await stream.chunk(1), bytes.subarray(512 * 1024));
    assert.equal(refreshSignal?.aborted, false);
    stream.close();
    assert.equal(refreshSignal?.aborted, true);
  }
});

await test('audio stream refreshes expired URLs and serves arbitrary ranges over loopback', async (t) => {
  const listenerWarnings: Error[] = [];
  const onWarning = (warning: Error) => {
    if (warning.name === 'MaxListenersExceededWarning') listenerWarnings.push(warning);
  };
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  // Enough chunks to expose listeners left behind by repeated backpressure waits.
  const bytes = Buffer.alloc(512 * 1024 * 24 + 17);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  rangedPlatform(t, bytes);
  let resolves = 0;
  const refresh = () => {
    resolves++;
    return Promise.resolve({
      url: 'https://test/fresh',
      referer: 'https://y.qq.com/',
      quality: 'FLAC',
    });
  };
  const stream = await new streamModule.AudioStream(
    { url: 'https://test/expired', referer: 'https://y.qq.com/', quality: 'FLAC' },
    refresh,
  ).open();
  assert.equal(resolves, 1);
  assert.equal(stream.size, bytes.length);
  const server = await streamModule.StreamServer.start();
  t.after(() => server.close());
  const url = server.register(stream);
  const full = await loopback(url);
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, bytes);
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(listenerWarnings, []);
  const tail = await loopback(url, `bytes=${bytes.length - 40}-`);
  assert.equal(tail.status, 206);
  assert.equal(
    tail.headers['content-range'],
    `bytes ${bytes.length - 40}-${bytes.length - 1}/${bytes.length}`,
  );
  assert.deepEqual(tail.body, bytes.subarray(bytes.length - 40));
  const middle = await loopback(url, 'bytes=524280-524300');
  assert.deepEqual(middle.body, bytes.subarray(524280, 524301));
  assert.equal((await loopback(url, `bytes=${bytes.length}-`)).status, 416);
  server.release(url);
  assert.equal((await loopback(url)).status, 404);
});
await test('seeking cancels obsolete read-ahead and fetches the target before new read-ahead', async (t) => {
  const size = 512 * 1024;
  const requests: number[] = [];
  const signals = new Map<number, AbortSignal>();
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const range = new Headers(init.headers).get('Range')!;
    const index = Number(/^bytes=(\d+)-/.exec(range)![1]) / size;
    requests.push(index);
    const signal = init.signal!;
    signals.set(index, signal);
    if (index === 1 || index === 2) {
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    return Promise.resolve(
      new Response(Buffer.alloc(size), {
        status: 206,
        headers: { 'Content-Range': `bytes ${index * size}-${(index + 1) * size - 1}/${size * 8}` },
      }),
    );
  });
  const spec = { url: 'https://test/audio', referer: '' };
  const stream = await new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open();
  t.after(() => stream.close());
  await stream.read(0);
  await stream.read(5);
  assert.equal(signals.get(1)?.aborted, true);
  assert.equal(signals.get(2)?.aborted, true);
  assert.deepEqual(requests, [0, 1, 2, 5, 6, 7]);
  assert.equal((await stream.read(5)).length, size);
  assert.equal(requests.filter((index) => index === 5).length, 1);
});
await test('concurrent range readers keep independent read-ahead windows and release only their own', async (t) => {
  const size = 512 * 1024;
  const signals = new Map<number, AbortSignal>();
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const index = Number(/^bytes=(\d+)-/.exec(new Headers(init.headers).get('Range')!)![1]) / size;
    const signal = init.signal!;
    signals.set(index, signal);
    if ([1, 2, 6, 7].includes(index)) {
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    return Promise.resolve(
      new Response(Buffer.alloc(size), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${index * size}-${(index + 1) * size - 1}/${size * 10}`,
        },
      }),
    );
  });
  const spec = { url: 'https://test/audio', referer: '' };
  const stream = await new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open();
  t.after(() => stream.close());
  const head = Symbol('head');
  const tail = Symbol('tail');
  await Promise.all([stream.read(0, head), stream.read(5, tail)]);
  for (const index of [1, 2, 6, 7]) assert.equal(signals.get(index)?.aborted, false);
  stream.releaseReader(tail);
  for (const index of [6, 7]) assert.equal(signals.get(index)?.aborted, true);
  for (const index of [1, 2]) assert.equal(signals.get(index)?.aborted, false);
  stream.releaseReader(head);
  for (const index of [1, 2]) assert.equal(signals.get(index)?.aborted, true);
});
await test('tail probes preserve completed head read-ahead until the next bounded head read', async (t) => {
  const size = 524288;
  const headNext = Promise.withResolvers<Response>();
  const signals = new Map<number, AbortSignal>();
  const requests: number[] = [];
  const response = (index: number) =>
    new Response(Buffer.alloc(size), {
      status: 206,
      headers: { 'Content-Range': `bytes ${index * size}-${(index + 1) * size - 1}/${size * 10}` },
    });
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const index = Number(/^bytes=(\d+)-/.exec(new Headers(init.headers).get('Range')!)![1]) / size;
    requests.push(index);
    signals.set(index, init.signal!);
    return index === 1 ? headNext.promise : Promise.resolve(response(index));
  });
  const spec = { url: 'https://test/audio', referer: '' };
  const stream = await new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open();
  t.after(() => stream.close());
  const head = Symbol('head');
  await stream.read(0, head);
  stream.releaseReader(head, true);
  const tail = Symbol('tail');
  await stream.read(8, tail);
  stream.releaseReader(tail, true);
  assert.equal(signals.get(1)?.aborted, false);
  const following = stream.read(1, Symbol('continuation'));
  headNext.resolve(response(1));
  assert.equal((await following).length, size);
  assert.equal(signals.get(1)?.aborted, false);
  assert.equal(requests.filter((index) => index === 1).length, 1);
});
await test('closing the last reader aborts a foreground download but preserves shared readers', async (t) => {
  const signals = new Map<number, AbortSignal>();
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const start = Number(/^bytes=(\d+)-/.exec(new Headers(init.headers).get('Range')!)![1]);
    if (start === 0)
      return Promise.resolve(
        new Response(Buffer.alloc(524288), {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-524287/4194304' },
        }),
      );
    const signal = init.signal!;
    signals.set(start, signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  const spec = { url: 'https://test/audio', referer: '' };
  const stream = await new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open();
  t.after(() => stream.close());
  const a = Symbol('a'),
    b = Symbol('b');
  const first = stream.read(5, a);
  const second = stream.read(5, b);
  const failures = Promise.all([
    assert.rejects(first, /aborted/),
    assert.rejects(second, /aborted/),
  ]);
  stream.releaseReader(a);
  assert.equal(signals.get(5 * 524288)?.aborted, false);
  stream.releaseReader(b);
  assert.equal(signals.get(5 * 524288)?.aborted, true);
  await failures;
});
await test('switching back retains the first 2 MiB after seeking and closing the old decoder', async (t) => {
  const size = 512 * 1024;
  const requests: number[] = [];
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const start = Number(new Headers(init.headers).get('Range')!.slice(6).split('-')[0]);
    requests.push(start);
    return Promise.resolve(
      new Response(new Uint8Array(size).fill(start / size), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${start + size - 1}/${size * 20}` },
      }),
    );
  });
  const spec = { url: 'https://test/previous', referer: '' };
  const stream = await new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open();
  await stream.warmHead(new AbortController().signal);
  assert.equal(requests.length, 4);
  for (let index = 10; index < 20; index++) await stream.chunk(index);
  const previous = stream.fork();
  stream.close();
  const count = requests.length;
  for (let index = 0; index < 4; index++) assert.equal((await previous.chunk(index))[0], index);
  assert.equal(requests.length, count);
  previous.close();
});

await test('registered prefetch streams retain their URL on adoption and unregister on eviction', async (t) => {
  const server = await streamModule.StreamServer.start();
  t.after(() => server.close());
  const slot = new streamModule.PrefetchSlot();
  const spec = { url: 'https://test/audio', referer: '' };
  const stream = await slot.prepare('next', () =>
    Promise.resolve(new streamModule.AudioStream(spec, () => Promise.resolve(spec))),
  );
  const url = server.register(stream);
  const adopted = await slot.take('next');
  assert.equal(adopted, stream);
  assert.equal(server.register(adopted), url);
  slot.clear();
  assert.equal(server.stream(url), stream);
  server.release(url);
  assert.equal(server.stream(url), undefined);
  const evicted = await slot.prepare('old', () =>
    Promise.resolve(new streamModule.AudioStream(spec, () => Promise.resolve(spec))),
  );
  const evictedUrl = server.register(evicted);
  slot.clear();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.stream(evictedUrl), undefined);
});

await test('prefetch eviction and clearing abort unfinished downloads without cancelling adopted work', async (t) => {
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  const slot = new streamModule.PrefetchSlot();
  const spec = { url: 'https://test/audio', referer: '' };
  const open = (signal: AbortSignal) =>
    new streamModule.AudioStream(spec, () => Promise.resolve(spec), signal).open();
  const jobs = ['a', 'b', 'c'].map((id) => slot.prepare(id, open));
  const done = Promise.allSettled(jobs);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[1]?.aborted, false);
  slot.clear();
  assert.ok(signals.every((signal) => signal.aborted));
  await done;
  let adoptedSignal: AbortSignal | undefined;
  const deferred = Promise.withResolvers<StreamModule.AudioStream>();
  const ready = slot.prepare('adopted', (signal) => {
    adoptedSignal = signal;
    return deferred.promise;
  });
  const adopted = slot.take('adopted');
  slot.clear();
  assert.equal(adoptedSignal?.aborted, false);
  const stream = new streamModule.AudioStream(spec, () => Promise.resolve(spec));
  deferred.resolve(stream);
  assert.equal(await adopted, stream);
  await ready;
  stream.close();
});
await test('cancelling a playback load aborts its adopted unfinished prefetch', async (t) => {
  let requestSignal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    requestSignal = init.signal!;
    return new Promise<Response>((_resolve, reject) => {
      requestSignal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  const slot = new streamModule.PrefetchSlot();
  const spec = { url: 'https://test/audio', referer: '' };
  const ready = slot.prepare('track', (signal) =>
    new streamModule.AudioStream(spec, () => Promise.resolve(spec), signal).open(),
  );
  const controller = new AbortController();
  const adopted = slot.take('track', controller.signal)!;
  const failures = Promise.allSettled([ready, adopted]);
  slot.clear();
  assert.equal(requestSignal?.aborted, false);
  controller.abort();
  assert.equal(requestSignal?.aborted, true);
  assert.ok((await failures).every((result) => result.status === 'rejected'));
});

await test('audio resolution cancellation stops quality fallback for all providers', async (t) => {
  for (const provider of ['qq', 'netease', 'kugou'] as const) {
    const controller = new AbortController();
    let requests = 0;
    t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
      requests++;
      const signal = init.signal!;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const track = {
      provider,
      id: provider === 'kugou' ? '1234567890abcdef1234567890abcdef' : '123',
    } as OnlineTrack;
    const resolving = audioModule.resolveAudio(
      track,
      'hires',
      { cookie: '', user_id: '', device_id: '', nickname: '' },
      controller.signal,
    );
    controller.abort();
    await assert.rejects(resolving);
    assert.equal(requests, 1);
    t.mock.restoreAll();
  }
});
await test('consecutive bounded HTTP ranges reuse unfinished read-ahead', async (t) => {
  const size = 524288;
  const next = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  let requests = 0;
  const response = (index: number) =>
    new Response(Buffer.alloc(size), {
      status: 206,
      headers: { 'Content-Range': `bytes ${index * size}-${(index + 1) * size - 1}/${size * 3}` },
    });
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
    const index = Number(/^bytes=(\d+)-/.exec(new Headers(init.headers).get('Range')!)![1]) / size;
    if (index === 1) {
      requests++;
      signals.push(init.signal!);
      return next.promise;
    }
    return Promise.resolve(response(index));
  });
  const spec = { url: 'https://test/audio', referer: '' };
  const stream = await new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open();
  const server = await streamModule.StreamServer.start();
  t.after(() => server.close());
  const url = server.register(stream);
  assert.equal((await loopback(url, `bytes=0-${size - 1}`)).status, 206);
  assert.equal(signals[0]?.aborted, false);
  const following = loopback(url, `bytes=${size}-${size * 2 - 1}`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  next.resolve(response(1));
  assert.equal((await following).body.length, size);
  assert.equal(requests, 1);
  assert.equal(signals[0]?.aborted, false);
});
await test('audio stream rejects truncated or resized resources', async (t) => {
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      new Response(new Uint8Array([1]), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-9/10' },
      }),
    ),
  );
  const spec = { url: 'https://test/audio', referer: '' };
  await assert.rejects(
    new streamModule.AudioStream(spec, () => Promise.resolve(spec)).open(),
    /不完整/,
  );
});
await test('unfinished prefetch transfers to playback once and invalidated work closes', async () => {
  const spec = { url: 'https://test/a', referer: '' };
  const stream = new streamModule.AudioStream(spec, () => Promise.resolve(spec));
  const slot = new streamModule.PrefetchSlot();
  const deferred = Promise.withResolvers<StreamModule.AudioStream>();
  let opens = 0;
  const open = () => {
    opens++;
    return deferred.promise;
  };
  const prepare = slot.prepare('song:high', open);
  const duplicate = slot.prepare('song:high', open);
  const taken = slot.take('song:high');
  assert.equal(slot.take('song:high'), null);
  deferred.resolve(stream);
  assert.equal(await taken, stream);
  await Promise.all([prepare, duplicate]);
  assert.equal(opens, 1);
  let closed = false;
  stream.close = () => {
    closed = true;
  };
  const other = slot.prepare('song:hires', () => Promise.resolve(stream));
  assert.equal(slot.take('song:high'), null);
  slot.clear();
  await other;
  assert.equal(closed, true);
});
await test('nearby cache is bounded and evicts the least recently used task', async () => {
  const slot = new streamModule.PrefetchSlot();
  const closed: number[] = [];
  const open = (id: number) => () => {
    const spec = { url: 'https://test/audio', referer: '' };
    const stream = new streamModule.AudioStream(spec, () => Promise.resolve(spec));
    stream.close = () => {
      closed.push(id);
    };
    return Promise.resolve(stream);
  };
  await slot.prepare('next', open(1));
  await slot.prepare('previous', open(2));
  await slot.prepare('next', open(99));
  await slot.prepare('new', open(3));
  assert.deepEqual(closed, [2]);
  assert.equal(slot.take('previous'), null);
  const adopted = await slot.take('next');
  assert.ok(adopted);
  slot.clear();
  await Promise.resolve();
  assert.deepEqual(closed, [2, 3]);
  adopted.close();
  assert.deepEqual(closed, [2, 3, 1]);
});
await test('seeks coalesce within a session', async () => {
  const { SeekQueue } = await import('@main/online/seek.js');
  const first = Promise.withResolvers<number>();
  const calls: number[] = [];
  const queue = new SeekQueue((position) => {
    calls.push(position);
    return calls.length === 1 ? first.promise : Promise.resolve(position);
  });
  const results = [queue.request(10, 1), queue.request(20, 1), queue.request(30, 1)];
  first.resolve(10);
  assert.deepEqual(await Promise.all(results), [10, 30, 30]);
  assert.deepEqual(calls, [10, 30]);
});
await test('new session rejects obsolete seeks and proceeds without waiting for old native response', async () => {
  const { SeekQueue } = await import('@main/online/seek.js');
  const old = Promise.withResolvers<number>();
  const calls: number[][] = [];
  const queue = new SeekQueue((position, session) => {
    calls.push([position, session]);
    return session === 1 ? old.promise : Promise.resolve(position);
  });
  const first = assert.rejects(queue.request(10, 1), /STALE_SESSION/);
  const waiting = assert.rejects(queue.request(20, 1), /STALE_SESSION/);
  queue.setSession(2);
  assert.equal(await queue.request(40, 2), 40);
  await Promise.all([first, waiting]);
  await assert.rejects(queue.request(30, 1), /STALE_SESSION/);
  old.resolve(10);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    [10, 1],
    [40, 2],
  ]);
});
await test('cover sources only accept platform CDNs and pick their referer', () => {
  const qq = artworkModule.coverSource('//y.gtimg.cn/cover.jpg');
  assert.equal(qq.url.href, 'https://y.gtimg.cn/cover.jpg');
  assert.equal(qq.referer, 'https://y.qq.com/');
  assert.equal(
    artworkModule.coverSource('https://p1.music.126.net/x').referer,
    'https://music.163.com/',
  );
  assert.equal(
    artworkModule.coverSource('https://imge.kugou.com/x').referer,
    'https://www.kugou.com/',
  );
  assert.throws(() => artworkModule.coverSource('https://y.qq.com.evil.example/x'));
  assert.throws(() => artworkModule.coverSource('file:///x.jpg'));
});
await test('online cover sizes preserve smaller sources and share the original fallback', async () => {
  const { onlineArtworkCandidates } = await import('@shared/online-artwork.js');
  const cover = 'https://p1.music.126.net/cover.jpg?token=test&param=1600y800';
  assert.deepEqual(onlineArtworkCandidates(cover, 768), [
    'https://p1.music.126.net/cover.jpg?token=test&param=768y384',
    cover,
  ]);
  const small = 'https://p1.music.126.net/cover.jpg?param=200y300';
  assert.deepEqual(onlineArtworkCandidates(small, 512), [small]);
  // The largest version is the uploaded image, at most 2000 px wide with its proportions kept.
  const largestCover = 'https://p1.music.126.net/cover.jpg?token=test&imageView=&thumbnail=2000x0';
  assert.deepEqual(onlineArtworkCandidates(cover), [largestCover, cover]);
  assert.deepEqual(onlineArtworkCandidates(cover, 512, true), [
    'https://p1.music.126.net/cover.jpg?token=test&param=512y256',
    cover,
    'https://p1.music.126.net/cover.jpg?token=test&param=768y384',
    'https://p1.music.126.net/cover.jpg?token=test&param=128y64',
    largestCover,
  ]);
  assert.deepEqual(onlineArtworkCandidates('//y.gtimg.cn/cover.jpg', 128), [
    'https://y.gtimg.cn/cover.jpg',
  ]);
  const album =
    'https://y.gtimg.cn/music/photo_new/T002R800x800M000003CGKJi1WSNDC_1.jpg?token=test';
  const smallAlbum = album.replace('800x800', '150x150');
  const cardAlbum = album.replace('800x800', '500x500');
  assert.deepEqual(onlineArtworkCandidates(album, 128), [smallAlbum, album]);
  assert.deepEqual(onlineArtworkCandidates(album, 512), [cardAlbum, album]);
  const largestAlbum = album.replace('800x800', '1500x1500');
  assert.deepEqual(onlineArtworkCandidates(album), [largestAlbum, album]);
  assert.deepEqual(onlineArtworkCandidates(album, undefined, true), [
    largestAlbum,
    album,
    cardAlbum,
    smallAlbum,
  ]);
  // Offline, a card can reuse the largest version cached by the now-playing page.
  assert.deepEqual(onlineArtworkCandidates(album, 128, true), [
    smallAlbum,
    album,
    cardAlbum,
    largestAlbum,
  ]);
  assert.deepEqual(onlineArtworkCandidates(smallAlbum, 512), [smallAlbum]);
  const singer = 'https://y.gtimg.cn/music/photo_new/T001R800x800M0000025NhlN2yWrP4.jpg';
  assert.deepEqual(onlineArtworkCandidates(singer, 128), [
    singer.replace('800x800', '150x150'),
    singer,
  ]);
  const kugou = 'http://imge.kugou.com/stdmusic/600/20201102/20201102174355901229.jpg';
  assert.deepEqual(onlineArtworkCandidates(kugou, 128), [kugou.replace('/600/', '/150/'), kugou]);
  assert.deepEqual(onlineArtworkCandidates(kugou, 512), [kugou.replace('/600/', '/500/'), kugou]);
  // Kugou renders any size, so the size a URL names is no limit; covers are capped at 2000 px.
  assert.deepEqual(onlineArtworkCandidates(kugou, 768), [kugou.replace('/600/', '/800/'), kugou]);
  assert.deepEqual(onlineArtworkCandidates(kugou), [kugou.replace('/600/', '/2000/'), kugou]);
  const kugouStored = kugou.replace('/600/', '/');
  assert.deepEqual(onlineArtworkCandidates(kugouStored, 128), [
    kugou.replace('/600/', '/150/'),
    kugouStored,
  ]);
  const kgimg = 'https://imgessl.kgimg.com/stdmusic/400/20201102/20201102174355901229.jpg';
  assert.deepEqual(onlineArtworkCandidates(kgimg), [kgimg.replace('/400/', '/2000/'), kgimg]);
  assert.deepEqual(onlineArtworkCandidates(kgimg, 128), [kgimg.replace('/400/', '/150/'), kgimg]);
  const avatar = 'http://singerimg.kugou.com/uploadpic/softhead/400/20260324/1.jpg';
  assert.deepEqual(onlineArtworkCandidates(avatar, 128), [
    avatar.replace('/400/', '/150/'),
    avatar,
  ]);
  assert.deepEqual(onlineArtworkCandidates(avatar, 768), [
    avatar.replace('/400/', '/800/'),
    avatar,
  ]);
  assert.deepEqual(onlineArtworkCandidates(avatar), [avatar.replace('/400/', '/1500/'), avatar]);
  assert.deepEqual(onlineArtworkCandidates('https://music.126.net.example.com/x', 512), []);
});
await test('concurrent cover lookups share a download while offline lookups use only the disk cache', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-shared-artwork-'));
  t.after(async () => {
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    started.resolve();
    return response.promise;
  });
  const url = 'https://p1.music.126.net/cover.jpg';
  const first = artworkModule.cacheCover(directory, url, false);
  await started.promise;
  const second = artworkModule.cacheCover(directory, '//p1.music.126.net/cover.jpg', false);
  assert.deepEqual(await artworkModule.cacheCover(directory, url, true), {
    error: '封面尚未缓存',
    retryable: true,
  });
  response.resolve(new Response(Buffer.from([0xff, 0xd8, 0xff, 0x00])));
  const cached = await first;
  assert.ok('path' in cached);
  assert.deepEqual(await second, cached);
  assert.deepEqual(await artworkModule.cacheCover(directory, url, true), cached);
  assert.equal(fetch.mock.callCount(), 1);
});
await test('saving a cover removes the covers unused for longest once the cache is over its limit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-cover-limit-'));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const covers = join(directory, 'cache', 'online-covers');
  await mkdir(covers, { recursive: true });
  const url = (id: number) => `https://p1.music.126.net/${id}.jpg`;
  const name = (id: number) =>
    `${createHash('sha256')
      .update(`v2:${url(id)}`)
      .digest('hex')}.jpg`;
  // Six covers of 100 MB each, downloaded in order; the first two were shown again since.
  const record = join(directory, 'cache', 'online-covers.json');
  const key = (id: number) => name(id).slice(0, -4);
  for (let id = 1; id <= 6; id++) {
    await writeFile(join(covers, name(id)), 'x');
    const downloaded = new Date(2026, 1, id);
    // As after a virus scan, the access times say nothing.
    await fsPromises.utimes(join(covers, name(id)), new Date(2026, 1, 20 - id), downloaded);
  }
  await writeFile(
    record,
    JSON.stringify({ [key(1)]: Date.UTC(2026, 2, 1), [key(2)]: Date.UTC(2026, 2, 2) }),
  );
  const { stat, readdir: list, rename: move } = fsPromises;
  let trims = 0;
  // Windows cannot replace a file that is being read, so wait for the write before reading.
  let writes = 0;
  t.mock.method(fsPromises, 'rename', async (from: string, to: string) => {
    await move(from, to);
    if (to === record) writes++;
  });
  t.mock.method(fsPromises, 'stat', async (file: string, options: { bigint: true }) =>
    Object.assign(await stat(file, options), {
      size: BigInt(100 * 1024 ** 2),
    }),
  );
  t.mock.method(fsPromises, 'readdir', (path: string) => {
    trims++;
    return list(path);
  });
  syncBuiltinESMExports();
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response(Buffer.from([0xff, 0xd8, 0xff, 0x00]))),
  );
  const { setTimeout: timeout } = globalThis;
  let save: (() => void) | undefined;
  t.mock.method(globalThis, 'setTimeout', (run: () => void, ms?: number) => {
    if (ms === 30_000) save = run;
    return timeout(run, ms);
  });
  const written = async (count: number) => {
    for (let i = 0; i < 500 && writes < count; i++) await new Promise((next) => timeout(next, 10));
  };
  const recorded = async () =>
    JSON.parse(await readFile(record, 'utf8')) as Record<string, number | undefined>;
  const left = async () => {
    const files = await list(covers);
    return [1, 2, 3, 4, 5, 6, 7, 8].filter((id) => files.includes(name(id)));
  };

  const before = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  assert.ok('path' in (await artworkModule.cacheCover(directory, url(3), true)));
  t.mock.timers.reset();
  assert.equal(trims, 0, 'showing a cover never scans the cache');
  assert.ok('path' in (await artworkModule.cacheCover(directory, url(7), false)));
  await written(1);
  assert.deepEqual(
    await left(),
    [1, 2, 3, 7],
    'the cover on screen and the ones shown last stay, however old their files are',
  );
  assert.deepEqual(Object.keys(await recorded()).sort(), [1, 2, 3, 7].map(key).sort());
  assert.ok('path' in (await artworkModule.cacheCover(directory, url(8), false)));
  assert.equal(trims, 1, 'one more small cover does not scan again');

  // Covers shown between trims are remembered for the next launch.
  save!();
  await written(2);
  assert.ok((await recorded())[key(8)]! >= before);
});
await test('only covers that exist are recorded, and unfinished downloads survive a trim', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-cover-record-'));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const covers = join(directory, 'cache', 'online-covers');
  await mkdir(covers, { recursive: true });
  const url = (id: string) => `https://p1.music.126.net/${id}.jpg`;
  const key = (id: string) =>
    createHash('sha256')
      .update(`v2:${url(id)}`)
      .digest('hex');
  let found = false;
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      found
        ? new Response(Buffer.from([0xff, 0xd8, 0xff, 0x00]))
        : new Response(null, { status: 404 }),
    ),
  );
  assert.ok('error' in (await artworkModule.cacheCover(directory, url('offline'), true)));
  assert.ok('error' in (await artworkModule.cacheCover(directory, url('missing'), false)));

  // Both files look old; only the first belongs to a cover requested since launch.
  const downloading = key('missing') + '.jpg.1.tmp';
  const abandoned = key('crashed') + '.jpg.2.tmp';
  for (const file of [downloading, abandoned]) {
    await writeFile(join(covers, file), 'x');
    await fsPromises.utimes(join(covers, file), 1, 1);
  }
  const { stat } = fsPromises;
  t.mock.method(fsPromises, 'stat', async (file: string, options: { bigint: true }) =>
    Object.assign(await stat(file, options), {
      size: BigInt(400 * 1024 ** 2),
    }),
  );
  syncBuiltinESMExports();
  found = true;
  assert.ok('path' in (await artworkModule.cacheCover(directory, url('found'), false)));
  for (let i = 0; i < 100 && (await readdir(covers)).includes(abandoned); i++)
    await new Promise((next) => setTimeout(next, 10));
  assert.deepEqual((await readdir(covers)).sort(), [downloading, key('found') + '.jpg'].sort());
  await closeCovers(directory);
  const record = await readFile(join(directory, 'cache', 'online-covers.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(record) as object), [key('found')]);
});
await test('closing brings covers back under the limit, keeping the ones shown last', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-cover-close-'));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  });
  const folder = 'online-video-covers';
  const videos = join(directory, 'cache', folder);
  await mkdir(videos, { recursive: true });
  const { stat, readdir: list } = fsPromises;
  let scans = 0;
  // Every video counts as 50 MB, so the folder may keep three.
  t.mock.method(fsPromises, 'stat', async (file: string, options: { bigint: true }) =>
    Object.assign(await stat(file, options), { size: BigInt(50 * 1024 ** 2) }),
  );
  t.mock.method(fsPromises, 'readdir', (path: string) => {
    scans++;
    return list(path);
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2100, 0, 1) });
  const show = (id: number) => {
    t.mock.timers.tick(1000);
    recordCover(directory, folder, `qq-${id}.mp4`);
  };
  for (let id = 1; id <= 6; id++) {
    await writeFile(join(videos, `qq-${id}.mp4`), 'x');
    show(id);
  }
  await closeCovers(directory);
  assert.equal(scans, 0, 'closing scans nothing when no cover was saved');
  for (let id = 1; id <= 6; id++) show(id);
  coverSaved(directory, folder, 50 * 1024 ** 2);
  show(1);
  await closeCovers(directory);
  assert.deepEqual((await list(videos)).sort(), ['qq-1.mp4', 'qq-5.mp4', 'qq-6.mp4']);
});
await test('video covers and thumbnails have limits of their own', async (t) => {
  const { cacheVideoCover } = await import('@main/online/video-artwork.js');
  const directory = await mkdtemp(join(tmpdir(), 'cerise-cover-kinds-'));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const videos = join(directory, 'cache', 'online-video-covers');
  const thumbnails = join(directory, 'cache', 'cover-thumbnails');
  const seed = async (folder: string, names: string[]) => {
    await mkdir(folder, { recursive: true });
    for (const [index, name] of names.entries()) {
      await writeFile(join(folder, name), 'x');
      await fsPromises.utimes(join(folder, name), 1, new Date(2026, 1, index + 1));
    }
  };
  // Every file counts as 50 MB, so each folder may keep three.
  await seed(videos, ['qq-B.mp4', 'qq-A.mp4', 'kugou-1.mp4', 'kugou-2.mp4', 'kugou-3.mp4']);
  // One video can serve as the portrait and the square cover; only the portrait of A was shown.
  for (const id of ['A', 'B'])
    await fsPromises.link(join(videos, `qq-${id}.mp4`), join(videos, `qq-${id}-square.mp4`));
  await writeFile(
    `${videos}.json`,
    JSON.stringify({ 'qq-A': Date.UTC(2026, 5, 1), 'kugou-3': 'damaged' }),
  );
  await writeFile(`${thumbnails}.json`, 'null');
  await seed(thumbnails, [
    'old.thumb-128.jpg',
    'old.thumb-512.jpg',
    'shown.thumb-128.jpg',
    'c.thumb-128.jpg',
    'd.thumb-128.jpg',
  ]);
  const { stat } = fsPromises;
  t.mock.method(fsPromises, 'stat', async (file: string, options: { bigint: true }) =>
    Object.assign(await stat(file, options), {
      size: BigInt(50 * 1024 ** 2),
    }),
  );
  syncBuiltinESMExports();
  t.mock.method(globalThis, 'fetch', (address: string) =>
    new URL(address).hostname === 'kmrcdn.service.kugou.com'
      ? reply({
          status: 1,
          data: [{ dycover: { h264_url: 'http://kgv.stream.tencentmusic.com/kg.mp4' } }],
        })
      : Promise.resolve(new Response(Buffer.from('000000186674797069736f6d', 'hex'))),
  );
  const credentials = () =>
    Promise.resolve({ cookie: '', user_id: '', nickname: '', device_id: 'test' });
  const writes: string[] = [];
  const { writeFile: write } = fsPromises;
  t.mock.method(fsPromises, 'writeFile', (...args: Parameters<typeof write>) => {
    if (typeof args[0] === 'string' && args[0].endsWith('.json.tmp'))
      writes.push(basename(args[0]));
    return write(...args);
  });
  syncBuiltinESMExports();
  assert.ok(await cacheVideoCover(directory, 'kugou', '4', 'portrait', credentials));
  recordCover(directory, 'cover-thumbnails', join(thumbnails, 'shown.thumb-128.jpg'));
  assert.equal((await readdir(thumbnails)).length, 5, 'thumbnails are trimmed only on closing');
  await closeCovers(directory + sep);
  assert.deepEqual(
    (await readdir(videos)).sort(),
    ['kugou-3.mp4', 'kugou-4.mp4', 'qq-A-square.mp4', 'qq-A.mp4'],
    'links to one video count once, and stay or go together',
  );
  const record = JSON.parse(await readFile(`${videos}.json`, 'utf8')) as object;
  assert.deepEqual(Object.keys(record).sort(), ['kugou-4', 'qq-A'], 'a damaged time is dropped');
  assert.deepEqual((await readdir(thumbnails)).sort(), [
    'c.thumb-128.jpg',
    'd.thumb-128.jpg',
    'shown.thumb-128.jpg',
  ]);
  assert.deepEqual(
    writes.sort(),
    ['cover-thumbnails.json.tmp', 'online-video-covers.json.tmp', 'online-video-covers.json.tmp'],
    'each trim, on saving and on closing, records what was shown once',
  );

  // Clearing the folder by hand leaves nothing to trim.
  const warnings = t.mock.method(console, 'warn', () => {});
  await rm(thumbnails, { recursive: true });
  await closeCovers(directory);
  assert.equal(warnings.mock.callCount(), 0);
});
await test('QQ artwork uses pmid independently of the navigable album ID', () => {
  const song = catalogModule.track('qq', {
    mid: '000sJhK10Lgvkd',
    album: { mid: '', pmid: '0030lak94GN5Ad_0' },
  });
  assert.equal(song.album_id, '');
  assert.equal(
    song.cover,
    'https://y.gtimg.cn/music/photo_new/T002R800x800M0000030lak94GN5Ad_0.jpg',
  );
  assert.equal(
    catalogModule.track('qq', { mid: 'song', album: { mid: 'album' } }).cover,
    'https://y.gtimg.cn/music/photo_new/T002R800x800M000album.jpg',
  );
});
await test('track refresh resolves exact identities and rejects missing platform metadata', async (t) => {
  const credentials = { cookie: '', user_id: '', nickname: '', device_id: '' };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint.includes('163.com'))
      return reply({
        code: 200,
        songs: [
          {
            id: 185790,
            name: 'New title',
            al: { id: 1, picUrl: 'https://p3.music.126.net/new.jpg' },
          },
        ],
      });
    return reply({
      code: 0,
      req_0: {
        code: 0,
        data: {
          track_info: {
            mid: 'song',
            title: 'QQ title',
            album: { mid: '', pmid: 'picture' },
          },
        },
      },
    });
  });
  const netease = await catalogModule.refreshTrack({ ...fallbackTrack, id: '185790' }, credentials);
  assert.equal(netease.title, 'New title');
  assert.equal(netease.cover, 'https://p3.music.126.net/new.jpg');
  const qq = await catalogModule.refreshTrack(
    { ...fallbackTrack, provider: 'qq', id: 'song' },
    credentials,
  );
  assert.equal(qq.cover, 'https://y.gtimg.cn/music/photo_new/T002R800x800M000picture.jpg');
  await assert.rejects(
    catalogModule.refreshTrack({ ...fallbackTrack, provider: 'qq', id: 'missing' }, credentials),
    /有效信息/,
  );
  await assert.rejects(
    catalogModule.refreshTrack({ ...fallbackTrack, id: 'missing' }, credentials),
    /有效信息/,
  );
});
await test('oversized Netease artwork shrinks to the byte limit and caches by original URL', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-artwork-'));
  t.after(async () => {
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const limit = 5 * 1024 * 1024;
  const image = Buffer.alloc(limit);
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    requests.push(endpoint.href);
    if (requests.length === 1)
      return Promise.resolve(
        new Response(null, { headers: { 'Content-Length': String(limit + 1) } }),
      );
    if (requests.length === 2) return Promise.resolve(new Response(Buffer.alloc(limit + 1)));
    return Promise.resolve(new Response(image));
  });
  const url = 'https://p3.music.126.net/cover.jpg?token=preserved&param=1500y3000';
  const result = await artworkModule.cacheCover(directory, url, false);
  assert.ok('path' in result);
  assert.deepEqual(await readFile(join(directory, result.path)), image);
  assert.equal(requests.length, 3);
  const firstSize = Number(new URL(requests[1]!).searchParams.get('param')!.split('y')[0]);
  const secondSize = Number(new URL(requests[2]!).searchParams.get('param')!.split('y')[0]);
  assert.ok(secondSize < firstSize);
  assert.equal(new URL(requests[1]!).searchParams.get('param'), '1350y2700');
  assert.equal(new URL(requests[2]!).searchParams.get('token'), 'preserved');
  assert.deepEqual(await artworkModule.cacheCover(directory, url, true), result);
  assert.equal(requests.length, 3);
});
await test('oversized originals step down from their real dimensions to the clearest served size', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-artwork-'));
  t.after(async () => {
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const png = Buffer.alloc(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  png.writeUInt32BE(3000, 16);
  png.writeUInt32BE(2000, 20);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x05, 0xdc, 0x05, 0xdc]);
  const small = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    requests.push(endpoint.href);
    if (requests.length === 1)
      return Promise.resolve(new Response(png, { headers: { 'Content-Length': '20000000' } }));
    if (requests.length === 3)
      return Promise.resolve(new Response(jpeg, { headers: { 'Content-Length': '6000000' } }));
    return Promise.resolve(new Response(small));
  });
  const netease = await artworkModule.cacheCover(
    directory,
    'https://p3.music.126.net/upload.png',
    false,
  );
  assert.ok('path' in netease);
  // A 3000x2000 upload keeps its aspect ratio instead of being cropped square.
  assert.equal(new URL(requests[1]!).searchParams.get('param'), '1459y973');
  const qq = await artworkModule.cacheCover(
    directory,
    'https://y.gtimg.cn/music/photo_new/T002R1500x1500M000003CGKJi1WSNDC.jpg',
    false,
  );
  assert.ok('path' in qq);
  // QQ serves fixed sizes, so a 1332 px target becomes its 1200 px version.
  assert.equal(
    requests[3],
    'https://y.gtimg.cn/music/photo_new/T002R1200x1200M000003CGKJi1WSNDC.jpg',
  );
});
await test('oversized artwork without readable dimensions never asks for a larger size', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-artwork-'));
  t.after(async () => {
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const small = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const webp = Buffer.from('RIFF0000WEBPVP8 ', 'latin1');
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    requests.push(endpoint.href);
    if (requests.length === 1)
      // The body never ends: reading past the WebP header would hang the test.
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(webp);
            },
          }),
          { headers: { 'Content-Length': '20000000' } },
        ),
      );
    if (requests.length === 3)
      return Promise.resolve(new Response(null, { headers: { 'Content-Length': '6000000' } }));
    return Promise.resolve(new Response(small));
  });
  assert.ok(
    'path' in (await artworkModule.cacheCover(directory, 'https://p3.music.126.net/a.webp', false)),
  );
  assert.equal(new URL(requests[1]!).searchParams.get('param'), '996y996');
  const qq = 'https://y.gtimg.cn/music/photo_new/T002R800x800M000003CGKJi1WSNDC.jpg';
  assert.ok('path' in (await artworkModule.cacheCover(directory, qq, false)));
  assert.equal(requests[3], qq.replace('800x800', '500x500'));
});
await test('artwork within the limit keeps its original bytes and failed resizing stays retryable', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-artwork-'));
  t.after(async () => {
    await closeCovers(directory);
    await rm(directory, { recursive: true, force: true });
  });
  const image = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => {
    calls++;
    if (calls === 1) return Promise.resolve(new Response(image));
    // Both discarded bodies lose their connection while being cancelled. The oversized one is read
    // only as far as its JPEG frame header.
    const dropped = () =>
      new ReadableStream({
        start(controller) {
          if (calls === 2)
            controller.enqueue(
              new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xb8, 0x0b, 0xb8]),
            );
        },
        cancel() {
          throw new TypeError('terminated');
        },
      });
    if (calls === 2)
      return Promise.resolve(new Response(dropped(), { headers: { 'Content-Length': '6000000' } }));
    return Promise.resolve(new Response(dropped(), { status: 503 }));
  });
  const original = await artworkModule.cacheCover(
    directory,
    'https://p3.music.126.net/small.jpg',
    false,
  );
  assert.ok('path' in original);
  assert.deepEqual(await readFile(join(directory, original.path)), image);
  assert.equal(calls, 1);
  assert.deepEqual(
    await artworkModule.cacheCover(directory, 'https://p3.music.126.net/large.jpg', false),
    {
      error: '无法读取封面（HTTP 503）',
      retryable: true,
    },
  );
});
await test('artist playback continues from the loaded page and keeps the complete song order', async (t) => {
  const renderer = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@/'))
        return next(
          pathToFileURL(resolve('src/renderer/src', specifier.slice(2) + '.ts')).href,
          context,
        );
      return next(specifier, context);
    },
  });
  t.after(() => renderer.deregister());
  const { fetchAllArtistSongs, onlineMusicService } = (await import(
    pathToFileURL(resolve('src/renderer/src/features/online-music/onlineMusicService.ts')).href
  )) as {
    fetchAllArtistSongs: (
      provider: MusicProvider,
      id: string,
      loaded: OnlinePage<OnlineTrack> & { page: number },
    ) => Promise<OnlineTrack[]>;
    onlineMusicService: {
      artistSongs: (
        provider: MusicProvider,
        id: string,
        page: number,
      ) => Promise<OnlinePage<OnlineTrack>>;
    };
  };
  const credentials = { cookie: '', user_id: '', nickname: '', device_id: 'test' };
  const pages: number[] = [];
  let fail = false;
  t.mock.method(globalThis, 'fetch', (address: string) => {
    assert.equal(new URL(address).pathname, '/eapi/v1/artist/songs');
    const page = pages.at(-1);
    if (page === 3 && fail) throw new Error('page 3 failed');
    const songs = (page === 2 ? [2, 3] : [4]).map((id) => ({ id, name: `Song ${id}` }));
    return reply({ code: 200, more: page === 2, songs });
  });
  t.mock.method(
    onlineMusicService,
    'artistSongs',
    (provider: MusicProvider, id: string, page: number) => {
      pages.push(page);
      return catalogModule.catalog('artistSongs', provider, id, page, credentials);
    },
  );
  const loaded = {
    items: [1, 2].map((id) => catalogModule.track('netease', { id, name: `Song ${id}` })),
    has_more: true,
    page: 1,
  };
  const songs = await fetchAllArtistSongs('netease', '42', loaded);
  assert.deepEqual(
    songs.map((song) => song.id),
    ['1', '2', '3', '4'],
  );
  assert.deepEqual(pages, [2, 3]);

  fail = true;
  await assert.rejects(fetchAllArtistSongs('netease', '42', loaded), /page 3 failed/);
});
await test('playlist pages load in bounded parallel batches without partial results', async () => {
  let active = 0;
  let peak = 0;
  const track = (id: number) => ({ provider: 'qq', id: String(id) }) as OnlineTrack;
  const result = await catalogModule.collectPlaylistPages(async (page) => {
    peak = Math.max(peak, ++active);
    await new Promise((done) => setTimeout(done, 8 - page));
    active--;
    return { items: [track(page)], has_more: page < 7 };
  }, 350);
  assert.deepEqual(
    result.map((x) => x.id),
    ['1', '2', '3', '4', '5', '6', '7'],
  );
  assert.ok(peak <= 3);
  await assert.rejects(
    catalogModule.collectPlaylistPages((page) =>
      page === 3
        ? Promise.reject(new Error('page 3 failed'))
        : Promise.resolve({ items: [track(page)], has_more: true }),
    ),
    /page 3 failed/,
  );
  await assert.rejects(
    catalogModule.collectPlaylistPages(() => Promise.resolve({ items: [], has_more: true })),
    /分页/,
  );
});
await test('Kugou Hi-Res uses its distinct resource hash and actual format', async (t) => {
  const hash = '1234567890abcdef1234567890abcdef';
  let volume: Json = '-19.2';
  let volumePeak: Json = '-4.4';
  const song = {
    provider: 'kugou',
    id: 'abcdef1234567890abcdef1234567890',
    media_id: '12',
    album_id: '34',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 10,
  } as OnlineTrack;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const address = new URL(input instanceof Request ? input.url : String(input));
    if (address.pathname === '/v2/get_res_privilege/lite')
      return reply({
        data: [
          {
            relate_goods: [
              { level: 5, quality: 'flac', hash: 'other' },
              { level: 6, quality: 'high', hash },
            ],
          },
        ],
      });
    assert.equal(address.searchParams.get('hash'), hash);
    assert.equal(address.searchParams.get('quality'), 'high');
    return reply({
      data: {
        url: ['https://test/hires.flac'],
        extName: 'flac',
        hash,
        is_trial: 0,
        timeLength: 10,
        volume,
        volume_peak: volumePeak,
        volume_gain: 2.2,
      },
    });
  });
  const c = {
    cookie: '',
    user_id: '',
    nickname: '',
    device_id: 'device',
  };
  const spec = await audioModule.resolveAudio(song, 'hires', c);
  assert.equal(spec.quality, 'hires');
  assert.deepEqual(spec.loudness, { lufs: -19.2, peak: 10 ** (-4.4 / 20) });
  volumePeak = 0;
  assert.deepEqual((await audioModule.resolveAudio(song, 'hires', c)).loudness, {
    lufs: -19.2,
    peak: 1,
  });
  volume = 0;
  assert.equal((await audioModule.resolveAudio(song, 'hires', c)).loudness, undefined);
});

await test('request failures are not reported as a missing account or a restricted song', async (t) => {
  const { parseError } = await import('@shared/errors.js');
  const c = { cookie: '', user_id: '1', nickname: '', device_id: 'device' };
  const song = {
    provider: 'kugou',
    id: 'abcdef1234567890abcdef1234567890',
    media_id: '',
    album_id: '',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    cover: '',
    duration: 10,
  } as OnlineTrack;
  let respond: (address: URL) => Response;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) =>
    Promise.resolve(respond(new URL(input instanceof Request ? input.url : String(input)))),
  );
  const failure = (work: Promise<unknown>) => work.then(() => assert.fail(), parseError);
  const playlists = () => failure(catalogModule.catalog('playlists', 'qq', '', 1, c));
  const audio = () => failure(audioModule.resolveAudio(song, 'hires', c));
  const limited = { codes: ['RATE_LIMITED'], text: '平台请求失败（HTTP 429）' };
  const unavailable = { codes: [], text: '平台请求失败（HTTP 503）' };

  respond = () => new Response(null, { status: 429 });
  assert.deepEqual(await playlists(), limited);
  assert.deepEqual(await audio(), limited);
  respond = () => new Response(null, { status: 503 });
  assert.deepEqual(await playlists(), unavailable);
  assert.deepEqual(await audio(), unavailable);

  // One limited endpoint explains the failure better than its failing alternatives.
  for (const host of ['u.y.qq.com', 'c.y.qq.com']) {
    respond = (address) => new Response(null, { status: address.hostname === host ? 429 : 503 });
    assert.deepEqual(await playlists(), limited);
  }

  // The fallback endpoint reports its limit in the body of a successful response.
  respond = (address) =>
    address.hostname === 'c.y.qq.com'
      ? Response.json({ code: 429 })
      : new Response(null, { status: 503 });
  assert.deepEqual((await playlists()).codes, ['RATE_LIMITED']);

  for (const status of [0, 1]) {
    respond = () => Response.json({ status, error_code: 429 });
    assert.deepEqual((await audio()).codes, ['RATE_LIMITED']);
  }
  for (const body of [{}, { status: 0, error_code: 20028 }]) {
    respond = () => Response.json(body);
    assert.deepEqual((await audio()).codes, [], 'an unreadable answer says nothing about rights');
  }
  // The lowest quality decides: refused without audio is a restriction, unanswered is not.
  const lowest = (address: URL) => address.searchParams.get('quality') === '128';
  respond = (address) =>
    lowest(address) ? Response.json({ status: 2 }) : new Response(null, { status: 503 });
  assert.deepEqual((await audio()).codes, ['AUDIO_RESTRICTED']);
  respond = (address) =>
    lowest(address) ? new Response(null, { status: 503 }) : Response.json({ status: 2 });
  assert.deepEqual(await audio(), unavailable);
});

await test('Kugou and NetEase distinguish failed quality requests from ordinary fallback', async (t) => {
  const c = { cookie: '', user_id: '', nickname: '', device_id: 'device' };
  const song = {
    ...fallbackTrack,
    provider: 'kugou' as const,
    id: 'abcdef1234567890abcdef1234567890',
  };
  let failed = true;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.searchParams.get('quality') === 'flac')
      return failed ? Promise.resolve(new Response(null, { status: 503 })) : reply({ status: 2 });
    return reply({
      status: 1,
      data: { url: ['https://test/test.mp3'], extName: 'mp3', bitRate: 320 },
    });
  });
  assert.equal((await audioModule.resolveAudio(song, 'lossless', c)).temporaryFallback, true);
  failed = false;
  assert.equal((await audioModule.resolveAudio(song, 'lossless', c)).temporaryFallback, false);
  const ne = { ...song, provider: 'netease' as const, id: '123' };
  let first = true;
  t.mock.method(globalThis, 'fetch', () => {
    if (first) {
      first = false;
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    return reply({
      code: 200,
      data: [
        {
          code: 200,
          url: 'https://test/test.flac',
          level: 'lossless',
          type: 'flac',
          freeTrialInfo: null,
        },
      ],
    });
  });
  assert.equal((await audioModule.resolveAudio(ne, 'hires', c)).temporaryFallback, true);
  assert.equal((await audioModule.resolveAudio(ne, 'hires', c)).temporaryFallback, false);
});
await test('gapless backend replaces mismatched online streams and reuses matching requests', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cerise-gapless-backend-'));
  const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: directory });
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  let sourceRequests = 0;
  let resolutions = 0;
  const measuredFallback = Promise.withResolvers<unknown>();
  const autoMixMeasurements = new Map<string, PromiseWithResolvers<void>>([
    ['online://netease/mix-current', Promise.withResolvers<void>()],
    ['online://kugou/mix-next', Promise.withResolvers<void>()],
  ]);
  const platformLoudness = { lufs: -9, peak: 1 };
  let emitCore: (name: string, payload: unknown) => void = () => {};
  const dolbyQuality = audioModule.dolbySourceQuality;
  // The platform may return fewer candidates once one has failed.
  let dolbyPrefixes = ['D003', 'D001'];
  let rejectDolby = true;
  let playbackError: Error | undefined;
  let dolbyOffline = false;
  let resolutionError: Error | undefined;
  let beforeResolution: (() => Promise<unknown>) | undefined;
  let loginAt = 0;
  let playbackStatus = 'playing';
  let chosenFolder = '';
  let probes = 0;
  const forwarded: Array<{ name: string; payload: unknown }> = [];
  const bindings = {
    app: { isPackaged: true, getPath: () => directory },
    BrowserWindow: {
      getAllWindows: () => [
        {
          webContents: {
            send: (_channel: string, message: { name: string; payload: unknown }) =>
              forwarded.push(message),
          },
        },
      ],
      fromWebContents: () => ({
        webContents: {
          send: (_channel: string, message: { name: string; payload: unknown }) =>
            forwarded.push(message),
        },
      }),
    },
    dialog: {
      showOpenDialog: () =>
        Promise.resolve({ canceled: !chosenFolder, filePaths: chosenFolder ? [chosenFolder] : [] }),
    },
    net: { isOnline: () => !(resolutionError instanceof TypeError) },
    safeStorage: {},
    session: {},
    protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {}, unhandle: () => {} },
    ipcMain: {
      handle: (name: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) =>
        handlers.set(name, handler),
      removeHandler: () => {},
    },
    LocalCore: class {
      volumeBalance = true;
      constructor(_executable: string, _data: string, emit: typeof emitCore) {
        emitCore = emit;
      }
      invoke(method: string, args: Record<string, unknown>) {
        calls.push({ method, args });
        if (method === 'loudness.get') return Promise.resolve({ measured: false });
        if (method === 'loudness.measure') {
          measuredFallback.resolve(args['key']);
          autoMixMeasurements.get(String(args['key']).split('#', 1)[0]!)?.resolve();
        }
        if (method === 'audio.beginLoad') return Promise.resolve(4);
        if (method === 'audio.snapshot') {
          const playing = calls.findLast((call) => call.method === 'audio.play')?.args;
          return Promise.resolve({
            session_id: playing?.['session'],
            path: playing?.['identity'],
            position: 2,
            status: playbackStatus,
          });
        }
        if (method === 'audio.play' && playbackError) {
          const failure = playbackError;
          playbackError = undefined;
          return Promise.reject(failure);
        }
        if (method === 'audio.play' && args['quality'] === dolbyQuality && rejectDolby) {
          dolbyPrefixes = ['D001'];
          return Promise.reject(new Error('DECODE: Cannot decode Dolby test stream'));
        }
        // The first probed Dolby candidate has a corrupt container.
        if (method === 'stream.details' && ++probes === 1)
          return Promise.reject(new Error('Invalid data found when processing input'));
        if (method === 'stream.details')
          return Promise.resolve({
            size: 3,
            duration: 1,
            bitrate: 320,
            sample_rate: 48000,
            channels: 2,
            bit_depth: 0,
            dolby_joc: false,
          });
        return Promise.resolve(true);
      }
      close() {
        return Promise.resolve();
      }
    },
    localExecutable: () => 'unused',
    resolveAudio: async (track: OnlineTrack) => {
      const signature = ++resolutions;
      await beforeResolution?.();
      if (resolutionError) throw resolutionError;
      if (track.id === 'repeat-recheck')
        return { ...spec, quality: loginAt ? 'AAC · 96 kbps' : spec.quality };
      return {
        url: `https://audio.test/${track.id}?signature=${signature}`,
        referer: '',
        quality: 'high',
        ...((track.id === 'gapless-a' ||
          autoMixMeasurements.has(`online://${track.provider}/${track.id}`)) && {
          loudness: platformLoudness,
        }),
      };
    },
    resolveDolbyAudio: (track: OnlineTrack) =>
      dolbyOffline
        ? Promise.reject(new Error('temporary Dolby timeout'))
        : Promise.resolve(
            dolbyPrefixes.map((prefix) => ({
              url: `https://audio.test/${prefix}${track.id}.mp4`,
              referer: '',
              quality: dolbyQuality,
            })),
          ),
    dolbySourceQuality: dolbyQuality,
    dolbyCandidateFile: audioModule.dolbyCandidateFile,
    dolbyCandidateKey: audioModule.dolbyCandidateKey,
    MixAnalyzer: class {
      analyze() {
        return Promise.resolve({
          version: 1,
          start: 0,
          end: 0,
          valid_start: 0,
          valid_end: 0,
          beats: [],
          downbeats: [],
          anchors: [],
          rms: [],
          pulse: [],
          vocal_ratio: [],
        });
      }
    },
    cacheCover: () => Promise.resolve(null),
    loadWithFallback: (track: OnlineTrack, options: { load: (track: OnlineTrack) => unknown }) => {
      sourceRequests++;
      return options.load(track);
    },
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  globals['__gaplessBackend'] = bindings;
  const mocked = new Map([
    [
      'electron',
      ['app', 'BrowserWindow', 'dialog', 'net', 'protocol', 'ipcMain', 'safeStorage', 'session'],
    ],
    ['@main/local-core.js', ['LocalCore', 'localExecutable']],
    [
      '@main/online/audio.js',
      [
        'resolveAudio',
        'resolveDolbyAudio',
        'dolbyCandidateFile',
        'dolbyCandidateKey',
        'dolbySourceQuality',
      ],
    ],
    ['@main/online/artwork.js', ['cacheCover']],
    ['@main/online/fallback.js', ['loadWithFallback']],
    ['@main/automix/analyzer.js', ['MixAnalyzer']],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const names = mocked.get(specifier);
      return names
        ? {
            url: `data:text/javascript,${encodeURIComponent(names.map((name) => `export const ${name} = globalThis.__gaplessBackend.${name};`).join('\n'))}`,
            shortCircuit: true,
          }
        : next(specifier, context);
    },
  });
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Length': '3' } }),
    ),
  );
  const module = (await import(
    pathToFileURL(resolve('src/main/local-backend.ts')).href
  )) as typeof BackendModule;
  const { AudioFileCache } = await import('@main/online/audio-cache.js');
  const disk = new AudioFileCache(join(directory, 'local-music', 'audio-cache'));
  const offlineTrack = { ...fallbackTrack, id: 'offline-recheck', cover: '' };
  const spec = {
    url: 'https://audio.test/fallback.mp3',
    referer: '',
    quality: 'MP3 · 128 kbps',
    temporaryFallback: true,
  };
  const seedFallback = async (track: OnlineTrack) => {
    const key = disk.key(`online://${track.provider}/${track.id}`, 'high', false, 'tester');
    const stream = await new streamModule.AudioStream(
      spec,
      () => Promise.resolve(spec),
      undefined,
      disk,
      key,
    ).open();
    try {
      return await stream.materialize();
    } finally {
      stream.close();
    }
  };
  const localPath = await seedFallback(offlineTrack);
  const repeated = { ...offlineTrack, id: 'repeat-recheck' };
  const repeatedPath = await seedFallback(repeated);
  const slowNext = { ...offlineTrack, id: 'slow-next' };
  const slowManual = { ...offlineTrack, id: 'slow-manual' };
  await seedFallback(slowNext);
  await seedFallback(slowManual);
  const manualUpgrade = { ...offlineTrack, id: 'manual-upgrade' };
  const manualTimeout = { ...offlineTrack, id: 'manual-timeout' };
  const nextUpgrade = { ...offlineTrack, id: 'next-upgrade' };
  const cancelledUpgrade = { ...offlineTrack, id: 'cancelled-upgrade' };
  for (const track of [manualUpgrade, manualTimeout, nextUpgrade, cancelledUpgrade])
    await seedFallback(track);
  const damagedTrack = { ...offlineTrack, id: 'damaged-fallback' };
  const damagedPath = await seedFallback(damagedTrack);
  const testAccounts = {
    accounts: () =>
      Promise.resolve(
        ['qq', 'netease', 'kugou'].map((provider) => ({
          provider,
          user_id: 'tester',
          loginAt,
          expired: false,
        })),
      ),
    withSession: (_provider: string, operation: (credentials: object) => unknown) => operation({}),
    catalogCredentials: () => Promise.resolve({}),
  } as unknown as Parameters<typeof module.setupLocalBackend>[0];
  let backend = await module.setupLocalBackend(testAccounts);
  t.after(async () => {
    await backend.close();
    hooks.deregister();
    delete globals['__gaplessBackend'];
    if (descriptor) Object.defineProperty(process, 'resourcesPath', descriptor);
    else Reflect.deleteProperty(process, 'resourcesPath');
    await rm(directory, { recursive: true, force: true });
  });
  const frame = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame } };
  const prefetch = handlers.get('online:prefetch')!;
  let invoke = handlers.get('local:invoke')!;
  const a = { ...fallbackTrack, id: 'gapless-a', cover: 'https://p1.music.126.net/gapless-a.jpg' };
  const b = { ...fallbackTrack, id: 'gapless-b', cover: '' };
  await prefetch(event, a, 'high', false);
  await prefetch(event, a, 'high', false);
  assert.equal(sourceRequests, 1, 'readiness checks must reuse the cached online source');
  const announced = (track: OnlineTrack) =>
    forwarded.findLast(
      ({ name, payload }) =>
        name === 'audio:prepared' &&
        (payload as PreparedAudio).path === `online://${track.provider}/${track.id}`,
    )?.payload as PreparedAudio | undefined;
  assert.equal(announced(a)?.quality, 'high', 'the renderer learns the quality ahead of playback');
  const preparations = calls.filter((call) => call.method === 'audio.prepare');
  assert.equal(preparations.length, 2);
  assert.equal(preparations[0]!.args['path'], preparations[1]!.args['path']);
  const args = (track: OnlineTrack, token: string) => ({
    song: {
      path: `online://${track.provider}/${track.id}`,
      cover_path: track.cover || null,
      online: track,
    },
    session: 1,
    token,
    quality: 'high',
    autoSwitchSource: false,
  });
  assert.equal(await invoke(event, 'audio.queueNext', args(a, 'a')), true);
  const first = calls.findLast((call) => call.method === 'audio.queueNext')!.args;
  assert.deepEqual(first['platform_loudness'], platformLoudness);
  assert.ok(!calls.some((call) => call.method.startsWith('loudness.')));
  assert.equal(await invoke(event, 'audio.queueNext', args(a, 'a')), true);
  assert.equal(
    calls.findLast((call) => call.method === 'audio.queueNext')!.args['path'],
    first['path'],
  );
  await prefetch(event, b, 'high', false);
  // Reusing a token for another identity must still replace the audio resource.
  assert.equal(await invoke(event, 'audio.queueNext', args(b, 'a')), true);
  const second = calls.findLast((call) => call.method === 'audio.queueNext')!.args;
  assert.notEqual(second['path'], first['path']);
  assert.equal(second['identity'], `online://${b.provider}/${b.id}`);
  assert.equal(second['platform_loudness'], undefined);
  assert.equal(await measuredFallback.promise, second['loudness_key']);
  assert.ok(calls.some((call) => call.method === 'audio.queueNext' && call.args['path'] === ''));
  const beforeSettings = calls.filter((call) => call.method === 'audio.queueNext').length;
  await invoke(event, 'audio.setCrossfade', { seconds: 8 });
  assert.equal(calls.findLast((call) => call.method === 'audio.setCrossfade')!.args['seconds'], 8);
  assert.equal(calls.filter((call) => call.method === 'audio.queueNext').length, beforeSettings);
  const beforeCancel = calls.filter((call) => call.method === 'audio.queueNext').length;
  await invoke(event, 'audio.queueNext', { song: null, session: 1, token: '' });
  assert.equal(
    calls.filter((call) => call.method === 'audio.queueNext').length,
    beforeCancel + 1,
    'cancellation sends exactly one native command',
  );
  // A crossfade tail keeps reading its loopback stream until native retires its deck.
  const status = (url: string) =>
    new Promise<number>((done, fail) => {
      get(url, (response) => {
        response.resume();
        done(response.statusCode ?? 0);
      }).on('error', fail);
    });
  const queuedPath = () =>
    calls.findLast((call) => call.method === 'audio.queueNext')!.args['path'] as string;
  await prefetch(event, a, 'high', false);
  assert.equal(await invoke(event, 'audio.queueNext', args(a, 'tail-a')), true);
  const outgoing = queuedPath();
  const queuedMetadata = calls.findLast((call) => call.method === 'audio.queueNext')!.args[
    'metadata'
  ] as Record<string, unknown>;
  assert.equal(queuedMetadata['cover_path'], null, 'native receives null when cover is not cached');
  emitCore('audio:advanced', {
    token: 'tail-a',
    session_id: 2,
    previous_session: 1,
    position: 0,
    metadata: queuedMetadata,
  });
  const advancedEvent = forwarded.findLast((item) => item.name === 'audio:advanced')?.payload as {
    metadata?: { cover_path?: string | null };
  };
  assert.equal(
    advancedEvent?.metadata?.cover_path,
    a.cover,
    'renderer receives the original online cover URL rather than native SMTC cover_path',
  );
  await prefetch(event, b, 'high', false);
  assert.equal(await invoke(event, 'audio.queueNext', { ...args(b, 'tail-b'), session: 2 }), true);
  const incoming = queuedPath();
  emitCore('audio:advanced', { token: 'tail-b', session_id: 3, previous_session: 2, position: 0 });
  assert.equal(await status(outgoing), 200, 'advancing must not close the fading track');
  emitCore('audio:retired', {});
  assert.equal(await status(outgoing), 404, 'retirement releases the outgoing stream');
  assert.equal(await status(incoming), 200);

  await prefetch(event, a, 'high', false, true);
  assert.equal(
    await invoke(event, 'audio.queueNext', { ...args(a, 'ordinary'), session: 3 }),
    false,
    'ordinary playback must not adopt a Dolby prefetch',
  );
  assert.equal(announced(a)?.quality, 'high', 'an unverified Dolby candidate is not announced');
  const session = await invoke(event, 'audio.beginLoad', {});
  await invoke(event, 'audio.online', {
    track: a,
    quality: 'high',
    preferDolbyAtmos: true,
    autoplay: true,
    session,
  });
  assert.deepEqual(
    calls.filter((call) => call.method === 'audio.play').map((call) => call.args['quality']),
    [dolbyQuality, dolbyQuality, 'high'],
    'a Dolby decoder failure tries the remaining candidates by file, then the selected quality',
  );
  assert.deepEqual(
    calls.findLast((call) => call.method === 'audio.play')?.args['platform_loudness'],
    platformLoudness,
  );
  dolbyPrefixes = ['D003', 'D001'];
  const details = (await invoke(event, 'audio.details', {
    track: b,
    quality: 'high',
    preferDolbyAtmos: true,
  })) as { quality: string };
  assert.equal(
    details.quality,
    'high',
    'a corrupt candidate and a non-JOC one both give way to the selected quality',
  );
  assert.equal(calls.filter((call) => call.method === 'stream.details').length, 3);

  rejectDolby = false;
  await invoke(event, 'audio.online', {
    track: a,
    quality: 'lossless',
    preferDolbyAtmos: true,
    preserveState: true,
    session,
  });
  assert.equal(
    calls.at(-1)?.args['quality'],
    'high',
    'quality changes only resolve ordinary audio',
  );
  await invoke(event, 'audio.online', {
    track: a,
    quality: 'high',
    preferDolbyAtmos: true,
    autoplay: true,
    session,
  });
  const playingDolby = calls.at(-1)!;
  assert.equal(playingDolby.args['quality'], dolbyQuality);
  assert.equal(
    await invoke(event, 'audio.online', {
      track: a,
      quality: 'lossless',
      preferDolbyAtmos: true,
      preserveState: true,
      session,
    }),
    null,
  );
  assert.equal(calls.at(-1), playingDolby, 'changing ordinary quality does not reload Dolby');
  assert.equal(await status(playingDolby.args['path'] as string), 200);

  const toggleDolby = (preferDolbyAtmos: boolean) =>
    invoke(event, 'audio.online', {
      track: a,
      quality: 'lossless',
      preferDolbyAtmos,
      switchDolby: true,
      preserveState: true,
      session,
    });
  playbackStatus = 'paused';
  await toggleDolby(false);
  const ordinary = calls.at(-1)!;
  assert.equal(ordinary.method, 'audio.load');
  assert.equal(ordinary.args['position'], 2);
  assert.equal(ordinary.args['quality'], 'high');
  assert.equal(ordinary.args['session'], session);
  dolbyPrefixes = [];
  assert.equal(await toggleDolby(true), null);
  assert.equal(calls.at(-1), ordinary, 'an unsupported song keeps playing its existing stream');
  assert.equal(await status(ordinary.args['path'] as string), 200);

  playbackStatus = 'playing';
  dolbyPrefixes = ['D003', 'D001'];
  await Promise.all([toggleDolby(true), toggleDolby(false)]);
  assert.deepEqual(
    calls
      .filter((call) => call.method === 'audio.play')
      .slice(-2)
      .map(({ args }) => [args['quality'], args['position'], args['session']]),
    [
      [dolbyQuality, 2, session],
      ['high', 2, session],
    ],
    'rapid toggles apply in order while preserving the position and active session',
  );

  const mixCurrent: OnlineTrack = { ...b, provider: 'netease', id: 'mix-current', duration: 300 };
  const mixNext: OnlineTrack = { ...mixCurrent, provider: 'kugou', id: 'mix-next' };
  await invoke(event, 'audio.online', {
    track: mixCurrent,
    quality: 'high',
    autoplay: true,
    session,
  });
  await prefetch(event, mixNext, 'high', false);
  assert.equal(await invoke(event, 'audio.queueNext', { ...args(mixNext, 'mix'), session }), true);
  const mixJobs = () =>
    calls.filter(
      ({ method, args }) =>
        method === 'loudness.measure' &&
        autoMixMeasurements.has(String(args['key']).split('#', 1)[0]!),
    );
  assert.equal(mixJobs().length, 0, 'ordinary prefetch uses available platform loudness');
  await invoke(event, 'audio.setAutoMix', { enabled: true, mode: 'standard' });
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(mixJobs().length, 0, 'AutoMix postpones measurement until inference is due');
  // Seeking towards the end ends the wait.
  await invoke(event, 'audio.seek', { position: 240, session });
  await t.test(
    'AutoMix measures both complete files even if playback skips their ends',
    { timeout: 4000 },
    async () => {
      await Promise.all([...autoMixMeasurements.values()].map(({ promise }) => promise));
      assert.equal(mixJobs().length, 2);
    },
  );
  await invoke(event, 'audio.setAutoMix', { enabled: false, mode: 'standard' });
  await invoke(event, 'audio.stop', {});
  const beforeReplay = resolutions;
  const play = async (track: OnlineTrack) =>
    invoke(event, 'audio.online', {
      track,
      quality: 'high',
      session: await invoke(event, 'audio.beginLoad', {}),
      autoplay: true,
    });
  for (const message of [
    'OUTPUT_UNAVAILABLE: disconnected',
    'Native operation timed out: audio.play',
  ]) {
    playbackError = new Error(message);
    await assert.rejects(play(mixCurrent), { message });
    assert.equal(resolutions, beforeReplay, 'an output failure must not retry the source');
  }
  await play(mixCurrent);
  assert.equal(resolutions, beforeReplay, 'disk playback must not request another signed URL');
  const manual = { ...b, id: 'manual-next' };
  const started = Promise.withResolvers<void>();
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', () => {
    fetches++;
    started.resolve();
    return Promise.resolve(new Response('abc', { headers: { 'Content-Length': '3' } }));
  });
  await invoke(event, 'audio.warm', { targets: [{ track: manual, quality: 'high' }] });
  await started.promise;
  await play(manual);
  assert.equal(fetches, 1, 'manual skip should adopt the unfinished nearby request');
  assert.equal(resolutions, beforeReplay + 1);
  await invoke(event, 'audio.warm', { targets: [] });
  await play(mixCurrent);
  assert.equal(fetches, 1, 'returning to the previous track should not fetch the header');
  assert.equal(resolutions, beforeReplay + 1);
  assert.equal(announced(manual), undefined, 'playback overtook the nearby request');
  await invoke(event, 'audio.warm', { targets: [{ track: manual, quality: 'high' }] });
  while (!announced(manual)) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(announced(manual)?.quality, 'high', 'a nearby song announces its quality');

  await invoke(event, 'audio.stop', {});
  playbackError = new Error('DECODE: corrupted file');
  await play(mixCurrent);
  assert.equal(resolutions, beforeReplay + 2, 'a decode failure should reopen the source once');

  dolbyOffline = true;
  const retryTrack = { ...a, id: 'dolby-retry' };
  await invoke(event, 'audio.online', {
    track: retryTrack,
    quality: 'high',
    preferDolbyAtmos: true,
    autoplay: true,
    session: await invoke(event, 'audio.beginLoad', {}),
  });
  assert.equal(calls.at(-1)?.args['quality'], 'high');
  dolbyOffline = false;
  for (const preferDolbyAtmos of [false, true]) {
    await invoke(event, 'audio.online', {
      track: retryTrack,
      quality: 'high',
      preferDolbyAtmos,
      preserveState: true,
      switchDolby: true,
      session,
    });
  }
  assert.equal(
    calls.at(-1)?.args['quality'],
    dolbyQuality,
    'explicit Dolby toggle retries a stereo fallback',
  );
  const waitForMetadata = async (file: string, previous: string) => {
    for (let i = 0; i < 200; i++) {
      const next = await readFile(file, 'utf8');
      if (next !== previous) return next;
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.fail('audio metadata was not updated');
  };
  await t.test('Dolby recovery retries after five minutes without a manual toggle', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const track = { ...a, id: 'dolby-recovered' };
    const replay = async () => {
      await invoke(event, 'audio.online', {
        track,
        quality: 'high',
        preferDolbyAtmos: true,
        autoplay: true,
        session: await invoke(event, 'audio.beginLoad', {}),
      });
      return calls.findLast((call) => call.method === 'audio.play')!.args['quality'];
    };
    dolbyOffline = true;
    assert.equal(await replay(), 'high');
    const key = disk.key(`online://${track.provider}/${track.id}`, 'high', true, 'tester');
    const metadata = join(disk.directory, key + '.audio.json');
    for (let i = 0; i < 200 && !(await readdir(disk.directory)).includes(key + '.audio.json'); i++)
      await new Promise((done) => setTimeout(done, 10));
    const original = await readFile(metadata, 'utf8');
    dolbyOffline = false;
    now += 4 * 60 * 1000;
    assert.equal(await replay(), 'high');
    now += 60 * 1000;
    assert.equal(await replay(), 'high');
    await waitForMetadata(metadata, original);
    assert.equal(await replay(), dolbyQuality);
  });
  await t.test(
    'checks back off, skip the audio download and respect login and manual switches',
    async (t) => {
      let now = Date.now() + 6 * 60 * 1000;
      t.mock.method(Date, 'now', () => now);
      const requests = t.mock.method(globalThis, 'fetch').mock;
      const metadata = repeatedPath + '.json';
      let original = await readFile(metadata, 'utf8');
      let attempts = resolutions;
      for (const days of [1, 3, 7, 7]) {
        await play(repeated);
        assert.equal(resolutions, ++attempts);
        original = await waitForMetadata(metadata, original);
        await invoke(event, 'audio.stop', {});
        now += days * 24 * 60 * 60 * 1000 - 1;
        await play(repeated);
        assert.equal(resolutions, attempts);
        now++;
      }
      await play(repeated);
      assert.equal(resolutions, ++attempts);
      original = await waitForMetadata(metadata, original);
      loginAt = ++now;
      await play(repeated);
      assert.equal(resolutions, ++attempts, 'new login bypasses backoff');
      original = await waitForMetadata(metadata, original);
      now++;
      await invoke(event, 'audio.online', {
        track: repeated,
        quality: 'high',
        session,
        preserveState: true,
        switchQuality: true,
      });
      assert.equal(resolutions, attempts + 1, 'manual quality switch bypasses backoff');
      await waitForMetadata(metadata, original);
      assert.equal(
        calls.findLast((call) => call.method === 'audio.play')!.args['quality'],
        spec.quality,
      );
      assert.equal(requests.callCount(), 0);
      loginAt = 0;
      await invoke(event, 'audio.stop', {});
    },
  );
  const switchToHigh = (track: OnlineTrack) =>
    invoke(event, 'audio.online', {
      track,
      quality: 'high',
      session,
      preserveState: true,
      switchQuality: true,
    });
  const playedQuality = () =>
    calls.findLast((call) => call.method === 'audio.play')!.args['quality'];
  await t.test('manual switch and next-song preparation only need the first range', async (t) => {
    const size = 512 * 1024;
    let second = Promise.withResolvers<AbortSignal>();
    let blockFirst = false;
    t.mock.method(globalThis, 'fetch', (_input: unknown, init: RequestInit) => {
      if (!blockFirst && new Headers(init.headers).get('Range')?.startsWith('bytes=0-'))
        return Promise.resolve(
          new Response(new Uint8Array(size), {
            status: 206,
            headers: { 'Content-Range': 'bytes 0-' + (size - 1) + '/' + (size + 1) },
          }),
        );
      const signal = init.signal!;
      second.resolve(signal);
      return new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        }),
      );
    });
    const promptly = async (work: Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          work,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('waiting for the second range')), 1000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    await play(manualUpgrade);
    await promptly(switchToHigh(manualUpgrade));
    assert.equal(playedQuality(), 'high');
    await promptly(second.promise);
    const manualRead = await second.promise;
    assert.equal(manualRead.aborted, false);
    await invoke(event, 'audio.stop', {});
    assert.ok(manualRead.aborted);
    second = Promise.withResolvers<AbortSignal>();
    const now = Date.now() + 6 * 60_000;
    t.mock.method(Date, 'now', () => now);
    await promptly(prefetch(event, nextUpgrade, 'high', false));
    assert.equal(announced(nextUpgrade)?.quality, 'high');
    await promptly(second.promise);
    const nextRead = await second.promise;
    assert.equal(nextRead.aborted, false);
    await prefetch(event, null);
    assert.ok(nextRead.aborted, 'discarding the prepared song aborts its remaining download');
    blockFirst = true;
    second = Promise.withResolvers<AbortSignal>();
    const pending = assert.rejects(prefetch(event, cancelledUpgrade, 'high', false), {
      name: 'AbortError',
    });
    await promptly(second.promise);
    const firstRead = await second.promise;
    await prefetch(event, null);
    await pending;
    assert.ok(firstRead.aborted);
  });
  await t.test(
    'a manual switch falls back after 1.5 seconds while resolution continues',
    async () => {
      await play(manualTimeout);
      const resume = Promise.withResolvers<void>();
      beforeResolution = () => resume.promise;
      const start = performance.now();
      const watchdog = setTimeout(resume.resolve, 3500);
      try {
        await switchToHigh(manualTimeout);
        const elapsed = performance.now() - start;
        assert.ok(elapsed >= 1400 && elapsed < 3000, 'manual wait took ' + elapsed + ' ms');
        assert.equal(playedQuality(), spec.quality);
      } finally {
        clearTimeout(watchdog);
        beforeResolution = undefined;
        resume.resolve();
        await invoke(event, 'audio.stop', {});
      }
    },
  );
  await t.test(
    'expired lower quality audio remains playable offline and upgrades after recovery',
    async (t) => {
      let now = Date.now() + 6 * 60 * 1000;
      t.mock.method(Date, 'now', () => now);
      const lastAudio = () => calls.findLast((call) => call.method === 'audio.play')!.args;
      let originalMeta = await readFile(localPath + '.json', 'utf8');
      resolutionError = new TypeError('fetch failed');
      await play(offlineTrack);
      assert.equal(lastAudio()['quality'], spec.quality);
      assert.equal(await status(lastAudio()['path'] as string), 200);
      const attempts = resolutions;
      await play(offlineTrack);
      assert.equal(resolutions, attempts, 'immediate replay should not repeat a failed probe');
      assert.equal(await readFile(localPath + '.json', 'utf8'), originalMeta);
      now += 31_000;
      resolutionError = new Error('AUDIO_RESTRICTED: unavailable');
      await play(offlineTrack);
      assert.equal(lastAudio()['quality'], spec.quality);
      originalMeta = await waitForMetadata(localPath + '.json', originalMeta);
      const restricted = resolutions;
      await invoke(event, 'audio.stop', {});
      now += 5 * 60_000 - 1;
      await play(offlineTrack);
      assert.equal(resolutions, restricted, 'a platform failure survives reopening the disk cache');
      now++;
      resolutionError = undefined;
      let probing = Promise.withResolvers<void>();
      let firstRange: AbortSignal | undefined;
      const complete = Promise.withResolvers<void>();
      t.mock.method(globalThis, 'fetch', (_input: unknown, init: RequestInit) => {
        probing.resolve();
        firstRange = init.signal!;
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response('xyz', { headers: { 'Content-Length': '3' } }));
            complete.resolve();
          }, 2000);
          init.signal!.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      });
      await play(offlineTrack);
      await probing.promise;
      assert.equal(firstRange?.aborted, false);
      assert.equal(
        lastAudio()['quality'],
        spec.quality,
        'playback starts before the upgrade finishes',
      );
      const inProgress = resolutions;
      await play(offlineTrack);
      assert.equal(resolutions, inProgress, 'concurrent checks share a single resolution');
      assert.equal(
        lastAudio()['quality'],
        spec.quality,
        'stalled first range falls back to the local file',
      );
      assert.equal(
        await readFile(localPath + '.json', 'utf8'),
        originalMeta,
        'network failure is not a successful quality check',
      );
      assert.equal(firstRange?.aborted, false);
      const fallbackUrl = lastAudio()['path'] as string;
      const probes = resolutions;
      await complete.promise;
      for (
        let i = 0;
        i < 100 && (await readFile(localPath + '.json', 'utf8')) === originalMeta;
        i++
      )
        await new Promise((done) => setTimeout(done, 10));
      assert.notEqual(await readFile(localPath + '.json', 'utf8'), originalMeta);
      assert.equal((await readFile(localPath))[0], 1, 'old file remains pinned for playback');
      assert.equal(await status(fallbackUrl), 200);
      await play(offlineTrack);
      assert.equal(lastAudio()['quality'], 'high');
      assert.equal(
        resolutions,
        probes,
        'replay uses the completed upgrade without another request',
      );
      await prefetch(event, slowNext, 'high', false);
      await play(slowNext);
      assert.equal(lastAudio()['quality'], 'high', 'prefetch waits for the slow higher quality');
      assert.equal(resolutions, probes + 1);
      probing = Promise.withResolvers<void>();
      const preparing = prefetch(event, slowManual, 'high', false);
      await probing.promise;
      await play(slowManual);
      await preparing;
      assert.equal(
        lastAudio()['quality'],
        spec.quality,
        'manual takeover uses the cached song immediately',
      );
      assert.equal(firstRange?.aborted, false);
      assert.equal(resolutions, probes + 2);
      let upgrade = firstRange;
      await play(slowManual);
      assert.equal(upgrade?.aborted, false, 'replaying the same song keeps its upgrade');
      await play(offlineTrack);
      assert.equal(upgrade?.aborted, true, 'skipping a song cancels its upgrade');
      now += 31_000;
      await play(slowManual);
      assert.equal(lastAudio()['quality'], spec.quality);
      assert.notEqual(firstRange, upgrade, 'returning to the song starts a new upgrade');
      upgrade = firstRange;
      assert.equal(upgrade?.aborted, false);
      await invoke(event, 'audio.play', {
        path: 'local.flac',
        session: await invoke(event, 'audio.beginLoad', {}),
      });
      assert.equal(upgrade?.aborted, true, 'a local song also cancels the skipped upgrade');
    },
  );
  await t.test('a damaged file cannot be revived by an in-flight quality check', async (t) => {
    const now = Date.now() + 6 * 60 * 1000;
    t.mock.method(Date, 'now', () => now);
    const lookups = t.mock.method(AudioFileCache.prototype, 'lookup').mock;
    const resume = Promise.withResolvers<void>();
    beforeResolution = () => resume.promise;
    try {
      await play(damagedTrack);
      const lookup = lookups.calls.at(-1)!;
      const cache = lookup.this as InstanceType<typeof AudioFileCache>;
      assert.equal((await lookup.result)!.path, damagedPath);
      await cache.invalidate(damagedPath);
      resolutionError = new TypeError('fetch failed');
      resume.resolve();
      await assert.rejects(play(damagedTrack), /AUDIO_UNAVAILABLE/);
      await assert.rejects(readFile(damagedPath + '.json'), { code: 'ENOENT' });
    } finally {
      resume.resolve();
      resolutionError = undefined;
      beforeResolution = undefined;
      await invoke(event, 'audio.stop', {});
    }
  });
  await t.test(
    'the song cache reports its size, keeps the playing song and checks limits',
    async () => {
      await play(offlineTrack);
      const path = calls.findLast((call) => call.method === 'audio.play')!.args['path'] as string;
      const usage = async (method: LocalMethod, args = {}) =>
        ((await invoke(event, method, args)) as AudioCacheStatus).usage!;
      const used = await usage('audioCache.status');
      assert.ok(used > 3);
      const left = await usage('audioCache.clear');
      assert.ok(left > 0 && left < used);
      assert.equal(await status(path), 200, 'the playing song survives clearing');
      assert.equal(await usage('audioCache.setLimit', { limit: 1 }), left);
      await assert.rejects(
        invoke(event, 'audioCache.setLimit', { limit: 3 }),
        /Invalid audio cache limit/,
      );
    },
  );
  await t.test('the song cache moves to a chosen folder and back', async () => {
    const cache = async (method: LocalMethod) =>
      (await invoke(event, method, {})) as AudioCacheStatus;
    const songs = async (folder: string) =>
      (await readdir(folder).catch(() => [])).filter((name) => name.endsWith('.audio')).length;
    const saved = async (folder: string, count: number) => {
      for (let i = 0; i < 200 && (await songs(folder)) !== count; i++)
        await new Promise((done) => setTimeout(done, 10));
      assert.equal(await songs(folder), count);
    };
    const settings = join(directory, 'local-music', 'audio-cache.json');
    const original = await cache('audioCache.status');
    assert.equal(original.custom, false);
    assert.deepEqual(
      await cache('audioCache.chooseDirectory'),
      original,
      'cancelling changes nothing',
    );

    // A song queued by an earlier case still uses its file.
    await invoke(event, 'audio.queueNext', { song: null, session: 4, token: '' });
    await play(offlineTrack);
    const path = calls.findLast((call) => call.method === 'audio.play')!.args['path'] as string;
    chosenFolder = join(directory, 'Music');
    await mkdir(join(chosenFolder, 'audio'), { recursive: true });
    await writeFile(join(chosenFolder, 'audio', 'mine.flac'), 'mine');
    const moved = await cache('audioCache.chooseDirectory');
    assert.equal(moved.custom, true);
    assert.equal(moved.usage, 0);
    assert.equal(basename(moved.directory), 'Cerise Music Cache');
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), { directory: moved.directory });
    assert.equal(await status(path), 200, 'the playing song still reads from the old folder');
    await saved(original.directory, 1);

    await play({ ...a, id: 'saved-in-new-folder' });
    await saved(moved.directory, 1);
    await saved(original.directory, 0);
    await assert.rejects(readdir(original.directory), { code: 'ENOENT' });

    // A file in place of the folder cannot be used and leaves the choice alone.
    chosenFolder = join(chosenFolder, 'audio', 'mine.flac');
    await assert.rejects(cache('audioCache.chooseDirectory'), /所选文件夹无法写入或空间不足/);
    assert.equal((await cache('audioCache.status')).directory, moved.directory);

    // As when a removable drive is gone: the default folder stands in until it is back.
    await rm(moved.directory, { recursive: true });
    await play({ ...a, id: 'folder-unavailable' });
    const streamed = calls.findLast((call) => call.method === 'audio.play')!.args['path'] as string;
    assert.equal(await status(streamed), 200);
    await saved(original.directory, 1);
    const standIn = await cache('audioCache.status');
    assert.ok(standIn.usage! > 0);
    assert.deepEqual(standIn, { ...moved, fallback: true, usage: standIn.usage });
    await mkdir(moved.directory);
    assert.deepEqual(await cache('audioCache.status'), moved, 'the chosen folder is used again');
    await play({ ...a, id: 'folder-available' });
    await saved(moved.directory, 1);
    await saved(original.directory, 0);

    const reset = await cache('audioCache.resetDirectory');
    assert.deepEqual(reset, { ...original, usage: 0 });
    await assert.rejects(readFile(settings), { code: 'ENOENT' });
    await invoke(event, 'audio.stop', {});
    await saved(moved.directory, 0);
    assert.equal(
      (await readFile(join(directory, 'Music', 'audio', 'mine.flac'))).toString(),
      'mine',
    );
  });
  await t.test('a version mismatch forces a fresh source on replay', async () => {
    const size = 512 * 1024;
    let first = true;
    t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
      const start = Number(new Headers(init.headers).get('Range')!.slice(6).split('-')[0]);
      const etag = first ? 'old' : 'new';
      first = false;
      return Promise.resolve(
        new Response(new Uint8Array(size), {
          status: 206,
          headers: { etag, 'Content-Range': `bytes ${start}-${start + size - 1}/${size * 2}` },
        }),
      );
    });
    const changing = { ...a, id: 'replacement' };
    const readSecond = () =>
      new Promise<number>((resolve, reject) => {
        const path = calls.findLast((call) => call.method === 'audio.play')!.args['path'] as string;
        get(path, { headers: { Range: 'bytes=524288-' } }, (response) => {
          response.resume();
          response.on('error', reject);
          response.on('end', () => resolve(response.statusCode!));
        }).on('error', reject);
      });
    await play(changing);
    const before = resolutions;
    await assert.rejects(readSecond());
    await play(changing);
    assert.equal(resolutions, before + 1);
    assert.equal(await readSecond(), 206);
  });
  await t.test(
    'a restart keeps the chosen cache folder, or its stand-in while it is gone',
    async () => {
      const cache = async (method: LocalMethod) =>
        (await invoke(event, method, {})) as AudioCacheStatus;
      const restart = async () => {
        await backend.close();
        backend = await module.setupLocalBackend(testAccounts);
        invoke = handlers.get('local:invoke')!;
      };
      const song = (folder: string, id: string) =>
        new AudioFileCache(folder)
          .store(
            disk.key(id, 'high', false, ''),
            4,
            4,
            () => Promise.resolve(Buffer.from('abcd')),
            new AbortController().signal,
          )
          .then((file) => basename(file));
      const audio = async (folder: string) =>
        (await readdir(folder).catch(() => [])).filter((name) => name.endsWith('.audio'));
      const original = (await cache('audioCache.resetDirectory')).directory;
      chosenFolder = join(directory, 'Drive');
      await mkdir(chosenFolder);
      const chosen = (await cache('audioCache.chooseDirectory')).directory;
      const kept = await song(chosen, 'kept');

      // The drive is gone at the next start.
      await rename(chosen, chosen + '-away');
      await restart();
      const standIn = await cache('audioCache.status');
      assert.equal(standIn.directory, chosen);
      assert.equal(standIn.fallback, true);
      const temporary = await song(original, 'temporary');
      assert.ok((await audio(original)).includes(temporary));

      // It is back at the one after: its songs are still there and the stand-in's are removed.
      await rename(chosen + '-away', chosen);
      await restart();
      assert.equal((await cache('audioCache.status')).fallback, false);
      await backend.close();
      assert.ok((await audio(chosen)).includes(kept));
      assert.deepEqual(await audio(original), []);

      // Resetting or choosing again also works while the default stands in.
      for (const method of ['audioCache.resetDirectory', 'audioCache.chooseDirectory'] as const) {
        chosenFolder = join(directory, 'Drive');
        await rm(join(chosenFolder, 'Cerise Music Cache'), { recursive: true, force: true });
        backend = await module.setupLocalBackend(testAccounts);
        invoke = handlers.get('local:invoke')!;
        const gone = (await cache('audioCache.chooseDirectory')).directory;
        await rm(gone, { recursive: true });
        assert.equal((await cache('audioCache.status')).fallback, true);
        chosenFolder = join(directory, 'Other');
        await mkdir(chosenFolder, { recursive: true });
        const after = await cache(method);
        assert.equal(after.fallback, false);
        assert.equal(after.custom, method === 'audioCache.chooseDirectory');
        assert.notEqual(after.directory, gone);
        await backend.close();
      }
      backend = await module.setupLocalBackend(testAccounts);
    },
  );
  await t.test(
    'losing the cache drive never interrupts a song or delays the next one',
    async (t) => {
      invoke = handlers.get('local:invoke')!;
      const cache = async (method: LocalMethod) =>
        (await invoke(event, method, {})) as AudioCacheStatus;
      const chunk = 512 * 1024;
      const size = 12 * chunk;
      let requests = 0;
      let etag = 'one';
      t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => {
        requests++;
        const start = Number(new Headers(init.headers).get('Range')!.slice(6).split('-')[0]);
        return Promise.resolve(
          new Response(new Uint8Array(chunk).fill(start / chunk + 1), {
            status: 206,
            headers: {
              etag,
              'Content-Range': `bytes ${start}-${start + chunk - 1}/${size}`,
            },
          }),
        );
      });
      // Counts the writes that test the folder.
      let probes = 0;
      const { writeFile: write } = fsPromises;
      t.mock.method(fsPromises, 'writeFile', (...args: Parameters<typeof write>) => {
        if (typeof args[0] === 'string' && args[0].endsWith('.tmp')) probes++;
        return write(...args);
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const { setTimeout: timeout } = globalThis;
      let recheck: (() => void) | undefined;
      t.mock.method(globalThis, 'setTimeout', (run: () => void, ms?: number) => {
        if (ms === 30_000) recheck = run;
        return timeout(run, ms);
      });
      const until = async (done: () => unknown) => {
        for (let i = 0; i < 300 && !(await done()); i++)
          await new Promise((next) => timeout(next, 10));
      };
      const audio = async (folder: string) =>
        (await readdir(folder).catch(() => [])).filter((name) => name.endsWith('.audio')).length;
      const saved = async (folder: string, count: number) => {
        await until(async () => (await audio(folder)) === count);
        assert.equal(await audio(folder), count);
      };
      const playing = () =>
        calls.findLast((call) => call.method === 'audio.play')!.args['path'] as string;
      const readAt = (url: string, index: number) =>
        new Promise<number>((done, fail) => {
          const start = index * chunk;
          get(url, { headers: { Range: `bytes=${start}-${start + 9}` } }, (response) => {
            response.on('data', (bytes: Buffer) => done(bytes[0]!));
            response.on('error', fail);
          }).on('error', fail);
        });
      const original = (await cache('audioCache.resetDirectory')).directory;
      await invoke(event, 'audio.stop', {});
      await cache('audioCache.clear');
      chosenFolder = join(directory, 'Portable');
      await mkdir(chosenFolder);
      const chosen = (await cache('audioCache.chooseDirectory')).directory;
      const away = chosen + '-away';
      const unplug = async () => {
        await rename(chosen, away);
        // Another server of the platform tags the same content differently.
        etag = 'other';
      };
      const plugIn = async () => {
        await rename(away, chosen);
      };
      const song = { ...a, id: 'on-drive' };
      const next = { ...a, id: 'on-drive-next' };
      probes = 0;
      await play(song);
      await saved(chosen, 1);
      await play(next);
      await saved(chosen, 2);
      // Both now come from disk, with only their first range in memory.
      await play(song);
      await handlers.get('online:prefetch')!(event, next, 'high', false);
      assert.equal(probes, 0, 'playing and prefetching never test the folder');

      await unplug();
      requests = 0;
      assert.equal(await readAt(playing(), 10), 11, 'the playing song continues online');
      assert.ok(requests > 0);
      await until(() => recheck);
      assert.ok(recheck, 'a failed read finds the drive gone');
      assert.equal(await invoke(event, 'audio.queueNext', args(next, 'lost-drive')), true);
      assert.equal(await readAt(queuedPath(), 10), 11, 'so does the song prepared before it');

      await play(song);
      assert.equal(await readAt(playing(), 10), 11, 'and a replay');
      await saved(original, 1);
      assert.equal((await cache('audioCache.status')).fallback, true);

      // The background check returns to the drive without opening Settings.
      await plugIn();
      recheck();
      await invoke(event, 'audio.queueNext', { song: null, session: 1, token: '' });
      await invoke(event, 'audio.stop', {});
      await saved(original, 0);
      assert.equal(await audio(chosen), 2, 'its songs are still there');

      // Clearing right after the drive returns clears the folder that Settings then shows.
      await unplug();
      assert.equal((await cache('audioCache.status')).fallback, true);
      await plugIn();
      const cleared = await cache('audioCache.clear');
      assert.deepEqual(cleared, { directory: chosen, custom: true, fallback: false, usage: 0 });
      assert.equal(await audio(chosen), 0);

      // The whole folder is gone, or another drive took its letter: nothing is created there.
      await rename(chosenFolder, chosenFolder + '-away');
      await mkdir(chosenFolder);
      assert.equal((await cache('audioCache.status')).fallback, true);
      await play({ ...a, id: 'other-drive' });
      await saved(original, 1);
      assert.deepEqual(await readdir(chosenFolder), []);
      await rm(chosenFolder, { recursive: true });
      await rename(chosenFolder + '-away', chosenFolder);
      assert.equal((await cache('audioCache.status')).fallback, false);
      await invoke(event, 'audio.stop', {});

      // Replaces a file system call until the returned function runs.
      const mockFs = <K extends 'readdir' | 'readFile' | 'statfs' | 'writeFile'>(
        name: K,
        replace: (real: (typeof fsPromises)[K]) => (...args: never[]) => unknown,
      ) => {
        const mock = t.mock.method(
          fsPromises,
          name,
          replace(fsPromises[name]) as unknown as (typeof fsPromises)[K],
        );
        syncBuiltinESMExports();
        return () => {
          mock.mock.restore();
          syncBuiltinESMExports();
        };
      };

      // Without room for songs the default folder stands in, and such a folder cannot be chosen.
      const roomy = mockFs(
        'statfs',
        () => () => Promise.resolve({ bavail: 100, bsize: 1024 ** 2 }),
      );
      assert.equal((await cache('audioCache.status')).fallback, true);
      await assert.rejects(cache('audioCache.chooseDirectory'), /空间不足/);
      assert.deepEqual(await readdir(chosen), [], 'reselecting a full drive keeps its empty cache');
      chosenFolder = join(directory, 'Full');
      await mkdir(chosenFolder);
      await assert.rejects(cache('audioCache.chooseDirectory'), /空间不足/);
      assert.deepEqual(await readdir(chosenFolder), [], 'a refused folder is left as it was');
      roomy();

      // Settings shows the folder at once, and a late answer never brings back a folder just left.
      const slow = Promise.withResolvers<void>();
      const answered = mockFs('writeFile', (real) => async (...args: never[]) => {
        if (String(args[0]).endsWith('.tmp')) await slow.promise;
        return (real as (...args: never[]) => Promise<void>)(...args);
      });
      const waiting = cache('audioCache.status');
      assert.deepEqual(await cache('audioCache.location'), {
        directory: chosen,
        custom: true,
        fallback: true,
      });
      slow.resolve();
      assert.equal((await waiting).fallback, false);
      answered();
      const listing = Promise.withResolvers<void>();
      const listed = Promise.withResolvers<void>();
      const holdListing = () =>
        mockFs('readdir', (real) => async (...args: never[]) => {
          if (String(args[0]) === chosen) {
            listing.resolve();
            await listed.promise;
          }
          return (real as (...args: never[]) => Promise<unknown>)(...args);
        });
      const release = holdListing();
      const late = cache('audioCache.status');
      await listing.promise;
      const left = await cache('audioCache.resetDirectory');
      listed.resolve();
      assert.deepEqual(await late, left);
      release();

      // Resetting while the drive is just being taken back keeps songs in the default folder.
      chosenFolder = join(directory, 'Portable');
      assert.equal((await cache('audioCache.chooseDirectory')).directory, chosen);
      await invoke(event, 'audioCache.setLimit', { limit: 2 });
      await unplug();
      assert.equal((await cache('audioCache.status')).fallback, true);
      await plugIn();
      const limiting = Promise.withResolvers<void>();
      const limited = Promise.withResolvers<void>();
      const applied = mockFs('readdir', (real) => async (...args: never[]) => {
        if (String(args[0]) === chosen) {
          limiting.resolve();
          await limited.promise;
        }
        return (real as (...args: never[]) => Promise<unknown>)(...args);
      });
      const returning = cache('audioCache.status');
      await limiting.promise;
      await cache('audioCache.resetDirectory');
      limited.resolve();
      await returning;
      applied();
      await play({ ...a, id: 'kept-in-default' });
      await saved(original, 1);
      await invoke(event, 'audio.stop', {});
      await new Promise((done) => timeout(done, 100));
      assert.equal(await audio(original), 1, 'a finished song stays saved');
      assert.equal((await cache('audioCache.chooseDirectory')).directory, chosen);

      const { readFile: read } = fsPromises;
      const stuck = () => {
        const answer = Promise.withResolvers<void>();
        const mocks = [
          t.mock.method(fsPromises, 'readFile', (async (...args: Parameters<typeof read>) => {
            if (typeof args[0] === 'string' && args[0].startsWith(chosen + sep))
              await answer.promise;
            return read(...args);
          }) as typeof read),
          t.mock.method(fsPromises, 'writeFile', async (...args: Parameters<typeof write>) => {
            if (typeof args[0] === 'string' && args[0].startsWith(chosen + sep))
              await answer.promise;
            return write(...args);
          }),
        ];
        syncBuiltinESMExports();
        return () => {
          answer.resolve();
          for (const mock of mocks) mock.mock.restore();
          syncBuiltinESMExports();
        };
      };
      const inTime = async (task: Promise<unknown>, ms: number) =>
        assert.notEqual(
          await Promise.race([task, new Promise((done) => timeout(() => done('late'), ms))]),
          'late',
        );
      const returned = async () => {
        await until(async () => !(await cache('audioCache.location')).fallback);
        assert.equal((await cache('audioCache.location')).fallback, false);
      };
      const slept = { ...a, id: 'sleeping-drive' };
      await play(slept);
      await saved(chosen, 1);
      await invoke(event, 'audio.stop', {});
      // Offline, the saved song still plays once the drive wakes up.
      let wake = stuck();
      const offline = t.mock.method(globalThis, 'fetch', () =>
        Promise.reject(new TypeError('fetch failed')),
      );
      timeout(wake, 2000);
      await play(slept);
      assert.equal(await readAt(playing(), 10), 11, 'read from the drive');
      offline.mock.restore();
      await returned();
      await invoke(event, 'audio.stop', {});

      // The same right after a start, before the drive has answered at all.
      await backend.close();
      wake = stuck();
      const startedOffline = t.mock.method(globalThis, 'fetch', () =>
        Promise.reject(new TypeError('fetch failed')),
      );
      backend = await module.setupLocalBackend(testAccounts);
      invoke = handlers.get('local:invoke')!;
      timeout(wake, 2000);
      await play(slept);
      assert.equal(await readAt(playing(), 10), 11, 'read from the drive');
      startedOffline.mock.restore();
      await invoke(event, 'audio.stop', {});

      // A drive that does not answer holds up neither the song nor the one after it.
      wake = stuck();
      await inTime(play(slept), 2500);
      assert.equal(await readAt(playing(), 10), 11);
      await inTime(play({ ...a, id: 'after-sleeping-drive' }), 1000);
      assert.equal((await cache('audioCache.location')).fallback, true);
      wake();
      await returned();

      await invoke(event, 'audio.stop', {});
      await play(slept);
      await invoke(event, 'audio.stop', {});
      wake = stuck();
      await play(slept);
      wake();
      await returned();
      await until(async () => (await cache('audioCache.clear')).usage === 0);
      assert.equal(await audio(chosen), 0, 'the late answer does not keep the song in use');

      // A damaged song is fetched again even when the drive does not let it be removed.
      const damaged = { ...a, id: 'damaged' };
      await play(damaged);
      await saved(chosen, 1);
      await invoke(event, 'audio.stop', {});
      const removing = Promise.withResolvers<void>();
      let reads = 0;
      const removable = mockFs('readFile', (real) => async (...args: never[]) => {
        // The first read finds the song.
        if (String(args[0]).startsWith(chosen + sep) && ++reads > 1) await removing.promise;
        return (real as (...args: never[]) => Promise<unknown>)(...args);
      });
      playbackError = new Error('DECODE: corrupted file');
      try {
        await inTime(play(damaged), 2500);
        assert.equal(playbackError, undefined);
        assert.ok(reads > 1);
      } finally {
        removing.resolve();
        removable();
      }
      await returned();
      await invoke(event, 'audio.stop', {});

      // Quitting does not wait for a drive that stops answering during a save.
      const reached = Promise.withResolvers<void>();
      const saving = Promise.withResolvers<void>();
      const holding = mockFs('writeFile', (real) => async (...args: never[]) => {
        if (String(args[0]).endsWith('.part.json')) {
          reached.resolve();
          await saving.promise;
        }
        return (real as (...args: never[]) => Promise<void>)(...args);
      });
      await play({ ...a, id: 'saving-on-quit' });
      await reached.promise;
      const closing = backend.close();
      try {
        await inTime(closing, 2500);
      } finally {
        saving.resolve();
        holding();
        await closing;
      }
      await until(async () => (await readdir(chosen)).every((name) => !name.includes('.part')));
      backend = await module.setupLocalBackend(testAccounts);
      invoke = handlers.get('local:invoke')!;
      await returned();

      // A file that only looks like a saved song is neither counted nor removed.
      const foreign = `${'ab'.repeat(32)}.audio`;
      await writeFile(join(chosen, foreign), 'mine');
      assert.equal((await cache('audioCache.clear')).usage, 0);
      await cache('audioCache.resetDirectory');
      await backend.close();
      assert.deepEqual(await readdir(chosen), [foreign]);
      backend = await module.setupLocalBackend(testAccounts);
    },
  );
});

await test('an online resource version tells same-length contents apart without validators', async (t) => {
  let content = Buffer.alloc(1000, 1);
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      new Response(new Uint8Array(content), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-999/1000' },
      }),
    ),
  );
  const version = async () =>
    (
      await new streamModule.AudioStream({ url: 'https://test/same', referer: '' }, () =>
        Promise.reject(new Error('unused')),
      ).open()
    ).version;
  const first = await version();
  assert.equal(await version(), first, 'the same content keeps its version');
  // Replaced under the same address and length, with no ETag or Last-Modified.
  content = Buffer.alloc(1000, 2);
  assert.notEqual(await version(), first);
});

await test('a renewed address with other content under the same length is refused', async (t) => {
  const size = 1024 * 1024;
  const original = Buffer.alloc(size, 1);
  let renewed = Buffer.alloc(size, 2);
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    const start = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range')!)![1]);
    // The signed address has expired by the second range.
    if (endpoint.endsWith('/expiring') && start > 0)
      return Promise.resolve(new Response(null, { status: 403 }));
    const bytes = endpoint.endsWith('/expiring') ? original : renewed;
    const end = Math.min(start + 512 * 1024, size);
    return Promise.resolve(
      new Response(new Uint8Array(bytes.subarray(start, end)), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${size}` },
      }),
    );
  });
  const open = () =>
    new streamModule.AudioStream({ url: 'https://test/expiring', referer: '' }, () =>
      Promise.resolve({ url: 'https://test/renewed', referer: '' }),
    ).open();
  // No validator and the same length: only the first range shows the content changed.
  const stale = await open();
  const previous = stale.fork();
  await assert.rejects(stale.chunk(1), /音频资源发生变化/);
  assert.equal(stale.reusable, false);
  assert.equal(previous.reusable, false);
  stale.close();
  previous.close();
  renewed = original;
  assert.deepEqual(await (await open()).chunk(1), original.subarray(512 * 1024));
});

await test('renewal checks read no more than the first range', async (t) => {
  const size = 1024 * 1024;
  const original = Buffer.alloc(size, 1);
  let pulled = 0;
  // A body that keeps producing 64 KiB parts, counting what is actually read.
  const endless = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024).fill(1));
      },
    });
  let renewed: () => Response;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    const start = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range')!)![1]);
    if (endpoint.endsWith('/renewed')) return Promise.resolve(renewed());
    if (start > 0) return Promise.resolve(new Response(null, { status: 403 }));
    return Promise.resolve(
      new Response(new Uint8Array(original.subarray(0, 512 * 1024)), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${512 * 1024 - 1}/${size}` },
      }),
    );
  });
  const open = () =>
    new streamModule.AudioStream({ url: 'https://test/expiring', referer: '' }, () =>
      Promise.resolve({ url: 'https://test/renewed', referer: '' }),
    ).open();
  // The CDN ignores Range and starts sending the whole 3 MiB song.
  renewed = () =>
    new Response(endless(), { status: 200, headers: { 'Content-Length': String(3 * size) } });
  await assert.rejects((await open()).chunk(1), /不支持范围读取/);
  assert.ok(pulled <= 128 * 1024, `read ${pulled} bytes of a refused response`);
  // The range is declared correctly, but the body runs past it.
  pulled = 0;
  renewed = () =>
    new Response(endless(), {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${512 * 1024 - 1}/${size}` },
    });
  await assert.rejects((await open()).chunk(1), /错误的数据范围/);
  assert.ok(pulled <= 512 * 1024 + 128 * 1024, `read ${pulled} bytes past the first range`);
});

await test('a late refusal of an already renewed address retries on the current one', async (t) => {
  const range = 512 * 1024;
  const size = 3 * range;
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  const reads: { first?: Promise<Buffer> } = {};
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    const start = Number(/^bytes=(\d+)-/.exec(new Headers(init?.headers).get('Range')!)![1]);
    const send = () => {
      const end = Math.min(start + range, size);
      return new Response(new Uint8Array(bytes.subarray(start, end)), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${size}` },
      });
    };
    if (endpoint.endsWith('/renewed') || start === 0) return Promise.resolve(send());
    // The old address has expired; the refusal of the third range arrives only after the
    // second range has renewed the address and finished.
    const refused = new Response(null, { status: 403 });
    return start === 2 * range && reads.first
      ? reads.first.then(() => refused)
      : Promise.resolve(refused);
  });
  let refreshes = 0;
  const stream = await new streamModule.AudioStream(
    { url: 'https://test/expiring', referer: '' },
    () =>
      ++refreshes === 1
        ? Promise.resolve({ url: 'https://test/renewed', referer: '' })
        : Promise.reject(new Error('a second renewal is refused')),
  ).open();
  reads.first = stream.chunk(1);
  const late = stream.chunk(2);
  assert.deepEqual(await reads.first, bytes.subarray(range, 2 * range));
  assert.deepEqual(await late, bytes.subarray(2 * range));
  assert.equal(refreshes, 1);
});
await test('Kugou playlist entries map title, artists, album and mix song id', async () => {
  const { track } = await import('@main/online/catalog.js');
  const value = track('kugou', {
    hash: 'A6049AAB184A305CAA906C6BBB8E8233',
    name: '周杰伦 - 反方向的钟.mp3',
    audio_id: 158966,
    mixsongid: 64531905,
    album_id: '978031',
    albuminfo: { name: 'Jay', id: 978031 },
    singerinfo: [{ name: '周杰伦', id: 3520 }],
    timelen: 258142,
  });
  assert.equal(value.title, '反方向的钟');
  assert.equal(value.artist, '周杰伦');
  assert.deepEqual(value.artists, [{ id: '3520', name: '周杰伦' }]);
  assert.equal(value.album, 'Jay');
  assert.equal(value.media_id, '64531905');
  // Artist page songs name the artist only in author_name.
  const artistSong = track('kugou', {
    hash: '1F7E7659B9FFF4FB6F71562A61BBC25F',
    audio_name: '发如雪',
    author_name: '周杰伦',
    album_name: '十一月的萧邦',
  });
  assert.equal(artistSong.title, '发如雪');
  assert.equal(artistSong.artist, '周杰伦');
});

await test('similarSongs, similarArtists, and similarPlaylists normalize responses across providers', async (t) => {
  const { catalog } = await import('@main/online/catalog.js');
  const c = { cookie: 'token=tok; MUSIC_U=u', user_id: '100', nickname: 'test', device_id: 'dev' };
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (endpoint.hostname.includes('163.com')) {
      if (endpoint.pathname.endsWith('/simiSong'))
        return reply({
          code: 200,
          songs: [
            {
              id: 201,
              name: '夜曲',
              artists: [{ id: 6452, name: '周杰伦' }],
              album: { id: 10, name: '十一月的萧邦', picUrl: 'https://ne/cover.jpg' },
              duration: 226000,
            },
          ],
        });
      if (endpoint.pathname.endsWith('/simiArtist'))
        return reply({
          code: 200,
          artists: [{ id: 3684, name: '林俊杰', picUrl: 'https://ne/jj.jpg' }],
        });
      if (endpoint.pathname.endsWith('/simiPlaylist'))
        return reply({
          code: 200,
          playlists: [
            { id: 901, name: '华语金曲', coverImgUrl: 'https://ne/pl.jpg', trackCount: 50 },
          ],
        });
    }
    if (endpoint.hostname === 'u.y.qq.com') {
      const request = JSON.parse(init?.body as string) as Json;
      const method = http.field(request, 'req_0', 'method');
      if (method === 'get_song_detail_yqq')
        return reply({ code: 0, req_0: { code: 0, data: { track_info: { id: 97773 } } } });
      if (method === 'GetSimilarSongs') {
        assert.equal(http.field(request, 'req_0', 'param', 'songid'), 97773);
        return reply({
          code: 0,
          req_0: {
            code: 0,
            data: {
              vecSong: [
                {
                  track: {
                    mid: '0039MnYb0qxYhV',
                    title: '晴天',
                    singer: [{ mid: '0025NhlN2yWrP4', name: '周杰伦' }],
                    album: { mid: '000MkMni19ClKG', name: '叶惠美' },
                    interval: 269,
                  },
                },
              ],
            },
          },
        });
      }
      if (method === 'GetSimilarSingerList')
        return reply({
          code: 0,
          req_0: {
            code: 0,
            data: {
              singerlist: [{ singerMid: '001BLpXF2DyJe2', singerName: '林俊杰' }],
            },
          },
        });
    }
    if (endpoint.hostname.includes('kugou.com')) {
      if (endpoint.pathname.endsWith('/single_card_recommend'))
        return reply({
          status: 1,
          error_code: 0,
          data: {
            songs: [
              {
                hash: 'KG123',
                songname: '稻香',
                singername: '周杰伦',
                album_name: '魔杰座',
                duration: 223,
              },
            ],
          },
        });
      if (endpoint.pathname.endsWith('/v1/author/similar'))
        return reply({
          status: 1,
          error_code: 0,
          data: {
            lists: [
              { author_id: '3521', author_name: '林俊杰', sizable_avatar: 'https://kg/{size}.jpg' },
            ],
          },
        });
    }
    throw new Error(`Unexpected request: ${endpoint.href}`);
  });

  const neSongs = (await catalog('similarSongs', 'netease', '186016', 1, c)) as OnlineTrack[];
  assert.equal(neSongs.length, 1);
  assert.equal(neSongs[0]!.id, '201');
  const neArtists = (await catalog('similarArtists', 'netease', '6452', 1, c)) as OnlineArtist[];
  assert.deepEqual(neArtists, [{ id: '3684', name: '林俊杰', cover: 'https://ne/jj.jpg' }]);
  const nePlaylists = (await catalog(
    'similarPlaylists',
    'netease',
    '186016',
    1,
    c,
  )) as OnlinePlaylist[];
  assert.deepEqual(nePlaylists, [
    { id: '901', name: '华语金曲', cover: 'https://ne/pl.jpg', count: 50, owned: false },
  ]);

  const qqSongs = (await catalog('similarSongs', 'qq', '0039MnYb0qxYhV', 1, c)) as OnlineTrack[];
  assert.equal(qqSongs.length, 1);
  assert.equal(qqSongs[0]!.id, '0039MnYb0qxYhV');
  const qqArtists = (await catalog(
    'similarArtists',
    'qq',
    '0025NhlN2yWrP4',
    1,
    c,
  )) as OnlineArtist[];
  assert.deepEqual(qqArtists, [
    {
      id: '001BLpXF2DyJe2',
      name: '林俊杰',
      cover: 'https://y.gtimg.cn/music/photo_new/T001R800x800M000001BLpXF2DyJe2.jpg',
    },
  ]);
  assert.deepEqual(await catalog('similarPlaylists', 'qq', '0039MnYb0qxYhV', 1, c), []);

  const kgSongs = (await catalog('similarSongs', 'kugou', '64531905', 1, c)) as OnlineTrack[];
  assert.equal(kgSongs.length, 1);
  assert.equal(kgSongs[0]!.id, 'KG123');
  const kgArtists = (await catalog('similarArtists', 'kugou', '3520', 1, c)) as OnlineArtist[];
  assert.deepEqual(kgArtists, [{ id: '3521', name: '林俊杰', cover: 'https://kg/400.jpg' }]);
  assert.deepEqual(await catalog('similarPlaylists', 'kugou', '64531905', 1, c), []);
});
