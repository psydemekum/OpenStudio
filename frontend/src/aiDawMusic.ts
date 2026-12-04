import { useDAWStore, type Track } from './store/useDAWStore';
import { commandManager } from './store/commands';
import { nativeBridge } from './services/NativeBridge';
import { changeMusicTempo, currentMusicBpm, waitForMusicEdits } from './aiDawEdits';
import { makeMusicClip } from './aiDawClip';
import { sectionBeatAt } from './aiDawSections';
import { builtInInstrument, confirmTrackInstrument, instrumentCatalog, resolveInstrument, scoreInstrument, trackInstrumentId } from './aiDawInstruments';
import type { Arrangement, Playback, SoundChange } from './aiDawScore';

const state = useDAWStore.getState;
const colors = { drums: '#d88851', synth: '#699eca', piano: '#839e76' };

function soundTrack(query: string) {
  const tracks = state().tracks;
  const exact = tracks.find(track => track.id === query);
  if (exact) return exact;
  const matched = tracks.filter(track => track.name.toLowerCase() === query.trim().toLowerCase());
  if (matched.length !== 1) throw new Error('Klangziel nicht eindeutig. Spur-ID aus daw_session verwenden.');
  return matched[0];
}

export async function soundList(query?: string) {
  if (!window.__JUCE__?.backend.getAvailableBuiltInFX) throw new Error('Nativer Effektkatalog fehlt.');
  const available = (await nativeBridge.getAvailableBuiltInFX()).filter(fx => !fx.isInstrument && !fx.category.toLowerCase().includes('instrument')).map(fx => fx.name);
  if (!query) return { available };
  const track = soundTrack(query);
  const slots = await nativeBridge.getTrackFX(track.id);
  return { available, track: track.id, chain: slots.map((fx, slot) => ({ slot, name: fx.name, bypass: Boolean(fx.bypassed) })) };
}

export async function changeSound(change: SoundChange, guard: () => void) {
  const track = soundTrack(change.track);
  if (track.frozen) throw new Error('Die Spur ist eingefroren.');
  let success: boolean;
  let instrumentId: string | undefined;
  if (change.action === 'instrument') {
    if (track.type !== 'instrument' && track.type !== 'midi') throw new Error('Instrumentenwechsel benötigt eine MIDI-Spur.');
    const catalog = await instrumentCatalog(!builtInInstrument(change.instrument));
    const instrument = resolveInstrument(change.instrument, catalog);
    guard();
    success = instrument.source === 'builtin'
      ? await state().setBuiltInInstrumentWithUndo(track.id, instrument.id)
      : await state().loadInstrumentWithUndo(track.id, instrument.identifier);
    guard();
    if (success) await confirmTrackInstrument(state().tracks.find(t => t.id === track.id), instrument);
    instrumentId = instrument.id;
  } else if (change.action === 'bypass') {
    success = await state().setFXSlotBypassedWithUndo(track.id, change.slot, 'track', change.bypass);
  } else {
    const { available } = await soundList();
    const normalize = (name: string) => name.trim().toLowerCase().replace(/^openstudio\s+/, '');
    const effect = available.find(name => normalize(name) === normalize(change.effect));
    if (!effect) throw new Error('Unbekannter Effekt. Verfügbar sind ' + available.join(', '));
    guard();
    success = await state().addTrackBuiltInFXWithUndo(track.id, effect, 'track');
  }
  guard();
  if (!success) throw new Error('OpenStudio hat die Klangänderung abgewiesen.');
  const { chain } = await soundList(track.id);
  guard();
  return { track: track.id, chain, ...(instrumentId && { instrument: instrumentId }) };
}

export async function musicSession() {
  const catalog = await instrumentCatalog(state().tracks.some(t => Boolean(t.instrumentPlugin)));
  const { projectName, transport, tracks, selectedTrackId, timeSignature } = state();
  const markers = state().tempoMarkers;
  const fixedTempo = !markers.length || (markers.length === 1 && markers[0].time === 0);
  const bpm = fixedTempo ? currentMusicBpm() : transport.tempo;
  return {
    name: projectName, bpm, meter: timeSignature, has_tempo_map: !fixedTempo,
    playing: transport.isPlaying, beat: sectionBeatAt(transport.currentTime),
    loop: transport.loopEnabled ? { from: sectionBeatAt(transport.loopStart), to: sectionBeatAt(transport.loopEnd) } : false,
    selected_track: selectedTrackId, can_undo: commandManager.canUndo(), can_redo: commandManager.canRedo(),
    tracks: tracks.map(t => ({ id: t.id, name: t.name, instrument: trackInstrumentId(t, catalog),
      volume_db: t.volumeDB, pan: t.pan, mute: t.muted, solo: t.soloed,
      clips: [...t.midiClips, ...t.clips].map(c => ({ id: c.id, name: c.name, start_beat: sectionBeatAt(c.startTime),
        beats: sectionBeatAt(c.startTime + c.duration) - sectionBeatAt(c.startTime), ...('musicLibrary' in c && c.musicLibrary && { preset: c.musicLibrary.id, transpose: c.musicLibrary.transpose }) })) })),
  };
}

