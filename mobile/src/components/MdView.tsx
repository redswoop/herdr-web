import { createContext, memo, useContext, useMemo, useState, type ReactElement } from 'react';
import { FlatList, Image, Linking, Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { fenceRuns, parseMd, type Block, type Inline } from '@herdr/shared';
import { tick, toast } from '../toast';
import { alpha, mix, useStyles, useTheme, type Tokens } from '../theme';
import { Veil } from '../veil';
import { chunkFrags, splitInlineSegs, splitPlain } from './segment';
import { transcriptDebug } from './debug';

/** Render-lab knobs (app/lab.tsx). Production never provides this context, so
 *  every flag sits at its default and the transcript renders exactly as before.
 *  Each flag isolates one suspect for the iOS empty-bubble bug: a long
 *  span-heavy paragraph draws as a sized, blank box while flat Texts beside it
 *  draw fine. */
export interface MdLab {
  /** inline-code spans keep their backgroundColor (a nested-Text background
   *  fragment is the prime suspect) */
  codeBg: boolean;
  /** inline-code spans use fontFamily 'monospace' (not a real iOS family) */
  codeFont: boolean;
  /** the root Text carries lineHeight */
  lineHeight: boolean;
  /** cap nested spans per root Text; null = only the char/line segmenter */
  maxFrags: number | null;
  /** collapse every paragraph to one plain string in one Text — no nesting,
   *  no onPress, no per-span styles */
  flatten: boolean;
}
export const MD_LAB_DEFAULT: MdLab = {
  codeBg: true,
  codeFont: true,
  lineHeight: true,
  maxFrags: null,
  flatten: false,
};
export const MdLabContext = createContext<MdLab>(MD_LAB_DEFAULT);

/** True when `src` holds a table or fenced code — blocks whose height depends
 *  on the width they're given. A bubble showing them must have a DEFINITE
 *  width (not shrink-to-fit): Yoga sizes a shrink-wrapped column from its
 *  children's first (AtMost) measurement, then re-lays stretched children out
 *  at the final width; a flex-grid table wraps far more at that narrower
 *  width and grows, but the parent's height is already committed. Result:
 *  the table paints through everything below the bubble (the /context
 *  tool-table bug, 2026-10-19). Paragraphs are safe — a stretched Text is
 *  never narrower than the width it was measured at. */
export const mdIsWide = (src: string) => /(^|\n)\s*(\||```)/.test(src);

// Long paragraphs are split into stacked <Text> segments (see SegText.tsx) —
// one unbounded <Text> past the iOS layer size limit draws as an empty box.
/** tap-to-copy for a span or a block: the one copy affordance that works
 *  while per-glyph selection is off (see InlineSeg) */
export function copy(text: string) {
  void Clipboard.setStringAsync(text);
  tick();
  toast('copied');
}

function Inlines({
  nodes,
  onOpenFile,
}: {
  nodes: Inline[];
  onOpenFile?: (path: string) => void;
}) {
  const { maxFrags } = useContext(MdLabContext);
  let segs = splitInlineSegs(nodes);
  if (maxFrags) segs = segs.flatMap((seg) => chunkFrags(seg, maxFrags));
  if (segs.length === 1) return <InlineSeg nodes={segs[0]} onOpenFile={onOpenFile} />;
  return (
    <View>
      {segs.map((seg, i) => (
        <InlineSeg key={i} nodes={seg} onOpenFile={onOpenFile} />
      ))}
    </View>
  );
}

// selectable is OFF in transcript text as of the black-box investigation:
// the empty-bubble rendering matches selectable Text exactly (backgrounds and
// non-selectable siblings draw; selectable glyphs don't), and selectable
// swaps in a different iOS renderer with known blank-rendering bugs under
// RN's new architecture. Copy lives on long-press at the bubble level.
function InlineSeg({
  nodes,
  onOpenFile,
}: {
  nodes: Inline[];
  onOpenFile?: (path: string) => void;
}) {
  const styles = useStyles(makeStyles);
  const lab = useContext(MdLabContext);
  const base = lab.lineHeight ? styles.base : styles.baseNoLh;
  if (lab.flatten) return <Text style={base} allowFontScaling={false}>{nodes.map((n) => n.text).join('')}</Text>;
  const code = [styles.code, !lab.codeBg && styles.codeNoBg, !lab.codeFont && styles.codeNoFont];
  // emphasis runs nest (`**a *b* c**`); `bold` picks the bold-italic face
  // for an em inside a strong
  const render = (n: Inline, i: number, bold = false): ReactElement => {
    switch (n.type) {
      case 'text':
        return <Text key={i}>{n.text}</Text>;
      case 'strong':
        return (
          <Text
            key={i}
            style={styles.strong}
            onPress={n.href ? () => Linking.openURL(n.href!).catch(() => {}) : () => copy(n.text)}
          >
            {n.inlines ? n.inlines.map((k, j) => render(k, j, true)) : n.text}
          </Text>
        );
      case 'em':
        return (
          <Text key={i} style={bold ? styles.emBold : styles.em}>
            {n.inlines ? n.inlines.map((k, j) => render(k, j, bold)) : n.text}
          </Text>
        );
      case 'code':
        // a path or url opens on tap; plain code copies
        return (
          <Text
            key={i}
            style={code}
            onPress={
              n.href
                ? () => Linking.openURL(n.href!).catch(() => {})
                : n.file && onOpenFile
                  ? () => onOpenFile(n.file!)
                  : () => copy(n.text)
            }
          >
            {n.text}
          </Text>
        );
      case 'link':
        return (
          <Text key={i} style={styles.link} onPress={() => Linking.openURL(n.href).catch(() => {})}>
            {n.text}
          </Text>
        );
      case 'file':
        return (
          <Text key={i} style={styles.link} onPress={onOpenFile ? () => onOpenFile(n.path) : undefined}>
            {n.text}
          </Text>
        );
    }
  };
  return (
    <Text style={base} allowFontScaling={false}>
      {nodes.map((n, i) => render(n, i))}
    </Text>
  );
}

/** `![alt](src)` on its own line. Shown as a picture only where the caller
 *  can serve it (the file viewer, off the document's folder); in a transcript
 *  it is a chip to the file, like the web — an agent's output never makes
 *  the app fetch an image by itself. */
function MdImage({
  block,
  onOpenFile,
  imageUrl,
}: {
  block: Extract<Block, { type: 'image' }>;
  onOpenFile?: (path: string) => void;
  imageUrl?: (src: string) => string | null;
}) {
  const styles = useStyles(makeStyles);
  const [aspect, setAspect] = useState(4 / 3);
  const remote = /^https?:\/\//.test(block.src);
  const uri = imageUrl ? (remote ? block.src : imageUrl(block.src)) : null;
  const open = remote
    ? () => Linking.openURL(block.src).catch(() => {})
    : onOpenFile
      ? () => onOpenFile(block.src)
      : undefined;
  if (!uri) {
    return (
      <Text style={styles.base} allowFontScaling={false}>
        <Text style={styles.link} onPress={open}>
          {block.alt || block.src}
        </Text>
      </Text>
    );
  }
  return (
    <Veil id={block.src} style={[styles.img, { aspectRatio: aspect }]}>
      <Pressable onPress={open} style={({ pressed }) => pressed && styles.pressed} unstable_pressDelay={130}>
        <Image
          source={{ uri }}
          style={[styles.img, { aspectRatio: aspect }]}
          resizeMode="contain"
          accessibilityLabel={block.alt}
          onLoad={(e) => {
            const s = e.nativeEvent.source;
            if (s?.width && s?.height) setAspect(s.width / s.height);
          }}
        />
      </Pressable>
    </Veil>
  );
}

const BlockView = memo(function BlockView({
  block,
  onOpenFile,
  imageUrl,
}: {
  block: Block;
  onOpenFile?: (path: string) => void;
  imageUrl?: (src: string) => string | null;
}) {
  const t = useTheme();
  const styles = useStyles(makeStyles);
  if (block.type === 'image') return <MdImage block={block} onOpenFile={onOpenFile} imageUrl={imageUrl} />;
  // NO ScrollView in here, ever. Code blocks and tables used to sit in a
  // horizontal ScrollView; under Fabric (RN 0.86) a ScrollView nested in a
  // FlatList cell makes every ancestor View's Yoga height grow on each
  // re-layout (hundreds of thousands of points after a few SSE batches), which
  // draws as the giant empty bubble. Reproduced with app/replay.tsx: removing
  // the ScrollView fixes it; a fixed-height ScrollView, Yoga overflow:scroll on
  // a plain View, inverted off, maintainVisibleContentPosition off, gap→margin
  // all don't. So long code lines wrap and tables are a flex grid.
  if (block.type === 'code') {
    return (
      // pressDelay: a touch that turns into a scroll is claimed by the list
      // before the dim shows — no flash while flicking through code
      <Pressable
        style={({ pressed }) => [styles.codeBlock, pressed && styles.pressed]}
        unstable_pressDelay={130}
        onPress={() => copy(block.text)}
      >
        {splitPlain(block.text).map((s, i) => (
          <Text key={i} style={styles.codeBlockText} allowFontScaling={false}>
            {/* a URL in a fence opens on tap; the rest of the block still copies */}
            {fenceRuns(s).map((r, j) =>
              r.href ? (
                <Text key={j} style={styles.codeLink} onPress={() => Linking.openURL(r.href!).catch(() => {})}>
                  {r.text}
                </Text>
              ) : (
                <Text key={j}>{r.text}</Text>
              ),
            )}
          </Text>
        ))}
        <Text style={styles.copyHint}>tap to copy · links open</Text>
      </Pressable>
    );
  }
  if (block.type === 'table') {
    // column weights from content length: a tool-name column gets most of the
    // row, a numeric column keeps a floor instead of wrapping digits
    const cols = block.header.length;
    const weights: number[] = [];
    for (let j = 0; j < cols; j++) {
      let n = block.header[j]?.reduce((a, x) => a + x.text.length, 0) ?? 0;
      for (const row of block.rows) n = Math.max(n, row[j]?.reduce((a, x) => a + x.text.length, 0) ?? 0);
      weights.push(Math.min(Math.max(n, 4), 40));
    }
    return (
      <View
        style={styles.tableWrap}
        onLayout={transcriptDebug.log ? (e) => console.log(`[table] rows=${block.rows.length} h=${Math.round(e.nativeEvent.layout.height)} w=${Math.round(e.nativeEvent.layout.width)}`) : undefined}
      >
        <View style={styles.tableRow}>
          {block.header.map((cell, j) => (
            <View key={j} style={[styles.th, { flexGrow: weights[j] }]}>
              <Inlines nodes={cell} onOpenFile={onOpenFile} />
            </View>
          ))}
        </View>
        {block.rows.map((row, ri) => (
          <View
            key={ri}
            style={styles.tableRow}
            onLayout={transcriptDebug.log && (ri < 3 || ri === block.rows.length - 1) ? (e) => console.log(`[row ${ri}/${block.rows.length}] h=${Math.round(e.nativeEvent.layout.height)} y=${Math.round(e.nativeEvent.layout.y)} "${row[0]?.map((n) => n.text).join('').slice(0, 30)}"`) : undefined}
          >
            {row.map((cell, j) => (
              <View key={j} style={[styles.td, { flexGrow: weights[j] }]}>
                <Inlines nodes={cell} onOpenFile={onOpenFile} />
              </View>
            ))}
          </View>
        ))}
      </View>
    );
  }
  return <Inlines nodes={block.inlines} onOpenFile={onOpenFile} />;
});

// memo + useMemo are load-bearing here: every SSE batch re-renders the whole
// mounted list, and re-running parseMd on every visible bubble several times
// a second drops frames exactly while the user is typing. `src` is a stable
// string, so memo hits even though parent node objects are rebuilt per batch.
export const MdView = memo(function MdView({
  src,
  onOpenFile,
  imageUrl,
}: {
  src: string;
  onOpenFile?: (path: string) => void;
  /** serves a document-relative image src; absent = image refs are chips */
  imageUrl?: (src: string) => string | null;
}) {
  const styles = useStyles(makeStyles);
  const blocks = useMemo(() => parseMd(src), [src]);
  return (
    <View
      style={styles.wrap}
      onLayout={transcriptDebug.log && src.length > 5000 ? (e) => console.log(`[md] ${src.length}ch blocks=${blocks.length} h=${Math.round(e.nativeEvent.layout.height)}`) : undefined}
    >
      {blocks.map((b, i) => (
        <View key={i} style={styles.block}>
          <BlockView block={b} onOpenFile={onOpenFile} imageUrl={imageUrl} />
        </View>
      ))}
    </View>
  );
});

const BlockGap = () => <View style={{ height: 6 }} />;

/** A whole document, for the file viewer: the same blocks as MdView but in a
 *  FlatList, so only the stretch near the viewport is mounted. A 400 KB forum
 *  dump is ~3000 paragraphs and 300 pictures; all of them in one ScrollView
 *  took Capra down. */
export function MdList({
  src,
  onOpenFile,
  imageUrl,
  contentStyle,
  footer,
}: {
  src: string;
  onOpenFile?: (path: string) => void;
  imageUrl?: (src: string) => string | null;
  contentStyle?: StyleProp<ViewStyle>;
  footer?: ReactElement | null;
}) {
  const blocks = useMemo(() => parseMd(src), [src]);
  return (
    <FlatList
      data={blocks}
      keyExtractor={(_, i) => String(i)}
      renderItem={({ item }) => <BlockView block={item} onOpenFile={onOpenFile} imageUrl={imageUrl} />}
      ItemSeparatorComponent={BlockGap}
      contentContainerStyle={contentStyle}
      ListFooterComponent={footer}
      initialNumToRender={24}
      maxToRenderPerBatch={16}
      windowSize={9}
    />
  );
}

const makeStyles = (t: Tokens) =>
  StyleSheet.create({
  wrap: { gap: 6 },
  block: {},
  base: { ...t.font('ui'), color: t.colors.text, fontSize: t.px('chat', 15), lineHeight: t.px('chat', 22) },
  baseNoLh: { ...t.font('ui'), color: t.colors.text, fontSize: t.px('chat', 15) },
  // the cyber faces carry weight/slant in the name: fontStyle alone would
  // leave Chakra Petch upright on iOS
  em: t.cyber ? { fontFamily: 'ChakraPetch_400Regular_Italic' } : { fontStyle: 'italic' },
  emBold: t.cyber ? { fontFamily: 'ChakraPetch_700Bold_Italic' } : { fontStyle: 'italic' },
  strong: { ...t.font('ui', '700'), color: t.cyber ? mix(t.colors.text, '#ffffff', 0.5) : t.colors.text, ...t.glow(alpha(t.colors.accent, 0.35), 8) },
  code: {
    ...t.font('mono'),
    backgroundColor: t.cyber ? alpha(t.colors.accent, 0.1) : t.colors.surface3,
    color: t.cyber ? mix(t.colors.accent, t.colors.text, 0.2) : t.colors.accent,
    fontSize: t.px('code', 13),
    ...t.glow(t.colors.accent, 6),
  },
  codeNoBg: { backgroundColor: undefined },
  codeNoFont: { fontFamily: undefined },
  link: { color: t.colors.accent, textDecorationLine: 'underline', ...t.glow(t.colors.accent, 6) },
  codeBlock: {
    backgroundColor: t.cyber ? alpha('#000000', 0.5) : t.colors.surface2,
    borderRadius: t.r(10),
    padding: 10,
    borderWidth: t.cyber ? 1 : 0,
    borderColor: t.colors.hairline,
    borderLeftWidth: t.cyber ? 2 : 0,
    borderLeftColor: t.colors.accent,
  },
  codeBlockText: {
    ...t.font('mono'),
    color: t.colors.text,
    fontSize: t.px('code', 12),
    lineHeight: t.px('code', 18),
  },
  codeLink: { color: t.colors.accent, textDecorationLine: 'underline', ...t.glow(t.colors.accent, 6) },
  pressed: { opacity: 0.6 },
  img: { width: '100%', maxHeight: 420, borderRadius: t.r(10), backgroundColor: t.cyber ? alpha('#000000', 0.4) : t.colors.surface2 },
  copyHint: { ...t.font(t.cyber ? 'mono' : 'ui'), ...t.hud, color: t.colors.sub, fontSize: t.sz('ui', 9), marginTop: 6, opacity: 0.7 },
  tableWrap: { marginVertical: 4 },
  tableRow: { flexDirection: 'row' },
  th: {
    flexBasis: 0,
    flexShrink: 1,
    minWidth: 56,
    padding: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: t.colors.hairline,
    backgroundColor: t.glass2,
  },
  td: {
    flexBasis: 0,
    flexShrink: 1,
    minWidth: 56,
    padding: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: t.colors.hairline,
  },
});
