import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import LyricsScrollbar from '@/features/player/scrollbar/LyricsScrollbar';
import clsx from 'clsx';
import { flushSync } from 'react-dom';
import { motion, type PanInfo } from 'framer-motion';
import { usePlayerStore } from '@/store/usePlayerStore';
import { selectPlaybackAdvancing } from '@/features/player/runtime/selectPlaybackAdvancing';
import { useThemeStore } from '@/store/useThemeStore';
import { useAnimatedLyricsInterlude } from '@/features/player/lyrics/useAnimatedLyricsInterlude';
import {
  useAnimatedLyricsLayout,
  useAnimatedLyricsMeasurements,
} from '@/features/player/lyrics/useAnimatedLyricsLayout';
import { useAnimatedLyricsAnimator } from '@/features/player/lyrics/useAnimatedLyricsAnimator';
import { usePrecisePlaybackTime } from '@/features/player/lyrics/usePrecisePlaybackTime';
import {
  interludeFocusOffsetRatio,
  interludeNextLineFocusLeadMs,
  lineFadeOutMs,
  lineSeekSyncToleranceMs,
} from '@/features/player/lyrics/constants';
import {
  getAnimatedLyricsMotionDelays,
  getAnimatedLyricsSpringParams,
} from '@/features/player/lyrics/animatedLyricsMotion';
import { lineSeekSpring } from '@/features/player/lyrics/animatedLyricsSpring';
import {
  buildDisplayItems,
  getDisplayLineGroupStartIndex,
  getLineCompressionHandoffStartMs,
  getLineKaraokeEndMs,
  getLineEndMsByIndex,
} from '@/features/player/lyrics/lyricsDisplay';
import { animationLyricsTimingStrategy } from '@/features/player/lyrics/timingStrategy';
import {
  LyricsFrameScheduler,
  LyricsFrameTaskRegistry,
  LyricsFrameSchedulerContext,
  LyricsFrameTaskRegistryContext,
} from '@/features/player/lyrics/lyricsFrameScheduler';
import { getLyricsDebugSink } from '@/features/player/lyrics/lyricsDebug';
import AnimatedLyricsLayoutItem from '@/features/player/lyrics/AnimatedLyricsLayoutItem';
import InterludeItem from '@/features/player/lyrics/InterludeItem';
import LyricsLineItem from '@/features/player/lyrics/LyricsLineItem';
import type { LyricsPanelProps } from '@/features/player/lyrics/types';
import {
  narrowControlsClipPath,
  useNarrowControlsMaskRef,
  narrowLyricsMaskImage,
} from '@/features/player/now-playing/shared/panelMask';
import { createAnimatedLyricsTimeline } from '@/features/player/lyrics/animatedLyricsTimeline';
import {
  LyricsGpuRenderer,
  type LyricsGpuContext,
} from '@/features/player/lyrics/lyricsGpuRenderer';

