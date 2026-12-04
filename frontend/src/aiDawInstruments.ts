import { nativeBridge } from './services/NativeBridge';
import type { Command } from './store/commands';
import type { Track } from './store/useDAWStore';
import { hasDrumNames, type Instrument, type Phrase } from './aiDawScore';

type InstrumentInfo = {
  id: string; name: string; family: string; source: 'builtin' | 'soundfont' | 'plugin';
};
type BuiltIn = InstrumentInfo & { source: 'builtin'; id: Instrument; mode: number };
type Plugin = InstrumentInfo & { source: 'soundfont' | 'plugin'; identifier: string; nativeName: string; score?: Instrument };
export type MusicInstrument = BuiltIn | Plugin;

const builtIns: BuiltIn[] = [
  { id: 'synth', name: 'OpenStudio Basic Synth', family: 'Synth', source: 'builtin', mode: 0 },
  { id: 'piano', name: 'OpenStudio Piano', family: 'Piano', source: 'builtin', mode: 1 },
  { id: 'drums', name: 'OpenStudio Drums', family: 'Drums', source: 'builtin', mode: 2 },
];
const gmFamilies = ['Piano', 'Chromatic Percussion', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble',
  'Brass', 'Reed', 'Pipe', 'Synth Lead', 'Synth Pad', 'Synth Effects', 'Ethnic', 'Percussive', 'Sound Effects'];

export function builtInInstrument(id: string) { return builtIns.find(item => item.id === id); }

type ScannedPlugin = { name: string; identifier: string; manufacturer: string; category: string; isInstrument: boolean };

function scannedInstrument(plugin: ScannedPlugin): Plugin {
  const { identifier, name, manufacturer, category } = plugin;
  if (typeof identifier !== 'string' || !identifier.trim() || typeof name !== 'string' || !name.trim()) {
    throw new Error('OpenStudio meldet ein Instrument ohne Namen oder eindeutige Plugin-Kennung.');
  }
  const gm = manufacturer === 'AI DAW' && /^GM (\d{3}):(\d{3}) (.+)$/.exec(name);
  if (gm && Number(gm[2]) <= 127) {
    const bank = Number(gm[1]), program = Number(gm[2]);
    return { id: `gm:${bank}:${program}`, name: gm[3], family: bank === 128 ? 'Drums' : gmFamilies[Math.floor(program / 8)],
      source: 'soundfont', identifier, nativeName: name, score: bank === 128 ? 'drums' : 'synth' };
  }
  return { id: 'plugin:' + identifier, name, family: category || 'Instrument', source: 'plugin', identifier, nativeName: name };
}

export async function instrumentCatalog(includePlugins: boolean): Promise<MusicInstrument[]> {
  if (!includePlugins) return builtIns;
  if (typeof window.__JUCE__?.backend.getAvailablePlugins !== 'function') throw new Error('Der native Instrumentenkatalog fehlt.');
  const plugins: ScannedPlugin[] = await nativeBridge.getAvailablePlugins();
  return [...builtIns, ...plugins.filter(plugin => plugin.isInstrument).map(scannedInstrument)];
}

export async function listInstruments() {
  const unique = new Map<string, InstrumentInfo>();
  for (const { id, name, family, source } of await instrumentCatalog(true)) unique.set(id, { id, name, family, source });
  return { instruments: [...unique.values()] };
}

export function resolveInstrument(id: string, catalog: MusicInstrument[]) {
  const found = catalog.find(instrument => instrument.id === id);
  if (!found) throw new Error(`Instrument „${id}“ ist nicht verfügbar. Eine ID aus daw_instruments verwenden.`);
  return found;
}

export function trackInstrument(track: Track, catalog: MusicInstrument[]) {
  return track.instrumentPlugin
    ? catalog.find(instrument => instrument.source !== 'builtin' && instrument.identifier === track.instrumentPlugin)
    : builtInInstrument(track.builtInInstrument ?? '');
}

export function trackInstrumentId(track: Track, catalog: MusicInstrument[]) {
  return trackInstrument(track, catalog)?.id ?? (track.instrumentPlugin ? 'plugin:' + track.instrumentPlugin : track.type);
}

export function scoreInstrument(instrument: MusicInstrument | undefined, phrase: Phrase, fallback: Instrument = 'synth'): Instrument {
  if (instrument?.source === 'builtin') return instrument.id;
  if (instrument?.score) return instrument.score;
  return phrase.source_instrument ?? (hasDrumNames(phrase.pattern) ? 'drums' : fallback);
}

export async function confirmTrackInstrument(track: Track | undefined, instrument: MusicInstrument) {
  if (!track || (instrument.source === 'builtin'
    ? track.instrumentPlugin || track.builtInInstrument !== instrument.id
    : track.instrumentPlugin !== instrument.identifier)) {
    throw new Error('OpenStudio bestätigt die Instrumentenwahl auf der Spur nicht.');
  }
  const actual = (await nativeBridge.getMidiDiagnostics()).tracks?.find(item => item.trackId === track.id);
  if (instrument.source === 'builtin' && actual?.fallbackInstrumentActive) {
    const state = await nativeBridge.getBuiltInPluginState({ trackId: track.id, chain: 'instrument', fxIndex: -1 });
    if (state?.values?.instrumentMode === instrument.mode) return;
  }
  if (instrument.source !== 'builtin' && actual?.hasInstrument
      && (instrument.source === 'plugin' || actual.instrumentName === instrument.nativeName)) return;
  throw new Error(`Die Audio-Engine bestätigt „${instrument.name}“ auf „${track.name}“ nicht.`);
}

export async function restoreTrackBeforePlugin(track: Pick<Track, 'id' | 'type' | 'builtInInstrument'>) {
  const nativeType = track.type === 'bus' ? 'audio' : track.type;
  if (!await nativeBridge.removeInstrument(track.id) || !await nativeBridge.setTrackType(track.id, nativeType)) {
    throw new Error('Der vorherige Spurtyp konnte nicht wiederhergestellt werden.');
  }
  const builtin = builtInInstrument(track.builtInInstrument ?? '');
  if (builtin && !await nativeBridge.setBuiltInPluginParam({ trackId: track.id, chain: 'instrument', fxIndex: -1 }, 'instrumentMode', builtin.mode)) {
    throw new Error('Das vorherige OpenStudio-Instrument konnte nicht wiederhergestellt werden.');
  }
}

// OpenStudio moves the history cursor synchronously while instrument loading runs asynchronously.
let instrumentReplay = Promise.resolve();
export function observeInstrumentHistory(command: Command): Command {
  function queued(action: () => void) {
    return () => {
      const result = instrumentReplay.then(action, action);
      instrumentReplay = result;
      void result.catch(error => console.error('[OpenStudio] Instrumentenwechsel im Verlauf', error));
    };
  }
  return { ...command, execute: queued(command.execute), undo: queued(command.undo) };
}

export async function waitForInstrumentHistory() {
  const current = instrumentReplay;
  try { await current; } finally {
    if (current === instrumentReplay) instrumentReplay = Promise.resolve();
  }
}
