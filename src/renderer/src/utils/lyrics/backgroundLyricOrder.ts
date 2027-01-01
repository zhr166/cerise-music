import type { LyricsLine } from '@/types';

/** 比较背景行与主行先后时使用的首个词起点；无词时退回行起点。 */
export function getLyricsLineFirstWordStartMs(line: LyricsLine): number | null {
  return line.words[0]?.start_time_ms ?? line.start_time_ms;
}

/**
 * 背景行的首个词早于主行首个词时，背景行显示在主行上方。
 * 行级起点可能被同步成同一时间，所以必须先比较首个词。
 */
export function isBackgroundLineFirst(backgroundLine: LyricsLine, mainLine: LyricsLine): boolean {
  const backgroundStart = getLyricsLineFirstWordStartMs(backgroundLine);
  const mainStart = getLyricsLineFirstWordStartMs(mainLine);
  return backgroundStart !== null && mainStart !== null && backgroundStart < mainStart;
}
