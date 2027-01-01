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
const {
  buildDisplayItems,
  getActiveLyricsState,
  getLeadingBackgroundHeight,
  getLeadingBackgroundIndices,
} = (await load('features/player/lyrics/lyricsDisplay.ts')) as {
  buildDisplayItems: (lines: Line[], hasTimestamps: boolean) => Item[];
  getActiveLyricsState: (
    displayItems: Item[],
    lines: Line[],
    currentTime: number,
    timingStrategy: undefined,
    isTtml: boolean,
  ) => ActiveState;
  getLeadingBackgroundIndices: (displayItems: Item[], displayIndex: number) => number[];
  getLeadingBackgroundHeight: (
    displayItems: Item[],
    displayIndex: number,
    activeIndices: ReadonlySet<number>,
    backgroundHeights: Readonly<Record<number, number>>,
  ) => number;
};
const { synchronizeWordTimingLineStarts } = (await load('utils/lyrics/parseTtmlLyrics.ts')) as {
  synchronizeWordTimingLineStarts: (lines: Line[], timingMode: 'none' | 'line' | 'word') => Line[];
};
const { getLyricsAutoScrollOffset } = (await load(
  'features/player/lyrics/performanceLyricsScroll.ts',
)) as {
  getLyricsAutoScrollOffset: (args: {
    variant: 'side' | 'narrow';
    viewportHeight: number | null;
    visualShift: number;
    interludeFocusOffset: number;
    leadingBackgroundHeight?: number;
  }) => number;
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
  const backgroundIndex = items.findIndex((item) => item.type === 'line' && item.line.id === 'bg');
  assert.deepEqual(
    [...state.activeIndices].sort((a, b) => a - b),
    [backgroundIndex, state.focusIndex],
  );
});

await test('word timing starts the main line with its leading background', () => {
  const main = makeLine('main', 'main', 1500, 3000, 2000, 2500);
  const background = makeLine('bg', 'background', 1000, 1800, 1000, 1800, 'main');
  const synced = synchronizeWordTimingLineStarts([main, background], 'word');
  assert.equal(synced[0]?.start_time_ms, 1000);
  assert.equal(synced[0]?.end_time_ms, 3000);
  assert.equal(synced[0]?.words[0]?.start_time_ms, 2000);
  assert.equal(synchronizeWordTimingLineStarts([main, background], 'line')[0]?.start_time_ms, 1500);
  const trailing = makeLine('bg', 'background', 2500, 2800, 2500, 2800, 'main');
  assert.equal(synchronizeWordTimingLineStarts([main, trailing], 'word')[0]?.start_time_ms, 1500);
});

await test('word timing ignores an empty background', () => {
  const main = makeLine('main', 'main', 1500, 3000, 2000, 2500);
  const background = {
    ...makeLine('bg', 'background', 1000, 1800, 1000, 1800, 'main'),
    text: '',
  };
  assert.equal(synchronizeWordTimingLineStarts([main, background], 'word')[0]?.start_time_ms, 1500);
});

await test('word timing matches a duplicate key to its own following background', () => {
  const first = makeLine('dup', 'main', 2000, 3000, 2000, 2500);
  const firstBackground = makeLine('dup-bg', 'background', 1500, 1800, 1500, 1800, 'dup');
  const second = makeLine('dup', 'main', 4000, 4500, 4000, 4200);
  const withoutOwnBackground = synchronizeWordTimingLineStarts(
    [first, firstBackground, second],
    'word',
  );
  assert.equal(withoutOwnBackground[0]?.start_time_ms, 1500);
  assert.equal(withoutOwnBackground[2]?.start_time_ms, 4000);

  const secondBackground = makeLine('dup-bg-2', 'background', 3500, 3800, 3500, 3800, 'dup');
  const withOwnBackground = synchronizeWordTimingLineStarts(
    [first, firstBackground, second, secondBackground],
    'word',
  );
  assert.equal(withOwnBackground[0]?.start_time_ms, 1500);
  assert.equal(withOwnBackground[2]?.start_time_ms, 3500);
});

await test('word timing leaves a main line without word timing unchanged', () => {
  const main = makeLine('main', 'main', 1500, 3000, null);
  const background = makeLine('bg', 'background', 1000, 1800, 1000, 1800, 'main');
  const [syncedMain, syncedBackground] = synchronizeWordTimingLineStarts(
    [main, background],
    'word',
  );
  assert.ok(syncedMain);
  assert.ok(syncedBackground);
  assert.equal(syncedMain.start_time_ms, 1500);
  assert.equal(isBackgroundLineFirst(syncedBackground, syncedMain), true);
});

await test('blank timed lines are filtered individually', () => {
  const emptyMain = { ...makeLine('main', 'main', 12000, 17000, 12500, 13000), text: '' };
  const background = makeLine('bg', 'background', 12000, 16000, 12000, 16000, 'main');
  assert.deepEqual(itemIds(buildDisplayItems([emptyMain, background], true)), ['bg']);

  const main = makeLine('main', 'main', 1000, 3000, 1000, 2000);
  const emptyBackground = {
    ...makeLine('bg', 'background', 2000, 2500, 2000, 2500, 'main'),
    text: '',
  };
  assert.deepEqual(itemIds(buildDisplayItems([main, emptyBackground], true)), ['main']);
});

await test('narrow focus reserves the leading background height', () => {
  const lines = [
    makeLine('main', 'main', 2500, 17000, 3000, 4000),
    makeLine('bg', 'background', 2500, 16000, 2500, 16000, 'main'),
  ];
  const items = buildDisplayItems(lines, true);
  const mainIndex = mainDisplayIndex(items, 'main');
  const backgroundIndex = items.findIndex((item) => item.type === 'line' && item.line.id === 'bg');
  assert.deepEqual(getLeadingBackgroundIndices(items, mainIndex), [backgroundIndex]);
  assert.equal(
    getLeadingBackgroundHeight(items, mainIndex, new Set([backgroundIndex, mainIndex]), {
      [backgroundIndex]: 32,
    }),
    32,
  );
  assert.equal(
    getLeadingBackgroundHeight(items, mainIndex, new Set([mainIndex]), {
      [backgroundIndex]: 32,
    }),
    0,
  );
  const base = getLyricsAutoScrollOffset({
    variant: 'narrow',
    viewportHeight: 700,
    visualShift: 0,
    interludeFocusOffset: 0,
  });
  const withLeadingBackground = getLyricsAutoScrollOffset({
    variant: 'narrow',
    viewportHeight: 700,
    visualShift: 0,
    interludeFocusOffset: 0,
    leadingBackgroundHeight: 32,
  });
  assert.equal(base - withLeadingBackground, 32);
  assert.equal(
    getLyricsAutoScrollOffset({
      variant: 'side',
      viewportHeight: 700,
      visualShift: 0,
      interludeFocusOffset: 0,
      leadingBackgroundHeight: 32,
    }),
    getLyricsAutoScrollOffset({
      variant: 'side',
      viewportHeight: 700,
      visualShift: 0,
      interludeFocusOffset: 0,
    }),
  );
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
