import {
  maxLineSlideMs,
  narrowLyricsFocusAlpha,
  sideLyricsFocusAlpha,
} from '@/features/player/lyrics/constants';

export const lineChangeEasing = 'cubic-bezier(0.4, 0.1, 0, 1)';
/** 换行滑动的最短时间，也是换行的最小提前量。 */
export const minLineSlideMs = 480;
/** 焦点行以下各行依次晚一点起步，第四行之后不再增加。 */
const followingRowDelaysMs = [0, 25, 43.75, 56.25, 62.5];
// 起点必须落在列表的预渲染范围（520px）内，否则会露出尚未挂载的行。
const maxSlidePx = 480;
const longScrollMs = 450;

const smoothstep = (progress: number) => progress * progress * (3 - 2 * progress);

/** 含缓动的进度；动画结束后没有进度，视为已经到位。 */
const getProgress = (animation: Animation) => animation.effect?.getComputedTiming().progress ?? 1;
const getSlideKeyframes = (fromPx: number): Keyframe[] => [
  { transform: `translateY(${fromPx}px)` },
  { transform: 'translateY(0)' },
];

/** 从相邻行起逐行减淡，已唱过的行再多减一档；幅度同动画模式的宽布局，但远处的行保留更多亮度。 */
export function getRowOpacity(index: number, focusIndex: number): number {
  const steps =
    index < focusIndex ? focusIndex - index + 1 : focusIndex >= 0 ? index - focusIndex : 1;
  return Math.max(0.35, 0.82 - steps * 0.12);
}

/** 该行在换行时比焦点行晚多久起步。 */
export const getLineSlideDelayMs = (index: number, focusIndex: number) =>
  followingRowDelaysMs[Math.min(Math.max(0, index - focusIndex), followingRowDelaysMs.length - 1)];

/** 性能模式自动滚动偏移；窄布局还要为当前组上方的前置和声留出可见高度。 */
export const getLyricsAutoScrollOffset = ({
  variant,
  viewportHeight,
  visualShift,
  interludeFocusOffset,
  leadingBackgroundHeight = 0,
}: {
  variant?: 'side' | 'narrow';
  viewportHeight: number | null;
  visualShift: number;
  interludeFocusOffset: number;
  leadingBackgroundHeight?: number;
}) => {
  const isNarrow = variant === 'narrow';
  const baseOffset = Math.round(
    visualShift + interludeFocusOffset - (isNarrow ? leadingBackgroundHeight : 0),
  );
  if (viewportHeight === null) return baseOffset;
  const alpha = isNarrow ? narrowLyricsFocusAlpha : sideLyricsFocusAlpha;
  return baseOffset + Math.round(viewportHeight * (0.5 - alpha));
};

/** 换行比下一行开唱提前多久：行间空隙越长越早，两行紧接时也留出最短的滑动时间。 */
export const getLineLeadMs = (gapMs: number) =>
  minLineSlideMs +
  ((Math.min(maxLineSlideMs, Math.max(200, gapMs)) - 200) / (maxLineSlideMs - 200)) *
    (maxLineSlideMs - minLineSlideMs);

/** 换行滑动的时间：在下一行开唱时停稳。 */
export const getLineSlideMs = (availableMs: number) =>
  Math.min(maxLineSlideMs, Math.max(minLineSlideMs, availableMs));

/**
 * 换行时列表只定位一次，再由各行的位移动画从原位置滑到新位置，动画期间不改变滚动位置。
 * 超出预渲染范围的长距离跳转仍逐帧滚动。
 */
export class PerformanceLyricsScroll {
  private slides = new Map<HTMLElement, { fromPx: number; animation: Animation }>();
  private slideIndex = -1;
  private frame: number | null = null;
  private scroll: {
    element: HTMLElement;
    index: number;
    target: number;
    start: number;
    progress: number;
  } | null = null;

  /** 停止滚动。进行中的行位移会自行结束，提前取消会让画面跳动。 */
  cancel() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.scroll = null;
  }

  move(element: HTMLElement, index: number, target: number, smooth: boolean, slideMs: number) {
    target = Math.max(
      0,
      Math.min(target, Math.max(0, element.scrollHeight - element.clientHeight)),
    );
    // 列表测量修正同一目标时不得重新启动缓动，否则长距离滚动会反复减速。
    if (smooth && this.scroll?.element === element && this.scroll.index === index) {
      this.scroll.target = target;
      return;
    }
    this.cancel();
    const isCorrection = this.slideIndex === index;
    this.slideIndex = index;
    if (!smooth) {
      this.slides.forEach(({ animation }) => animation.cancel());
      this.slides.clear();
      element.scrollTo({ top: target, behavior: 'instant' });
      return;
    }
    const delta = target - element.scrollTop;
    if (Math.abs(delta) < 0.5) return;
    const offsets = new Map(
      Array.from(element.querySelectorAll<HTMLElement>('[data-item-index]'), (row) => [
        row,
        this.getOffset(row),
      ]),
    );
    const largestOffset = Math.max(0, ...Array.from(offsets.values(), Math.abs));
    if (Math.abs(delta) + largestOffset > maxSlidePx) {
      this.scroll = { element, index, target, start: performance.now(), progress: 0 };
      this.frame = requestAnimationFrame(this.tick);
      return;
    }

    element.scrollTo({ top: target, behavior: 'instant' });
    const previous = this.slides;
    this.slides = new Map();
    offsets.forEach((offset, row) => {
      const slide = previous.get(row);
      const remaining = slide ? 1 - getProgress(slide.animation) : 0;
      if (isCorrection && slide && remaining > 0.01) {
        // 修正沿用原来的进度，只改变剩余距离；起点按剩余比例反推。
        const fromPx = slide.fromPx + delta / remaining;
        (slide.animation.effect as KeyframeEffect).setKeyframes(getSlideKeyframes(fromPx));
        this.slides.set(row, { fromPx, animation: slide.animation });
        return;
      }
      slide?.animation.cancel();
      const fromPx = offset + delta;
      const animation = row.animate(getSlideKeyframes(fromPx), {
        duration: slideMs,
        easing: isCorrection ? 'ease-in-out' : lineChangeEasing,
        // 往回跳时各行向下移动，同时起步；上方的行先走会压到下方还没让开的行。
        delay:
          isCorrection || fromPx < 0
            ? 0
            : getLineSlideDelayMs(Number(row.dataset.itemIndex), index),
        fill: 'backwards',
      });
      this.slides.set(row, { fromPx, animation });
    });
  }

  /** 该行当前离最终位置还差多远。 */
  getOffset(row: HTMLElement) {
    const slide = this.slides.get(row);
    return slide ? slide.fromPx * (1 - getProgress(slide.animation)) : 0;
  }

  private tick = (now: number) => {
    this.frame = null;
    const scroll = this.scroll;
    if (!scroll) return;
    const t = Math.min(1, Math.max(0, (now - scroll.start) / longScrollMs));
    const progress = smoothstep(t);
    // 从实际位置推进剩余距离，吸收列表的高度修正，不跳回旧起点。
    const fraction =
      scroll.progress >= 1 ? 1 : (progress - scroll.progress) / (1 - scroll.progress);
    scroll.element.scrollTo({
      top: scroll.element.scrollTop + (scroll.target - scroll.element.scrollTop) * fraction,
      behavior: 'instant',
    });
    scroll.progress = progress;
    if (t === 1) this.scroll = null;
    else this.frame = requestAnimationFrame(this.tick);
  };
}
