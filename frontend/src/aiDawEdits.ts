import { makeMusicClip } from './aiDawClip';
import { instrumentCatalog, scoreInstrument, trackInstrument, type MusicInstrument } from './aiDawInstruments';
import type { TrackEdit } from './aiDawScore';
import { nativeBridge } from './services/NativeBridge';
import { commandManager, type Command } from './store/commands';
import { useDAWStore, type MIDIClip, type MIDIEvent, type TempoMarker, type Track } from './store/useDAWStore';
import { serializeMIDIClipsForBackend, syncTrackMIDIClipsToBackend } from './utils/midiClipSerialization';
import { getProjectEditRevision, getProjectEpoch } from './utils/projectLifetime';

const state = useDAWStore.getState;
const mixKeys = ['volumeDB', 'pan', 'muted', 'soloed'] as const;
type MixKey = typeof mixKeys[number];
const trackProperties = [...mixKeys, 'name'] as const;
type Mix = Partial<Pick<Track, MixKey | 'volume' | 'name'>>;
type Direction = 'before' | 'after';
type ClipChange = { id: string; before?: MIDIClip; after?: MIDIClip };
type TrackChange = { id: string; before: Mix; after: Mix; clips: ClipChange[] };
type Tempo = { bpm: number; markers: TempoMarker[] };
type Gesture = { tracks: TrackChange[]; tempo?: { before: Tempo; after: Tempo } };

function unique<T extends { id: string; name: string }>(items: T[], query: string, label: string): T {
  const key = query.trim().toLowerCase();
  const ids = items.filter(item => item.id === query);
  const matches = ids.length ? ids : items.filter(item => item.name.trim().toLowerCase() === key);
  if (!matches.length) throw new Error(`${label} „${query}“ wurde nicht gefunden.`);
  if (matches.length > 1) throw new Error(`${label} „${query}“ ist mehrdeutig. Eine eindeutige ID angeben.`);
  return matches[0];
}

