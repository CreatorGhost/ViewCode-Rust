// Pair with a computer through Quick connect. Reached by its link (`pandacode://quick-connect?…`,
// which the system camera opens from the computer's QR code; expo-router hands its fields to
// this route as params) or from sign-in and Settings, where a copied link can be pasted. The
// phone asks before pairing, shows each step, and says plainly what went wrong. The link and
// its token live only in this screen's memory: never logged, never stored.
import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { connect, type PairStep } from '../connect/client.ts';
import { isLink, linkFromParams, parseLink, type QuickLink } from '../connect/quick-connect.ts';
import { HOME } from '../routes.ts';
import { Banner, Button, Group, haptic, Row, type as text } from '../ui/ds/index.ts';
import { Glyph, Note } from '../ui/FormParts.tsx';
import { mono, useColors } from '../ui/theme.ts';

const STEPS: Record<PairStep, string> = {
  relay: 'Registering this phone with the relay…',
  computer: 'Waiting for the computer to confirm…',
  done: 'Paired',
};

export default function QuickConnect() {
  const colors = useColors();
  const params = useLocalSearchParams();
  // Opened by the link: its fields arrive as params.
  const fromLink = useMemo(() => (typeof params.token === 'string' ? linkFromParams(params) : null), [params]);
  const [pasted, setPasted] = useState('');
  const [step, setStep] = useState<PairStep | null>(null);
  const [error, setError] = useState('');
  const attempt = useRef(0);
  const typed = pasted.trim() ? parseLink(pasted) : null;
  const candidate = fromLink ?? typed;
  const link: QuickLink | null = candidate && isLink(candidate) ? candidate : null;
  const problem = error || (candidate && !isLink(candidate) ? candidate.error : '');

  const pair = async () => {
    if (!link) return;
    attempt.current += 1;
    const mine = attempt.current;
    setError('');
    try {
      await connect.pairQuick(fromLink && isLink(fromLink) ? params : pasted, next => { if (mine === attempt.current) setStep(next); });
      haptic('success');
      router.replace(HOME);
    } catch (e) {
      if (mine !== attempt.current) return;
      setStep(null);
      setError((e as Error).message);
    }
  };
  const paste = async () => setPasted(await Clipboard.getStringAsync().catch(() => ''));
  const busy = step !== null && step !== 'done';

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text accessibilityRole="header" style={[text.largeTitle, { color: colors.text }]}>Pair with a computer</Text>
        {link ? (
          <Group footer={<Note>The phone talks only to this computer, end-to-end encrypted to the key in its code. The pairing lasts 30 days; then scan a new code.</Note>}>
            <Row leading={<Glyph icon={{ ios: 'desktopcomputer', android: 'computer' }} />} title={link.name} subtitle={`Relay ${new URL(link.relay).host}`} />
          </Group>
        ) : (
          <Group title="How" footer={<Note>Nothing is sent anywhere until you pair.</Note>}>
            <Text style={[text.body, styles.pad, { color: colors.text }]}>On your computer open Connect phone, choose Anywhere → Quick connect, and scan the code with this phone&apos;s Camera. Or copy the link there and paste it here.</Text>
            <TextInput value={pasted} onChangeText={setPasted} placeholder="pandacode://quick-connect?…" placeholderTextColor={colors.faint} autoCapitalize="none" autoCorrect={false}
              secureTextEntry={!!typed && isLink(typed)} style={[styles.input, { color: colors.text, borderColor: colors.border, fontFamily: mono }]} accessibilityLabel="Pairing link" />
            <Button label="Paste link" variant="plain" onPress={() => void paste()} />
          </Group>
        )}
        <Banner visible={!!problem} tone="danger" title={problem} />
        {step && (
          <View style={styles.step} accessibilityLiveRegion="polite">
            {busy && <ActivityIndicator size="small" />}
            <Text style={[text.footnote, { color: colors.muted }]}>{STEPS[step]}</Text>
          </View>
        )}
        <Button label={error ? 'Try again' : 'Pair'} variant="primary" disabled={!link} loading={busy} onPress={() => void pair()} />
        <Button label="Cancel" variant="plain" disabled={busy} onPress={() => (router.canGoBack() ? router.back() : router.replace(HOME))} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 24, gap: 16 },
  pad: { paddingHorizontal: 12, paddingVertical: 8 },
  input: { borderWidth: 1, borderRadius: 10, padding: 10, marginHorizontal: 8, marginVertical: 4 },
  step: { flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center' },
});
