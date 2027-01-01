import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    const root = specifier.startsWith('@/')
      ? 'src/renderer/src'
      : specifier.startsWith('@shared/')
        ? 'src/shared'
        : null;
    if (!root) return next(specifier, context);
    const file = specifier.slice(specifier.indexOf('/') + 1) + '.ts';
    return next(pathToFileURL(resolve(root, file)).href, context);
  },
});

const load = (file: string): Promise<unknown> =>
  import(pathToFileURL(resolve('src/renderer/src', file)).href);

interface Word {
  start_time_ms: number;
  end_time_ms?: number;
  text: string;
}

interface Line {
  id: string;
  parent_id?: string | null;
  role: 'main' | 'background' | 'timing-marker';
  start_time_ms: number | null;
  end_time_ms: number | null;
  text: string;
  words: Word[];
}

type Item =
  | { type: 'line'; line: Line; lineIndex: number }
  | {
      type: 'interlude';
      afterLineIndex: number;
      startMs: number;
      dotsStartMs: number;
      endMs: number;
    };

interface ActiveState {
  focusIndex: number;
  activeIndices: Set<number>;
}

const makeLine = (
  id: string,
  role: Line['role'],
  start: number | null,
  end: number | null,
  wordStart: number | null,
  wordEnd = (wordStart ?? 0) + 100,
  parentId: string | null = null,
): Line => ({
  id,
  parent_id: parentId,
  role,
  start_time_ms: start,
  end_time_ms: end,
  text: id,
  words: wordStart === null ? [] : [{ start_time_ms: wordStart, end_time_ms: wordEnd, text: id }],
});

const { isBackgroundLineFirst } = (await load('utils/lyrics/backgroundLyricOrder.ts')) as {
  isBackgroundLineFirst: (backgroundLine: Line, mainLine: Line) => boolean;
};
const { buildDisplayItems, getActiveLyricsState } = (await load(
  'features/player/lyrics/lyricsDisplay.ts',
)) as {
  buildDisplayItems: (lines: Line[], hasTimestamps: boolean) => Item[];
  getActiveLyricsState: (
    displayItems: Item[],
    lines: Line[],
    currentTime: number,
    timingStrategy: undefined,
    isTtml: boolean,
  ) => ActiveState;
};
const { getAnimatedLyricsMotionDelays, getAnimatedLyricsSpringParams } = (await load(
  'features/player/lyrics/animatedLyricsMotion.ts',
)) as {
  getAnimatedLyricsSpringParams: (args: {
    activeDisplayIndex: number;
    displayItems: Item[];
    isPlaying: boolean;
    isUserScrolling: boolean;
  }) => { stiffness: number; damping: number; mass: number };
  getAnimatedLyricsMotionDelays: (args: {
    activeDisplayIndex: number;
    displayItems: Item[];
    isPlaying: boolean;
    isUserScrolling: boolean;
    itemTops: readonly number[];
    itemHeights: readonly number[];
    visualShifts: readonly number[];
    targetScrollY: number;
    viewportHeight: number;
    isScrollingBack: boolean;
    parentDisplayIndexMap: ReadonlyMap<number, number>;
    backgroundHeights: Readonly<Record<number, number>>;
    activeIndices: ReadonlySet<number>;
  }) => number[];
};

const itemIds = (items: Item[]) =>
  items.map((item) => (item.type === 'line' ? item.line.id : item.type));
const mainDisplayIndex = (items: Item[], id: string) =>
  items.findIndex((item) => item.type === 'line' && item.line.id === id);

await test('the first word decides whether a background line leads its main line', () => {
  const main = makeLine('main', 'main', 0, 1000, 500);
  assert.equal(isBackgroundLineFirst(makeLine('bg', 'background', 0, 800, 100), main), true);
  assert.equal(isBackgroundLineFirst(makeLine('bg', 'background', 0, 800, 500), main), false);
  assert.equal(isBackgroundLineFirst(makeLine('bg', 'background', 0, 800, 900), main), false);
  const wordlessMain = makeLine('main', 'main', 1000, 2000, null);
  assert.equal(
    isBackgroundLineFirst(makeLine('bg', 'background', 500, 800, null), wordlessMain),
    true,
  );
});

