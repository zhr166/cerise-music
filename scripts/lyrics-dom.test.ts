import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

await test('Word pronunciation follows timed lyrics and the pronunciation toggle', async (t) => {
  mkdirSync(resolve('build'), { recursive: true });
  const buildDirectory = realpathSync(resolve('build'));
  const directory = mkdtempSync(join(buildDirectory, 'lyrics-dom-'));
  assert.equal(dirname(realpathSync(directory)), buildDirectory);
  assert.ok(basename(directory).startsWith('lyrics-dom-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));

  const entry = join(directory, 'scenario.jsx');
  writeFileSync(
    entry,
    `import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { parseLyrics } from '@/utils/lyrics/parseLyrics';
import { buildDisplayItems } from '@/features/player/lyrics/lyricsDisplay';
import { createAnimatedLyricsTimeline } from '@/features/player/lyrics/animatedLyricsTimeline';
import { parseLyricsWordsToChars } from '@/features/player/lyrics/lyricCharSplitting';
import { getLineLeadMs, PerformanceLyricsScroll } from '@/features/player/lyrics/performanceLyricsScroll';
import { performanceLyricsTimingStrategy } from '@/features/player/lyrics/timingStrategy';
import LyricsLineItem from '@/features/player/lyrics/LyricsLineItem';
import LyricsPanel from '@/features/player/lyrics/LyricsPanel';
import AnimatedLyricsPanel from '@/features/player/lyrics/AnimatedLyricsPanel';
import { audioService } from '@/services/audioService';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useThemeStore } from '@/store/useThemeStore';
import { applyLanguage } from '@/i18n/index';
import '@/index.css';

window.runScenario = async () => {
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const { lines } = parseLyrics({ offsetMs: 100, rawText: \`
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">
  <head><metadata><itunes:iTunesMetadata><transliterations><transliteration xml:lang="ja-Latn">
    <text for="L1"><span begin="1" end="1.4">gyang</span> <span begin="1.4" end="2">é</span><span ttm:role="x-bg"><span begin="2" end="2.4">(hi)</span></span></text>
  </transliteration></transliterations></itunes:iTunesMetadata></metadata></head>
  <body><div>
    <p begin="1" end="2" itunes:key="L1"><span begin="1" end="1.4">声</span><span begin="1.4" end="1.41">、</span><span begin="1.4" end="2">絵</span><span ttm:role="x-translation">Voice and picture</span><span ttm:role="x-bg"><span begin="2" end="2.4">(火)</span></span></p>
    <p begin="3" end="4" itunes:key="L2">月<span ttm:role="x-roman">tsuki</span></p>
  </div></body>
</tt>\` });
  const [main, background, lineOnly] = lines;
  check(main.words.map(word => word.romanization ?? '').join('/') === 'gyang//é', 'match both timing endpoints');
  check(main.words[0].start_time_ms === 1100 && main.romanization === 'gyang é', 'preserve offset and full pronunciation');
  check(background.words[0].romanization === 'hi', 'associate background pronunciation');
  const spacedLine = parseLyrics({ rawText: '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word"><body><div><p begin="1" end="2"><span begin="1" end="1.3">When </span><span begin="1.3" end="1.6">the </span><span begin="1.6" end="2">hands</span></p></div></body></tt>' }).lines[0];
  check(spacedLine.words.map(word => word.text).join('') === 'When the hands', 'spaces inside timed spans survive parsing');
  const timingTtml = timing => '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" itunes:timing="' + timing + '"><body><div><p begin="1.5" end="3"><span begin="2" end="2.5">Main</span><span ttm:role="x-bg"><span begin="1" end="1.8">(Background)</span></span></p></div></body></tt>';
  const wordTiming = parseLyrics({ rawText: timingTtml('Word') }).lines;
  check(wordTiming[0].start_time_ms === 1000, 'word timing starts the group with its leading background');
  check(wordTiming[0].words[0].start_time_ms === 2000, 'word timing keeps the main line word starts');
  check(wordTiming[0].end_time_ms === 3000, 'word timing keeps the main line end');
  const lineTiming = parseLyrics({ rawText: timingTtml('Line') }).lines;
  check(lineTiming[0].start_time_ms === 1500, 'line timing keeps its original line start');

  const root = createRoot(document.getElementById('root'));
  const clock = { current: 1300 };
  const props = {
    interludeShift: 0,
    interludeShiftDurationMs: 0, lineEndMs: 2100, currentTime: 1.3, preciseMsRef: clock,
    isPlaying: false, onSeek: () => {},
  };
  const render = (active, playbackSyncKey) => flushSync(() => root.render(<>
    <LyricsLineItem {...props} line={main} isActive={active} animatedMotion staticInactiveKaraoke playbackSyncKey={playbackSyncKey} />
    <LyricsLineItem {...props} line={lineOnly} isActive={false} />
  </>));
  const pronunciation = () => Array.from(document.querySelectorAll('.karaoke-word-romanization')).filter(node => node.textContent);
  const bright = () => document.querySelector('.karaoke-bright-layer .karaoke-word-romanization');
  const maskFill = () => Number(bright().parentElement.style.getPropertyValue('--kf'));
  const toggle = visible => flushSync(() => useThemeStore.getState().setLyricsRomanizationVisible(visible));
  const transition = node => node.querySelector('.lyrics-annotation-transition');
  const opacity = node => Number(getComputedStyle(node).opacity);
  const isReflowing = node => node.getAnimations().some(animation => animation.effect.getKeyframes().some(keyframe => keyframe.translate));
  const waitFor = async (condition, message) => {
    const deadline = performance.now() + 1200;
    while (!condition()) {
      check(performance.now() < deadline, message);
      await frame();
    }
  };

  render(true, 0);
  const firstPronunciation = bright();
  const lastBrightWord = Array.from(document.querySelectorAll('.karaoke-bright-layer [data-lyrics-word-group]')).at(-1);
  const hiddenLeft = lastBrightWord.offsetLeft;
  check(firstPronunciation.getAttribute('aria-hidden') === 'true' && firstPronunciation.offsetHeight === 0, 'pronunciation starts hidden and takes up no height');
  toggle(true);
  check(lastBrightWord.offsetLeft > hiddenLeft && isReflowing(lastBrightWord), 'the following lyric word glides into the space reserved for pronunciation');
  const opening = transition(firstPronunciation);
  const lineAnnotation = document.querySelector('[data-lyrics-annotation="romanization"]');
  check(opening && lineAnnotation.closest('.lyrics-annotation-transition'), 'word and line pronunciation use the same transition');
  const openingWidth = firstPronunciation.offsetWidth;
  await waitFor(() => opening.offsetHeight > 0 && opacity(opening) > 0 && opacity(opening) < 1, 'pronunciation expands vertically and fades in');
  await waitFor(() => !transition(firstPronunciation), 'pronunciation finishes its entrance');
  check(bright() === firstPronunciation && bright().offsetWidth === openingWidth, 'pronunciation width stays fixed on entry');
  check(bright().textContent === 'gyang', 'the first annotation sits with its source word');
  const glyph = bright().previousElementSibling.getBoundingClientRect();
  const annotation = bright().getBoundingClientRect();
  check(annotation.top >= glyph.top + glyph.height * 0.7 && Math.abs(annotation.left - glyph.left) < 8, 'the annotation sits below the source word');
  const text = bright().querySelector('.karaoke-word-romanization-text');
  const textStyle = getComputedStyle(text);
  const canvas = document.createElement('canvas').getContext('2d');
  canvas.font = [textStyle.fontWeight, textStyle.fontSize, textStyle.fontFamily].join(' ');
  const metrics = canvas.measureText(text.textContent);
  const range = document.createRange();
  range.selectNodeContents(text);
  const inkBottom = range.getBoundingClientRect().bottom - metrics.fontBoundingBoxDescent + metrics.actualBoundingBoxDescent;
  check(metrics.actualBoundingBoxDescent > 0 && inkBottom < text.getBoundingClientRect().bottom, 'descenders fit inside the annotation animation box');
  check(getComputedStyle(bright()).overflow === 'visible', 'settled pronunciation has no clipping');
  const word = bright().parentElement;
  const wordFill = Number(word.style.getPropertyValue('--kf'));
  check(wordFill > 0 && wordFill < 100 && getComputedStyle(word).maskImage !== 'none', 'pronunciation shares the in-progress word mask');
  check(getComputedStyle(bright().closest('.karaoke-brightness-layer')).mixBlendMode === 'plus-lighter', 'pronunciation is in the additive layer');
  check(getComputedStyle(bright()).color === 'rgba(255, 255, 255, 0.85)', 'pronunciation uses the bright fill color');
  check(getComputedStyle(document.querySelector('.karaoke-dim-layer .karaoke-word-romanization')).color === 'rgba(255, 255, 255, 0.18)', 'unsung pronunciation is as bright as the lyrics');
  check(document.querySelector('[data-lyrics-annotation="translation"]').textContent === 'Voice and picture', 'translation remains visible');
  check(document.querySelector('[data-lyrics-annotation="romanization"]').textContent === 'tsuki', 'line-level pronunciation still renders');

  // Character mode only changes who floats; pronunciation still rides the word mask.
  flushSync(() => useThemeStore.getState().setLyricFloatMode('character'));
  clock.current = 900;
  render(true, 1);
  await frame();
  check(maskFill() < 0, 'seeking back clears the pronunciation word mask');
  clock.current = 1800;
  render(true, 2);
  await frame();
  check(maskFill() >= 100, 'seeking forward fills the pronunciation word mask in character mode');
  const charLift = Array.from(document.querySelectorAll('.karaoke-bright-layer .karaoke-char-word-lift'));
  check(charLift.length > 0 && charLift.every(char => char.style.transform.startsWith('translateY(calc(-')), 'character mode floats each glyph');
  check(document.querySelector('.karaoke-bright-layer .karaoke-word-motion').style.transform === 'translateY(0em)', 'character mode leaves the word container at rest');
  render(false, 2);
  await frame();
  check(document.querySelector('.karaoke-bright-layer'), 'a released row keeps its karaoke text while it fades out');
  await waitFor(() => !document.querySelector('.karaoke-bright-layer'), 'a released row becomes static after its fade-out');
  check(pronunciation().map(node => node.textContent).join('/') === 'gyang/é', 'inactive rows keep aligned annotations');
  const staticPronunciation = pronunciation()[0];
  const lastStaticWord = pronunciation().at(-1).closest('[data-lyrics-word-group]');
  await frame();
  const visibleSize = staticPronunciation.offsetHeight;
  const visibleWidth = staticPronunciation.offsetWidth;
  const shownLeft = lastStaticWord.offsetLeft;
  toggle(false);
  const closing = transition(staticPronunciation);
  check(closing && closing.offsetHeight === visibleSize, 'exit starts at full height');
  await waitFor(() => closing.offsetHeight > 0 && closing.offsetHeight < visibleSize && opacity(closing) < 1, 'pronunciation fades out and collapses');
  check(staticPronunciation.offsetWidth === visibleWidth, 'pronunciation width stays fixed during exit');
  await waitFor(() => !transition(staticPronunciation), 'pronunciation finishes its exit');
  check(!staticPronunciation.textContent && staticPronunciation.offsetHeight === 0, 'hidden pronunciation no longer adds height');
  await waitFor(() => lastStaticWord.offsetLeft < shownLeft && isReflowing(lastStaticWord), 'the following lyric word glides back after pronunciation closes');

  // Pair kerning survives the per-character split, also across syllable boundaries.
  const kerningLine = parseLyrics({ rawText: \`<tt xmlns="http://www.w3.org/ns/ttml" itunes:timing="Word" xmlns:itunes="http://music.apple.com/lyric-ttml-internal"><body><div>
    <p begin="1" end="2"><span begin="1" end="1.3">T</span><span begin="1.3" end="2">oday 中AV لا 👍🏽</span></p>
  </div></body></tt>\` }).lines[0];
  const pairGap = (layer, left, right) => {
    const chars = Array.from(layer.querySelectorAll('[data-c]'));
    const index = chars.findIndex((char, i) => char.dataset.c === left && chars[i + 1]?.dataset.c === right);
    return chars[index + 1].getBoundingClientRect().left - chars[index].getBoundingClientRect().left;
  };
  const kernedGap = (layer, left, right) => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;white-space:pre;font-kerning:normal;font-variant-ligatures:none';
    probe.textContent = left + right;
    layer.append(probe);
    const range = document.createRange();
    range.setStart(probe.firstChild, left.length);
    range.setEnd(probe.firstChild, left.length + right.length);
    const gap = range.getBoundingClientRect().left - probe.getBoundingClientRect().left;
    probe.remove();
    return gap;
  };
  const checkKerning = (layer, label) => {
    for (const [left, right] of [['T', 'o'], ['A', 'V']]) {
      const expected = kernedGap(layer, left, right);
      check(expected < kernedGap(layer, left, '') - 0.5, 'the test font kerns ' + left + right);
      const actual = pairGap(layer, left, right);
      check(Math.abs(actual - expected) < 0.5, label + ' keeps the ' + left + right + ' kerning (' + actual + ' vs ' + expected + ')');
    }
  };
  for (const mode of ['character', 'word']) {
    flushSync(() => useThemeStore.getState().setLyricFloatMode(mode));
    clock.current = 1500;
    flushSync(() => root.render(<>
      <LyricsLineItem {...props} line={kerningLine} isActive animatedMotion playbackSyncKey={3} />
      <LyricsLineItem {...props} line={kerningLine} isActive={false} animatedMotion staticInactiveKaraoke />
    </>));
    await frame();
    const [karaokeRow, staticRow] = document.querySelectorAll('[data-animated-lyrics-scale]');
    const brightLayer = karaokeRow.querySelector('.karaoke-bright-layer');
    checkKerning(brightLayer, mode + ' bright layer');
    const dimLayer = karaokeRow.querySelector('.karaoke-dim-layer');
    if (mode === 'word') checkKerning(dimLayer, 'word dim layer');
    else check(!dimLayer, 'unannotated character mode has just one glyph tree');
    checkKerning(staticRow.querySelector('[data-c]').closest('span[style*="font-kerning"]'), mode + ' static row');
    check(!brightLayer.querySelector('[data-c="中"]').style.getPropertyValue('--kk') && !brightLayer.querySelector('[data-c=" "]').style.getPropertyValue('--kk'), mode + ' leaves CJK and space pairs alone');
    check(['ل', '👍'].every(char => !brightLayer.querySelector('[data-c="' + char + '"]').style.getPropertyValue('--kk')), mode + ' does not mistake joined glyphs for kerning');
  }
  flushSync(() => useThemeStore.getState().setLyricKerningEnabled(false));
  await frame();
  check(Array.from(document.querySelectorAll('[data-c]')).every(char => !char.style.getPropertyValue('--kk')), 'the kerning switch removes the correction');
  flushSync(() => useThemeStore.getState().setLyricKerningEnabled(true));
  await frame();
  checkKerning(document.querySelector('.karaoke-bright-layer'), 're-enabled bright layer');

  // Kerning that unwraps a line lands before the frame's layout, so row height observers see it at once.
  const setKerning = enabled => flushSync(() => useThemeStore.getState().setLyricKerningEnabled(enabled));
  const wrapLine = parseLyrics({ rawText: \`<tt xmlns="http://www.w3.org/ns/ttml" itunes:timing="Word" xmlns:itunes="http://music.apple.com/lyric-ttml-internal"><body><div>
    <p begin="1" end="2"><span begin="1" end="1.5">AVAVAVAV</span> <span begin="1.5" end="2">AVAVAVAV</span></p>
  </div></body></tt>\` }).lines[0];
  const renderWrap = width => flushSync(() => root.render(<div style={{ width: width + 'px' }}>
    <LyricsLineItem {...props} line={wrapLine} isActive animatedMotion playbackSyncKey={4} />
    <LyricsLineItem {...props} line={wrapLine} isActive={false} animatedMotion staticInactiveKaraoke />
  </div>));
  const wrapLayer = () => document.querySelector('.karaoke-bright-layer');
  const textWidth = () => {
    const chars = wrapLayer().querySelectorAll('[data-c]');
    return chars[chars.length - 1].getBoundingClientRect().right - chars[0].getBoundingClientRect().left;
  };
  flushSync(() => useThemeStore.getState().setLyricFloatMode('character'));
  renderWrap(4000);
  await frame();
  const [animatedText, staticText] = Array.from(document.querySelectorAll('.lyrics-motion-row'))
    .map(row => row.querySelector('span[style*="font-kerning"]'));
  check(staticText.textContent === animatedText.textContent, 'compact text preserves lyric whitespace');
  check(staticText.querySelectorAll('*').length === 2, 'the resting Latin row only needs one span per layout group');
  check(staticText.querySelectorAll('*').length < animatedText.parentElement.querySelectorAll('*').length / 10, 'the resting fixture uses over 90% fewer lyric elements');
  check(!staticText.querySelector('[data-c]'), 'the resting Latin row has no per-character spans');
  check(getComputedStyle(staticText).fontKerning === 'normal', 'compact Latin text uses native kerning');
  check(getComputedStyle(animatedText.querySelector('.karaoke-word-motion')).willChange === 'auto', 'character mode does not promote the stationary word container');
  const kernedWidth = textWidth();
  setKerning(false);
  await frame();
  check(getComputedStyle(staticText).fontKerning === 'none', 'the kerning toggle also applies to compact Latin text');
  const plainWidth = textWidth();
  check(plainWidth - kernedWidth > 4, 'kerning narrows the wrap test line');
  renderWrap(4000 - wrapLayer().getBoundingClientRect().width + (kernedWidth + plainWidth) / 2);
  await frame();
  const wrapRows = Array.from(document.querySelectorAll('.lyrics-motion-row'));
  const wrappedHeights = wrapRows.map(row => row.offsetHeight);
  const observedHeights = new Map();
  const rowObserver = new ResizeObserver(entries => entries.forEach(entry => observedHeights.set(entry.target, entry.borderBoxSize[0].blockSize)));
  wrapRows.forEach(row => rowObserver.observe(row));
  const observerErrors = [];
  const onError = event => { if (String(event.message).includes('ResizeObserver')) observerErrors.push(event.message); };
  window.addEventListener('error', onError);
  await frame();
  setKerning(true);
  await frame();
  window.removeEventListener('error', onError);
  rowObserver.disconnect();
  check(observerErrors.length === 0, 'kerning is not written from a ResizeObserver callback: ' + observerErrors.join(', '));
  wrapRows.forEach((row, index) => {
    check(row.offsetHeight < wrappedHeights[index], 'kerning unwraps row ' + index);
    check(Math.abs(observedHeights.get(row) - row.getBoundingClientRect().height) < 1, 'row ' + index + ' height observers see the unwrapped height in the same frame');
  });

  // Swapping a released row to static text must not move a word to another line, so both renderers
  // give every word exactly the same width.
  const phrase = ["You're ", 'walking ', 'through ', 'Tokyo, ', 'where ', 'To', 'day ', 'well-known ', 'shadows ', 'fall ', 'away'];
  const phraseLine = { ...wrapLine, text: phrase.join(''), words: phrase.map((text, index) => ({ text, start_time_ms: 1000 + index * 90, end_time_ms: 1090 + index * 90 })) };
  for (const kerning of [false, true]) {
    setKerning(kerning);
    flushSync(() => root.render(<div key={'phrase-' + kerning} style={{ '--np-lyric-font-size': '43.7px' }}>
      <LyricsLineItem {...props} line={phraseLine} isActive animatedMotion playbackSyncKey={4} />
      <LyricsLineItem {...props} line={phraseLine} isActive={false} animatedMotion staticInactiveKaraoke />
    </div>));
    await frame();
    const [animatedWidths, staticWidths] = Array.from(document.querySelectorAll('.lyrics-motion-row'))
      .map(row => Array.from(row.querySelector('span[style*="font-kerning"]').children, word => getComputedStyle(word).width).join(' '));
    check(animatedWidths === staticWidths, 'static words keep the karaoke width, kerning ' + kerning + ': ' + animatedWidths + ' vs ' + staticWidths);
  }

  // Uncached pairs of every row and font size in a batch share one probe, so one layout.
  let probes = 0;
  const probeInsertions = new MutationObserver(records => records.forEach(record => (probes += record.addedNodes.length)));
  probeInsertions.observe(document.body, { childList: true });
  flushSync(() => root.render(<>
    {[41, 43].flatMap(size => [kerningLine, wrapLine, kerningLine, wrapLine].map((line, index) => (
      <div key={size + '-' + index} style={{ '--np-lyric-font-size': size + 'px' }}>
        <LyricsLineItem {...props} line={line} isActive={false} animatedMotion staticInactiveKaraoke />
      </div>
    )))}
  </>));
  await frame();
    probeInsertions.disconnect();
  check(probes === 1, 'a cold batch of rows measures in one probe, not ' + probes);
  checkKerning(document.querySelector('[style*="43px"] [data-c]').closest('span[style*="font-kerning"]'), 'batched 43px row');

  // A sung syllable lights its whole glyph during the pause, though kerning pulls the next one under it.
  const pauseLine = parseLyrics({ rawText: \`<tt xmlns="http://www.w3.org/ns/ttml" itunes:timing="Word" xmlns:itunes="http://music.apple.com/lyric-ttml-internal"><body><div>
    <p begin="1" end="2"><span begin="1" end="1.2">T</span><span begin="1.6" end="2">oday</span></p>
  </div></body></tt>\` }).lines[0];
  flushSync(() => useThemeStore.getState().setLyricFloatMode('character'));
  const renderPause = (active, playbackSyncKey) => flushSync(() => root.render(<div style={{ '--np-lyric-font-size': '48px' }}>
    <LyricsLineItem {...props} line={pauseLine} isActive={active} animatedMotion playbackSyncKey={playbackSyncKey} />
  </div>));
  clock.current = 1400;
  renderPause(true, 5);
  await frame();
  const sungT = document.querySelector('.karaoke-bright-layer [data-c="T"]');
  check(sungT.style.getPropertyValue('--kk'), 'the paused syllable is kerned against the next one');
  const sungWord = sungT.closest('.karaoke-word-motion');
  const nextGlyph = document.querySelector('.karaoke-bright-layer [data-c="o"]');
  const nextWord = nextGlyph.closest('.karaoke-word-motion');
  check(sungWord.dataset.karaokeFill === 'full' && getComputedStyle(sungWord).maskImage === 'none', 'the sung syllable is fully lit without a mask');
  check(nextWord.dataset.karaokeFill === 'dim' && getComputedStyle(nextWord).maskImage === 'none', 'the future syllable has a uniform dim fill');
  const keepsGlyphCompositing = () => {
    const style = getComputedStyle(nextGlyph);
    return style.willChange === 'transform' && style.backfaceVisibility === 'hidden';
  };
  check(keepsGlyphCompositing(), 'future glyphs in the focused line already have a compositor hint');
  const waitingTransform = getComputedStyle(nextGlyph).transform;
  clock.current = 1510;
  renderPause(true, 6);
  await frame();
  const preparingGlyph = getComputedStyle(nextGlyph);
  check(preparingGlyph.transform === waitingTransform, 'a character stays still during the fill lead-in');
  check(keepsGlyphCompositing(), 'the fill lead-in keeps the existing compositor hint');
  clock.current = 1750;
  renderPause(true, 7);
  await frame();
  check(!nextWord.hasAttribute('data-karaoke-fill') && getComputedStyle(nextWord).maskImage !== 'none', 'the mask returns as the fill crosses the next word');
  check(getComputedStyle(nextGlyph).transform !== waitingTransform && keepsGlyphCompositing(), 'the glyph lifts with the same compositor hint');
  let previousLift = new DOMMatrixReadOnly(getComputedStyle(nextGlyph).transform).m42;
  for (const [index, timeMs] of [1766, 1783, 1800].entries()) {
    clock.current = timeMs;
    renderPause(true, 8 + index);
    await frame();
    const lift = new DOMMatrixReadOnly(getComputedStyle(nextGlyph).transform).m42;
    check(previousLift - lift > 0 && previousLift - lift < 1 && keepsGlyphCompositing(), 'successive lift frames keep subpixel motion and the same compositor hint');
    previousLift = lift;
  }
  clock.current = 800;
  renderPause(true, 11);
  await frame();
  check(sungWord.dataset.karaokeFill === 'dim' && nextWord.dataset.karaokeFill === 'dim', 'a paused rewind returns both words to dim fill');
  renderPause(false, 11);
  await waitFor(() => Math.abs(opacity(nextWord) - 0.18 / 0.85) < 0.001, 'the shared layer fades to the resting brightness');
  check(getComputedStyle(nextGlyph).willChange === 'auto', 'resting rows release the compositor hint');

  // The automatic translation follows the interface language; a chosen language stays.
  const [translatedLine, chineseOnlyLine] = parseLyrics({ rawText: \`<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"><body><div>
    <p begin="1" end="2">月<span ttm:role="x-translation" xml:lang="zh-Hant-TW">繁體</span><span ttm:role="x-translation" xml:lang="en-US">English</span><span ttm:role="x-translation" xml:lang="zh-Hans-CN">简体</span></p>
    <p begin="2" end="3">日<span ttm:role="x-translation" xml:lang="zh-Hans-CN">仅中文</span></p>
  </div></body></tt>\` }).lines;
  flushSync(() => root.render(<>
    <LyricsLineItem {...props} line={translatedLine} isActive={false} />
    <LyricsLineItem {...props} line={chineseOnlyLine} isActive={false} />
  </>));
  const checkTranslations = (expected, message) => {
    const shown = Array.from(document.querySelectorAll('[data-lyrics-annotation="translation"]'), node => node.textContent).join('/');
    check(shown === expected, message + ', found ' + shown);
  };
  const chooseTranslation = language => flushSync(() => useThemeStore.getState().setLyricsTranslationLanguage(language));
  checkTranslations('简体/仅中文', 'a Chinese interface shows Simplified Chinese');
  flushSync(() => applyLanguage('en'));
  checkTranslations('English/仅中文', 'an English interface shows English when there is one');
  chooseTranslation('zh-hant-tw');
  checkTranslations('繁體/仅中文', 'a chosen language wins over the interface language');
  chooseTranslation('auto');
  flushSync(() => applyLanguage('zh-CN'));
  checkTranslations('简体/仅中文', 'the lines on screen follow the language back');

  // A continuous, fast English line needs masks only around its travelling fill head.
  const fastWords = Array.from({ length: 24 }, (_, index) => {
    const begin = 1000 + 200 * index;
    return { text: index === 23 ? 'everywhere' : 'everywhere ', start_time_ms: begin, end_time_ms: begin + 200 };
  });
  const fastLine = { ...pauseLine, text: fastWords.map(word => word.text).join(''), words: fastWords, end_time_ms: 5800 };
  clock.current = 3313;
  flushSync(() => root.render(<LyricsLineItem {...props} line={fastLine} lineEndMs={5800} isActive animatedMotion playbackSyncKey={12} />));
  await frame();
  const wordNodes = Array.from(document.querySelectorAll('.karaoke-word-motion'));
  const maskedWords = wordNodes.filter(word => getComputedStyle(word).maskImage !== 'none');
  check(wordNodes.length === fastWords.length, 'the character renderer keeps one copy of each timed word, found ' + wordNodes.length);
  check(maskedWords.length > 0 && maskedWords.length <= 3, 'only words near the fill head are masked, found ' + maskedWords.length);
  check(getComputedStyle(maskedWords[0].querySelector('[data-c]'), '::before').content === 'none', 'each letter is painted once');
  // Performance mode shares the renderer; a released line keeps the look it had until its fade-out ends.
  const renderPerformance = (active, isPlaying, playbackSyncKey) => flushSync(() => root.render(<LyricsLineItem {...props} line={fastLine} lineEndMs={5800} isActive={active} isPlaying={isPlaying} playbackSyncKey={playbackSyncKey} />));
  const performanceWords = () => Array.from(document.querySelectorAll('.performance-lyrics-sung .karaoke-word-motion'));
  const fills = () => performanceWords().map(word => word.dataset.karaokeFill ?? word.style.getPropertyValue('--kf')).join();
  clock.current = 3300;
  renderPerformance(true, false, 13);
  await frame();
  check(performanceWords().length === fastWords.length, 'performance mode renders each timed word once');
  check(performanceWords().slice(0, 10).every(word => word.dataset.karaokeFill === 'full') && performanceWords().slice(14).every(word => word.dataset.karaokeFill === 'dim'), 'words are solid on both sides of the fill head, found ' + fills());
  const wordAlpha = word => Number(getComputedStyle(word).opacity) * Number(getComputedStyle(word.querySelector('[data-c]')).color.match(/[\\d.]+/g)[3]);
  const restingAlpha = Number(getComputedStyle(document.querySelector('.performance-lyrics-rest')).getPropertyValue('--rest-alpha'));
  check(Math.abs(wordAlpha(performanceWords().at(-1)) - restingAlpha) < 0.01, 'unsung words match a resting line, found ' + wordAlpha(performanceWords().at(-1)));
  const releasedFills = fills();
  clock.current = 1300;
  renderPerformance(false, true, 14);
  await frame();
  check(fills() === releasedFills, 'a line released by a seek keeps its fill while it fades out');
  await waitFor(() => performanceWords().length === 0, 'a released performance row becomes static');
  renderPerformance(true, false, 15);
  await frame();
  check(performanceWords().slice(6).every(word => word.dataset.karaokeFill === 'dim'), 'an earlier position leaves later words unsung, found ' + fills());
  // Both modes dim a released line on the same curve.
  for (const animatedMotion of [false, true]) {
    for (const isActive of [true, false]) {
      flushSync(() => root.render(<LyricsLineItem key={String(animatedMotion)} {...props} line={fastLine} lineEndMs={5800} isActive={isActive} animatedMotion={animatedMotion} rowOpacity={isActive ? 1 : 0.7} playbackSyncKey={16} />));
      await frame();
    }
    const layer = getComputedStyle(document.querySelector('.karaoke-brightness-layer'));
    const row = getComputedStyle(document.querySelector('.lyrics-line-scale-layer'));
    const timing = style => { const index = style.transitionProperty.split(', ').indexOf('opacity'); return [style.transitionDuration.split(', ')[index], style.transitionDelay.split(', ')[index]].join(); };
    check(timing(layer) === '0.35s,0s' && timing(row) === timing(layer), 'a released line dims with its row, found ' + timing(layer) + ' and ' + timing(row));
  }
  // Both modes swell the same long tones.
  const longTones = { ...pauseLine, text: 'forever 声everything', words: [
    { text: 'forever ', start_time_ms: 1000, end_time_ms: 3000 }, { text: '声', start_time_ms: 3000, end_time_ms: 5000 },
    { text: 'everything', start_time_ms: 5000, end_time_ms: 7000 },
  ], start_time_ms: 1000, end_time_ms: 7000 };
  clock.current = 500;
  const swelling = [];
  for (const animatedMotion of [false, true]) {
    flushSync(() => root.render(<LyricsLineItem key={String(animatedMotion)} {...props} line={longTones} lineEndMs={7000} isActive animatedMotion={animatedMotion} playbackSyncKey={17} />));
    await frame();
    swelling.push(Array.from(document.querySelectorAll('.karaoke-bright-layer .karaoke-char-long-tone'), node => node.textContent).join(''));
  }
  check(swelling[0] === 'forever 声everything' && swelling[1] === swelling[0], 'both modes swell the same long tones, found ' + swelling);
  // Performance mode leaves a line as early as its slide needs and sings the tail faster to be done by then.
  for (const [gap, lead, length = 1000, timedWords = true] of [
    [0, 480], [100, 480], [600, 676], [700, 700], [1000, 750], [3000, 750], [0, 200, 400], [0, 480, 1000, false],
  ]) {
    const nextMs = 1000 + length + gap;
    const timed = [[1000, 1000 + length], [nextMs, nextMs + 3000]].map(([start, end], index) => ({
      ...pauseLine, id: 'G' + index, words: timedWords ? [{ text: 'word', start_time_ms: start, end_time_ms: end }] : [],
      start_time_ms: start, end_time_ms: end,
    }));
    const items = buildDisplayItems(timed, true, performanceLyricsTimingStrategy);
    const changeMs = nextMs - lead;
    for (const isTtml of [true, false]) {
      const { getSnapshot } = createAnimatedLyricsTimeline(items, timed, performanceLyricsTimingStrategy, isTtml);
      check(getSnapshot(changeMs - 2).focusIndex === 0 && getSnapshot(changeMs + 2).focusIndex === 1, 'a ' + length + 'ms line and a ' + gap + 'ms gap change line ' + lead + 'ms early');
    }
    const sungMs = parseLyricsWordsToChars(timed[0].words, 1000 + length, { nextLineStartMs: nextMs, getLeadMs: getLineLeadMs }).at(-1)?.nextStart;
    check(!timedWords || Math.abs(sungMs - Math.min(1000 + length, changeMs)) < 2, 'the line is sung when it changes, found ' + sungMs);
  }
  const song = { timing_mode: 'line', lines: Array.from({ length: 60 }, (_, i) => ({
    text: 'Line ' + i, translation: 'Translation', romanization: 'Reading', words: [],
    role: 'main', start_time_ms: i * 2000, end_time_ms: (i + 1) * 2000,
  })) };
  flushSync(() => root.render(<div style={{ height: 480 }}>
    <LyricsPanel isOpen syncOnReveal={false} lyricsDocument={song} status="ready"
      currentTime={61} onSeek={() => {}} variant="side" />
  </div>));
  await new Promise(resolve => setTimeout(resolve, 800));
  const focusY = () => {
    const box = document.querySelector('[data-item-index="30"]').getBoundingClientRect();
    return box.top + box.height / 2;
  };
  const initialY = focusY();
  for (const change of [
    () => toggle(true), () => toggle(false),
    () => useThemeStore.getState().setLyricsTranslationVisible(false),
    () => useThemeStore.getState().setLyricsTranslationVisible(true),
  ]) {
    change();
    const until = performance.now() + 550;
    do {
      // Sample after the browser delivers ResizeObserver callbacks for this frame.
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      check(Math.abs(focusY() - initialY) < 3, 'annotation shifted focus from ' + initialY + ' to ' + focusY());
    } while (performance.now() < until);
  }
  // Rows above the view are first measured on a jump back; the correction must not reach the screen.
  const uneven = { ...song, lines: song.lines.map((line, i) => ({ ...line, text: line.text.repeat(1 + (i % 4) * 12) })) };
  flushSync(() => root.render(<div key="uneven" style={{ height: 480 }}>
    <LyricsPanel isOpen syncOnReveal={false} lyricsDocument={uneven} status="ready"
      currentTime={61} onSeek={() => {}} variant="side" />
  </div>));
  await new Promise(resolve => setTimeout(resolve, 800));
  for (const seconds of [59, 57, 55]) {
    const row = document.querySelector('[data-item-index="' + (seconds - 1) / 2 + '"]');
    let top = row.getBoundingClientRect().top;
    usePlayerStore.setState({ currentTime: seconds });
    const until = performance.now() + 700;
    do {
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const next = row.getBoundingClientRect().top;
      check(next > top - 2, 'the list jumped back by ' + (top - next) + 'px while moving down');
      top = next;
    } while (performance.now() < until);
  }
  // Playback resumes from buffering shortly after a seek, while a long scroll is still running.
  usePlayerStore.setState({ currentTime: 80.1 });
  await new Promise(resolve => setTimeout(resolve, 150));
  usePlayerStore.setState({ isPlaying: true, isAudioLoaded: true });
  await new Promise(resolve => setTimeout(resolve, 600));
  usePlayerStore.setState({ isPlaying: false });
  const box = document.querySelector('[data-item-index="40"]').getBoundingClientRect();
  const listBox = document.querySelector('[data-virtuoso-scroller]').getBoundingClientRect();
  const offCenter = box.top + box.height / 2 - listBox.top - listBox.height * 0.4;
  check(Math.abs(offCenter) < 20, 'a long scroll finishes when playback resumes, stopped ' + offCenter + 'px away');
  // Simulate throttling without depending on the offscreen window's visibility policy.
  const visibility = hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  visibility(false);
  useThemeStore.setState({ backgroundPlaybackSync: false, gpuLyricsEnabled: false });
  usePlayerStore.setState({ playbackSessionId: 1, playbackPath: 'first', currentTime: 5 });
  const snapshot = { session_id: 1, path: 'first', position: 61 };
  audioService.getPlaybackSnapshot = async () => snapshot;
  const showLyrics = syncOnReveal => flushSync(() => root.render(<div style={{ height: 480 }}>
    <AnimatedLyricsPanel isOpen syncOnReveal={syncOnReveal} lyricsDocument={song} status="ready"
      currentTime={5} onSeek={() => {}} variant="side" />
  </div>));
  showLyrics(true);
  const activeRow = () => document.querySelector('[data-animated-lyrics-scale="active"]');
  const checkPosition = index => {
    const row = activeRow();
    check(row && getComputedStyle(row).visibility === 'visible' &&
      row.closest('[data-animated-lyrics-row-key]').dataset.animatedLyricsRowKey === String(index),
      'expected visible line ' + index + ', got ' + row?.textContent);
    const box = row.getBoundingClientRect();
    const panel = document.querySelector('[data-animated-display-count]').parentElement.getBoundingClientRect();
    check(box.top >= panel.top && box.bottom <= panel.bottom, 'line ' + index + ' is outside the viewport');
  };
  await frame();
  checkPosition(30);
  visibility(true);
  snapshot.position = 91;
  visibility(false);
  await frame();
  checkPosition(45);
  let reply;
  audioService.getPlaybackSnapshot = () => new Promise(resolve => { reply = resolve; });
  visibility(true);
  visibility(false);
  usePlayerStore.setState({ playbackSessionId: 2, playbackPath: 'second', currentTime: 25 });
  reply(snapshot);
  await frame();
  checkPosition(12);
  visibility(true);
  visibility(false);
  await new Promise(resolve => setTimeout(resolve, 450));
  checkPosition(12);
  reply({ session_id: 2, path: 'second', position: 85 });
  await frame();
  checkPosition(12);
  // Opening the player before the next frame must not cancel a paused seek.
  showLyrics(false);
  useThemeStore.setState({ backgroundPlaybackSync: true });
  usePlayerStore.setState({ isSeeking: true, currentTime: 29 });
  showLyrics(true);
  usePlayerStore.setState({ isSeeking: false });
  await frame();
  checkPosition(14);
  delete document.hidden;
  root.unmount();
  // Rows follow each other upwards, but move down together: a row that left first would run into the next.
  const list = document.body.appendChild(document.createElement('div'));
  list.style.cssText = 'height:300px;overflow:auto';
  list.innerHTML = Array.from({ length: 20 }, (_, i) => '<div data-item-index="' + i + '" style="height:100px"></div>').join('');
  const scroll = new PerformanceLyricsScroll();
  const slideDelays = () => Array.from(list.children).slice(8, 11).map(row => row.getAnimations()[0].effect.getTiming().delay).join();
  scroll.move(list, 8, 800, false, 0);
  scroll.move(list, 9, 900, true, 480);
  check(slideDelays() === '0,0,25', 'later rows follow a line change, found ' + slideDelays());
  list.getAnimations({ subtree: true }).forEach(slide => slide.finish());
  scroll.move(list, 7, 700, true, 480);
  check(slideDelays() === '0,0,0', 'rows move down together on a jump back, found ' + slideDelays());
  list.remove();
  return 'lyrics-dom-ok';
};`,
  );
  await build({
    configFile: false,
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { alias: { '@': resolve('src/renderer/src'), '@shared': resolve('src/shared') } },
    plugins: [tailwindcss(), react()],
    build: {
      outDir: directory,
      emptyOutDir: false,
      lib: { entry, formats: ['iife'], name: 'LyricsTest', fileName: 'test', cssFileName: 'test' },
    },
  });
  const page = join(directory, 'index.html');
  writeFileSync(
    page,
    '<html><head><meta charset="utf-8"><link rel="stylesheet" href="test.css"></head><body style="background:#222"><div id="root"></div><script src="test.iife.js"></script></body></html>',
  );
  const main = join(directory, 'main.cjs');
  writeFileSync(
    main,
    `const {app,BrowserWindow}=require('electron');
for (const name of ['userData','sessionData','crashDumps']) app.setPath(name, ${JSON.stringify(directory)});
app.setAppLogsPath(${JSON.stringify(directory)});
app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
  const window = new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,offscreen:true}});
  window.webContents.on('console-message', event => console.error(event.message));
  await window.loadFile(${JSON.stringify(page)});
  console.log(await window.webContents.executeJavaScript('Promise.resolve().then(() => runScenario()).catch(error => error.stack)'));
  app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});`,
  );
  const environment = { ...process.env };
  delete environment['ELECTRON_RUN_AS_NODE'];
  const result = await promisify(execFile)(
    resolve('node_modules/electron/dist/electron.exe'),
    [main],
    {
      env: environment,
      windowsHide: true,
      timeout: 20000,
    },
  );
  assert.match(result.stdout, /lyrics-dom-ok/, result.stdout + result.stderr);
});
