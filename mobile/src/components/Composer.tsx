import { useEffect, useRef, useState } from 'react';
import {
  ActionSheetIOS,
  AppState,
  Image,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import {
  describeError,
  agentPath,
  apiUrl,
  errorOf,
  getPlatform,
  post,
  hostOf,
  type RestoredDraft,
} from '@herdr/shared';
import { fileRawUrl } from '../api-urls';
import { NeonRail } from '../cyber';
import { Beacon, RailPacket } from '../cyber-fx';
import { ChamferPlate } from '../cyber-skia';
import { tick } from '../toast';
import { asQuote, onComposerQuote } from '../compose-bus';
import { useAutocorrect } from '../device-prefs';
import { alpha, useStyles, useTheme, type Tokens } from '../theme';
import { Veil } from '../veil';
import { Icon } from './Icon';

const KEYS = [
  ['esc', 'Escape'],
  ['↑', 'Up'],
  ['↓', 'Down'],
  ['←', 'Left'],
  ['→', 'Right'],
  ['⏎', 'Enter'],
  ['y', 'y'],
  ['n', 'n'],
  ['^C', 'C-c'],
] as const;

/** One line of composer: the field starts here and grows with the draft up
 *  to ~30% of the window, then scrolls (the web composer's rule). */
const MIN_H = 36; // field alone; the frame's padding brings an empty row to ~44
/** the buttons match the one-line field, so an empty composer is one even row */
const BTN = 34; // the controls inside the frame

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** `path` is the server-side file; null while the upload is in flight. */
type Attachment = {
  id: number;
  path: string | null;
  uri: string;
  kind: 'image' | 'file';
  name?: string;
};
let nextAttId = 1;

const textKey = (paneId: string) => `herdr.textDraft.${paneId}`;
const attKey = (paneId: string) => `herdr.attDraft.${paneId}`;

function loadAtts(paneId: string): Attachment[] {
  try {
    const j = JSON.parse(getPlatform().kv.get(attKey(paneId)) ?? '[]');
    if (!Array.isArray(j)) return [];
    return j
      .map((raw): Attachment | null => {
        if (typeof raw === 'string') {
          return { id: nextAttId++, path: raw, uri: fileRawUrl(raw), kind: 'image' };
        }
        if (raw && typeof raw === 'object' && typeof raw.path === 'string') {
          const kind = raw.kind === 'file' ? 'file' : 'image';
          return {
            id: nextAttId++,
            path: raw.path,
            uri: kind === 'image' ? fileRawUrl(raw.path) : raw.uri ?? '',
            kind,
            name: typeof raw.name === 'string' ? raw.name : undefined,
          };
        }
        return null;
      })
      .filter((a): a is Attachment => !!a);
  } catch {
    return [];
  }
}

function persistAtts(paneId: string, atts: Attachment[]) {
  const payload = atts
    .filter((a) => a.path)
    .map((a) => ({ path: a.path, kind: a.kind, name: a.name }));
  if (payload.length) getPlatform().kv.set(attKey(paneId), JSON.stringify(payload));
  else getPlatform().kv.remove(attKey(paneId));
}

// the bytes land on the server the pane runs on — that's the disk its agent reads
async function uploadBytes(uri: string, mime: string, host: string | null): Promise<string> {
  let body: ArrayBuffer;
  if (uri.startsWith('data:')) {
    // a clipboard image arrives as a base64 data URI — decode here rather
    // than trust fetch() with the data: scheme on every platform
    const bin = atob(uri.slice(uri.indexOf(',') + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    body = bytes.buffer;
  } else {
    const src = await fetch(uri);
    if (!src.ok) throw new Error('could not read file');
    body = await src.arrayBuffer();
  }
  const r = await fetch(apiUrl('/api/upload', host), {
    method: 'POST',
    headers: { 'content-type': mime || 'application/octet-stream' },
    body,
  });
  if (!r.ok) throw new Error(await errorOf(r));
  return ((await r.json()) as { path: string }).path;
}

function basename(p: string): string {
  return p.replace(/\/+$/, '').split('/').pop() || p;
}

export function Composer({
  paneId,
  working,
  cooldown,
  restoredDraft,
  showKeys,
  extraKeys,
  onSend,
  onInterrupt,
  onToggleKeys,
  onKeyTap,
}: {
  paneId: string;
  working: boolean;
  cooldown: boolean;
  restoredDraft: RestoredDraft | null;
  showKeys: boolean;
  extraKeys?: readonly [string, string][];
  onSend: (text: string) => Promise<void>;
  onInterrupt: () => void;
  onToggleKeys: () => void;
  onKeyTap?: () => void;
}) {
  const t = useTheme();
  const styles = useStyles(makeStyles);
  const autocorrect = useAutocorrect();
  const kv = getPlatform().kv;
  const [text, setTextState] = useState(() => kv.get(textKey(paneId)) ?? '');
  // `!ls` / `/model`: a command, not prose — no "Ls", no "/Model"
  const shellish = /^[!/]/.test(text);
  const [atts, setAtts] = useState<Attachment[]>(() => loadAtts(paneId));
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>();
  const [menuOpen, setMenuOpen] = useState(false);
  // An image on the clipboard (a screenshot's "Copy and Delete", say) can't
  // reach a TextInput — RN's field only takes text, so the keyboard's paste
  // suggestion never offers it here. Offer it ourselves while the field is
  // focused. hasImageAsync is a silent probe (no iOS paste banner); only the
  // actual paste reads the pasteboard. Once pasted or dismissed it isn't
  // re-offered until the clipboard changes or the app comes back.
  const [clipImg, setClipImg] = useState(false);
  const [focused, setFocused] = useState(false);
  const clipSkip = useRef(false);
  const checkClip = () => {
    if (clipSkip.current) return setClipImg(false);
    Clipboard.hasImageAsync().then(setClipImg, () => setClipImg(false));
  };
  useEffect(() => {
    const fresh = () => {
      clipSkip.current = false;
      checkClip();
    };
    const sub = Clipboard.addClipboardListener(fresh);
    const app = AppState.addEventListener('change', (st) => st === 'active' && fresh());
    checkClip();
    return () => {
      sub.remove();
      app.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Yoga sizes the multiline input to its text on both platforms; pinning a
  // `height` from onContentSizeChange stalls under Fabric (the event reports
  // the frame back). We only track the laid-out height to decide when the
  // field has hit its cap and must scroll internally.
  const [fieldH, setFieldH] = useState(MIN_H);
  // Fabric doesn't re-measure a multiline input when its value is cleared
  // from code, so after send/clear the field kept its old height, empty.
  // Pin it to one line at that moment; the next keystroke releases the pin
  // and auto-grow takes over again.
  const [pinned, setPinned] = useState(false);
  const clearDraft = () => {
    setText('');
    setPinned(true);
  };
  const inputRef = useRef<TextInput>(null);
  const { height: winH } = useWindowDimensions();
  const maxH = Math.max(MIN_H, Math.round(winH * 0.3));
  const atCap = fieldH >= maxH - 1;

  const setText = (t: string) => {
    setTextState(t);
    if (t) kv.set(textKey(paneId), t);
    else kv.remove(textKey(paneId));
  };

  // "Quote in reply" from a bubble's long-press menu: append as a blockquote
  // and put the cursor after it, ready to type
  useEffect(
    () =>
      onComposerQuote(paneId, (q) => {
        setTextState((cur) => {
          const next = `${cur.trim() ? `${cur.trimEnd()}\n\n` : ''}${asQuote(q)}\n\n`;
          kv.set(textKey(paneId), next);
          return next;
        });
        setPinned(false);
        setSelection(undefined);
        requestAnimationFrame(() => inputRef.current?.focus());
      }),
    [paneId, kv],
  );

  const mutateAtts = (pane: string, fn: (cur: Attachment[]) => Attachment[] | null) => {
    setAtts((cur) => {
      const next = fn(cur);
      if (next === null) return cur;
      persistAtts(pane, next);
      return next;
    });
  };

  const prevPane = useRef(paneId);
  useEffect(() => {
    if (prevPane.current === paneId) return;
    prevPane.current = paneId;
    setTextState(kv.get(textKey(paneId)) ?? '');
    setAtts(loadAtts(paneId));
    setSelection(undefined);
    setMenuOpen(false);
  }, [paneId, kv]);

  useEffect(() => {
    if (!restoredDraft) return;
    setTextState((cur) => {
      const next = cur.trim() ? cur : restoredDraft.text;
      if (next) kv.set(textKey(paneId), next);
      else kv.remove(textKey(paneId));
      return next;
    });
    requestAnimationFrame(() => {
      const t = restoredDraft.text;
      setSelection({ start: 0, end: t.length });
      inputRef.current?.focus();
    });
  }, [restoredDraft, paneId, kv]);

  const hasText = !!text.trim();
  const uploading = atts.some((a) => !a.path);
  const hasDraft = hasText || atts.length > 0;
  const stop = !hasDraft && working;

  const enqueueUpload = (
    uri: string,
    mime: string,
    kind: 'image' | 'file',
    name?: string,
  ) => {
    const pane = paneId;
    const id = nextAttId++;
    setAtts((cur) => [...cur, { id, path: null, uri, kind, name }]);
    uploadBytes(uri, mime, hostOf(paneId)).then(
      (path) =>
        mutateAtts(pane, (cur) =>
          cur.some((a) => a.id === id)
            ? cur.map((a) => (a.id === id ? { ...a, path } : a))
            : null,
        ),
      (e) => {
        mutateAtts(pane, (cur) =>
          cur.some((a) => a.id === id) ? cur.filter((a) => a.id !== id) : null,
        );
        getPlatform().notifyError(
          `upload failed: ${describeError(e)}`,
        );
      },
    );
  };

  const pickPhotos = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      getPlatform().notifyError('photo library permission required');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.9,
      allowsMultipleSelection: true,
      selectionLimit: 6,
    });
    if (result.canceled || !result.assets?.length) return;
    for (const asset of result.assets) {
      const mime = asset.mimeType ?? 'image/jpeg';
      if (!IMAGE_MIMES.has(mime)) continue;
      enqueueUpload(asset.uri, mime, 'image', asset.fileName ?? undefined);
    }
  };

  const takePhoto = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      getPlatform().notifyError('camera permission required');
      return;
    }
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 0.9,
    });
    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];
    const mime = asset.mimeType ?? 'image/jpeg';
    enqueueUpload(asset.uri, mime, 'image', asset.fileName ?? undefined);
  };

  const pickFiles = async () => {
    const result = await DocumentPicker.getDocumentAsync({
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets?.length) return;
    for (const asset of result.assets) {
      const mime = asset.mimeType || 'application/octet-stream';
      const kind: 'image' | 'file' = IMAGE_MIMES.has(mime) ? 'image' : 'file';
      enqueueUpload(asset.uri, mime, kind, asset.name);
    }
  };

  const pasteImage = async () => {
    clipSkip.current = true;
    setClipImg(false);
    let img: Clipboard.ClipboardImage | null = null;
    try {
      img = await Clipboard.getImageAsync({ format: 'png' });
    } catch {}
    if (!img?.data) {
      getPlatform().notifyError('no image on the clipboard');
      return;
    }
    tick();
    enqueueUpload(img.data, 'image/png', 'image', 'clipboard.png');
  };

  const openAttachMenu = async () => {
    // probe now: the clipboard may have changed since the last check
    const canPaste = await Clipboard.hasImageAsync().catch(() => false);
    const keyLabel = showKeys ? 'Hide key pad' : 'Show key pad';
    const run = (action: 'paste' | 'photos' | 'camera' | 'files' | 'keys') => {
      setMenuOpen(false);
      if (action === 'paste') void pasteImage();
      else if (action === 'photos') void pickPhotos();
      else if (action === 'camera') void takePhoto();
      else if (action === 'files') void pickFiles();
      else onToggleKeys();
    };

    if (Platform.OS === 'ios') {
      const acts = [
        ...(canPaste ? [['Paste image', 'paste'] as const] : []),
        ['Photo library', 'photos'] as const,
        ['Camera', 'camera'] as const,
        ['Files', 'files'] as const,
        [keyLabel, 'keys'] as const,
      ];
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [...acts.map((a) => a[0]), 'Cancel'],
          cancelButtonIndex: acts.length,
          userInterfaceStyle: 'dark',
        },
        (i) => {
          if (i < acts.length) run(acts[i][1]);
        },
      );
      return;
    }

    // Android / others: in-app sheet (also used as visual fallback)
    setClipImg(canPaste);
    setMenuOpen((o) => !o);
  };

  const removeAtt = (id: number) => {
    mutateAtts(paneId, (cur) => cur.filter((a) => a.id !== id));
  };

  const send = async () => {
    const t = text.trim();
    const sending = atts;
    if ((!t && !sending.length) || uploading) return;
    const pane = paneId;
    clearDraft();
    mutateAtts(pane, () => []);
    setSelection(undefined);
    setMenuOpen(false);
    if (t.startsWith('/')) Keyboard.dismiss();
    const full = [
      t,
      ...sending.map((a) =>
        a.kind === 'file'
          ? `[pasted file: ${a.path}]`
          : `[pasted image: ${a.path}]`,
      ),
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await onSend(full);
    } catch (e) {
      setText(t);
      mutateAtts(pane, () => sending);
      getPlatform().notifyError(describeError(e));
    }
  };

  const sendKeys = async (key: string) => {
    tick();
    const r = await post(agentPath(paneId, 'keys'), { keys: [key] });
    if (!r.ok) getPlatform().notifyError(await errorOf(r));
    else onKeyTap?.();
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.rail}>
        <NeonRail />
        <RailPacket color={t.colors.accent} period={6500} active={working} />
      </View>
      {atts.length > 0 && (
        <View style={styles.attRow}>
          {atts.map((a) => (
            <View key={a.id} style={[styles.att, !a.path && styles.attUploading]}>
              {a.kind === 'image' ? (
                <Veil id={a.uri} style={styles.attImg} label={false}>
                  <Image source={{ uri: a.uri }} style={styles.attImg} />
                </Veil>
              ) : (
                <View style={styles.attFile}>
                  <Icon name="file" size={20} color={t.colors.accent} />
                  <Text style={styles.attFileName} numberOfLines={2}>
                    {a.name ? basename(a.name) : 'file'}
                  </Text>
                </View>
              )}
              <Pressable style={styles.attX} onPress={() => removeAtt(a.id)} hitSlop={6}>
                <Icon name="close" size={12} color={t.colors.accentInk} />
              </Pressable>
            </View>
          ))}
        </View>
      )}

      {showKeys && (
        <View style={styles.keys}>
          {[...KEYS, ...(extraKeys ?? [])].map(([label, key]) => (
            <Pressable key={key} style={styles.keyBtn} onPress={() => sendKeys(key)}>
              <Text style={styles.keyLabel}>{label}</Text>
            </Pressable>
          ))}
        </View>
      )}

      {clipImg && focused && !menuOpen && (
        <View style={styles.clipRow}>
          <Pressable
            style={({ pressed }) => [styles.clipPill, pressed && styles.clipPillOn]}
            onPress={() => void pasteImage()}
            accessibilityLabel="paste image from clipboard"
          >
            <Icon name="image" size={14} color={t.colors.accent} />
            <Text style={styles.clipText}>paste image</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              clipSkip.current = true;
              setClipImg(false);
            }}
            hitSlop={8}
            accessibilityLabel="dismiss"
          >
            <Icon name="close" size={12} color={t.colors.sub} />
          </Pressable>
        </View>
      )}

      {menuOpen && (
        <View style={styles.menu}>
          {clipImg && (
            <MenuRow
              icon="image"
              label="Paste image"
              onPress={() => {
                setMenuOpen(false);
                void pasteImage();
              }}
            />
          )}
          <MenuRow
            icon="image"
            label="Photo library"
            onPress={() => {
              setMenuOpen(false);
              void pickPhotos();
            }}
          />
          <MenuRow
            icon="camera"
            label="Camera"
            onPress={() => {
              setMenuOpen(false);
              void takePhoto();
            }}
          />
          <MenuRow
            icon="file"
            label="Files"
            onPress={() => {
              setMenuOpen(false);
              void pickFiles();
            }}
          />
          <MenuRow
            icon="keyboard"
            label={showKeys ? 'Hide key pad' : 'Show key pad'}
            accent={showKeys}
            onPress={() => {
              setMenuOpen(false);
              onToggleKeys();
            }}
          />
        </View>
      )}

      {/* one frame around the whole entry: attach · field · send, like every
          chat composer people already know — not three framed widgets */}
      <View style={styles.frame}>
        <Pressable
          style={[styles.iconBtn, menuOpen && styles.iconBtnOn]}
          onPress={() => void openAttachMenu()}
          onLongPress={() => {
            // long-press: jump straight to key pad (muscle memory)
            setMenuOpen(false);
            onToggleKeys();
          }}
          accessibilityLabel="attach menu"
        >
          <Icon name="attach" size={22} color={menuOpen || showKeys ? t.colors.accent : t.colors.sub} />
        </Pressable>

        <View style={styles.inputWrap}>
          <TextInput
            ref={inputRef}
            style={[styles.input, { maxHeight: maxH }, pinned && { height: MIN_H }]}
            value={text}
            onLayout={(e) => setFieldH(e.nativeEvent.layout.height)}
            onChangeText={(t) => {
              setText(t);
              setPinned(false);
              setSelection(undefined);
            }}
            placeholder="prompt…"
            placeholderTextColor={t.colors.sub}
            multiline
            scrollEnabled={atCap}
            textAlignVertical="top"
            autoCorrect={autocorrect && !shellish}
            autoCapitalize={autocorrect && !shellish ? 'sentences' : 'none'}
            spellCheck={autocorrect && !shellish}
            selection={selection}
            onSelectionChange={(e) => {
              if (selection) setSelection(e.nativeEvent.selection);
            }}
            blurOnSubmit={false}
            returnKeyType="default"
            onFocus={() => {
              setFocused(true);
              checkClip();
            }}
            onBlur={() => setFocused(false)}
          />
          {hasText && (
            <Pressable
              style={styles.clear}
              onPress={() => {
                clearDraft();
                inputRef.current?.focus();
              }}
              accessibilityLabel="clear draft"
            >
              <Icon name="close" size={14} color={t.colors.text} />
            </Pressable>
          )}
        </View>

        <Pressable
          style={[
            styles.send,
            stop && styles.sendStop,
            (stop ? cooldown : !hasDraft || uploading) && styles.sendDisabled,
          ]}
          disabled={stop ? cooldown : !hasDraft || uploading}
          onPress={stop ? onInterrupt : send}
          accessibilityLabel={stop ? 'stop' : 'send'}
        >
          <Beacon color={t.colors.hot} on={!stop && hasDraft && !uploading} radius={BTN / 2} />
          {t.cyber && <ChamferPlate fill={stop ? t.colors.red : t.colors.hot} cut={7} glow={0} />}
          <Icon name={stop ? 'stop' : 'send'} size={16} color={t.colors.accentInk} />
        </Pressable>
      </View>
    </View>
  );
}

