import type {
  LyricsAgent,
  LyricsDocument,
  LyricsLine,
  LyricsMetadata,
  LyricsTimingMode,
  LyricsWord,
} from '@/types';

const NS_TTM = 'http://www.w3.org/ns/ttml#metadata';
const NS_ITUNES = 'http://music.apple.com/lyric-ttml-internal';
const NS_ITUNES_LEGACY = 'http://www.apple.com/lyric-ttml-internal';
const NS_XML = 'http://www.w3.org/XML/1998/namespace';

const ITUNES_NAMESPACES = [NS_ITUNES, NS_ITUNES_LEGACY];

// 可注入解析器：浏览器 DOMParser 与测试用的 @xmldom/xmldom 均满足该结构
export interface LyricsDomParser {
  parseFromString(text: string, mimeType: string): Document;
}

export interface ParseTtmlLyricsOptions {
  domParser?: LyricsDomParser;
  sourcePath?: string | null;
}

interface TtmlWord {
  start: number;
  end: number;
  text: string;
}

interface TtmlBackground {
  text: string;
  words: TtmlWord[];
  translation: string | null;
  translations: Record<string, string>;
  romanization: string | null;
  start: number | null;
  end: number | null;
}

interface TtmlContent {
  text: string;
  words: TtmlWord[];
  translation: string | null;
  translations: Record<string, string>;
  romanization: string | null;
  background: TtmlBackground | null;
}

interface TtmlSidecarText {
  translations?: Record<string, TtmlSidecarText>;
  main: string;
  background: string | null;
  mainWords?: TtmlWord[];
  backgroundWords?: TtmlWord[];
}

interface TtmlParsedHead {
  metadata: LyricsMetadata;
  sidecarTranslations: Map<string, TtmlSidecarText>;
  sidecarTransliterations: Map<string, TtmlSidecarText>;
}

const MULTI_SPACE_RE = /\s+/g;

function normalizeText(raw: string | null | undefined, trim = false): string {
  if (!raw) return '';
  const normalized = raw.replace(MULTI_SPACE_RE, ' ');
  return trim ? normalized.trim() : normalized;
}

function getLocalName(element: Element): string {
  return (
    element.localName ||
    (element.nodeName.includes(':') ? element.nodeName.split(':').pop()! : element.nodeName)
  );
}

function descendantElements(element: Element): Element[] {
  const result: Element[] = [];
  for (const child of Array.from(element.children)) {
    result.push(child);
    result.push(...descendantElements(child));
  }
  return result;
}

const TIME_RE = /^(?:(?:(?<hours>\d+):)?(?<minutes>\d+):)?(?<seconds>\d+(?:\.\d+)?)$/;

export function parseTtmlTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const clean = value.trim();
  if (!clean) return null;
  if (clean.endsWith('s')) {
    const seconds = Number(clean.slice(0, -1));
    return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
  }
  const match = clean.match(TIME_RE);
  if (!match?.groups) return null;
  const seconds = Number(match.groups.seconds);
  const minutes = match.groups.minutes ? parseInt(match.groups.minutes, 10) : 0;
  const hours = match.groups.hours ? parseInt(match.groups.hours, 10) : 0;
  if (!Number.isFinite(seconds)) return null;
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

function getAttr(element: Element, namespace: string, localName: string): string | null {
  const namespaced = element.getAttributeNS(namespace, localName);
  if (namespaced) return namespaced;
  if (!element.hasAttributes()) return null;
  for (const attr of Array.from(element.attributes)) {
    const attrLocalName =
      attr.localName ||
      (attr.nodeName.includes(':') ? attr.nodeName.split(':').pop() : attr.nodeName);
    if (attrLocalName === localName) return attr.value;
  }
  return null;
}

function getITunesAttr(element: Element, localName: string): string | null {
  for (const ns of ITUNES_NAMESPACES) {
    const value = element.getAttributeNS(ns, localName);
    if (value) return value;
  }
  return getAttr(element, NS_ITUNES, localName);
}

// begin/end/dur 解析；dur 仅在没有 end 时作为 end 的推导
function getTiming(element: Element): { begin: number | null; end: number | null } {
  const begin = parseTtmlTime(getAttr(element, NS_XML, 'begin'));
  const end = parseTtmlTime(getAttr(element, NS_XML, 'end'));
  const dur = parseTtmlTime(getAttr(element, NS_XML, 'dur'));
  let effectiveEnd = end;
  if (effectiveEnd === null && begin !== null && dur !== null) {
    effectiveEnd = begin + dur;
  }
  return { begin, end: effectiveEnd };
}

