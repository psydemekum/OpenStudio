import { useDAWStore } from './store/useDAWStore';
import { commandManager } from './store/commands';
import { getProjectEditRevision, getRecoveryDocumentId } from './utils/projectLifetime';
import { nativeBridge } from './services/NativeBridge';
import { serializeMIDIClipsForBackend } from './utils/midiClipSerialization';
import type { MIDIClip, MIDIEvent } from './store/useDAWStore';
import { waitForTrackBatchMutations } from './store/actions/tracks';
import { changeSound, composeMusic, exportMusic, musicSession, setMusicPlayback, soundList } from './aiDawMusic';
import { editMusic, waitForMusicEdits } from './aiDawEdits';
import { listInstruments, waitForInstrumentHistory } from './aiDawInstruments';
import { importSampleCollection, type SampleFolder } from './aiDawSamples';
import { cancelSectionAudition, listSections, runSection, sectionBeatAt, waitForSectionEdits } from './aiDawSections';
import { listParameters, runParameter, waitForParameterEdits } from './aiDawParameters';
import type { Arrangement, Playback, SoundChange, TrackEdit } from './aiDawScore';

type Note = { pitch: number; start_seconds: number; duration_seconds: number; velocity: number };
type Context = { project_id: string; expected_revision: number; request_id: string; name?: string; action?: string; path?: string; at_playhead?: boolean; groups?: SampleFolder[]; track_id?: string; clip_id?: string; notes?: Note[]; arrangement?: Arrangement; edits?: TrackEdit[]; playback?: Playback; sound?: SoundChange; from_beat?: number; to_beat?: number;
  section?: Parameters<typeof runSection>[0]; target?: Parameters<typeof listParameters>[0]; parameter?: Parameters<typeof runParameter>[0] };
const projectId = () => getRecoveryDocumentId();
const revision = () => commandManager.getRevision() + getProjectEditRevision();
const state = () => useDAWStore.getState();
const requests = new Map<string, { signature: string; result: Promise<unknown>; settled: boolean }>();
const reservedSavePaths = new Set<string>();
let tail: Promise<unknown> = Promise.resolve();
type ParameterResult = Awaited<ReturnType<typeof runParameter>> & { delta?: number };
let parameterFocus: { project: string; revision: number; target: ParameterResult } | undefined;

async function waitForLiveEdits() {
  await Promise.all([waitForSectionEdits(), waitForParameterEdits()]);
}

function withBeats<T extends { start: number; end: number }>(region: T) {
  return { ...region, from_beat: sectionBeatAt(region.start), to_beat: sectionBeatAt(region.end) };
}

function checkContext(args: Context) {
  if (!args || typeof args.request_id !== 'string' || !args.request_id || args.request_id.length > 128) throw new Error('Ungültige request_id.');
  if (args.project_id !== projectId()) throw new Error('Projektwechsel: daw_status erneut abrufen.');
  if (args.expected_revision !== revision()) throw new Error('Versionskonflikt: daw_status erneut abrufen.');
  if (state().globalLocked) throw new Error('Das Projekt ist gesperrt.');
  if (state().transport.isRecording) throw new Error('Die DAW nimmt gerade auf.');
}

async function diagnostics() {
  if (typeof window.__JUCE__?.backend.getMidiDiagnostics !== 'function') throw new Error('Native MIDI-Diagnose fehlt; kein simulierter Erfolg.');
  return nativeBridge.getMidiDiagnostics();
}

async function verifyEngine(expectedProject: string) {
  const report = await diagnostics();
  if (projectId() !== expectedProject) throw new Error('Projekt während der Ausführung gewechselt. Zustand prüfen.');
  const tracks = state().tracks;
  if (report.trackCount !== tracks.length) throw new Error('Engine und Timeline haben unterschiedliche Spuranzahlen.');
  for (const track of tracks) {
    if (!track.midiClips.length) continue;
    const clips = serializeMIDIClipsForBackend(track.midiClips, track.midiEffects || []);
    const actual = report.tracks?.find(t => t.trackId === track.id);
    if (actual?.scheduledMIDIClipCount !== clips.length || actual.scheduledMIDIEventCount !== clips.reduce((sum, clip) => sum + clip.events.length, 0)) throw new Error(`MIDI-Synchronisation nicht bestätigt: ${track.name}`);
  }
  return report;
}