function MenuRow({
  icon,
  label,
  onPress,
  accent,
}: {
  icon: 'image' | 'camera' | 'file' | 'keyboard';
  label: string;
  onPress: () => void;
  accent?: boolean;
}) {
  const t = useTheme();
  const styles = useStyles(makeStyles);
  return (
    <Pressable style={styles.menuRow} onPress={onPress}>
      <Icon name={icon} size={18} color={accent ? t.colors.accent : t.colors.text} />
      <Text style={[styles.menuLabel, accent && styles.menuLabelOn]}>{label}</Text>
    </Pressable>
  );
}

const makeStyles = (t: Tokens) =>
  StyleSheet.create({
  wrap: {
    borderTopWidth: t.cyber ? 0 : StyleSheet.hairlineWidth,
    borderTopColor: t.colors.hairline,
    backgroundColor: t.cyber ? alpha(t.colors.bg, 0.84) : t.colors.surface,
    paddingBottom: 8,
    paddingTop: 6,
  },
  rail: { marginTop: -6, marginBottom: 6 },
  clipRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingBottom: 6 },
  clipPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: t.r(999),
    borderWidth: 1,
    borderColor: alpha(t.colors.accent, 0.5),
    backgroundColor: t.cyber ? alpha(t.colors.bg, 0.9) : t.colors.surface2,
  },
  clipPillOn: { backgroundColor: alpha(t.colors.accent, 0.18) },
  clipText: { color: t.colors.accent, fontSize: t.sz('ui', 12), ...t.font(t.cyber ? 'mono' : 'ui', '600'), ...t.hud },
  attRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 6,
  },
  att: {
    width: 56,
    height: 56,
    borderRadius: t.r(10),
    overflow: 'hidden',
    backgroundColor: t.colors.surface3,
  },
  attUploading: { opacity: 0.5 },
  attImg: { width: '100%', height: '100%' },
  attFile: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 4,
    gap: 2,
  },
  attFileName: {
    color: t.colors.sub,
    ...t.font('ui'),
    fontSize: t.sz('ui', 9),
    textAlign: 'center',
  },
  attX: {
    position: 'absolute',
    top: 2,
    right: 2,
    width: 18,
    height: 18,
    borderRadius: t.r(9),
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },

  keys: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 10,
    paddingBottom: 6,
  },
  keyBtn: {
    backgroundColor: t.cyber ? 'transparent' : t.colors.surface3,
    borderWidth: t.cyber ? 1 : 0,
    borderColor: alpha(t.colors.accent, 0.25),
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: t.radius.sm,
  },
  keyLabel: { color: t.colors.text, fontSize: t.cyber ? 12 : 13, ...t.font('ui', '600'), ...t.hud },

  menu: {
    marginHorizontal: 10,
    marginBottom: 6,
    backgroundColor: t.cyber ? alpha(t.colors.surface2, 0.95) : t.colors.surface2,
    borderRadius: t.radius.md,
    borderWidth: t.cyber ? 1 : StyleSheet.hairlineWidth,
    borderColor: t.cyber ? alpha(t.colors.accent, 0.4) : t.colors.hairline,
    ...t.boxGlow(t.colors.accent, 24, 0.35),
    overflow: 'hidden',
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: t.colors.hairline,
  },
  menuLabel: { color: t.colors.text, fontSize: t.sz('ui', 15), ...t.font('ui', '500'), ...(t.cyber ? t.font('mono') : {}) },
  menuLabelOn: { color: t.colors.accent, ...t.glow(t.colors.accent, 8) },

  frame: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 2,
    marginHorizontal: 8,
    paddingHorizontal: 4,
    paddingVertical: 4,
    borderRadius: t.radius.md,
    backgroundColor: t.cyber ? alpha('#000000', 0.45) : t.colors.surface2,
    borderWidth: t.cyber ? 1 : 0,
    borderColor: alpha(t.colors.accent, 0.25),
  },
  iconBtn: {
    width: BTN,
    height: BTN,
    borderRadius: t.r(BTN / 2),
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnOn: {
    backgroundColor: alpha(t.colors.accent, 0.18),
  },

  inputWrap: {
    flex: 1,
    position: 'relative',
  },
  input: {
    minHeight: MIN_H,
    color: t.colors.text,
    ...t.font('input'),
    ...t.phosphor,
    fontSize: t.sz('input', 16),
    lineHeight: t.sz('input', 22),
    paddingHorizontal: 6,
    paddingTop: 7,
    paddingBottom: 7,
    paddingRight: 32,
  },
  // on the same baseline as attach and send, so a tall draft has one row of
  // controls along its bottom edge instead of one orphan at the top
  clear: {
    position: 'absolute',
    right: 4,
    bottom: 6,
    width: 24,
    height: 24,
    borderRadius: t.r(12),
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },

  send: {
    width: BTN,
    height: BTN,
    borderRadius: t.r(BTN / 2),
    backgroundColor: t.cyber ? 'transparent' : t.colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendStop: { backgroundColor: t.cyber ? 'transparent' : t.colors.blocked },
  sendDisabled: { opacity: 0.4 },
});