function AnimatedLyricsPanel({
  isOpen,
  syncOnReveal,
  lyricsDocument,
  status,
  currentTime,
  onSeek,
  onUserScrollDirection,
  variant = 'side',
  narrowControlsVisible = true,
}: LyricsPanelProps) {
  const { i18n } = useTranslation();
  const isPlaying = usePlayerStore(selectPlaybackAdvancing);
  const lyricLineBlendEnabled = useThemeStore((state) => state.lyricLineBlendEnabled);
  const lyricFloatMode = useThemeStore((state) => state.lyricFloatMode);
  const lyricKerningEnabled = useThemeStore((state) => state.lyricKerningEnabled);
  const gpuLyricsEnabled = useThemeStore((state) => state.gpuLyricsEnabled);
  const translationLanguage = useThemeStore((state) => state.lyricsTranslationLanguage);
  const translationVisible = useThemeStore((state) => state.lyricsTranslationVisible);
  const romanizationVisible = useThemeStore((state) => state.lyricsRomanizationVisible);
  const gpuCanvasRef = useRef<HTMLCanvasElement>(null);
  const gpuRendererRef = useRef<LyricsGpuRenderer | null>(null);
  const lines = useMemo(() => lyricsDocument?.lines ?? [], [lyricsDocument]);
  const hasTimestamps = (lyricsDocument?.timing_mode ?? 'none') !== 'none';
  const isTtml = lyricsDocument?.origin === 'native-ttml';
  // TTML 与 LRC 共用同一套切换/加速/淡出参数
  const timingStrategy = animationLyricsTimingStrategy;
  const hasDuetLine = useMemo(() => lines.some((line) => line.is_duet === true), [lines]);
  const manualScrollActiveRef = useRef(false);
  const pausedScrollRef = useRef(false);
  const pendingLineSeekRef = useRef<{
    syncRevision: number;
    targetMs: number;
  } | null>(null);
  const seekExitFallbackRef = useRef<number | null>(null);
  const [lineSeekIndex, setLineSeekIndex] = useState<number | null>(null);
  const [seekExit, setSeekExit] = useState<{
    items: object;
    indices: number[];
    targetMs: number;
    syncRevision: number;
    startedAt: number;
  } | null>(null);
  const [isUserScrolling, setIsUserScrolling] = useState(false);
  const [pausedScroll, setPausedScroll] = useState(false);
  // The panel owns one frame loop. Child karaoke rows register content work
  // with it instead of allocating one requestAnimationFrame per row.
  const [frameScheduler] = useState(() => new LyricsFrameScheduler());
  const [contentRegistry] = useState(() => new LyricsFrameTaskRegistry(frameScheduler, 'content'));

  useEffect(
    () => () => {
      contentRegistry.dispose();
      frameScheduler.dispose();
    },
    [contentRegistry, frameScheduler],
  );

  const hasLyrics = status === 'ready' && lines.length > 0;
  const displayItems = useMemo(
    () => buildDisplayItems(lines, hasTimestamps, timingStrategy),
    [hasTimestamps, lines, timingStrategy],
  );
  const timeline = useMemo(
    () => createAnimatedLyricsTimeline(displayItems, lines, timingStrategy, isTtml),
    [displayItems, lines, timingStrategy, isTtml],
  );
  const { renderCurrentMs, preciseMsRef, syncRevision, revealRevision, isRevealPending } =
    usePrecisePlaybackTime(currentTime, syncOnReveal, timeline.getRenderKey, frameScheduler);
  const [paintedRevealRevision, setPaintedRevealRevision] = useState(0);
  const {
    focusIndex: activeDisplayIndex,
    activeIndices,
    karaokeActiveIndices,
  } = useMemo(() => timeline.getSnapshot(renderCurrentMs, true), [timeline, renderCurrentMs]);
  // Swapping a row between static text and KaraokeText mounts its DOM and measures it. A deferred
  // render keeps that work out of the line-change commit; active rows ignore it.
  const staticKaraokeIndex = useDeferredValue(activeDisplayIndex);
  const { exitingInterludeIndex, interludeExitKey, keepCurrentInterludeForExit, playbackSyncKey } =
    useAnimatedLyricsInterlude({
      activeDisplayIndex,
      displayItems,
      currentMs: renderCurrentMs,
      syncRevision,
      revealRevision,
    });
  const openInterludeIndex = (() => {
    const candidateIndices = [
      activeDisplayIndex,
      getDisplayLineGroupStartIndex(displayItems, activeDisplayIndex) - 1,
    ];
    return (
      candidateIndices.find((displayIndex) => {
        const item = displayItems[displayIndex];
        return (
          item?.type === 'interlude' &&
          renderCurrentMs >= item.startMs &&
          renderCurrentMs < item.endMs - interludeNextLineFocusLeadMs
        );
      }) ?? -1
    );
  })();
  const parentDisplayIndexMap = useMemo(() => {
    const map = new Map<number, number>();
    const lineIdToDisplayIndex = new Map<string, number>();
    displayItems.forEach((item, index) => {
      if (item.type === 'line' && item.line.id) {
        lineIdToDisplayIndex.set(item.line.id, index);
      }
    });
    displayItems.forEach((item, index) => {
      if (item.type === 'line' && item.line.role === 'background' && item.line.parent_id) {
        const parentIdx = lineIdToDisplayIndex.get(item.line.parent_id);
        if (parentIdx !== undefined) {
          map.set(index, parentIdx);
        }
      }
    });
    return map;
  }, [displayItems]);

  const {
    snapshot: measurements,
    backgroundHeights,
    observeItem,
    scrollAreaRef,
  } = useAnimatedLyricsMeasurements(displayItems);
  const scrollAreaRefWithMask = useNarrowControlsMaskRef(scrollAreaRef);
  const interludeMetrics = measurements.interludeMetrics;

  const activeItem = displayItems[activeDisplayIndex];

  // The layout fallback must use the same target that the animator follows.
  // Keeping a stale manual target in the automatic-follow window pins old
  // rows (usually the beginning of the song) in the DOM indefinitely.
  const shouldAutoFollow = isOpen && hasLyrics && !isUserScrolling && !pausedScroll;

  const visualInterludeShifts = useMemo(() => {
    const shifts = new Array<number>(displayItems.length);
    const { rowHeight, neighborShift } = interludeMetrics;
    const openInterludeIndices = new Set(
      [exitingInterludeIndex, openInterludeIndex].filter(
        (displayIndex): displayIndex is number => displayIndex !== null && displayIndex >= 0,
      ),
    );
    let shift = 0;

    displayItems.forEach((item, displayIndex) => {
      shifts[displayIndex] = shift;
      if (item.type === 'interlude') {
        if (!openInterludeIndices.has(displayIndex)) shift -= rowHeight;
        return;
      }
      if (item.type === 'line' && item.line.role === 'background') {
        // 布局模型中背景行高度为 0（不占位）；激活时撑开真实高度，
        // 后续行下移补偿（间奏式出现：拉开距离 + 淡入）
        if (activeIndices.has(displayIndex)) {
          shift += backgroundHeights[displayIndex] ?? 0;
        }
      }
    });

    openInterludeIndices.forEach((interludeIndex) => {
      for (let displayIndex = 0; displayIndex < displayItems.length; displayIndex++) {
        if (displayIndex < interludeIndex) shifts[displayIndex] -= neighborShift;
        else if (displayIndex > interludeIndex) shifts[displayIndex] += neighborShift;
      }
    });
    return shifts;
  }, [
    activeIndices,
    backgroundHeights,
    displayItems,
    exitingInterludeIndex,
    interludeMetrics,
    openInterludeIndex,
  ]);

  const {
    activeTargetScrollY,
    maxScrollY,
    contentHeight,
    itemHeights,
    itemTops,
    setTargetScrollY,
    targetScrollY,
    visibleIndices,
    updateSpringVisibleIndices,
    viewportHeight,
    fallbackVisibleIndices,
  } = useAnimatedLyricsLayout({
    activeDisplayIndex,
    activeIndices,
    activeFocusOffset:
      activeItem?.type === 'interlude'
        ? -interludeMetrics.focusOffset * interludeFocusOffsetRatio
        : 0,
    displayItems,
    includeActiveWindow: shouldAutoFollow,
    interludeRowHeight: interludeMetrics.rowHeight,
    variant,
    visualShifts: visualInterludeShifts,
    measurements,
    parentDisplayIndexMap,
  });
  const renderedIndices = useMemo(
    () =>
      seekExit?.items === displayItems && seekExit.indices.length
        ? [...new Set([...visibleIndices, ...seekExit.indices])].sort((left, right) => left - right)
        : visibleIndices,
    [displayItems, seekExit, visibleIndices],
  );

  useEffect(() => {
    if (
      !seekExit ||
      seekExit.items !== displayItems ||
      seekExit.syncRevision === syncRevision ||
      Math.abs(renderCurrentMs - seekExit.targetMs) > lineSeekSyncToleranceMs
    )
      return;
    const remainingMs = Math.max(0, lineFadeOutMs - (performance.now() - seekExit.startedAt));
    const timer = window.setTimeout(() => {
      setSeekExit((current) => (current === seekExit ? null : current));
    }, remainingMs);
    return () => window.clearTimeout(timer);
  }, [displayItems, renderCurrentMs, seekExit, syncRevision]);

  useEffect(
    () => () => {
      if (seekExitFallbackRef.current !== null) window.clearTimeout(seekExitFallbackRef.current);
    },
    [],
  );

  // This is a panel-commit counter, deliberately separate from the
  // MutationObserver batches collected by the profile script. It is only
  // observable while a diagnostics sink is installed.
  useLayoutEffect(() => {
    getLyricsDebugSink()?.({
      type: 'react-commit',
      displayItemCount: displayItems.length,
      visibleRowCount: visibleIndices.length,
      activeDisplayIndex,
    });
  });

  useEffect(() => {
    pausedScrollRef.current = false;
    manualScrollActiveRef.current = false;
    pendingLineSeekRef.current = null;
    const frame = requestAnimationFrame(() => {
      if (manualScrollActiveRef.current) return;
      setPausedScroll(false);
      setIsUserScrolling(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, lines]);

  useEffect(() => {
    if (!isPlaying) return;
    pausedScrollRef.current = false;
    const frame = requestAnimationFrame(() => setPausedScroll(false));
    return () => cancelAnimationFrame(frame);
  }, [isPlaying]);

  useEffect(() => {
    let frame: number | null = null;
    const unsubscribe = usePlayerStore.subscribe((state, previous) => {
      if (!state.isSeeking || previous.isSeeking) return;
      if (frame !== null) cancelAnimationFrame(frame);
      // 歌词时钟在下一帧才同步到新位置；同一帧恢复跟随，避免各行先朝旧歌词行移动。
      frame = requestAnimationFrame(() => {
        frame = null;
        pausedScrollRef.current = false;
        manualScrollActiveRef.current = false;
        setPausedScroll(false);
        setIsUserScrolling(false);
      });
    });
    return () => {
      unsubscribe();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, []);

  const animatorTargetScrollY = shouldAutoFollow ? activeTargetScrollY : targetScrollY;

  const seekContextRef = useRef({
    keepCurrentInterludeForExit,
    isUserScrolling,
    syncRevision,
    onSeek,
    activeIndices,
    displayItems,
    timeline,
  });
  useInsertionEffect(() => {
    seekContextRef.current = {
      keepCurrentInterludeForExit,
      isUserScrolling,
      syncRevision,
      onSeek,
      activeIndices,
      displayItems,
      timeline,
    };
  }, [
    keepCurrentInterludeForExit,
    isUserScrolling,
    syncRevision,
    onSeek,
    activeIndices,
    displayItems,
    timeline,
  ]);
  const handleLineSeek = useCallback((time: number) => {
    const context = seekContextRef.current;
    const targetMs = time * 1000;
    // 目标时刻仍在演唱的行（如与点击行重叠的上一句）不能进入退出态，否则要等退出结束才重新亮起。
    const { focusIndex, karaokeActiveIndices: targetActiveIndices } =
      context.timeline.getSnapshot(targetMs);
    const indices = [...context.activeIndices].filter((index) => {
      const item = context.displayItems[index];
      return item?.type === 'line' && item.line.words.length > 0 && !targetActiveIndices.has(index);
    });
    // Commit the exit state before the async seek can publish its new clock to the old row.
    const exit = indices.length
      ? {
          items: context.displayItems,
          indices,
          targetMs,
          syncRevision: context.syncRevision,
          startedAt: performance.now(),
        }
      : null;
    flushSync(() => {
      setSeekExit(exit);
      setLineSeekIndex(focusIndex);
    });
    if (seekExitFallbackRef.current !== null) window.clearTimeout(seekExitFallbackRef.current);
    seekExitFallbackRef.current = exit
      ? window.setTimeout(() => {
          setSeekExit((current) => (current === exit ? null : current));
        }, 2500)
      : null;
    context.keepCurrentInterludeForExit();
    if (context.isUserScrolling) {
      pendingLineSeekRef.current = {
        syncRevision: context.syncRevision,
        targetMs: time * 1000,
      };
    }
    context.onSeek(time);
  }, []);

  useEffect(() => {
    const pendingSeek = pendingLineSeekRef.current;
    if (!pendingSeek || pendingSeek.syncRevision === syncRevision) return;
    if (Math.abs(renderCurrentMs - pendingSeek.targetMs) > lineSeekSyncToleranceMs) return;

    const frame = requestAnimationFrame(() => {
      if (pendingLineSeekRef.current !== pendingSeek) return;
      pendingLineSeekRef.current = null;
      // seek 已同步到新歌词行后再恢复跟随，避免旧播放位置先进入一次弹簧目标。
      manualScrollActiveRef.current = false;
      setIsUserScrolling(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [renderCurrentMs, syncRevision]);
  // 离开点击跳转到的行后，恢复普通换行弹簧。
  useEffect(() => {
    if (lineSeekIndex === null || activeDisplayIndex !== lineSeekIndex) return;
    return () => setLineSeekIndex((current) => (current === lineSeekIndex ? null : current));
  }, [activeDisplayIndex, lineSeekIndex]);
  const isLineSeekTarget = activeDisplayIndex === lineSeekIndex && !isUserScrolling;
  const dynamicSpringParams = useMemo(
    () =>
      isLineSeekTarget
        ? lineSeekSpring
        : getAnimatedLyricsSpringParams({
            activeDisplayIndex,
            displayItems,
            isPlaying,
            isUserScrolling,
          }),
    [activeDisplayIndex, displayItems, isLineSeekTarget, isPlaying, isUserScrolling],
  );
  const getMotionDelays = useCallback(
    (isScrollingBack: boolean) =>
      getAnimatedLyricsMotionDelays({
        activeDisplayIndex,
        displayItems,
        isPlaying,
        isUserScrolling,
        itemTops,
        itemHeights,
        visualShifts: visualInterludeShifts,
        targetScrollY: animatorTargetScrollY,
        viewportHeight,
        isScrollingBack,
        parentDisplayIndexMap,
        backgroundHeights,
        activeIndices,
      }),
    [
      activeDisplayIndex,
      displayItems,
      isPlaying,
      isUserScrolling,
      itemTops,
      itemHeights,
      visualInterludeShifts,
      animatorTargetScrollY,
      viewportHeight,
      parentDisplayIndexMap,
      backgroundHeights,
      activeIndices,
    ],
  );
  const {
    registerAnimatedRow,
    beginManualScroll,
    scrollManualBy,
    scrollManualTo,
    canResumeAutoFollow,
    getAutoFollowDelay,
    getScrollOffset,
    subscribeScroll,
    forEachMountedRow,
  } = useAnimatedLyricsAnimator({
    manualScrollRef: manualScrollActiveRef,
    activeDisplayIndex,
    activeIndices,
    getDelays: getMotionDelays,
    modelIdentity: displayItems,
    rowCount: displayItems.length,
    springParams: dynamicSpringParams,
    targetScrollY: animatorTargetScrollY,
    visualShifts: visualInterludeShifts,
    isUserScrolling,
    pausedScroll,
    variant,
    parentDisplayIndexMap,
    frameScheduler,
    itemTops,
    itemHeights,
    viewportHeight,
    fallbackVisibleIndices,
    onVisibleIndicesChange: updateSpringVisibleIndices,
    syncRevision,
    revealRevision,
  });

  const gpuContext: LyricsGpuContext = {
    itemTops,
    variant,
    isLive: (index) =>
      activeIndices.has(parentDisplayIndexMap.get(index) ?? index) ||
      activeIndices.has(index) ||
      karaokeActiveIndices.has(index) ||
      (seekExit?.items === displayItems && seekExit.indices.includes(index)),
    isEligible: (index) => displayItems[index]?.type === 'line',
    appearanceKey: [
      lyricLineBlendEnabled,
      lyricFloatMode,
      lyricKerningEnabled,
      translationLanguage,
      i18n.language,
      translationVisible,
      romanizationVisible,
    ].join('|'),
  };
  const gpuContextRef = useRef(gpuContext);
  useInsertionEffect(() => {
    gpuContextRef.current = gpuContext;
  });
  useLayoutEffect(() => {
    const canvas = gpuCanvasRef.current;
    if (!gpuLyricsEnabled || !canvas) return;
    let renderer: LyricsGpuRenderer;
    try {
      renderer = new LyricsGpuRenderer(
        canvas,
        frameScheduler,
        forEachMountedRow,
        subscribeScroll,
        gpuContextRef.current,
      );
    } catch (error) {
      console.error('GPU 歌词渲染初始化失败，继续使用 DOM 渲染', error);
      return;
    }
    gpuRendererRef.current = renderer;
    return () => {
      renderer.dispose();
      gpuRendererRef.current = null;
    };
  }, [forEachMountedRow, frameScheduler, gpuLyricsEnabled, subscribeScroll]);
  useLayoutEffect(() => {
    gpuRendererRef.current?.setContext(gpuContextRef.current);
  });
  useLayoutEffect(() => {
    if (!gpuLyricsEnabled || revealRevision === paintedRevealRevision) return;
    // Let the scheduled GPU paint replace its previous frame before showing the canvas.
    const frame = requestAnimationFrame(() => setPaintedRevealRevision(revealRevision));
    return () => cancelAnimationFrame(frame);
  }, [gpuLyricsEnabled, paintedRevealRevision, revealRevision]);
  const rowShellOf = (target: EventTarget) =>
    target instanceof Element
      ? target.closest<HTMLElement>('[data-animated-lyrics-row-key]')
      : null;

  useEffect(() => {
    if (!isPlaying || !isUserScrolling) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frame: number | null = null;
    const check = () => {
      if (!manualScrollActiveRef.current) return;
      if (!canResumeAutoFollow()) {
        const delay = getAutoFollowDelay();
        if (delay !== null) timer = setTimeout(check, Math.max(16, delay));
        return;
      }
      frame = requestAnimationFrame(() => {
        if (!manualScrollActiveRef.current) return;
        if (!canResumeAutoFollow()) {
          check();
          return;
        }
        flushSync(() => {
          manualScrollActiveRef.current = false;
          setIsUserScrolling(false);
        });
      });
    };
    check();
    return () => {
      if (timer !== null) clearTimeout(timer);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [activeDisplayIndex, canResumeAutoFollow, getAutoFollowDelay, isPlaying, isUserScrolling]);

  const handleManualDelta = useCallback(
    (deltaY: number, continuous = false) => {
      if (!Number.isFinite(deltaY) || deltaY === 0) return;
      pendingLineSeekRef.current = null;
      if (!manualScrollActiveRef.current) {
        manualScrollActiveRef.current = true;
        beginManualScroll();
      }
      onUserScrollDirection?.(deltaY > 0 ? 'down' : 'up', Math.abs(deltaY));
      setIsUserScrolling(true);
      if (!isPlaying) {
        pausedScrollRef.current = true;
        setPausedScroll(true);
      }
      setTargetScrollY(scrollManualBy(deltaY, maxScrollY, continuous));
    },
    [
      beginManualScroll,
      isPlaying,
      maxScrollY,
      onUserScrollDirection,
      scrollManualBy,
      setTargetScrollY,
    ],
  );

  return (
    <LyricsFrameSchedulerContext.Provider value={frameScheduler}>
      <LyricsFrameTaskRegistryContext.Provider value={contentRegistry}>
        <div
          className={clsx(
            'relative h-full w-full rounded-[22px] overflow-hidden',
            (isRevealPending || (gpuLyricsEnabled && revealRevision !== paintedRevealRevision)) &&
              'invisible',
          )}
          style={lyricLineBlendEnabled ? undefined : { contain: 'strict' }}
        >
          <motion.div
            ref={scrollAreaRefWithMask}
            className={clsx(
              'relative mt-0 overflow-hidden touch-none',
              !lyricLineBlendEnabled && 'z-10',
              'h-full',
            )}
            style={
              variant === 'narrow'
                ? {
                    maskImage: narrowLyricsMaskImage,
                    WebkitMaskImage: narrowLyricsMaskImage,
                    clipPath: narrowControlsClipPath,
                  }
                : undefined
            }
            onPan={(_event: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) =>
              handleManualDelta(-info.delta.y, true)
            }
          >
            {gpuLyricsEnabled && (
              <canvas
                ref={gpuCanvasRef}
                aria-hidden
                className="pointer-events-none absolute inset-0 size-full"
              />
            )}
            {hasLyrics && (
              <div
                className="relative"
                data-animated-display-count={displayItems.length}
                style={{ height: contentHeight }}
                onPointerOver={(event) =>
                  gpuRendererRef.current?.setInteracting('hover', rowShellOf(event.target))
                }
                onPointerLeave={() => gpuRendererRef.current?.setInteracting('hover', null)}
                onFocus={(event) =>
                  gpuRendererRef.current?.setInteracting('focus', rowShellOf(event.target))
                }
                onBlur={() => gpuRendererRef.current?.setInteracting('focus', null)}
              >
                {renderedIndices.map((displayIndex) => {
                  const item = displayItems[displayIndex];
                  if (!item) return null;
                  const interludeShift = visualInterludeShifts[displayIndex] ?? 0;
                  const isActive = activeIndices.has(displayIndex);
                  const isKaraokeActive = karaokeActiveIndices.has(displayIndex);
                  const parentIndex = parentDisplayIndexMap.get(displayIndex) ?? displayIndex;

                  return (
                    <AnimatedLyricsLayoutItem
                      key={
                        item.type === 'line'
                          ? `line-${item.lineIndex}`
                          : `interlude-${item.afterLineIndex}-${item.startMs}`
                      }
                      index={displayIndex}
                      onAnimateMount={registerAnimatedRow}
                      onMount={observeItem}
                      top={itemTops[displayIndex]}
                    >
                      {item.type === 'interlude' ? (
                        <div>
                          <InterludeItem
                            isActive={isActive}
                            forceExiting={displayIndex === exitingInterludeIndex}
                            forceExitKey={interludeExitKey}
                            playbackSyncKey={playbackSyncKey}
                            syncRevision={syncRevision}
                            suppressDots={false}
                            currentMs={renderCurrentMs}
                            preciseMsRef={preciseMsRef}
                            isPlaying={isPlaying}
                            startMs={item.startMs}
                            dotsStartMs={item.dotsStartMs}
                            endMs={item.endMs}
                          />
                        </div>
                      ) : (
                        <LyricsLineItem
                          line={item.line}
                          isActive={isActive}
                          isKaraokeActive={isKaraokeActive}
                          isSeekExiting={
                            seekExit?.items === displayItems &&
                            seekExit.indices.includes(displayIndex)
                          }
                          interludeShift={interludeShift}
                          interludeShiftDurationMs={0}
                          lineEndMs={getLineKaraokeEndMs(
                            item.line,
                            getLineEndMsByIndex(lines, item.lineIndex),
                          )}
                          nextLineStartMs={
                            item.line.words?.length
                              ? getLineCompressionHandoffStartMs(lines, item.lineIndex)
                              : null
                          }
                          enableTightHandoffTailCompression={
                            timingStrategy.compressTightHandoffTail
                          }
                          currentTime={renderCurrentMs / 1000}
                          preciseMsRef={preciseMsRef}
                          isPlaying={isPlaying}
                          playbackSyncKey={syncRevision}
                          onSeek={handleLineSeek}
                          animatedMotion
                          variant={variant}
                          isBackground={item.line.role === 'background'}
                          hasDuetLine={hasDuetLine}
                          staticInactiveKaraoke={
                            staticKaraokeIndex >= 0 &&
                            Math.abs(staticKaraokeIndex - parentIndex) > 1
                          }
                        />
                      )}
                    </AnimatedLyricsLayoutItem>
                  );
                })}
              </div>
            )}
          </motion.div>
          {hasLyrics && (
            <LyricsScrollbar
              viewportRef={scrollAreaRef}
              style={
                variant === 'narrow'
                  ? {
                      bottom: narrowControlsVisible ? 'var(--np-controls-fade)' : '1.5rem',
                    }
                  : { bottom: 0 }
              }
              virtual={{
                height: contentHeight,
                offset: animatorTargetScrollY,
                getOffset: getScrollOffset,
                subscribe: subscribeScroll,
                onWheel: handleManualDelta,
                onScrollTo: (offset, behavior) => {
                  if (!manualScrollActiveRef.current) {
                    manualScrollActiveRef.current = true;
                    beginManualScroll();
                  }
                  const delta = offset - getScrollOffset();
                  if (delta !== 0)
                    onUserScrollDirection?.(delta > 0 ? 'down' : 'up', Math.abs(delta));
                  setIsUserScrolling(true);
                  if (!isPlaying) {
                    pausedScrollRef.current = true;
                    setPausedScroll(true);
                  }
                  setTargetScrollY(scrollManualTo(offset, maxScrollY, behavior !== 'smooth'));
                },
              }}
            />
          )}
        </div>
      </LyricsFrameTaskRegistryContext.Provider>
    </LyricsFrameSchedulerContext.Provider>
  );
}

const areAnimatedLyricsPanelPropsEqual = (previous: LyricsPanelProps, next: LyricsPanelProps) =>
  previous.isOpen === next.isOpen &&
  previous.syncOnReveal === next.syncOnReveal &&
  previous.lyricsDocument === next.lyricsDocument &&
  previous.status === next.status &&
  previous.onSeek === next.onSeek &&
  previous.onUserScrollDirection === next.onUserScrollDirection &&
  previous.variant === next.variant &&
  previous.narrowControlsVisible === next.narrowControlsVisible &&
  previous.playerEffectMode === next.playerEffectMode;

// 播放时间由内部精确时钟订阅；父组件的进度刷新不应重新执行歌词布局。
export default memo(AnimatedLyricsPanel, areAnimatedLyricsPanelPropsEqual);
