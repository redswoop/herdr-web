/* NSFW mode on the native surfaces. The HTML transcript blurs with CSS
 * (web/src/veil.ts); here a hidden picture is an opaque tile and the real
 * thing is not mounted (or fetched) until you tap it. Opaque on purpose:
 * Image.blurRadius works on the decoded bitmap, so how much it hides depends
 * on the picture's size, and a video has no blur at all.
 *
 * A screen says whether its pane is in the mode (VeilProvider); <Veil>
 * wraps each picture or player. What you reveal stays revealed, by file, for
 * the life of the app process, so a thumb you opened is clear in the viewer. */
import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { alpha, useStyles, useTheme, type Tokens } from './theme';
import { Icon } from './components/Icon';

const Ctx = createContext(false);
export const VeilProvider = Ctx.Provider;

let shown: ReadonlySet<string> = new Set();
const subs = new Set<() => void>();
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => void subs.delete(fn);
};
const snapshot = () => shown;
function setShown(next: ReadonlySet<string>) {
  shown = next;
  for (const fn of subs) fn();
}

/** the page revealed one too (TxWebView relays it): keep the two in step */
export const reveal = (id: string) => setShown(new Set(shown).add(id));
/** hide one again (the viewer's corner button) */
const hideSubs = new Set<(id: string) => void>();
export function hide(id: string) {
  const next = new Set(shown);
  next.delete(id);
  setShown(next);
  for (const fn of hideSubs) fn(id);
}
/** the HTML transcript re-blurs its copy when the native side hides one */
export const onHide = (fn: (id: string) => void) => {
  hideSubs.add(fn);
  return () => void hideSubs.delete(fn);
};
/** turning the mode on hides what was revealed earlier, too */
export const reveil = () => setShown(new Set());

export function Veil({
  id,
  style,
  label = true,
  again = false,
  children,
}: {
  /** the file (path or uri) behind the picture */
  id: string;
  /** the tile takes the picture's box, so nothing jumps on reveal */
  style?: StyleProp<ViewStyle>;
  /** false on a tile too small for words (composer attachments) */
  label?: boolean;
  /** once revealed, carry a corner button that hides it again. Wraps the
   *  child in a plain View, so only where that can't disturb the layout
   *  (the viewer; not the transcript's wrapped thumb rows) */
  again?: boolean;
  children: ReactNode;
}) {
  const on = useContext(Ctx);
  const seen = useSyncExternalStore(subscribe, snapshot, snapshot);
  const t = useTheme();
  const styles = useStyles(makeStyles);
  if (on && again && seen.has(id)) {
    return (
      <View>
        {children}
        <Pressable onPress={() => hide(id)} style={styles.again} hitSlop={10} accessibilityRole="button" accessibilityLabel="hide this picture again">
          <Icon name="lock" size={14} color="#ffffff" />
          <Text style={styles.againText} allowFontScaling={false}>hide</Text>
        </Pressable>
      </View>
    );
  }
  if (!on || seen.has(id)) return <>{children}</>;
  return (
    <Pressable
      onPress={() => reveal(id)}
      style={[styles.tile, style]}
      accessibilityRole="button"
      accessibilityLabel="hidden picture, tap to show"
    >
      <Icon name="lock" size={label ? 20 : 16} color={t.colors.sub} />
      {label && <Text style={styles.text} allowFontScaling={false}>tap to show</Text>}
    </Pressable>
  );
}

const makeStyles = (t: Tokens) =>
  StyleSheet.create({
    tile: {
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      overflow: 'hidden',
      backgroundColor: t.cyber ? alpha('#000000', 0.5) : t.colors.surface2,
    },
    again: {
      position: 'absolute',
      top: 8,
      right: 8,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: t.cyber ? 0 : t.radius.sm,
      backgroundColor: 'rgba(0,0,0,0.65)',
    },
    againText: { ...t.font(t.cyber ? 'mono' : 'ui', '600'), ...t.hud, fontSize: 11, color: '#ffffff' },
    text: { ...t.font(t.cyber ? 'mono' : 'ui', '600'), ...t.hud, fontSize: 11, color: t.colors.sub },
  });