export async function setMusicPlayback(request: Playback, guard: () => void) {
  const { loop, play, seek_beat } = request;
  if (Object.values(request).every(value => value === undefined)) throw new Error('Eine Tempo-, Takt-, Loop-, Positions- oder Wiedergabeänderung fehlt.');
  if (loop && loop.to <= loop.from) throw new Error('Das Loopende muss nach dem Anfang liegen.');
  await changeMusicTempo(request.bpm, guard);
  guard();
  if (request.meter) {
    const [numerator, denominator] = request.meter.split('/').map(Number);
    const current = state().timeSignature;
    if (current.numerator !== numerator || current.denominator !== denominator) {
      await state().setTimeSignature(numerator, denominator);
      const actual = await nativeBridge.getTimeSignature();
      if (actual.numerator !== numerator || actual.denominator !== denominator) throw new Error('Die Audio-Engine bestätigt die Taktart nicht.');
    }
    guard();
  }
  const second = 60 / (loop || seek_beat !== undefined ? currentMusicBpm() : state().transport.tempo);
  if (play === false && state().transport.isPlaying) await state().stop();
  guard();
  if (loop !== undefined) {
    if (state().transport.loopEnabled !== Boolean(loop)) state().toggleLoop();
    if (loop) {
      if (state().timeSelection) state().clearTimeSelection();
      state().setLoopRegion(loop.from * second, loop.to * second);
    }
  }
  if (seek_beat !== undefined) await state().seekTo(seek_beat * second);
  guard();
  if (play === true && !state().transport.isPlaying) await state().play();
  if (play !== undefined) {
    const result = await nativeBridge.runScriptCode('print(openstudio.isPlaying())');
    if (!result.success || result.output.trim() !== String(play)) throw new Error('Die Audio-Engine bestätigt die gewünschte Wiedergabe nicht.');
  }
  guard();
}

export async function composeMusic(request: Arrangement, guard: () => void) {
  const catalog = await instrumentCatalog(request.parts.some(part => !builtInInstrument(part.instrument)));
  guard();
  const bpm = request.bpm ?? currentMusicBpm();
  const tracks = request.parts.map(part => {
    const instrument = resolveInstrument(part.instrument, catalog);
    const score = scoreInstrument(instrument, part);
    const color = colors[score];
    const clip = makeMusicClip(part, score, part.name, bpm, color);
    const volumeDB = part.volume_db ?? -12;
    return { id: crypto.randomUUID(), name: part.name, type: 'instrument' as const, color,
      ...(instrument.source === 'builtin' ? { builtInInstrument: instrument.id } : { instrumentPlugin: instrument.identifier }),
      volumeDB, volume: Math.min(1, Math.pow(10, volumeDB / 20)), pan: part.pan ?? 0,
      midiClips: [clip] };
  }) satisfies Array<Partial<Track> & { id: string; name: string }>;
  const changedTempo = await changeMusicTempo(request.bpm, guard);
  guard();
  const tempoRevision = commandManager.getRevision();
  try {
    const added = await state().addTracksBatch(tracks);
    guard();
    if (added.length !== tracks.length) throw new Error('OpenStudio konnte die Spuren nicht anlegen.');
  } catch (error) {
    guard();
    if (changedTempo && commandManager.getRevision() === tempoRevision) {
      state().undo();
      await waitForMusicEdits();
    }
    throw error;
  }
  if (request.audition) {
    const clips = tracks.map(t => t.midiClips[0]);
    const from = Math.min(...clips.map(c => c.startTime)) * bpm / 60;
    const to = Math.max(...clips.map(c => c.startTime + c.duration)) * bpm / 60;
    const { isPlaying, currentTime } = state().transport;
    const beat = currentTime * bpm / 60;
    try {
      await setMusicPlayback({ play: true, loop: request.audition === 'loop' ? { from, to } : false,
        seek_beat: !isPlaying || beat < from || beat >= to ? from : undefined }, guard);
    } catch (error) {
      throw new Error('Spuren angelegt. Wiedergabe prüfen: ' + String(error));
    }
  }
  return tracks.flatMap(t => [t.id, t.midiClips[0].id]);
}

export async function exportMusic(prefix: string, from: number, to: number | undefined, guard: () => void) {
  const { tracks, transport } = state();
  const second = 60 / (from || to !== undefined ? currentMusicBpm() : transport.tempo);
  const startTime = from * second;
  const endTime = to === undefined ? tracks.reduce((end, track) =>
    [...track.midiClips, ...track.clips].reduce((last, clip) => Math.max(last, clip.startTime + clip.duration), end), 0) : to * second;
  if (endTime <= startTime) throw new Error('Der Export benötigt einen Abschnitt mit positiver Dauer.');
  const filePath = prefix + '-' + crypto.randomUUID() + '.wav';
  if (!window.__JUCE__?.backend.renderProject) throw new Error('Nativer Audioexport fehlt.');
  const rendered = await nativeBridge.renderProject({ source: 'master', startTime, endTime, filePath, format: 'wav',
    sampleRate: 44100, bitDepth: 16, channels: 2, normalize: false, addTail: false, tailLength: 0 });
  guard();
  if (!rendered) throw new Error('OpenStudio konnte den Audiomix nicht exportieren.');
  return { path: filePath, seconds: endTime - startTime };
}
