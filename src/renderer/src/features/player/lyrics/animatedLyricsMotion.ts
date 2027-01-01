import {
  getInterludeSpring,
  getLineChangeSpring,
  lineSyncedSpring,
  type AnimatedSpringParams,
} from '@/features/player/lyrics/animatedLyricsSpring';
import type { DisplayItem } from '@/features/player/lyrics/types';
import {
  getDisplayLineGroupStartIndex,
  getLineKaraokeEndMs,
} from '@/features/player/lyrics/lyricsDisplay';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

interface AnimatedLyricsMotionArgs {
  activeDisplayIndex: number;
  displayItems: DisplayItem[];
  isPlaying: boolean;
  isUserScrolling: boolean;
}

interface AnimatedLyricsMotionDelayArgs extends AnimatedLyricsMotionArgs {
  itemTops: readonly number[];
  itemHeights: readonly number[];
  visualShifts: readonly number[];
  targetScrollY: number;
  viewportHeight: number;
  /** 内容向下移动，回到前面的歌词。 */
  isScrollingBack: boolean;
  parentDisplayIndexMap: ReadonlyMap<number, number>;
  backgroundHeights: Readonly<Record<number, number>>;
  activeIndices: ReadonlySet<number>;
}

interface AnimatedLyricsRowVisualArgs {
  distanceFromActive: number;
  isActive: boolean;
  isUserScrolling: boolean;
  pausedScroll: boolean;
  variant: 'side' | 'narrow';
}

export interface AnimatedLyricsRowVisualStyle {
  filter: string;
  opacity: string;
}

export function getAnimatedLyricsRowVisualStyle({
  distanceFromActive,
  isActive,
  isUserScrolling,
  pausedScroll,
  variant,
}: AnimatedLyricsRowVisualArgs): AnimatedLyricsRowVisualStyle {
  // 激活行（含重叠双亮的非焦点行）不模糊、不透明减淡；
  // 未激活行按距离模糊 + 降低不透明度。
  const blurPx = isActive
    ? 0
    : variant === 'narrow'
      ? Math.min(2.8, 0.3 + distanceFromActive * 0.45)
      : Math.min(5.4, 0.8 + distanceFromActive * 1.05);
  const rowOpacity = isActive
    ? 1
    : variant === 'narrow'
      ? Math.max(0.35, 0.85 - distanceFromActive * 0.07)
      : Math.max(0.22, 0.82 - distanceFromActive * 0.12);
  const showAll = isUserScrolling || pausedScroll;
  return {
    filter: showAll || blurPx <= 0.01 ? 'none' : `blur(${blurPx.toFixed(2)}px)`,
    opacity: String(showAll ? 1 : rowOpacity),
  };
}