await test('background lines display before or after their main line', () => {
  const main = makeLine('main', 'main', 1000, 5000, 1100);
  const leading = makeLine('bg', 'background', 900, 2000, 950, 2000, 'main');
  const trailing = makeLine('bg', 'background', 1200, 2000, 1250, 2000, 'main');
  assert.deepEqual(itemIds(buildDisplayItems([main, leading], true)), ['bg', 'main']);
  assert.deepEqual(itemIds(buildDisplayItems([main, trailing], true)), ['main', 'bg']);
  assert.deepEqual(
    itemIds(
      buildDisplayItems([main, makeLine('bg', 'background', 1000, 2000, 1100, 2000, 'main')], true),
    ),
    ['main', 'bg'],
  );
});

await test('interludes stay before a group with a leading background line', () => {
  const previous = makeLine('previous', 'main', 0, 1000, 0, 1000);
  const main = makeLine('main', 'main', 12000, 17000, 12500, 13000);
  const background = makeLine('bg', 'background', 12000, 16000, 12000, 16000, 'main');
  const lines = [previous, main, background];
  const items = buildDisplayItems(lines, true);
  assert.deepEqual(itemIds(items), ['previous', 'interlude', 'bg', 'main']);

  const state = getActiveLyricsState(items, lines, 11.6, undefined, true);
  assert.equal(items[state.focusIndex]?.type, 'line');
  assert.equal(state.focusIndex, mainDisplayIndex(items, 'main'));
  assert.deepEqual([...state.activeIndices], [state.focusIndex]);
});

await test('leading background lines share their main line motion delay', () => {
  const lines = [
    makeLine('previous', 'main', 0, 2000, 0, 2000),
    makeLine('main', 'main', 2500, 17000, 3000, 4000),
    makeLine('bg', 'background', 2500, 16000, 2500, 16000, 'main'),
  ];
  const items = buildDisplayItems(lines, true);
  assert.deepEqual(itemIds(items), ['previous', 'bg', 'main']);
  const activeMainIndex = mainDisplayIndex(items, 'main');
  const parentIndex = items.findIndex((item) => item.type === 'line' && item.line.id === 'bg');
  const delays = getAnimatedLyricsMotionDelays({
    activeDisplayIndex: activeMainIndex,
    displayItems: items,
    isPlaying: true,
    isUserScrolling: false,
    itemTops: [0, 100, 200],
    itemHeights: [100, 0, 100],
    visualShifts: [0, 0, 0],
    targetScrollY: 0,
    viewportHeight: 600,
    isScrollingBack: false,
    parentDisplayIndexMap: new Map([[parentIndex, activeMainIndex]]),
    backgroundHeights: { [parentIndex]: 50 },
    activeIndices: new Set([parentIndex, activeMainIndex]),
  });
  assert.equal(delays[parentIndex], delays[activeMainIndex]);
  assert.ok(delays[activeMainIndex]! > 0);
});

await test('leading background lines keep the scroll spring of their group', () => {
  const previous = makeLine('previous', 'main', 0, 2000, 0, 2000);
  const main = makeLine('main', 'main', 2500, 17000, 3000, 4000);
  const background = makeLine('bg', 'background', 2500, 16000, 2500, 16000, 'main');
  const withoutBackground = buildDisplayItems([previous, main], true);
  const withBackground = buildDisplayItems([previous, main, background], true);
  assert.deepEqual(itemIds(withBackground), ['previous', 'bg', 'main']);

  const spring = (items: Item[]) =>
    getAnimatedLyricsSpringParams({
      activeDisplayIndex: mainDisplayIndex(items, 'main'),
      displayItems: items,
      isPlaying: true,
      isUserScrolling: false,
    });
  assert.deepEqual(spring(withBackground), spring(withoutBackground));

  const spacedPrevious = makeLine('previous', 'main', 0, 1000, 0, 1000);
  const spacedMain = makeLine('main', 'main', 12000, 17000, 12500, 13000);
  const spacedBackground = makeLine('bg', 'background', 12000, 16000, 12000, 16000, 'main');
  const interludeWithout = buildDisplayItems([spacedPrevious, spacedMain], true);
  const interludeWith = buildDisplayItems([spacedPrevious, spacedMain, spacedBackground], true);
  assert.deepEqual(itemIds(interludeWith), ['previous', 'interlude', 'bg', 'main']);
  assert.deepEqual(spring(interludeWith), spring(interludeWithout));
});