function stripBackgroundParens(text: string): string {
  return text
    .replace(/^[(（]+/, '')
    .replace(/[)）]+$/, '')
    .trim();
}

function translationLanguage(element: Element): string {
  for (let current: Element | null = element; current; current = current.parentElement) {
    const language = getAttr(current, NS_XML, 'lang');
    if (language?.trim()) return language.trim().toLowerCase();
  }
  return 'und';
}

function isSimplifiedChinese(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    const language = getAttr(current, NS_XML, 'lang');
    if (language === null) continue;
    const parts = language.toLowerCase().split('-');
    return (
      parts[0] === 'zh' &&
      (parts.includes('hans') ||
        (!parts.includes('hant') && (parts.includes('cn') || parts.includes('sg'))))
    );
  }
  return false;
}

// 解析 <p> 的混合内容：主唱 span 逐字时间、纯文本、x-bg / x-translation / x-roman。
// 逐词 span 之间及 span 首尾的空格都并入相邻 word 的 text（保持 "You come" 类渲染兼容）。
function parseContent(element: Element): TtmlContent {
  let text = '';
  const words: TtmlWord[] = [];
  let translation: string | null = null;
  const translations: Record<string, string> = {};
  let translationIsSimplifiedChinese = false;
  let romanization: string | null = null;
  let background: TtmlBackground | null = null;
  const appendWordSpace = () => {
    const lastWord = words[words.length - 1];
    if (lastWord && !/\s$/.test(lastWord.text)) lastWord.text += ' ';
  };

  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 3) {
      const raw = child.textContent ?? '';
      const isFormattingWhitespace = raw.includes('\n') && raw.trim() === '';
      if (isFormattingWhitespace) continue;
      const normalized = normalizeText(raw);
      if (normalized.trim() === '') {
        appendWordSpace();
        text += normalized;
        continue;
      }
      text += normalized;
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const role = getAttr(el, NS_TTM, 'role');
    if (role === 'x-bg') {
      background = parseBackground(el);
      continue;
    }
    if (role === 'x-translation') {
      const candidate = normalizeText(el.textContent, true);
      const simplifiedChinese = isSimplifiedChinese(el);
      if (candidate) translations[translationLanguage(el)] = candidate;
      // 每行只显示一种翻译，优先简体中文，否则保留首个非空译文。
      if (
        candidate &&
        (translation === null || (simplifiedChinese && !translationIsSimplifiedChinese))
      ) {
        translation = candidate;
        translationIsSimplifiedChinese = simplifiedChinese;
      }
      continue;
    }
    if (role === 'x-roman') {
      romanization = normalizeText(el.textContent, true);
      continue;
    }
    const { begin, end } = getTiming(el);
    if (begin !== null && end !== null) {
      const rawText = normalizeText(el.textContent);
      text += rawText;
      const cleanText = rawText.trim();
      if (cleanText.length === 0) {
        appendWordSpace();
        continue;
      }
      // Formatted TTML often stores word separators inside timed spans ("word "). Preserve
      // them on the previous/current word instead of trimming the span text away.
      if (/^\s/.test(rawText)) appendWordSpace();
      words.push({ start: begin, end, text: cleanText });
      if (/\s$/.test(rawText)) appendWordSpace();
      continue;
    }
    const rawText = normalizeText(el.textContent);
    text += rawText;
    if (rawText.trim() === '') appendWordSpace();
  }

  const lastWord = words[words.length - 1];
  if (lastWord) lastWord.text = lastWord.text.trimEnd();

  return {
    text: normalizeText(text, true),
    words,
    translation,
    translations,
    romanization,
    background,
  };
}

// x-bg 内部同样按 span 拆词，并去掉首尾括号。
// 背景行时间优先取自身 word 时间，外层 span begin/end 仅作回退。
function parseBackground(element: Element): TtmlBackground {
  const { text, words, translation, translations, romanization } = parseContent(element);
  const { begin: bgBegin, end: bgEnd } = getTiming(element);

  const cleanedText = stripBackgroundParens(normalizeText(text, true));
  if (words.length > 0) {
    words[0].text = words[0].text.trimStart().replace(/^[(（]+/, '').trimStart();
    words[words.length - 1].text = words[words.length - 1].text
      .trimEnd()
      .replace(/[)）]+$/, '')
      .trimEnd();
    return {
      text: cleanedText,
      words,
      translation,
      translations,
      romanization,
      start: words[0].start ?? bgBegin,
      end: words[words.length - 1].end ?? bgEnd,
    };
  }
  return {
    text: cleanedText,
    words,
    translation,
    translations,
    romanization,
    start: bgBegin,
    end: bgEnd,
  };
}