function inRange(value: number, min: number, max: number, label: string) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${label} liegt außerhalb von ${min} bis ${max}.`);
}

function guardProject(epoch: number) {
  const current = state();
  if (epoch !== getProjectEpoch() || current.isProjectLoading) throw new Error('Das Projekt hat während der Bearbeitung gewechselt.');
  if (current.globalLocked) throw new Error('Das Projekt ist gesperrt.');
  if (current.transport.isRecording || current.recordSession) throw new Error('Die DAW nimmt gerade auf.');
}

function requireEditable(track: Track, clips: MIDIClip[] = []) {
  if (state().lockSettings.items || track.frozen || clips.some(clip => clip.locked)) {
    throw new Error(`MIDI-Elemente auf „${track.name}“ sind gesperrt oder eingefroren.`);
  }
}

function musicalTempo(tempo: Tempo) {
  if (tempo.markers.length > 1 || (tempo.markers.length === 1 && tempo.markers[0].time !== 0)) {
    throw new Error('Das Projekt verwendet eine Tempokarte. Diese Bearbeitung benötigt ein konstantes Tempo.');
  }
  const bpm = tempo.markers[0]?.tempo ?? tempo.bpm;
  if (!Number.isFinite(bpm) || bpm <= 0) throw new Error('Das aktuelle Projekttempo ist ungültig.');
  return bpm;
}

function currentTempo(): Tempo {
  const current = state();
  return { bpm: current.transport.tempo, markers: current.tempoMarkers };
}

export function currentMusicBpm() { return musicalTempo(currentTempo()); }

function mix(track: Track, edit: Extract<TrackEdit, { action: 'mix' }>): Track {
  if (edit.volume_db === undefined && edit.pan === undefined && edit.mute === undefined && edit.solo === undefined) {
    throw new Error('Die Mischänderung benötigt Lautstärke, Panorama, Mute oder Solo.');
  }
  if (edit.volume_db !== undefined) inRange(edit.volume_db, -60, 12, 'Lautstärke in dB');
  if (edit.pan !== undefined) inRange(edit.pan, -1, 1, 'Panorama');
  if (edit.mute !== undefined && typeof edit.mute !== 'boolean') throw new Error('Mute benötigt einen Wahrheitswert.');
  if (edit.solo !== undefined && typeof edit.solo !== 'boolean') throw new Error('Solo benötigt einen Wahrheitswert.');
  return { ...track,
    ...(edit.volume_db !== undefined && { volumeDB: edit.volume_db, volume: Math.min(1, 10 ** (edit.volume_db / 20)) }),
    ...(edit.pan !== undefined && { pan: edit.pan }),
    ...(edit.mute !== undefined && { muted: edit.mute }),
    ...(edit.solo !== undefined && { soloed: edit.solo }),
  };
}

function transposeEvents(events: MIDIEvent[], semitones: number): MIDIEvent[] {
  return events.map(event => {
    if (event.type !== 'noteOn' && event.type !== 'noteOff' && event.type !== 'polyPressure') return event;
    if (event.note === undefined || !Number.isInteger(event.note)) throw new Error('MIDI-Ereignis mit ungültiger Tonhöhe.');
    const note = event.note + semitones;
    inRange(note, 0, 127, 'Transponierte MIDI-Tonhöhe');
    return { ...event, note };
  });
}

function editTrack(track: Track, edit: TrackEdit, catalog: MusicInstrument[]): Track {
  if (edit.action === 'rename') return { ...track, name: edit.name };
  if (edit.action === 'mix') return mix(track, edit);
  if (track.type !== 'midi' && track.type !== 'instrument') throw new Error(`„${track.name}“ ist keine MIDI- oder Instrumentenspur.`);
  const selected = edit.clip === undefined ? undefined : unique(track.midiClips, edit.clip, 'MIDI-Clip');
  if (edit.action === 'transpose') {
    const clips = selected ? [selected] : track.midiClips;
    if (!clips.length) throw new Error(`„${track.name}“ enthält keine MIDI-Clips.`);
    requireEditable(track, clips);
    if (!Number.isInteger(edit.semitones)) throw new Error('Die Transposition benötigt ganze Halbtöne.');
    inRange(edit.semitones, -96, 96, 'Transposition');
    if (!edit.semitones) return track;
    return { ...track, midiClips: track.midiClips.map(clip => {
      if (selected && clip !== selected) return clip;
      const events = transposeEvents(clip.events, edit.semitones);
      const backup = clip.quantizeBackup;
      return { ...clip, events,
        ...(clip.musicLibrary && { musicLibrary: { ...clip.musicLibrary, transpose: clip.musicLibrary.transpose + edit.semitones } }),
        ...(backup && { quantizeBackup: { ...backup, events: transposeEvents(backup.events, edit.semitones) } }),
      };
    }) };
  }
  requireEditable(track, selected ? [selected] : []);
  const bpm = musicalTempo(currentTempo());
  const name = edit.name ?? selected?.name ?? `${track.name} ${track.midiClips.length + 1}`;
  const fallback = track.midiChannel === 10 ? 'drums' : 'synth';
  const instrument = track.instrumentPlugin
    ? scoreInstrument(trackInstrument(track, catalog), edit.phrase, fallback)
    : track.builtInInstrument ?? fallback;
  const clip = makeMusicClip(edit.phrase, instrument, name, bpm, selected?.color ?? track.color);
  if (edit.phrase.start_beat === undefined) {
    clip.startTime = selected?.startTime ?? [...track.midiClips, ...track.clips].reduce((end, item) => Math.max(end, item.startTime + item.duration), 0);
  }
  if (!selected) return { ...track, midiClips: [...track.midiClips, clip] };
  const replacement = { ...clip, id: selected.id, groupId: selected.groupId, muted: selected.muted, locked: selected.locked };
  return { ...track, midiClips: track.midiClips.map(item => item === selected ? replacement : item) };
}

function equal(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function mixDifference(from: Track, to: Track): Mix {
  return {
    ...(from.name !== to.name && { name: to.name }),
    ...(from.volumeDB !== to.volumeDB && { volumeDB: to.volumeDB, volume: to.volume }),
    ...(from.pan !== to.pan && { pan: to.pan }),
    ...(from.muted !== to.muted && { muted: to.muted }),
    ...(from.soloed !== to.soloed && { soloed: to.soloed }),
  };
}

function difference(before: Track, after: Track): TrackChange {
  const clips: ClipChange[] = [];
  if (before.midiClips !== after.midiClips) {
    const originals = new Map(before.midiClips.map(clip => [clip.id, clip]));
    for (const clip of after.midiClips) {
      const original = originals.get(clip.id);
      if (!equal(original, clip)) clips.push({ id: clip.id, before: original, after: clip });
    }
  }
  return { id: before.id, before: mixDifference(after, before), after: mixDifference(before, after), clips };
}

function scaleClip(clip: MIDIClip, ratio: number): MIDIClip {
  const scale = (value: number | undefined) => value === undefined ? undefined : value * ratio;
  const scaleEvents = (events: MIDIEvent[]) => events.map(event => ({ ...event, timestamp: event.timestamp * ratio }));
  const scaleCC = (events: MIDIClip['ccEvents']) => events?.map(event => ({ ...event, time: event.time * ratio }));
  const backup = clip.quantizeBackup;
  return { ...clip, startTime: clip.startTime * ratio, duration: clip.duration * ratio,
    offset: scale(clip.offset), sourceStart: scale(clip.sourceStart), sourceLength: scale(clip.sourceLength),
    loopOffset: scale(clip.loopOffset), loopLength: scale(clip.loopLength),
    events: scaleEvents(clip.events), ccEvents: scaleCC(clip.ccEvents),
    ...(backup && { quantizeBackup: { ...backup, events: scaleEvents(backup.events), ccEvents: scaleCC(backup.ccEvents) } }),
  };
}

function liveTrack(id: string) {
  const track = state().tracks.find(candidate => candidate.id === id);
  if (!track) throw new Error(`Die Spur ${id} ist nicht mehr im Projekt.`);
  return track;
}

function prepareTrack(change: TrackChange, to: Direction, from: Direction) {
  const source = liveTrack(change.id);
  if (trackProperties.some(key => change[from][key] !== undefined && change[from][key] !== source[key])) {
    throw new Error(`Die Mischeinstellungen von „${source.name}“ haben sich geändert.`);
  }
  let midiClips = source.midiClips;
  if (change.clips.length) {
    const originals = new Map(midiClips.map(clip => [clip.id, clip]));
    const changed = new Map(change.clips.map(clip => [clip.id, clip]));
    const existing: MIDIClip[] = [];
    for (const clip of change.clips) {
      const current = originals.get(clip.id);
      if (!equal(current, clip[from])) throw new Error(`MIDI-Clip ${clip.id} wurde zwischenzeitlich geändert.`);
      if (current) existing.push(current);
    }
    requireEditable(source, existing);
    midiClips = [];
    for (const clip of source.midiClips) {
      const delta = changed.get(clip.id);
      const next = delta ? delta[to] : clip;
      if (next) midiClips.push(next);
    }
    for (const clip of change.clips) {
      const addition = clip[to];
      if (addition && !originals.has(clip.id)) midiClips.push(addition);
    }
  }
  return { change, source, target: { ...source, ...change[to], midiClips } };
}

const mixWriters = {
  volumeDB: { method: 'setTrackVolume', write: (t: Track) => nativeBridge.setTrackVolume(t.id, t.volumeDB) },
  pan: { method: 'setTrackPan', write: (t: Track) => nativeBridge.setTrackPan(t.id, t.pan) },
  muted: { method: 'setTrackMute', write: (t: Track) => nativeBridge.setTrackMute(t.id, t.muted) },
  soloed: { method: 'setTrackSolo', write: (t: Track) => nativeBridge.setTrackSolo(t.id, t.soloed) },
} as const;

type NativeMethod = typeof mixWriters[MixKey]['method'] | 'setTrackMIDIClips' | 'setTempo' | 'getTempo'
  | 'setTempoMarkers' | 'setTransportPosition' | 'getTransportPosition' | 'getMidiDiagnostics';
type NativeWrite = { method: NativeMethod; apply: () => Promise<boolean>; restore: () => Promise<boolean> };

function requireNative(method: NativeMethod) {
  if (typeof window.__JUCE__?.backend[method] !== 'function') throw new Error(`Die native OpenStudio-Funktion ${method} fehlt.`);
}

function midiSchedule(track: Track) {
  return syncTrackMIDIClipsToBackend(track.id, track.midiClips, track.midiEffects);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function applyGesture(gesture: Gesture, to: Direction, epoch: number, guard: () => void) {
  const from = to === 'after' ? 'before' : 'after';
  const protect = () => { guardProject(epoch); guard(); };
  protect();
  const prepared = gesture.tracks.map(change => prepareTrack(change, to, from));
  const changes = new Map(prepared.map(track => [track.source.id, track]));
  const writes: NativeWrite[] = [];
  for (const { change, target } of prepared) {
    for (const key of mixKeys) {
      if (change[to][key] === undefined) continue;
      const writer = mixWriters[key];
      writes.push({ method: writer.method, apply: () => writer.write(target), restore: () => writer.write(liveTrack(target.id)) });
    }
    if (change.clips.length) writes.push({ method: 'setTrackMIDIClips', apply: () => midiSchedule(target), restore: () => midiSchedule(liveTrack(target.id)) });
  }

  const tempo = gesture.tempo;
  const markersChanged = tempo && !equal(tempo.before.markers, tempo.after.markers);
  const ratio = tempo ? musicalTempo(tempo[from]) / musicalTempo(tempo[to]) : 1;
  let previousPosition: number | undefined;
  let position: number | undefined;
  if (tempo) {
    requireNative('getTempo');
    writes.push({ method: 'setTempo', apply: async () => {
      if (!await nativeBridge.setTempo(tempo[to].bpm)) return false;
      protect();
      return Math.abs(await nativeBridge.getTempo() - tempo[to].bpm) < 0.00001;
    }, restore: () => nativeBridge.setTempo(state().transport.tempo) });
    if (markersChanged) writes.push({ method: 'setTempoMarkers',
      apply: () => nativeBridge.setTempoMarkers(tempo[to].markers), restore: () => nativeBridge.setTempoMarkers(state().tempoMarkers) });
    if (ratio !== 1) {
      requireNative('getTransportPosition');
      writes.push({ method: 'setTransportPosition', apply: async () => {
        const transport = state().transport;
        const time = transport.isPlaying ? await nativeBridge.getTransportPosition() : transport.currentTime;
        protect();
        if (!Number.isFinite(time) || time < 0) throw new Error('Die aktuelle Abspielposition ist ungültig.');
        previousPosition = time;
        position = time * ratio;
        return nativeBridge.setTransportPosition(position);
      }, restore: async () => previousPosition === undefined || nativeBridge.setTransportPosition(previousPosition) });
    }
  }

  const validate = () => {
    protect();
    const current = state();
    if (tempo) {
      if (!equal(currentTempo(), tempo[from])) throw new Error('Das Tempo hat sich während der Bearbeitung geändert.');
      if (markersChanged && current.lockSettings.markers) throw new Error('Die Tempomarker sind gesperrt.');
      if (ratio !== 1 && current.tracks.some(t =>
        (t.frozen && t.frozenOriginalMIDIClips?.length) || (t.midiClips.length && !changes.has(t.id)))) {
        throw new Error('Eine MIDI-Spur ist eingefroren oder wurde während der Tempoänderung hinzugefügt.');
      }
    }
    for (const { source, change } of prepared) {
      const track = liveTrack(source.id);
      if (change.clips.length && (track.frozen || current.lockSettings.items || track.midiClips !== source.midiClips || track.midiEffects !== source.midiEffects)) {
        throw new Error(`Die MIDI-Spur „${track.name}“ wurde während der Bearbeitung geändert oder gesperrt.`);
      }
      if (trackProperties.some(key => change[from][key] !== undefined && track[key] !== source[key])) {
        throw new Error(`Der Mixer von „${track.name}“ wurde während der Bearbeitung geändert.`);
      }
    }
  };
  validate();
  for (const write of writes) requireNative(write.method);
  const schedules = new Map<string, { clips: number; events: number }>();
  if (prepared.length) {
    requireNative('getMidiDiagnostics');
    const report = await nativeBridge.getMidiDiagnostics();
    validate();
    const engineIds = new Set(report.tracks?.map(track => track.trackId));
    if (prepared.some(track => !engineIds.has(track.source.id))) throw new Error('Die Audio-Engine kennt mindestens eine Zielspur nicht.');
    for (const { change, target } of prepared) {
      if (!change.clips.length) continue;
      const clips = serializeMIDIClipsForBackend(target.midiClips, target.midiEffects);
      schedules.set(target.id, { clips: clips.length, events: clips.reduce((count, clip) => count + clip.events.length, 0) });
    }
  }

  const attempted: NativeWrite[] = [];
  try {
    for (const write of writes) {
      protect();
      attempted.push(write);
      if (!await write.apply()) throw new Error(`Die Audio-Engine hat ${write.method} nicht bestätigt.`);
    }
    if (prepared.length) {
      protect();
      const report = await nativeBridge.getMidiDiagnostics();
      for (const { change, target } of prepared) {
        const actual = report.tracks?.find(track => track.trackId === target.id);
        const expected = schedules.get(target.id);
        if (!actual || (change[to].muted !== undefined && actual.muted !== target.muted) ||
            (expected && (actual.scheduledMIDIClipCount !== expected.clips || actual.scheduledMIDIEventCount !== expected.events))) {
          throw new Error(`Die Audio-Engine hat den Zustand von „${target.name}“ nicht bestätigt.`);
        }
      }
    }
    validate();
    useDAWStore.setState(current => {
      const tracks = changes.size ? current.tracks.map(track => {
        const preparedTrack = changes.get(track.id);
        if (!preparedTrack) return track;
        const { change, target } = preparedTrack;
        return { ...track, ...change[to], ...(change.clips.length && { midiClips: target.midiClips }) };
      }) : current.tracks;
      if (!tempo) return { tracks, isModified: true };
      const { transport, timeSelection } = current;
      const selectionFollowsLoop = timeSelection && !current.lockSettings.timeSelection &&
        timeSelection.start === transport.loopStart && timeSelection.end === transport.loopEnd;
      return { tracks, isModified: true, tempoMarkers: tempo[to].markers,
        playStartPosition: current.playStartPosition * ratio,
        ...(selectionFollowsLoop && { timeSelection: { start: timeSelection.start * ratio, end: timeSelection.end * ratio } }),
        transport: { ...transport, tempo: tempo[to].bpm, currentTime: position ?? transport.currentTime,
          loopStart: transport.loopStart * ratio, loopEnd: transport.loopEnd * ratio },
      };
    });
  } catch (error) {
    const failures: string[] = [];
    for (const write of attempted.reverse()) {
      if (getProjectEpoch() !== epoch || state().isProjectLoading) break;
      try {
        if (!await write.restore()) failures.push(write.method);
      } catch (failure) { failures.push(`${write.method} (${message(failure)})`); }
    }
    if (failures.length) throw new Error(`${message(error)} Wiederherstellung der Audio-Engine fehlgeschlagen: ${failures.join(', ')}.`);
    throw error;
  }
}

let pending = Promise.resolve();
let historyFailure: { epoch: number; error: unknown } | undefined;

function enqueue<T>(operation: () => Promise<T>) {
  const result = pending.then(operation);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

export async function waitForMusicEdits(): Promise<void> {
  let last: Promise<void>;
  do { last = pending; await last; } while (last !== pending);
  const failure = historyFailure;
  historyFailure = undefined;
  if (failure?.epoch === getProjectEpoch()) throw failure.error;
}

function updateHistory() {
  useDAWStore.setState({ canUndo: commandManager.canUndo(), canRedo: commandManager.canRedo() });
}

async function commit(gesture: Gesture, epoch: number, guard: () => void, description: string) {
  const historyRevision = commandManager.getRevision();
  const editRevision = getProjectEditRevision();
  await applyGesture(gesture, 'after', epoch, () => {
    guard();
    if (historyRevision !== commandManager.getRevision() || editRevision !== getProjectEditRevision()) {
      throw new Error('Versionskonflikt während der Bearbeitung. Den aktuellen Songzustand abrufen.');
    }
  });
  guard();
  if (getProjectEpoch() !== epoch) throw new Error('Das Projekt hat während der Bearbeitung gewechselt.');
  let applied: Direction = 'after';
  let repairing = false;
  const command: Command = { type: gesture.tempo ? 'AI_DAW_TEMPO' : 'AI_DAW_EDIT', description, timestamp: Date.now(),
    execute: () => replay('after'), undo: () => replay('before') };

  // OpenStudio moves the history cursor synchronously. Serialize its native replays and restore the cursor on rejection.
  function replay(to: Direction) {
    if (repairing) return;
    void enqueue(async () => {
      if (applied === to || epoch !== getProjectEpoch()) return;
      try {
        await applyGesture(gesture, to, epoch, guard);
        applied = to;
      } catch (error) {
        if (epoch !== getProjectEpoch()) return;
        const stack = to === 'before' ? commandManager.getRedoStack() : commandManager.getUndoStack();
        if (stack[stack.length - 1] === command) {
          repairing = true;
          try {
            if (to === 'before') commandManager.redo(); else commandManager.undo();
            updateHistory();
          } finally { repairing = false; }
        }
        historyFailure = { epoch, error };
        state().showToast(message(error), 'error');
      }
    });
  }
  commandManager.push(command);
  updateHistory();
}

export function editMusic(edits: TrackEdit[], guard: () => void): Promise<string[]> {
  const epoch = getProjectEpoch();
  return enqueue(async () => {
    guardProject(epoch);
    guard();
    if (!edits.length) throw new Error('Der Auftrag enthält keine Spurbearbeitung.');
    const targets = edits.map(edit => unique(state().tracks, edit.track, 'Spur'));
    const catalog = await instrumentCatalog(targets.some((track, i) => edits[i].action === 'write' && Boolean(track.instrumentPlugin)));
    guardProject(epoch);
    guard();
    const originals = state().tracks;
    const staged = new Map<string, Track>();
    for (const [index, edit] of edits.entries()) {
      const track = liveTrack(targets[index].id);
      staged.set(track.id, editTrack(staged.get(track.id) ?? track, edit, catalog));
    }
    const tracks = originals.filter(track => staged.has(track.id)).map(track => difference(track, staged.get(track.id)!))
      .filter(track => Object.keys(track.after).length || track.clips.length);
    if (tracks.length) await commit({ tracks }, epoch, guard, 'Musikspuren bearbeiten');
    return [...new Set(tracks.flatMap(track => [track.id, ...track.clips.map(clip => clip.id)]))];
  });
}

export function changeMusicTempo(bpm: number | undefined, guard: () => void): Promise<boolean> {
  const epoch = getProjectEpoch();
  return enqueue(async () => {
    guardProject(epoch);
    guard();
    if (bpm === undefined) return false;
    inRange(bpm, 30, 300, 'Tempo in BPM');
    const before = currentTempo();
    const oldBpm = musicalTempo(before);
    if (bpm === before.bpm && bpm === oldBpm) return false;
    const after = { bpm, markers: before.markers.map(marker => ({ ...marker, tempo: bpm })) };
    const tracks: TrackChange[] = [];
    if (bpm !== oldBpm) {
      for (const track of state().tracks) {
        if (track.frozen && track.frozenOriginalMIDIClips?.length) throw new Error(`Die MIDI-Spur „${track.name}“ ist eingefroren.`);
        if (!track.midiClips.length) continue;
        requireEditable(track, track.midiClips);
        tracks.push(difference(track, { ...track, midiClips: track.midiClips.map(clip => scaleClip(clip, oldBpm / bpm)) }));
      }
    }
    await commit({ tracks, tempo: { before, after } }, epoch, guard, `Projekttempo auf ${bpm} BPM ändern`);
    return true;
  });
}
