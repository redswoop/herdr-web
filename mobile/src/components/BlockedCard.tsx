import { useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { AnswerBody, BlockedCtx } from '@herdr/shared';
import { Brackets, HazardTape } from '../cyber';
import { alpha, mix, useStyles, useTheme, type Tokens } from '../theme';
import { Icon } from './Icon';

/** The card's shell: hazard tape pinned on top, everything else in a scroll
 *  body. The card is as tall as its content until that would crowd the
 *  screen (four stacked questions, a model menu, the keyboard coming up for
 *  a typed answer), then the body scrolls instead of running off the top.
 *  Not a transcript cell, so the no-ScrollView-in-a-FlatList rule is moot. */
function Frame({ stickEnd, children }: { stickEnd: boolean; children: ReactNode }) {
  const t = useTheme();
  const styles = useStyles(makeStyles);
  const ref = useRef<ScrollView>(null);
  // the typed-answer field is the last thing in the card: when the keyboard
  // squeezes the card while it has focus, keep the tail in view
  const toEnd = stickEnd ? () => ref.current?.scrollToEnd({ animated: false }) : undefined;
  return (
    <View style={styles.card}>
      <HazardTape style={styles.tape} />
      <Brackets color={t.colors.blocked} />
      <ScrollView
        ref={ref}
        style={styles.scroll}
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        onLayout={toEnd}
        onContentSizeChange={toEnd}
      >
        {children}
      </ScrollView>
    </View>
  );
}

export function BlockedCard({
  ctx,
  onAnswer,
  screenLive,
  onToggleScreen,
}: {
  ctx: BlockedCtx;
  onAnswer: (body: AnswerBody) => Promise<boolean>;
  /** a multi-select's checked boxes live only on the TUI screen — let the
   *  card pull the live mirror up so the toggles can be seen */
  screenLive?: boolean;
  onToggleScreen?: () => void;
}) {
  const t = useTheme();
  const styles = useStyles(makeStyles);
  const [busy, setBusy] = useState<string | null>(null);
  const [fb, setFb] = useState('');
  const [fbFocus, setFbFocus] = useState(false);

  const answer = async (id: string, body: AnswerBody) => {
    setBusy(id);
    try {
      return await onAnswer(body);
    } finally {
      setBusy(null);
    }
  };

  const opt = (
    id: string,
    label: string,
    keys: string[] | AnswerBody,
    { desc, expect, cls }: { desc?: string; expect?: string | null; cls?: string } = {},
  ) => (
    <Pressable
      key={id}
      style={[
        styles.option,
        cls === 'confirm' && styles.confirm,
        cls === 'deny' && styles.deny,
        busy === id && styles.busy,
      ]}
      disabled={busy !== null}
      onPress={() => answer(id, Array.isArray(keys) ? { keys, expect: expect ?? null } : keys)}
    >
      {busy === id ? (
        <ActivityIndicator color={t.colors.text} />
      ) : (
        <>
          <Text style={styles.optLabel}>{label}</Text>
          {!!desc && <Text style={styles.optDesc}>{desc}</Text>}
        </>
      )}
    </Pressable>
  );

  if (ctx.kind === 'ask') {
    return (
      <Frame stickEnd={fbFocus}>
        {ctx.questions.map((q, qi) => (
          <View key={qi} style={styles.question}>
            <Text style={styles.qText}>{q.question}</Text>
            {q.options.map((o, i) =>
              opt(`${qi}:${i}`, o.label, [String(i + 1)], {
                desc: o.description,
                expect: o.label.slice(0, 30),
              }),
            )}
            {q.multiSelect && (
              <View style={styles.multiRow}>
                <View style={{ flex: 1 }}>
                  {opt(`${qi}:done`, 'done ⏎', { submit: true }, { cls: 'confirm', desc: 'multi-select: taps toggle' })}
                </View>
                {!!onToggleScreen && (
                  <Pressable style={styles.peek} onPress={onToggleScreen} hitSlop={6}>
                    <Text style={styles.peekText}>{screenLive ? 'hide screen' : 'view screen'}</Text>
                  </Pressable>
                )}
              </View>
            )}
          </View>
        ))}
      </Frame>
    );
  }

  if (ctx.kind === 'menu') {
    // A free-text row swallows digits once ❯ sits on it, so a menu that has
    // one answers by cursor nav and gets a real text field for that row.
    const hasInput = ctx.options.some((o) => o.input);
    // …and an unnumbered cursor menu (folder-trust prompt) has no digits at all
    const byNav = hasInput || !!ctx.nav;
    return (
      <Frame stickEnd={fbFocus}>
        <View style={styles.question}>
          {!!ctx.detail && <Text style={styles.detail}>{ctx.detail}</Text>}
          <Text style={styles.qText}>{ctx.question || ctx.header || 'choose an option'}</Text>
          {ctx.options
            .filter((o) => !o.input)
            .map((o) =>
              byNav ? (
                <Pressable
                  key={String(o.n)}
                  style={[styles.option, busy === String(o.n) && styles.busy]}
                  disabled={busy !== null}
                  onPress={() => answer(String(o.n), { option: o.n })}
                >
                  {busy === String(o.n) ? (
                    <ActivityIndicator color={t.colors.text} />
                  ) : (
                    <>
                      <Text style={styles.optLabel}>{`${o.selected ? '❯ ' : ''}${o.label}`}</Text>
                      {!!o.description && <Text style={styles.optDesc}>{o.description}</Text>}
                    </>
                  )}
                </Pressable>
              ) : (
                opt(String(o.n), `${o.selected ? '❯ ' : ''}${o.label}`, [String(o.n)], {
                  desc: o.description,
                  expect: o.label.slice(0, 30),
                })
              ),
            )}
          {hasInput && (
            <>
              <TextInput
                style={styles.fb}
                placeholder="type your own answer…"
                placeholderTextColor={t.colors.sub}
                value={fb}
                editable={busy === null}
                multiline
                onChangeText={setFb}
                onFocus={() => setFbFocus(true)}
                onBlur={() => setFbFocus(false)}
              />
              <Pressable
                style={[styles.option, busy === 'fb' && styles.busy]}
                disabled={busy !== null || !fb.trim()}
                onPress={async () => {
                  if (await answer('fb', { feedback: fb.trim() })) setFb('');
                }}
              >
                {busy === 'fb' ? (
                  <ActivityIndicator color={t.colors.text} />
                ) : (
                  <Text style={styles.optLabel}>send answer</Text>
                )}
              </Pressable>
            </>
          )}
          {!!ctx.submit &&
            // multi-select drawn on screen: the rows above toggle their [ ]
            // boxes (and the card re-reads them), only this row commits
            opt('done', ctx.submit.label === 'Next' ? 'next ⏎' : 'done ⏎', { submit: true }, {
              cls: 'confirm',
              desc: 'multi-select: taps toggle',
            })}
        </View>
      </Frame>
    );
  }

  if (ctx.kind === 'plan') {
    const grok = ctx.dialect === 'grok';
    const choices = (ctx.options ?? []).filter((o) => !o.input);
    const clsOf = (label: string) =>
      /^(yes|approve)/i.test(label) ? 'confirm' : /^(no|quit)/i.test(label) ? 'deny' : '';
    return (
      <Frame stickEnd={fbFocus}>
        <View style={styles.question}>
          <Text style={styles.qText}>
            {ctx.question || (grok ? 'Grok has a plan — proceed?' : 'Claude has a plan — proceed?')}
          </Text>
          {!!ctx.plan && (
            <Text style={styles.detail} numberOfLines={24}>
              {ctx.plan}
            </Text>
          )}
          {choices.map((o) => (
            <Pressable
              key={String(o.n)}
              style={[
                styles.option,
                clsOf(o.label) === 'confirm' && styles.confirm,
                clsOf(o.label) === 'deny' && styles.deny,
                busy === String(o.n) && styles.busy,
              ]}
              disabled={busy !== null}
              onPress={() => answer(String(o.n), { option: o.n })}
            >
              {busy === String(o.n) ? (
                <ActivityIndicator color={t.colors.text} />
              ) : (
                <>
                  <Text style={styles.optLabel}>{o.label}</Text>
                  {!!o.description && <Text style={styles.optDesc}>{o.description}</Text>}
                </>
              )}
            </Pressable>
          ))}
          <TextInput
            style={styles.fb}
            placeholder={grok ? 'tell grok what to change…' : 'tell claude what to change…'}
            placeholderTextColor={t.colors.sub}
            value={fb}
            editable={busy === null}
            multiline
            onChangeText={setFb}
            onFocus={() => setFbFocus(true)}
            onBlur={() => setFbFocus(false)}
          />
          <Pressable
            style={[styles.option, styles.deny, busy === 'fb' && styles.busy]}
            disabled={busy !== null || !fb.trim()}
            onPress={async () => {
              if (await answer('fb', { feedback: fb.trim() })) setFb('');
            }}
          >
            {busy === 'fb' ? (
              <ActivityIndicator color={t.colors.text} />
            ) : (
              <Text style={styles.optLabel}>send feedback (keeps planning)</Text>
            )}
          </Pressable>
        </View>
      </Frame>
    );
  }

  if (ctx.kind === 'permission') {
    return (
      <Frame stickEnd={fbFocus}>
        <View style={styles.question}>
          <View style={styles.qRow}>
            <Icon name="lock" size={16} color={t.colors.blocked} />
            <Text style={styles.qText}>
              wants to run <Text style={styles.tool}>{ctx.tool}</Text>
            </Text>
          </View>
          {!!ctx.detail && (
            <Text style={styles.detail} numberOfLines={20}>
              {ctx.detail.slice(0, 2000)}
            </Text>
          )}
          {ctx.options?.length
            ? ctx.options.map((o) =>
                opt(String(o.n), o.label, [String(o.n)], {
                  desc: o.description,
                  expect: o.label.slice(0, 30),
                  cls: /^yes/i.test(o.label) ? 'confirm' : /^no/i.test(o.label) ? 'deny' : '',
                }),
              )
            : [
                opt('y', 'Yes', ['1'], { cls: 'confirm', expect: 'Yes' }),
                opt('n', 'No', ['2'], { cls: 'deny', expect: 'No' }),
              ]}
        </View>
      </Frame>
    );
  }

  return null;
}

const makeStyles = (t: Tokens) =>
  StyleSheet.create({
  card: {
    backgroundColor: t.cyber ? alpha(t.colors.surface, 0.96) : t.colors.surface,
    borderTopWidth: t.cyber ? 0 : StyleSheet.hairlineWidth,
    borderTopColor: t.colors.blocked,
    padding: 12,
    gap: 10,
    ...t.boxGlow(t.colors.blocked, 30, 0.35),
    // same bounds as web's .blocked-card (flex 0 1 auto, 96px–55dvh): the
    // transcript keeps the rest, and under the keyboard the card gives way
    // before the composer does
    flexShrink: 1,
    minHeight: 96,
    maxHeight: '55%',
  },
  scroll: { flexGrow: 0 },
  body: { gap: 10 },
  tape: { marginHorizontal: -12, marginTop: -12, marginBottom: 4 },
  question: { gap: 8 },
  multiRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  peek: {
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: t.radius.md,
    borderWidth: 1,
    borderColor: alpha(t.colors.accent, 0.35),
  },
  peekText: { color: t.colors.accent, fontSize: t.sz('ui', 12), ...t.font('ui', '600'), ...t.hud, ...t.glow(t.colors.accent, 6) },
  qRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  qText: { color: t.cyber ? mix(t.colors.text, '#ffffff', 0.5) : t.colors.text, fontSize: t.sz('ui', 15), ...t.font('ui', '600'), flex: 1, ...t.phosphor },
  detail: {
    ...t.font('mono'),
    color: t.cyber ? mix(t.colors.accent, t.colors.text, 0.55) : t.colors.sub,
    fontSize: t.sz('ui', 12),
    backgroundColor: t.cyber ? alpha('#000000', 0.5) : t.colors.surface2,
    borderLeftWidth: t.cyber ? 2 : 0,
    borderLeftColor: t.colors.accent,
    padding: 8,
    borderRadius: t.radius.sm,
  },
  tool: { color: t.colors.accent, ...t.font('mono'), },
  option: {
    backgroundColor: t.cyber ? alpha(t.colors.accent, 0.08) : t.colors.surface2,
    borderRadius: t.radius.md,
    padding: 12,
    borderWidth: t.cyber ? 0 : 1,
    borderColor: t.colors.hairline,
    borderLeftWidth: t.cyber ? 2 : 1,
    borderLeftColor: t.cyber ? t.colors.accent : t.colors.hairline,
  },
  confirm: t.cyber
    ? { borderLeftColor: t.colors.done, backgroundColor: alpha(t.colors.done, 0.14) }
    : { borderColor: t.colors.done },
  deny: t.cyber
    ? { borderLeftColor: t.colors.red, backgroundColor: alpha(t.colors.red, 0.14) }
    : { borderColor: t.colors.blocked },
  busy: { opacity: 0.6 },
  optLabel: { color: t.colors.text, fontSize: t.sz('ui', 15), ...t.font('ui', '600') },
  optDesc: { ...t.font('ui'), color: t.colors.sub, fontSize: t.sz('ui', 12), marginTop: 2 },
  fb: {
    backgroundColor: t.cyber ? alpha('#000000', 0.45) : t.colors.surface2,
    borderWidth: t.cyber ? 1 : 0,
    borderColor: alpha(t.colors.accent, 0.25),
    color: t.colors.text,
    borderRadius: t.radius.md,
    padding: 10,
    minHeight: 48,
    ...t.font('ui'),
    fontSize: t.sz('ui', 14),
  },
});