async function waitForEngine(expectedProject: string) {
  const deadline = performance.now() + 5000;
  let error: unknown;
  do {
    if (projectId() !== expectedProject) throw new Error('Projekt während der Ausführung gewechselt.');
    try { return await verifyEngine(expectedProject); } catch (caught) { error = caught; }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (performance.now() < deadline);
  throw error;
}

async function status() {
  const current = state();
  return {
    project_id: projectId(), revision: revision(), name: current.projectName, path: current.projectPath,
    modified: current.isModified, transport: current.transport,
    selection: { track_id: current.selectedTrackId, clip_id: current.selectedClipId },
    can_undo: commandManager.canUndo(), can_redo: commandManager.canRedo(),
    tracks: current.tracks.map(t => ({ id: t.id, name: t.name, type: t.type,
      audio_clips: t.clips.map(c => ({ id: c.id, name: c.name, path: c.filePath, import_status: c.importStatus, duration_seconds: c.duration,
        offset_seconds: c.offset, playback_rate: c.playbackRate ?? 1, pitch_semitones: c.pitchSemitones ?? 0, reversed: c.reversed ?? false })),
      midi_clips: t.midiClips.map(c => ({ id: c.id, name: c.name, start_seconds: c.startTime, duration_seconds: c.duration,
        note_count: c.events.filter(e => e.type === 'noteOn').length,
        notes: c.events.filter(e => e.type === 'noteOn').slice(0, 32).map(e => ({ pitch: e.note, start_seconds: e.timestamp })) })) })),
    engine: await diagnostics(),
  };
}

async function session(expectedProject = projectId()) {
  const song = await musicSession();
  if (projectId() !== expectedProject) throw new Error('Projekt während der Sessionabfrage gewechselt.');
  const currentRevision = revision();
  const last = parameterFocus?.project === expectedProject && parameterFocus.revision === currentRevision ? parameterFocus.target : undefined;
  return { project_id: expectedProject, revision: currentRevision, ...song, sections: listSections().map(withBeats), last_parameter: last };
}

async function mutate(operation: string, args: Context) {
  await waitForLiveEdits();
  checkContext(args);
  const guard = () => {
    if (projectId() !== args.project_id) throw new Error('Projekt während der Musikaktion gewechselt.');
  };
  if (operation === 'export' && args.path) return exportMusic(args.path, args.from_beat ?? 0, args.to_beat, guard);
  if (operation === 'parameter' && args.parameter) {
    const target = await runParameter(args.parameter, guard);
    guard();
    const currentRevision = revision();
    const confirmed = { ...target, ...(args.parameter.delta !== undefined && { delta: args.parameter.delta }) };
    parameterFocus = currentRevision > args.expected_revision ? { project: args.project_id, revision: currentRevision, target: confirmed } : undefined;
    return { project_id: args.project_id, revision: currentRevision, last_parameter: parameterFocus?.target };
  }
  if (operation === 'section' && args.section) {
    const result = await runSection(args.section, guard);
    await waitForEngine(args.project_id);
    return { ...await session(args.project_id), ...result, section: withBeats(result.section) };
  }
  if (operation === 'import_sample_collection' && args.groups) {
    const imported = await importSampleCollection(args.groups, guard);
    await waitForEngine(args.project_id);
    return { project_id: args.project_id, revision: revision(), imported };
  }
  if (operation === 'sound' && args.sound) {
    const effect = await changeSound(args.sound, guard);
    await waitForEngine(args.project_id);
    return { ...await session(args.project_id), effect };
  }
  if (operation === 'compose' || operation === 'edit_music' || operation === 'playback') {
    let ids: string[] = [];
    if (operation === 'playback' || args.arrangement?.audition) cancelSectionAudition();
    if (operation === 'compose' && args.arrangement) ids = await composeMusic(args.arrangement, guard);
    else if (operation === 'edit_music' && args.edits?.length) ids = await editMusic(args.edits, guard);
    else if (operation === 'playback' && args.playback) await setMusicPlayback(args.playback, guard);
    else throw new Error('Unvollständiger Musikauftrag.');
    await waitForEngine(args.project_id);
    return { ...await session(args.project_id), changed_object_ids: ids };
  }
  let changed: string[] = [];
  if (operation === 'test_midi') {
    if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 80) throw new Error('Ungültiger Spurname.');
    if (state().transport.isPlaying) throw new Error('Stoppe die Wiedergabe vor der Teständerung.');
    const id = crypto.randomUUID();
    const clipId = crypto.randomUUID();
    const beat = 60 / state().transport.tempo;
    const events: MIDIEvent[] = [60, 64, 67, 72].flatMap((note, index) => [
      { type: 'noteOn' as const, timestamp: index * beat, note, velocity: 80, channel: 1 },
      { type: 'noteOff' as const, timestamp: (index + 0.75) * beat, note, velocity: 0, channel: 1 },
    ]);
    const clip: MIDIClip = { id: clipId, name: args.name, startTime: 0, duration: 4 * beat,
      events, color: '#58a6ff', loopEnabled: false, sourceLength: 4 * beat };
    const added = await state().addTracksBatch([{ id, name: args.name, type: 'instrument',
      builtInInstrument: 'synth', volumeDB: -12, midiClips: [clip] }]);
    if (projectId() !== args.project_id) throw new Error('Projekt während der Spuraktion gewechselt.');
    if (!added.includes(id)) throw new Error('OpenStudio hat die Projektaktion abgelehnt.');
    await state().syncMIDITrackToBackend(id, { debounce: false });
    state().selectTrack(id);
    changed = [id, clipId];
  } else if (operation === 'import_audio') {
    if (!args.path || !/\.wav$/i.test(args.path) || !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(args.path)) throw new Error('Absoluter WAV-Pfad erforderlich.');
    const id = crypto.randomUUID();
    const nativeProbe = window.__JUCE__?.backend.probeMediaFile;
    if (!nativeProbe) throw new Error('Native Medienprüfung fehlt.');
    const media = await nativeProbe(args.path);
    if (!media?.duration || !media.filePath) throw new Error('OpenStudio kann die WAV-Datei nicht lesen.');
    const clipId = crypto.randomUUID();
    const name = args.path.split(/[\\/]/).pop()!.replace(/\.wav$/i, '');
    const added = await state().addTracksBatch([{ id, name, type: 'audio', clips: [{
      id: clipId, name, filePath: media.filePath, duration: media.duration, startTime: args.at_playhead ? state().transport.currentTime : 0, offset: 0,
      color: '#58a6ff', volumeDB: 0, fadeIn: 0, fadeOut: 0, sampleRate: media.sampleRate, importStatus: 'ready',
    }] }]);
    if (!added.includes(id)) throw new Error('Audio-Projektaktion wurde abgelehnt.');
    await state().syncClipsWithBackend();
    if (projectId() !== args.project_id) throw new Error('Projekt während des Imports gewechselt.');
    const clip = state().tracks.find(t => t.id === id)?.clips[0];
    if (!clip || clip.importStatus !== 'ready') throw new Error('Audio-Import wurde nicht bestätigt.');
    state().setModified(true);
    changed = [id, clip.id];
  } else if (operation === 'apply_analysis') {
    const source = state().tracks.find(t => t.id === args.track_id)?.clips.find(c => c.id === args.clip_id);
    if (!source || !Array.isArray(args.notes) || !args.notes.length || args.notes.length > 2048) throw new Error('Audio-Clip oder Analyse fehlen.');
    const events: MIDIEvent[] = [];
    for (const note of args.notes) {
      if (!Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 || !Number.isInteger(note.velocity) || note.velocity < 1 || note.velocity > 127
          || !Number.isFinite(note.start_seconds) || note.start_seconds < 0 || !Number.isFinite(note.duration_seconds) || note.duration_seconds <= 0
          || note.start_seconds + note.duration_seconds > source.duration + 0.0001) throw new Error('Ungültige erkannte MIDI-Note.');
      events.push({ type: 'noteOn', note: note.pitch, timestamp: note.start_seconds, velocity: note.velocity, channel: 1 },
        { type: 'noteOff', note: note.pitch, timestamp: note.start_seconds + note.duration_seconds, velocity: 0, channel: 1 });
    }
    events.sort((a, b) => a.timestamp - b.timestamp);
    const id = crypto.randomUUID(), clipId = crypto.randomUUID();
    const name = `MIDI from ${source.name}`;
    const added = await state().addTracksBatch([{ id, name, type: 'instrument', builtInInstrument: 'synth', volumeDB: -12,
      midiClips: [{ id: clipId, name, duration: source.duration, startTime: source.startTime, color: '#58a6ff', events, loopEnabled: false }] }]);
    if (!added.includes(id)) throw new Error('MIDI-Übernahme wurde abgelehnt.');
    await state().syncMIDITrackToBackend(id, { debounce: false });
    changed = [id, clipId];
  } else if (operation === 'audio_to_midi') {
    if (!args.track_id || !args.clip_id) throw new Error('Audio-Spur und Clip-ID erforderlich.');
    const source = state().tracks.find(t => t.id === args.track_id)?.clips.find(c => c.id === args.clip_id);
    if (!source) throw new Error('Der Audio-Clip existiert nicht im aktiven Projekt.');
    if (state().transport.isPlaying) throw new Error('Stoppe die Wiedergabe vor der Analyse.');
    const analysis = await nativeBridge.extractMidiFromAudio(args.track_id, args.clip_id);
    if (projectId() !== args.project_id) throw new Error('Projekt während der Analyse gewechselt.');
    if (!analysis || analysis.error) throw new Error(analysis?.error || 'Audio-Analyse wurde nicht bestätigt.');
    if (!analysis.notes?.length) throw new Error(analysis.pitchSalience?.length
      ? 'Basic Pitch hat keine Noten erkannt; es wurde keine leere MIDI-Spur erzeugt.'
      : 'Basic Pitch liefert keine Analysewerte. Prüfe das OpenStudio-Log auf ONNX-Inferenzfehler; es wurde keine MIDI-Spur erzeugt.');
    const converted = await state().convertAudioClipToMIDI(args.track_id, args.clip_id);
    if (!converted) throw new Error('OpenStudio Audio-zu-MIDI hat kein Ergebnis geliefert. Prüfe die DAW-Diagnose.');
    if (projectId() !== args.project_id) throw new Error('Projekt während der Analyse gewechselt.');
    await waitForEngine(args.project_id);
    const clip = state().tracks.find(t => t.id === converted.trackId)?.midiClips.find(c => c.id === converted.clipId);
    if (!clip?.events.some(e => e.type === 'noteOn')) throw new Error('Audio-Analyse hat keine Noten erkannt. Die erzeugte leere Spur lässt sich rückgängig machen.');
    changed = [converted.trackId, converted.clipId];
  } else if (operation === 'history') {
    if (args.action === 'undo' && commandManager.canUndo()) state().undo();
    else if (args.action === 'redo' && commandManager.canRedo()) state().redo();
    else throw new Error('Keine passende Undo-/Redo-Aktion verfügbar.');
    await waitForTrackBatchMutations();
    await waitForMusicEdits();
    await waitForInstrumentHistory();
    await waitForLiveEdits();
    state().setModified(true);
  } else if (operation === 'transport') {
    cancelSectionAudition();
    if (args.action === 'play') await state().play();
    else if (args.action === 'stop') await state().stop();
    else throw new Error('Ungültiger Transportbefehl.');
    const actual = await nativeBridge.runScriptCode('print(openstudio.isPlaying())');
    if (!actual.success || actual.output.trim() !== String(args.action === 'play')) throw new Error('Transportzustand der Audio-Engine wurde nicht bestätigt.');
  } else if (operation === 'save') {
    if (!args.path || !/\.osp$/i.test(args.path) || !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(args.path)) throw new Error('Absoluter .osp-Pfad erforderlich.');
    const saveKey = args.path.replace(/\//g, '\\').toLowerCase();
    if (reservedSavePaths.has(saveKey)) throw new Error('Dieser Speicherpfad wurde bereits verwendet. Wähle für die Probe einen neuen Dateinamen.');
    reservedSavePaths.add(saveKey);
    const previous = { projectPath: state().projectPath, projectName: state().projectName };
    const filename = args.path.split(/[\\/]/).pop()!.replace(/\.osp$/i, '');
    const title = args.name ?? (previous.projectName === 'Untitled Project' ? filename : previous.projectName);
    useDAWStore.setState({ projectPath: args.path, projectName: title });
    try {
      if (!await state().saveProject(false)) throw new Error('Speichern wurde nicht bestätigt.');
    } catch (error) {
      if (projectId() === args.project_id && state().projectPath === args.path && state().projectName === title) useDAWStore.setState(previous);
      throw error;
    }
  } else if (operation === 'load') {
    if (!args.path) throw new Error('Projektpfad fehlt.');
    if (state().isModified) throw new Error('Projekt enthält ungespeicherte Änderungen. Zuerst speichern.');
    cancelSectionAudition();
    if (!await state().loadProject(args.path)) throw new Error('Laden wurde nicht bestätigt.');
  } else throw new Error(`Unbekannte Gateway-Operation: ${operation}`);
  const expectedProject = operation === 'load' ? projectId() : args.project_id;
  await waitForEngine(expectedProject);
  return { ...await status(), changed_object_ids: changed, assumptions: operation === 'test_midi' ? ['Vier Noten C4–E4–G4–C5 im bestehenden Tempo; separater eingebauter Synth.'] : [], warnings: [] };
}

async function execute(operation: string, args: Context) {
  if (operation === 'status') return status();
  if (operation === 'sounds') { await tail; return soundList(args?.name); }
  if (operation === 'instruments') { await tail; return listInstruments(); }
  if (operation === 'parameters' && args?.target) {
    await tail;
    await waitForLiveEdits();
    const project = projectId();
    const target = await listParameters(args.target);
    if (project !== projectId()) throw new Error('Projekt während der Reglerabfrage gewechselt.');
    return { ...target, project_id: project, revision: revision() };
  }
  if (operation === 'session') {
    await tail;
    await waitForLiveEdits();
    return session();
  }
  if (args?.project_id !== projectId()) throw new Error('Projektwechsel: daw_status erneut abrufen.');
  const key = `${args.project_id}:${args.request_id}`;
  const signature = JSON.stringify({ operation, args });
  const previous = requests.get(key);
  if (previous) {
    if (previous.signature !== signature) throw new Error('request_id wurde für einen anderen Auftrag verwendet.');
    return previous.result;
  }
  if (requests.size >= 512) {
    const oldest = Array.from(requests).find(([, record]) => record.settled);
    if (!oldest) throw new Error('Alle Musikaufträge sind noch in Bearbeitung.');
    requests.delete(oldest[0]);
  }
  const result = tail.then(() => mutate(operation, args));
  const record = { signature, result, settled: false };
  requests.set(key, record);
  tail = result.catch(error => console.error('[AI-DAW Gateway]', error)).finally(() => { record.settled = true; });
  return result;
}

export function importSampleOnNewTrack(path: string) {
  return execute('import_audio', { project_id: projectId(), expected_revision: revision(), request_id: crypto.randomUUID(), path, at_playhead: true });
}

export function installAiDawGateway() {
  if (window.location.origin !== 'https://juce.backend' || new URLSearchParams(location.search).get('window') !== 'main') return;
  Object.defineProperty(window, '__AI_DAW_GATEWAY__', { value: Object.freeze({ version: 1, host: 'installed',
    operations: ['session', 'compose', 'edit_music', 'playback', 'sounds', 'instruments', 'sound', 'parameters', 'parameter', 'section', 'export', 'status', 'test_midi', 'import_audio', 'import_sample_collection', 'audio_to_midi', 'apply_analysis', 'transport', 'history', 'save', 'load'], execute }) });
}
