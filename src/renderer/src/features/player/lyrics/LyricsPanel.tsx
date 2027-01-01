import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import LyricsScrollbar from '@/features/player/scrollbar/LyricsScrollbar';
import clsx from 'clsx';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useThemeStore } from '@/store/useThemeStore';
import { selectPlaybackAdvancing } from '@/features/player/runtime/selectPlaybackAdvancing';
import {
  interludeFocusOffsetRatio,
  interludeNextLineFocusLeadMs,
  manualResumeFollowDelayMs,
  maxLineSlideMs,
  narrowLyricsFocusAlpha,
  sideLyricsFocusAlpha,
  topInsetPx,
} from '@/features/player/lyrics/constants';
import InterludeItem from '@/features/player/lyrics/InterludeItem';
import {
  getInterludeFocusOffsetPx,
  getNarrowFocusAnchorPx,
  getInterludeNeighborShiftPx,
  getInterludeRowHeightPx,
} from '@/features/player/lyrics/layoutMetrics';
import LyricsLineItem from '@/features/player/lyrics/LyricsLineItem';
import {
  buildDisplayItems,
  getDisplayLineGroupStartIndex,
  getLeadingBackgroundHeight,
  getLineKaraokeEndMs,
  getLineCompressionHandoffStartMs,
  getLineEndMsByIndex,
} from '@/features/player/lyrics/lyricsDisplay';
import { createAnimatedLyricsTimeline } from '@/features/player/lyrics/animatedLyricsTimeline';
import { useAnimatedLyricsInterlude } from '@/features/player/lyrics/useAnimatedLyricsInterlude';
import { performanceLyricsTimingStrategy } from '@/features/player/lyrics/timingStrategy';
import {
  getLineSlideDelayMs,
  getLineSlideMs,
  getLyricsAutoScrollOffset,
  getRowOpacity,
  lineChangeEasing,
  PerformanceLyricsScroll,
} from '@/features/player/lyrics/performanceLyricsScroll';
import type { LyricsPanelProps } from '@/features/player/lyrics/types';
import {
  narrowControlsClipPath,
  useNarrowControlsMaskRef,
  narrowLyricsMaskImage,
} from '@/features/player/now-playing/shared/panelMask';
import { usePrecisePlaybackTime } from '@/features/player/lyrics/usePrecisePlaybackTime';

const REVEAL_POSITION_WAIT_MS = 200;