// sidecar（translations / transliterations）中的 <text for="L1">，可内嵌 x-bg 译文
function parseSidecarContent(element: Element): TtmlSidecarText {
  let main = '';
  let background: string | null = null;
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 3) {
      main += normalizeText(child.textContent);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const role = getAttr(el, NS_TTM, 'role');
    if (role === 'x-bg') {
      background = stripBackgroundParens(normalizeText(el.textContent, true));
      continue;
    }
    main += normalizeText(el.textContent);
  }
  return { main: normalizeText(main, true), background };
}

function toLyricsWords(words: TtmlWord[], pronunciation?: TtmlWord[]): LyricsWord[] {
  const result = words.map<LyricsWord>((word) => ({
    start_time_ms: word.start,
    end_time_ms: word.end,
    text: word.text,
  }));
  if (!pronunciation?.length) return result;

  for (const syllable of pronunciation) {
    let bestIndex = -1;
    let bestScore = 0;
    for (const [index, word] of words.entries()) {
      if (!word.text.trim()) continue;
      // Punctuation and the following syllable can share a start time.
      if (Math.abs(word.start - syllable.start) <= 2 && Math.abs(word.end - syllable.end) <= 2) {
        bestIndex = index;
        break;
      }
      const overlap = Math.min(word.end, syllable.end) - Math.max(word.start, syllable.start);
      if (overlap <= 0) continue;
      const span = Math.max(word.end, syllable.end) - Math.min(word.start, syllable.start);
      const score = overlap / span;
      if (score >= 0.1 && score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    const bestWord = result[bestIndex];
    if (bestWord) bestWord.romanization = (bestWord.romanization ?? '') + syllable.text;
  }
  for (const word of result) {
    if (word.romanization) word.romanization = word.romanization.trim();
  }
  return result;
}

function parseHead(head: Element): TtmlParsedHead {
  const metadata: LyricsMetadata = {};
  const sidecarTranslations = new Map<string, TtmlSidecarText>();
  const sidecarTransliterations = new Map<string, TtmlSidecarText>();
  const agents: LyricsAgent[] = [];

  const collectSidecar = (
    container: Element,
    target: Map<string, TtmlSidecarText>,
    multilingual = false,
  ) => {
    for (const textEl of descendantElements(container)) {
      if (getLocalName(textEl) !== 'text') continue;
      const forKey = getITunesAttr(textEl, 'for');
      if (!forKey) continue;
      const content = parseSidecarContent(textEl);
      if (!target.has(forKey)) target.set(forKey, content);
      if (multilingual) {
        const existing = target.get(forKey)!;
        (existing.translations ??= {})[translationLanguage(textEl)] = {
          main: content.main,
          background: content.background,
        };
      }
    }
  };

  for (const el of descendantElements(head)) {
    const localName = getLocalName(el);
    if (localName === 'agent') {
      const id = getAttr(el, NS_XML, 'id');
      if (!id) continue;
      const type = getAttr(el, NS_TTM, 'type') ?? null;
      const nameEl = descendantElements(el).find((d) => getLocalName(d) === 'name');
      const name = nameEl ? normalizeText(nameEl.textContent, true) : '';
      agents.push({ id, type, name: name || null });
    } else if (localName === 'songwriter') {
      const name = normalizeText(el.textContent, true);
      if (name) (metadata.songwriters ??= []).push(name);
    } else if (localName === 'translation') {
      collectSidecar(el, sidecarTranslations, true);
    } else if (localName === 'transliteration') {
      for (const textEl of descendantElements(el)) {
        if (getLocalName(textEl) !== 'text') continue;
        const forKey = getITunesAttr(textEl, 'for');
        if (!forKey || sidecarTransliterations.has(forKey)) continue;
        const { text, words, background } = parseContent(textEl);
        sidecarTransliterations.set(forKey, {
          main: text,
          background: background?.text ?? null,
          mainWords: words,
          backgroundWords: background?.words ?? [],
        });
      }
    }
  }

  if (agents.length > 0) metadata.agents = agents;
  return { metadata, sidecarTranslations, sidecarTransliterations };
}

interface TtmlParsedBody {
  lines: LyricsLine[];
  hasWords: boolean;
}

function parseBody(
  body: Element,
  sidecarTranslations: Map<string, TtmlSidecarText>,
  sidecarTransliterations: Map<string, TtmlSidecarText>,
  agents: LyricsAgent[],
): TtmlParsedBody {
  const lines: LyricsLine[] = [];
  let hasWords = false;
  let internalIndex = 0;

  // 对唱识别：
  // group 类型（合唱）永远非对唱且不参与交替；无 agent 行归为默认 v1；
  // 交替出现的不同 person agent 构成左右对唱，相同 agent 保持原侧。
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  let lastPersonAgentId: string | null = null;
  let lastPersonIsDuet = false;

  const processLine = (p: Element, songPart: string | null) => {
    const key = getITunesAttr(p, 'key');
    const id = key ?? `line-${internalIndex + 1}`;
    internalIndex++;

    const agentId = getAttr(p, NS_TTM, 'agent');
    const agentKey = agentId ?? 'v1';
    const agent = agentById.get(agentKey);
    const isGroup = agent?.type === 'group';
    let isDuet = false;
    if (!isGroup) {
      if (lastPersonAgentId === null) {
        // 第一个非合唱演唱者：other 类型（伴唱角色）强制对唱
        isDuet = agent?.type === 'other';
        lastPersonAgentId = agentKey;
        lastPersonIsDuet = isDuet;
      } else if (lastPersonAgentId === agentKey) {
        isDuet = lastPersonIsDuet;
      } else {
        isDuet = !lastPersonIsDuet;
        lastPersonAgentId = agentKey;
        lastPersonIsDuet = isDuet;
      }
    }
    const content = parseContent(p);
    const { begin: pBegin, end: pEnd } = getTiming(p);

    const sidecarTransliteration = sidecarTransliterations.get(id);
    const words = toLyricsWords(content.words, sidecarTransliteration?.mainWords);
    if (words.length > 0) hasWords = true;

    // 行模型：行起止以 <p>
    // 自身 begin/end 为准（含背景和声尾段），词时间仅用于逐词渐变；缺 <p> 时间时回退首/末词。
    // 注意：不把 <p> 整行文本回退成单 word——逐行 TTML 的行只该有行时序，
    // 单 word 会让渲染层误判为逐字（Karaoke 逐字渐变），与逐行 LRC（words=[]）不一致。
    const mainStart = pBegin ?? (words.length > 0 ? words[0].start_time_ms : null);
    const mainEnd = pEnd ?? (words.length > 0 ? words[words.length - 1].end_time_ms : null);

    const sidecarTranslation = sidecarTranslations.get(id);

    lines.push({
      id,
      parent_id: null,
      role: 'main',
      start_time_ms: mainStart ?? null,
      end_time_ms: mainEnd ?? null,
      text: content.text,
      words,
      translation: content.translation ?? sidecarTranslation?.main ?? null,
      translations: {
        ...Object.fromEntries(
          Object.entries(sidecarTranslation?.translations ?? {})
            .filter(([, value]) => value.main)
            .map(([language, value]) => [language, value.main]),
        ),
        ...content.translations,
      },
      romanization: content.romanization ?? sidecarTransliteration?.main ?? null,
      agent_id: agentId ?? null,
      is_duet: isDuet,
      section: songPart ?? null,
    });

    const background = content.background;
    if (background) {
      const bgWords = toLyricsWords(background.words, sidecarTransliteration?.backgroundWords);
      if (bgWords.length > 0) hasWords = true;
      lines.push({
        id: `${id}-bg`,
        parent_id: id,
        role: 'background',
        start_time_ms: bgWords.length > 0 ? bgWords[0].start_time_ms : background.start,
        end_time_ms:
          bgWords.length > 0
            ? (bgWords[bgWords.length - 1].end_time_ms ?? background.end)
            : background.end,
        text: background.text,
        words: bgWords,
        translation: background.translation ?? sidecarTranslation?.background ?? null,
        translations: {
          ...Object.fromEntries(
            Object.entries(sidecarTranslation?.translations ?? {})
              .filter(([, value]) => value.background)
              .map(([language, value]) => [language, value.background!]),
          ),
          ...background.translations,
        },
        romanization: background.romanization ?? sidecarTransliteration?.background ?? null,
        agent_id: null,
        // 背景和声跟随父行左右布局，避免右侧对唱行的和声跳到左侧。
        is_duet: isDuet,
        section: songPart ?? null,
      });
    }
  };

  for (const element of Array.from(body.children)) {
    const localName = getLocalName(element);
    if (localName === 'div') {
      const songPart = getITunesAttr(element, 'songPart') ?? getITunesAttr(element, 'song-part');
      for (const p of descendantElements(element)) {
        if (getLocalName(p) === 'p') processLine(p, songPart);
      }
    } else if (localName === 'p') {
      processLine(element, null);
    }
  }

  return { lines, hasWords };
}

/**
 * 逐词歌词中，前置和声可能比主行更早开始。将主行的行起点同步到两者中较早的起点，
 * 让整组在最早的声音出现时激活并结束前置间奏；逐词时间与行尾保持不变。
 * 逐行歌词不调整，保留行起点用于判断主行与和声的先后。
 */
export function synchronizeWordTimingLineStarts(
  lines: LyricsLine[],
  timingMode: LyricsTimingMode,
): LyricsLine[] {
  if (timingMode !== 'word') return lines;
  const backgroundStartByParent = new Map<string, number>();
  for (const line of lines) {
    if (line.role !== 'background' || !line.parent_id) continue;
    const start = line.start_time_ms ?? line.words[0]?.start_time_ms ?? null;
    if (start === null) continue;
    const previous = backgroundStartByParent.get(line.parent_id);
    if (previous === undefined || start < previous) {
      backgroundStartByParent.set(line.parent_id, start);
    }
  }
  if (backgroundStartByParent.size === 0) return lines;
  return lines.map((line) => {
    if (line.role !== 'main') return line;
    const backgroundStart = backgroundStartByParent.get(line.id);
    if (backgroundStart === undefined) return line;
    if (line.start_time_ms !== null && backgroundStart >= line.start_time_ms) return line;
    return { ...line, start_time_ms: backgroundStart };
  });
}

export function parseTtmlLyrics(
  rawText: string,
  options: ParseTtmlLyricsOptions = {},
): LyricsDocument {
  const { sourcePath = null } = options;
  let domParser = options.domParser;
  if (!domParser) {
    if (typeof DOMParser === 'undefined') {
      throw new Error('解析 TTML 歌词失败：当前环境没有 DOMParser');
    }
    domParser = new DOMParser();
  }
  const context = sourcePath ? `（${sourcePath}）` : '';

  let document: Document;
  try {
    document = domParser.parseFromString(rawText, 'application/xml');
  } catch {
    throw new Error(`解析 TTML 歌词失败：XML 无效${context}`);
  }
  if (document.getElementsByTagName('parsererror').length > 0) {
    throw new Error(`解析 TTML 歌词失败：XML 无效${context}`);
  }
  const root = document.documentElement;
  if (!root || getLocalName(root) !== 'tt') {
    throw new Error(`解析 TTML 歌词失败：不是有效的 TTML 文档${context}`);
  }

  const language = getAttr(root, NS_XML, 'lang') ?? null;
  const timingAttr = getITunesAttr(root, 'timing');

  let metadata: LyricsMetadata = { language };
  let sidecarTranslations = new Map<string, TtmlSidecarText>();
  let sidecarTransliterations = new Map<string, TtmlSidecarText>();
  const head = descendantElements(root).find((el) => getLocalName(el) === 'head');
  if (head) {
    const parsed = parseHead(head);
    metadata = { language, ...parsed.metadata };
    sidecarTranslations = parsed.sidecarTranslations;
    sidecarTransliterations = parsed.sidecarTransliterations;
  }

  let lines: LyricsLine[] = [];
  let hasWords = false;
  const body = descendantElements(root).find((el) => getLocalName(el) === 'body');
  if (body) {
    const parsed = parseBody(
      body,
      sidecarTranslations,
      sidecarTransliterations,
      metadata.agents ?? [],
    );
    lines = parsed.lines;
    hasWords = parsed.hasWords;
    const durationMs = parseTtmlTime(getAttr(body, NS_XML, 'dur'));
    if (durationMs !== null) metadata.duration_ms = durationMs;
  }

  let timingMode: LyricsTimingMode;
  if (timingAttr) {
    const normalizedTiming = timingAttr.toLowerCase();
    if (normalizedTiming === 'word') timingMode = 'word';
    else if (normalizedTiming === 'line') timingMode = 'line';
    else if (normalizedTiming === 'none') timingMode = 'none';
    else if (hasWords) timingMode = 'word';
    else timingMode = lines.some((line) => line.start_time_ms !== null) ? 'line' : 'none';
  } else {
    timingMode = hasWords
      ? 'word'
      : lines.some((line) => line.start_time_ms !== null)
        ? 'line'
        : 'none';
  }

  lines = synchronizeWordTimingLineStarts(lines, timingMode);

  // itunes:timing 是权威模式。逐行/无时间文档即使包含用于排版的 timed span，
  // 也不能让渲染层误判成逐字卡拉 OK。
  if (timingMode !== 'word' && hasWords) {
    lines = lines.map((line) => (line.words.length > 0 ? { ...line, words: [] } : line));
  }

  return {
    model: 'ttml',
    origin: 'native-ttml',
    timing_mode: timingMode,
    lines,
    metadata,
    offset_ms: 0,
  };
}