/** 计算动画优先歌词的纵向滚动弹簧参数。 */
export function getAnimatedLyricsSpringParams({
  activeDisplayIndex,
  displayItems,
  isPlaying,
  isUserScrolling,
}: AnimatedLyricsMotionArgs): AnimatedSpringParams {
  if (
    !isPlaying ||
    isUserScrolling ||
    activeDisplayIndex <= 0 ||
    activeDisplayIndex >= displayItems.length
  ) {
    return { stiffness: 90, damping: 15, mass: 1 };
  }

  const currentItem = displayItems[activeDisplayIndex];
  const groupStartIndex = getDisplayLineGroupStartIndex(displayItems, activeDisplayIndex);
  const previousGroupItem = displayItems[groupStartIndex - 1];
  if (currentItem.type === 'interlude' || previousGroupItem?.type === 'interlude') {
    return getInterludeSpring(
      displayItems.some((item) => item.type === 'line' && item.line.words.length > 0),
    );
  }
  if (currentItem.line.role !== 'main' || currentItem.line.start_time_ms === null) {
    return { stiffness: 90, damping: 15, mass: 1 };
  }

  const currentStartMs = currentItem.line.start_time_ms;
  let nextMainStartMs = currentStartMs;
  let previousGroupEndMs: number | null = null;
  let hasPreviousMain = false;
  const currentLineId = currentItem.line.id;
  // 取实际演唱词尾，避免 <p> 延长时间和压缩后的视觉词尾影响节奏判断。
  // 同时保留此前仍在演唱的重叠声部、背景和声的尾部。
  for (let index = activeDisplayIndex - 1; index >= 0; index--) {
    const item = displayItems[index];
    if (item.type === 'interlude') break;
    // 前置到本行上方的和声属于当前组，不能算成上一组的结尾。
    if (
      item.type === 'line' &&
      item.line.role === 'background' &&
      item.line.parent_id === currentLineId
    ) {
      continue;
    }
    // 换行取决于上一主唱行的词尾；无真实行尾的逐行歌词使用固定弹簧。
    if (
      !hasPreviousMain &&
      item.line.role === 'main' &&
      item.line.words.length === 0 &&
      (item.line.end_time_ms === null || item.line.end_time_inferred)
    ) {
      return lineSyncedSpring;
    }
    const endMs = getLineKaraokeEndMs(item.line, nextMainStartMs);
    if (endMs !== null) previousGroupEndMs = Math.max(previousGroupEndMs ?? endMs, endMs);
    if (item.line.role === 'main') {
      hasPreviousMain = true;
      nextMainStartMs = item.line.start_time_ms ?? nextMainStartMs;
    }
  }
  if (!hasPreviousMain || previousGroupEndMs === null)
    return { stiffness: 90, damping: 15, mass: 1 };

  return getLineChangeSpring((clamp(currentStartMs - previousGroupEndMs, 150, 700) - 150) / 550);
}

/**
 * 走在前面的歌词组先动，行距只会先拉开再收回：往前滚从上往下起步，往回滚从下往上起步且间隔减半。
 * 只有目标位置进入视口的歌词组才累计牵引延迟。
 */
export function getAnimatedLyricsMotionDelays({
  activeDisplayIndex,
  displayItems,
  isPlaying,
  isUserScrolling,
  itemTops,
  itemHeights,
  visualShifts,
  targetScrollY,
  viewportHeight,
  isScrollingBack,
  parentDisplayIndexMap,
  backgroundHeights,
  activeIndices,
}: AnimatedLyricsMotionDelayArgs): number[] {
  const delays = new Array<number>(displayItems.length).fill(0);
  if (isUserScrolling || !isPlaying || activeDisplayIndex < 0) return delays;

  const groupBottoms = itemTops.map(
    (top, index) => top + (visualShifts[index] ?? 0) + (itemHeights[index] ?? 0) - targetScrollY,
  );
  parentDisplayIndexMap.forEach((parentIndex, index) => {
    if (!activeIndices.has(index)) return;
    groupBottoms[parentIndex] = Math.max(
      groupBottoms[parentIndex],
      groupBottoms[index] + (backgroundHeights[index] ?? 0),
    );
  });

  let delay = 0;
  if (isScrollingBack) {
    for (let index = displayItems.length - 1; index >= 0; index--) {
      if (parentDisplayIndexMap.has(index)) continue;
      delays[index] = delay;
      if (displayItems[index].type === 'interlude') continue;
      const top = itemTops[index] + (visualShifts[index] ?? 0) - targetScrollY;
      if (top <= viewportHeight && groupBottoms[index] >= 0) delay += 0.025;
    }
    parentDisplayIndexMap.forEach((parentIndex, index) => {
      delays[index] = delays[parentIndex];
    });
    return delays;
  }

  let baseDelay = 0.05;
  displayItems.forEach((item, index) => {
    if (parentDisplayIndexMap.has(index)) return;
    delays[index] = delay;
    // 背景和声与父行只算一组，间奏占位不额外增加一个歌词组。
    if (item.type === 'interlude') return;
    if (groupBottoms[index] >= 0) {
      delay += baseDelay;
      if (index >= activeDisplayIndex) baseDelay /= 1.05;
    }
  });
  // 和声可以排在父行上方，父行的延迟在遍历时还没算出，遍历后统一复制。
  parentDisplayIndexMap.forEach((parentIndex, index) => {
    delays[index] = delays[parentIndex];
  });
  return delays;
}