export default function LyricsPanel({
  isOpen,
  syncOnReveal,
  lyricsDocument,
  status,
  currentTime,
  onSeek,
  onUserScrollDirection,
  variant,
  narrowControlsVisible = true,
}: LyricsPanelProps) {
  const isPlaying = usePlayerStore(selectPlaybackAdvancing);
  const lines = useMemo(() => lyricsDocument?.lines ?? [], [lyricsDocument]);
  const hasTimestamps = (lyricsDocument?.timing_mode ?? 'none') !== 'none';
  const isTtml = lyricsDocument?.origin === 'native-ttml';
  // TTML 与 LRC 共用同一套切换/加速/淡出参数
  const timingStrategy = performanceLyricsTimingStrategy;
  const hasDuetLine = useMemo(() => lines.some((line) => line.is_duet === true), [lines]);
  const displayItems = useMemo(
    () => buildDisplayItems(lines, hasTimestamps, timingStrategy),
    [hasTimestamps, lines, timingStrategy],
  );
  const timeline = useMemo(
    () => createAnimatedLyricsTimeline(displayItems, lines, timingStrategy, isTtml),
    [displayItems, lines, timingStrategy, isTtml],
  );
  // Renders only when the focus, active rows or interlude stage change; karaoke rows animate from
  // preciseMsRef on their own frames.
  const { renderCurrentMs, preciseMsRef, syncRevision, revealRevision, isRevealPending } =
    usePrecisePlaybackTime(currentTime, syncOnReveal, timeline.getRenderKey);
  const { focusIndex: activeDisplayIndex, activeIndices } = useMemo(
    () => timeline.getSnapshot(renderCurrentMs, true),
    [timeline, renderCurrentMs],
  );
  const { exitingInterludeIndex, interludeExitKey, keepCurrentInterludeForExit, playbackSyncKey } =
    useAnimatedLyricsInterlude({
      activeDisplayIndex,
      displayItems,
      currentMs: renderCurrentMs,
      syncRevision,
      revealRevision,
    });
  // 换行和间奏开合时，行的滑动与间距变化共用同一时长，叠加后仍是一段连续运动。
  const [lineSlide, setLineSlide] = useState({ index: -1, ms: maxLineSlideMs });
  if (lineSlide.index !== activeDisplayIndex) {
    const item = displayItems[activeDisplayIndex];
    setLineSlide({
      index: activeDisplayIndex,
      ms:
        item?.type === 'line'
          ? getLineSlideMs((item.line.start_time_ms ?? 0) - renderCurrentMs)
          : maxLineSlideMs,
    });
  }
  const pendingLineSeekRef = useRef<{
    targetMs: number;
    revision: number;
    document: typeof lyricsDocument;
  } | null>(null);
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const [autoScroll] = useState(() => new PerformanceLyricsScroll());
  const userScrollingRef = useRef(false);
  const totalListHeightRef = useRef<number | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const scrollAreaRefWithMask = useNarrowControlsMaskRef(scrollAreaRef);
  const [topSpacerHeight, setTopSpacerHeight] = useState(0);
  const [bottomSpacerHeight, setBottomSpacerHeight] = useState(0);
  const viewportSizeRef = useRef<{ width: number; height: number } | null>(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [recenterVersion, setRecenterVersion] = useState(0);
  const firstScrollDoneRef = useRef(false);
  const [displayedRevealRevision, setDisplayedRevealRevision] = useState(0);
  const lastAutoScrollIndexRef = useRef<number | null>(null);
  const lastAutoScrollOffsetRef = useRef<number | null>(null);
  const preferSmoothAutoScrollRef = useRef(false);
  const pausedScrollRef = useRef(false);
  const [isUserScrolling, setIsUserScrolling] = useState(false);
  const userScrollTimeoutRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const lastTouchYRef = useRef<number | null>(null);

  useEffect(() => {
    const el = scrollAreaRef.current;
    if (!el) return;
    const update = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      const prevSize = viewportSizeRef.current;

      const alpha = variant === 'narrow' ? narrowLyricsFocusAlpha : sideLyricsFocusAlpha;
      setTopSpacerHeight(height * alpha);
      setBottomSpacerHeight(height * (1 - alpha));

      if (prevSize && (prevSize.width !== width || prevSize.height !== height)) {
        setLayoutVersion((version) => version + 1);
      }

      viewportSizeRef.current = { width, height };
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant]);

  const Header = useCallback(
    () => <div style={{ height: topSpacerHeight + topInsetPx }} aria-hidden />,
    [topSpacerHeight],
  );
  const Footer = useCallback(
    () => <div style={{ height: bottomSpacerHeight }} aria-hidden />,
    [bottomSpacerHeight],
  );

  const setScroller = useCallback(
    (element: HTMLElement | Window | null) => {
      if (element !== scrollerRef.current) autoScroll.cancel();
      scrollerRef.current = element instanceof HTMLElement ? element : null;
    },
    [autoScroll],
  );
  const handleTotalListHeightChanged = useCallback((height: number) => {
    const previous = totalListHeightRef.current;
    totalListHeightRef.current = height;
    // 测量纠正只在自动跟随时重新对齐，手动浏览不能被新挂载行抢回。
    if (previous !== null && Math.abs(previous - height) >= 0.5 && !userScrollingRef.current) {
      setLayoutVersion((version) => version + 1);
    }
  }, []);

  const handleUserInteraction = (direction?: 'up' | 'down', delta?: number) => {
    autoScroll.cancel();
    userScrollingRef.current = true;
    if (direction) onUserScrollDirection?.(direction, delta);
    setIsUserScrolling(true);
    lastAutoScrollIndexRef.current = null;
    preferSmoothAutoScrollRef.current = true;
    if (!isPlaying) pausedScrollRef.current = true;
    if (userScrollTimeoutRef.current) {
      clearTimeout(userScrollTimeoutRef.current);
    }
    userScrollTimeoutRef.current = setTimeout(() => {
      userScrollingRef.current = false;
      setIsUserScrolling(false);
      userScrollTimeoutRef.current = null;
    }, manualResumeFollowDelayMs);
  };

  // 播放状态变化不停止滚动：跳转后的短暂缓冲会让长距离滚动停在半路。
  useEffect(() => () => autoScroll.cancel(), [autoScroll, isOpen, lines]);

  useEffect(() => {
    return () => {
      if (userScrollTimeoutRef.current) {
        clearTimeout(userScrollTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    firstScrollDoneRef.current = false;
    totalListHeightRef.current = null;
    lastAutoScrollIndexRef.current = null;
    preferSmoothAutoScrollRef.current = false;
  }, [isOpen, lines]);

  useEffect(() => {
    if (!isOpen || !hasTimestamps || lines.length === 0) return;

    const timeout = window.setTimeout(() => {
      lastAutoScrollIndexRef.current = null;
      preferSmoothAutoScrollRef.current = true;
      setRecenterVersion((version) => version + 1);
    }, 120);

    return () => window.clearTimeout(timeout);
  }, [hasTimestamps, isOpen, lines]);

  useEffect(() => {
    if (layoutVersion === 0) return;
    lastAutoScrollIndexRef.current = null;
    preferSmoothAutoScrollRef.current = true;
  }, [layoutVersion]);

  useEffect(() => {
    if (isPlaying) pausedScrollRef.current = false;
  }, [isPlaying]);

  useEffect(
    () =>
      usePlayerStore.subscribe((state, previous) => {
        if (!state.isSeeking || previous.isSeeking) return;
        if (userScrollTimeoutRef.current) {
          clearTimeout(userScrollTimeoutRef.current);
          userScrollTimeoutRef.current = null;
        }
        pausedScrollRef.current = false;
        userScrollingRef.current = false;
        setIsUserScrolling(false);
        lastAutoScrollIndexRef.current = null;
      }),
    [],
  );

  const hasLyrics = status === 'ready' && lines.length > 0;

  if ((activeDisplayIndex < 0 || isUserScrolling) && displayedRevealRevision !== revealRevision) {
    setDisplayedRevealRevision(revealRevision);
  }

  const backgroundHeightsCacheRef = useRef<{
    items: typeof displayItems;
    heights: Record<number, number>;
  }>({ items: displayItems, heights: {} });
  const [backgroundHeights, setBackgroundHeights] = useState<Record<number, number>>({});
  const reportBackgroundHeight = useCallback(
    (displayIndex: number, height: number) => {
      const cache =
        backgroundHeightsCacheRef.current.items === displayItems
          ? backgroundHeightsCacheRef.current
          : { items: displayItems, heights: {} };
      backgroundHeightsCacheRef.current = cache;
      if (cache.heights[displayIndex] === height) return;
      cache.heights[displayIndex] = height;
      setBackgroundHeights({ ...cache.heights });
    },
    [displayItems],
  );

  const visualInterludeShifts = useMemo(() => {
    const shifts = new Array<number>(displayItems.length);
    const rowHeight = getInterludeRowHeightPx();
    const neighborShift = getInterludeNeighborShiftPx();
    const openInterludeIndices: number[] = [];
    let shift = 0;

    displayItems.forEach((item, displayIndex) => {
      shifts[displayIndex] = shift;
      if (item.type === 'interlude') {
        const closeAtMs = item.endMs - interludeNextLineFocusLeadMs;
        const isOpen =
          displayIndex === exitingInterludeIndex ||
          (renderCurrentMs >= item.startMs && renderCurrentMs < closeAtMs);
        if (isOpen) openInterludeIndices.push(displayIndex);
        else shift -= rowHeight;
        return;
      }
      if (item.type === 'line' && item.line.role === 'background') {
        // 背景行未激活：后续行上移其高度补偿（间奏式折叠，不占位）
        if (!activeIndices.has(displayIndex)) shift -= backgroundHeights[displayIndex] ?? 0;
      }
    });

    // 与动画模式一致：打开的间奏两侧各多推开 neighborShift。
    openInterludeIndices.forEach((interludeIndex) => {
      for (let displayIndex = 0; displayIndex < shifts.length; displayIndex++) {
        if (displayIndex < interludeIndex) shifts[displayIndex] -= neighborShift;
        else if (displayIndex > interludeIndex) shifts[displayIndex] += neighborShift;
      }
    });
    return shifts;
  }, [activeIndices, backgroundHeights, displayItems, exitingInterludeIndex, renderCurrentMs]);
  const getVisualInterludeShift = useCallback(
    (displayIndex: number) => visualInterludeShifts[displayIndex] ?? 0,
    [visualInterludeShifts],
  );

  const handleLineSeek = useCallback(
    (time: number) => {
      keepCurrentInterludeForExit();
      pendingLineSeekRef.current = {
        targetMs: time * 1000,
        revision: syncRevision,
        document: lyricsDocument,
      };
      onSeek(time);
    },
    [keepCurrentInterludeForExit, lyricsDocument, onSeek, syncRevision],
  );

  useEffect(() => {
    const pending = pendingLineSeekRef.current;
    if (pending && (!isOpen || pending.document !== lyricsDocument)) {
      pendingLineSeekRef.current = null;
      return;
    }
    if (
      !pending ||
      pending.revision === syncRevision ||
      Math.abs(renderCurrentMs - pending.targetMs) > 400
    )
      return;
    const frame = requestAnimationFrame(() => {
      if (pendingLineSeekRef.current !== pending) return;
      pendingLineSeekRef.current = null;
      if (userScrollTimeoutRef.current) {
        clearTimeout(userScrollTimeoutRef.current);
        userScrollTimeoutRef.current = null;
      }
      // 播放位置同步后再恢复跟随，避免旧时间轴先让被点击行变暗。
      userScrollingRef.current = false;
      setIsUserScrolling(false);
      lastAutoScrollIndexRef.current = null;
      preferSmoothAutoScrollRef.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, lyricsDocument, renderCurrentMs, syncRevision]);

  const getAutoScrollOffset = useCallback(
    (displayIndex: number) => {
      const item = displayItems[displayIndex];
      const visualShift = getVisualInterludeShift(displayIndex);
      const interludeFocusOffset =
        item?.type === 'interlude' ? -getInterludeFocusOffsetPx() * interludeFocusOffsetRatio : 0;
      const leadingBackgroundHeight =
        variant === 'narrow'
          ? getLeadingBackgroundHeight(displayItems, displayIndex, activeIndices, backgroundHeights)
          : 0;
      return getLyricsAutoScrollOffset({
        variant,
        viewportHeight: viewportSizeRef.current?.height ?? null,
        visualShift,
        interludeFocusOffset,
        leadingBackgroundHeight,
      });
    },
    [activeIndices, backgroundHeights, displayItems, getVisualInterludeShift, variant],
  );

  useEffect(() => {
    if (!isOpen || activeDisplayIndex < 0 || isUserScrolling) return;
    let observer: ResizeObserver | undefined;
    let timeout: number;
    const unsubscribe = useThemeStore.subscribe((state, previous) => {
      if (
        state.lyricsTranslationVisible === previous.lyricsTranslationVisible &&
        state.lyricsRomanizationVisible === previous.lyricsRomanizationVisible
      ) {
        return;
      }
      const scroller = scrollerRef.current;
      const row = scroller?.querySelector<HTMLElement>(`[data-item-index="${activeDisplayIndex}"]`);
      if (!scroller || !row?.parentElement) return;

      // 展开和收起会同时改变多行高度，在绘制前补偿焦点位置的位移。
      const focus = () => row.offsetTop + (variant === 'narrow' ? 0 : row.offsetHeight / 2);
      const anchor = focus() - scroller.scrollTop + autoScroll.getOffset(row);
      observer?.disconnect();
      window.clearTimeout(timeout);
      observer = new ResizeObserver(() => {
        if (userScrollingRef.current || !row.isConnected) return;
        autoScroll.move(scroller, activeDisplayIndex, focus() - anchor, false, 0);
      });
      observer.observe(row.parentElement);
      observer.observe(row);
      timeout = window.setTimeout(() => observer?.disconnect(), 500);
    });
    return () => {
      unsubscribe();
      observer?.disconnect();
      window.clearTimeout(timeout);
    };
  }, [activeDisplayIndex, autoScroll, isOpen, isUserScrolling, variant]);

  const pendingRevealRevision =
    isOpen &&
    hasLyrics &&
    hasTimestamps &&
    activeDisplayIndex >= 0 &&
    !isUserScrolling &&
    !isRevealPending &&
    displayedRevealRevision !== revealRevision
      ? revealRevision
      : null;

  useEffect(() => {
    if (pendingRevealRevision === null) return;
    // Keep the deadline for this reveal even if list measurements rerun the scroll effect.
    const timeout = window.setTimeout(() => {
      firstScrollDoneRef.current = false;
      preferSmoothAutoScrollRef.current = false;
      setDisplayedRevealRevision(pendingRevealRevision);
    }, REVEAL_POSITION_WAIT_MS);
    return () => window.clearTimeout(timeout);
  }, [pendingRevealRevision]);

  useEffect(() => {
    if (!isOpen || !hasTimestamps || lines.length === 0 || isRevealPending) return;
    if (activeDisplayIndex < 0) {
      autoScroll.cancel();
      lastAutoScrollIndexRef.current = null;
      return;
    }
    if (isUserScrolling) return;
    const snapOnReveal = pendingRevealRevision !== null;
    // 强制退场时先保留间奏位置，等三点收起再滚向歌词的最终焦点。
    if (
      !snapOnReveal &&
      exitingInterludeIndex === getDisplayLineGroupStartIndex(displayItems, activeDisplayIndex) - 1
    )
      return;
    const offset = getAutoScrollOffset(activeDisplayIndex);
    // 间奏退场收起后，焦点行索引可能不变，但可见位置会随偏移改变。
    if (
      !snapOnReveal &&
      lastAutoScrollIndexRef.current === activeDisplayIndex &&
      lastAutoScrollOffsetRef.current === offset
    ) {
      return;
    }

    let frame: number;
    let settled = false;
    const finish = () => {
      settled = true;
      if (pendingRevealRevision !== null) setDisplayedRevealRevision(pendingRevealRevision);
    };
    const scroll = () => {
      if (settled) return;
      if (userScrollingRef.current) {
        finish();
        return;
      }
      // 借用列表测量定位，但返回 null 阻止 scrollToIndex 的 listRefresh 重试链。
      // 否则用户已经滚走后，旧定位仍会在下一次行高测量时把画面拉回。
      virtuosoRef.current?.scrollIntoView({
        index: activeDisplayIndex,
        calculateViewLocation: ({ itemTop, itemBottom, viewportTop, viewportBottom }) => {
          if (settled) return null;
          if (userScrollingRef.current) {
            finish();
            return null;
          }
          const scroller = scrollerRef.current;
          if (!scroller || (snapOnReveal && viewportBottom <= viewportTop)) return null;
          const focusTop =
            variant === 'narrow'
              ? itemTop +
                getNarrowFocusAnchorPx()[
                  displayItems[activeDisplayIndex].type === 'interlude' ? 'interlude' : 'line'
                ]
              : (itemTop + itemBottom) / 2;
          autoScroll.move(
            scroller,
            activeDisplayIndex,
            focusTop - (viewportBottom - viewportTop) / 2 + offset,
            !snapOnReveal && (firstScrollDoneRef.current || preferSmoothAutoScrollRef.current),
            lineSlide.ms,
          );
          firstScrollDoneRef.current = true;
          lastAutoScrollIndexRef.current = activeDisplayIndex;
          lastAutoScrollOffsetRef.current = offset;
          preferSmoothAutoScrollRef.current = false;
          finish();
          return null;
        },
      });
      if (snapOnReveal && !settled) frame = requestAnimationFrame(scroll);
    };

    frame = requestAnimationFrame(scroll);
    return () => {
      settled = true;
      cancelAnimationFrame(frame);
    };
  }, [
    activeDisplayIndex,
    autoScroll,
    displayItems,
    exitingInterludeIndex,
    getAutoScrollOffset,
    isOpen,
    hasTimestamps,
    lines.length,
    isUserScrolling,
    isPlaying,
    isRevealPending,
    layoutVersion,
    lineSlide.ms,
    recenterVersion,
    pendingRevealRevision,
    variant,
  ]);

  return (
    <div
      className={clsx(
        'relative h-full w-full rounded-[22px] overflow-hidden',
        (isRevealPending || pendingRevealRevision !== null) && 'invisible',
      )}
    >
      <div
        ref={scrollAreaRefWithMask}
        className={clsx('relative z-10 mt-0', 'h-full')}
        style={
          variant === 'narrow'
            ? {
                maskImage: narrowLyricsMaskImage,
                WebkitMaskImage: narrowLyricsMaskImage,
                clipPath: narrowControlsClipPath,
              }
            : undefined
        }
        onWheel={(event) => {
          if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY))
            return;
          handleUserInteraction(event.deltaY > 0 ? 'down' : 'up', Math.abs(event.deltaY));
        }}
        onTouchStart={(event) => {
          lastTouchYRef.current = event.touches[0]?.clientY ?? null;
        }}
        onTouchMove={(event) => {
          const nextY = event.touches[0]?.clientY;
          const previousY = lastTouchYRef.current;
          const direction =
            previousY === null || nextY === undefined
              ? undefined
              : nextY < previousY
                ? 'down'
                : 'up';
          lastTouchYRef.current = nextY ?? null;
          handleUserInteraction(
            direction,
            previousY === null || nextY === undefined ? undefined : Math.abs(nextY - previousY),
          );
        }}
      >
        {hasLyrics && (
          <Virtuoso
            ref={virtuosoRef}
            scrollerRef={setScroller}
            tabIndex={-1}
            totalListHeightChanged={handleTotalListHeightChanged}
            className="h-full [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-none]"
            data={displayItems}
            components={{ Header, Footer }}
            defaultItemHeight={90}
            skipAnimationFrameInResizeObserver
            increaseViewportBy={{ top: 520, bottom: 520 }}
            itemContent={(displayIndex, item) => {
              const interludeShift = getVisualInterludeShift(displayIndex);
              const interludeShiftDelayMs = getLineSlideDelayMs(displayIndex, activeDisplayIndex);
              const isActive = activeIndices.has(displayIndex);

              if (item.type === 'interlude') {
                return (
                  <div
                    style={{
                      transform: `translateY(${interludeShift}px)`,
                      transition: `transform ${lineSlide.ms}ms ${lineChangeEasing} ${interludeShiftDelayMs}ms`,
                      willChange: 'transform',
                    }}
                  >
                    <InterludeItem
                      isActive={isActive}
                      forceExiting={displayIndex === exitingInterludeIndex}
                      forceExitKey={interludeExitKey}
                      playbackSyncKey={playbackSyncKey}
                      syncRevision={syncRevision}
                      suppressDots={false}
                      currentMs={renderCurrentMs}
                      preciseMsRef={preciseMsRef}
                      startMs={item.startMs}
                      dotsStartMs={item.dotsStartMs}
                      endMs={item.endMs}
                    />
                  </div>
                );
              }

              return (
                <LyricsLineItem
                  line={item.line}
                  isActive={isActive}
                  rowOpacity={
                    isActive || isUserScrolling || pausedScrollRef.current
                      ? 1
                      : getRowOpacity(displayIndex, activeDisplayIndex)
                  }
                  interludeShift={interludeShift}
                  interludeShiftDurationMs={lineSlide.ms}
                  interludeShiftDelayMs={interludeShiftDelayMs}
                  lineEndMs={getLineKaraokeEndMs(
                    item.line,
                    getLineEndMsByIndex(lines, item.lineIndex),
                  )}
                  nextLineStartMs={
                    item.line.words?.length
                      ? getLineCompressionHandoffStartMs(lines, item.lineIndex)
                      : null
                  }
                  currentTime={renderCurrentMs / 1000}
                  preciseMsRef={preciseMsRef}
                  isPlaying={isPlaying}
                  playbackSyncKey={syncRevision}
                  onSeek={handleLineSeek}
                  variant={variant}
                  isBackground={item.line.role === 'background'}
                  hasDuetLine={hasDuetLine}
                  onBackgroundHeight={
                    item.line.role === 'background'
                      ? (height) => reportBackgroundHeight(displayIndex, height)
                      : undefined
                  }
                />
              );
            }}
          />
        )}
      </div>
      {hasLyrics && (
        <LyricsScrollbar
          viewportRef={scrollerRef}
          revealOnScroll={false}
          style={
            variant === 'narrow'
              ? {
                  bottom: narrowControlsVisible ? 'var(--np-controls-fade)' : '1.5rem',
                }
              : { bottom: 0 }
          }
          onUserScroll={(delta) =>
            handleUserInteraction(delta > 0 ? 'down' : 'up', Math.abs(delta))
          }
        />
      )}
    </div>
  );
}
