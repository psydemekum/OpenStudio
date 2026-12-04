import { nativeBridge } from './services/NativeBridge';
import { clipActions } from './store/actions/clips';
import { buildPostDeleteMIDIEditorState, cloneMIDIEditorSnapshot, cloneTimelineClipDeep,
  closeDeletedWindowedMIDIEditors, createTimelineSplitAtTimes } from './store/actions/clipEditing';
import { getNormalizedTimelineTimeSelection } from './store/actions/timeSelectionEditing';
import { automationToBackend, interpolateAtTime } from './store/automationParams';
import { commandManager, type Command } from './store/commands';
import { useDAWStore, type AudioClip, type AutomationLane, type AutomationPoint, type MIDIClip,
  type Region, type Track } from './store/useDAWStore';
import { getMIDIClipSourceLoopLength, serializeMIDIClipsForBackend } from './utils/midiClipSerialization';
import { getProjectEditRevision, getProjectEpoch } from './utils/projectLifetime';

export type SectionRequest = {
  action: 'define' | 'audition' | 'duplicate' | 'move';
  section?: string;
  name?: string;
  from_beat?: number;
  to_beat?: number;
  at_beat?: number;
  pre_roll_beats?: number;
  audition?: boolean;
  loop?: boolean;
};

type Section = { id: string; name: string; start: number; end: number };
type DAW = ReturnType<typeof useDAWStore.getState>;
type TrackContent = Pick<Track, 'clips' | 'midiClips' | 'automationLanes'>;
type Timeline = { regions: Region[]; tracks: Map<string, TrackContent>; master: AutomationLane[] };
const state = useDAWStore.getState;
const epsilon = 0.000001;

function nonnegative(value: number, label: string) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} muss eine endliche, nichtnegative Zahl sein.`);
  return value;
}

function convertTime(value: number, toBeats: boolean) {
  nonnegative(value, toBeats ? 'Zeit' : 'Beat');
  const { tempoMarkers, transport } = state();
  let bpm = transport.tempo;
  let time = 0;
  let beats = 0;
  for (const marker of tempoMarkers) {
    if (!Number.isFinite(bpm) || bpm <= 0 || !Number.isFinite(marker.time) || marker.time < time) {
      throw new Error('Die Tempokarte enthält ungültige Werte.');
    }
    const nextBeats = beats + (marker.time - time) * bpm / 60;
    if (toBeats ? value < marker.time : value < nextBeats) break;
    beats = nextBeats;
    time = marker.time;
    bpm = marker.tempo;
  }
  if (!Number.isFinite(bpm) || bpm <= 0) throw new Error('Das Projekttempo ist ungültig.');
  return toBeats ? beats + (value - time) * bpm / 60 : time + (value - beats) * 60 / bpm;
}

export function sectionBeatAt(seconds: number) { return convertTime(seconds, true); }
function secondsAt(beat: number) { return convertTime(beat, false); }
function asSection(r: Region): Section { return { id: r.id, name: r.name, start: r.startTime, end: r.endTime }; }

export function listSections(): Section[] {
  return state().regions.map(asSection).sort((a, b) => a.start - b.start || a.end - b.end);
}

export function resolveSection(query: string): Section {
  const key = query?.trim();
  if (!key) throw new Error('Eine Abschnitts-ID oder einen Namen angeben.');
  const regions = state().regions;
  const byId = regions.find(r => r.id === key);
  if (byId) return asSection(byId);
  const matches = regions.filter(r => r.name.trim().toLowerCase() === key.toLowerCase());
  if (!matches.length) throw new Error(`Abschnitt „${key}“ wurde nicht gefunden.`);
  if (matches.length > 1) throw new Error(`Der Name „${key}“ ist mehrdeutig. Eine Abschnitts-ID angeben.`);
  return asSection(matches[0]);
}

function requireProject(epoch: number, guard: () => void) {
  guard();
  const current = state();
  if (epoch !== getProjectEpoch() || current.isProjectLoading) throw new Error('Das Projekt hat gewechselt.');
  if (current.globalLocked || current.transport.isRecording || current.recordSession) {
    throw new Error('Abschnitte können bei gesperrtem Projekt oder während einer Aufnahme nicht bearbeitet werden.');
  }
}

function songEnd(current: DAW) {
  let end = 0;
  for (const region of current.regions) end = Math.max(end, region.endTime);
  for (const marker of current.markers) end = Math.max(end, marker.time);
  function includeLanes(lanes: AutomationLane[]) {
    for (const lane of lanes) for (const point of lane.points) end = Math.max(end, point.time);
  }
  includeLanes(current.masterAutomationLanes);
  for (const track of current.tracks) {
    for (const clip of [...track.clips, ...track.midiClips]) end = Math.max(end, clip.startTime + clip.duration);
    includeLanes(track.automationLanes);
  }
  return end;
}

function overlaps(start: number, end: number, a: number, b: number) {
  return start < b - epsilon && end > a + epsilon;
}

function availableName(name: string | undefined) {
  const trimmed = name?.trim();
  if (!trimmed || trimmed.length > 120) throw new Error('Der Abschnittsname muss 1 bis 120 Zeichen enthalten.');
  return trimmed;
}

function copyName(original: string) {
  const names = new Set(state().regions.map(region => region.name.toLowerCase()));
  let name = `${original} (Kopie)`;
  let number = 2;
  while (names.has(name.toLowerCase())) name = `${original} (Kopie ${number++})`;
  return name;
}

function defineSection(request: SectionRequest): Section {
  const current = state();
  if (current.lockSettings.markers) throw new Error('Die Projektregionen sind gesperrt.');
  const name = availableName(request.name);
  const explicit = request.from_beat !== undefined || request.to_beat !== undefined;
  if (explicit && (request.from_beat === undefined || request.to_beat === undefined)) {
    throw new Error('Anfang und Ende des Abschnitts gemeinsam angeben.');
  }
  const range = explicit ? { start: secondsAt(request.from_beat!), end: secondsAt(request.to_beat!) } :
    getNormalizedTimelineTimeSelection(current);
  if (!range || range.end <= range.start + epsilon) throw new Error('Eine Zeitselektion oder einen gültigen Bereich angeben.');
  const ids = new Set(current.regions.map(r => r.id));
  current.addRegion(range.start, range.end, name);
  const added = state().regions.find(r => !ids.has(r.id));
  if (!added) throw new Error('OpenStudio konnte die Region nicht anlegen.');
  return asSection(added);
}

type EditRange = { source: Section; at: number; end: number; songEnd: number; move: boolean; groups: Map<string, string>; ids: Set<string> };

function shiftClip<T extends AudioClip | MIDIClip>(clip: T, delta: number): T {
  const shifted = { ...clip, startTime: clip.startTime + delta };
  if ('takes' in shifted && shifted.takes) shifted.takes = shifted.takes.map(t => shiftClip(t, delta));
  return shifted;
}

function editClips<T extends AudioClip | MIDIClip>(clips: T[], track: Track, range: EditRange): T[] {
  const { source, at, end, move, groups, ids } = range;
  const result: T[] = [];
  let changed = false;
  for (const clip of clips) {
    const clipEnd = clip.startTime + clip.duration;
    if (overlaps(clip.startTime, clipEnd, at, end)) throw new Error(`Zielbereich auf „${track.name}“ durch „${clip.name}“ belegt. Einen freien Zielbereich angeben.`);
    if (!overlaps(clip.startTime, clipEnd, source.start, source.end)) {
      result.push(clip);
      continue;
    }
    if (track.frozen || clip.locked || state().lockSettings.items) throw new Error(`Clip „${clip.name}“ auf „${track.name}“ ist gesperrt oder eingefroren.`);
    if ('filePath' in clip && clip.importStatus && clip.importStatus !== 'ready') throw new Error(`Die Audiodatei für „${clip.name}“ ist nicht bereit.`);
    changed = true;
    const isMIDI = 'events' in clip;
    const split = createTimelineSplitAtTimes({ trackId: track.id, kind: isMIDI ? 'midi' : 'audio', clip }, [source.start, source.end]);
    const parts: T[] = split.replacementClips;
    const loopLength = isMIDI ? getMIDIClipSourceLoopLength(clip) : 0;
    const repeats = isMIDI && clip.loopEnabled !== false && loopLength > 0 && loopLength < clip.duration - epsilon;
    if (!move) result.push(clip);
    let keptId = false;
    for (const raw of parts) {
      const part = repeats && parts.length > 1
        ? { ...raw, loopEnabled: true, loopLength, sourceLength: loopLength } : raw;
      if (!overlaps(part.startTime, part.startTime + part.duration, source.start, source.end)) {
        if (move) {
          const kept = keptId ? part : { ...part, id: clip.id };
          keptId = true;
          ids.add(kept.id);
          result.push(kept);
        }
        continue;
      }
      const copy: T = cloneTimelineClipDeep(part, !move);
      copy.id = move ? (parts.length === 1 ? clip.id : part.id) : crypto.randomUUID();
      if (!move && copy.groupId) {
        if (!groups.has(copy.groupId)) groups.set(copy.groupId, crypto.randomUUID());
        copy.groupId = groups.get(copy.groupId);
      }
      result.push(shiftClip(copy, at - source.start));
      ids.add(copy.id);
    }
    if (move) ids.add(clip.id);
  }
  if (!changed) return clips;
  ids.add(track.id);
  return result.sort((a, b) => a.startTime - b.startTime);
}

function editLanes(lanes: AutomationLane[], range: EditRange, track?: Track) {
  const { source, at, end, move } = range;
  let changed = false;
  const result = lanes.map(lane => {
    const points = lane.points;
    if (!points.length) return lane;
    if (points.some(p => p.time > at + epsilon && p.time < end - epsilon)) {
      throw new Error(`Der Zielbereich enthält Automation auf „${track?.name ?? 'Master'} / ${lane.param}“.`);
    }
    const within = (p: AutomationPoint) => p.time >= source.start && p.time < source.end;
    const carried = points.filter(within);
    const value = (time: number) => interpolateAtTime(points, time);
    if (!carried.length && value(source.start) === value(source.end) &&
      value(at) === value(source.start) && value(end) === value(source.end)) return lane;
    if (state().lockSettings.envelopes || track?.frozen) throw new Error('Die betroffene Automation ist gesperrt oder eingefroren.');
    const byTime = new Map<number, AutomationPoint>();
    for (const p of points) if ((!move || !within(p)) && (p.time < at || p.time >= end)) byTime.set(p.time, p);
    const anchor = (time: number, v: number) => {
      if (time < 0) return;
      const existing = byTime.get(time);
      if (existing?.value !== v) byTime.set(time, { id: crypto.randomUUID(), time, value: v });
    };
    // Keep the curve on both sides of the pasted range. Distinct sample positions allow a step at a boundary.
    const step = Math.min(1 / 192000, (end - at) / 8);
    if (move) {
      if (source.start > 0) anchor(Math.max(0, source.start - step), value(Math.max(0, source.start - step)));
      anchor(source.end, value(source.end));
    }
    if (at > 0) anchor(Math.max(0, at - step), value(Math.max(0, at - step)));
    anchor(at, value(source.start));
    for (const p of carried) {
      const time = at + (p.time - source.start);
      byTime.set(time, { ...p, id: move && p.id ? p.id : crypto.randomUUID(), time });
    }
    // An existing point at the end belongs to the following material.
    if (byTime.has(end) && byTime.get(end)!.value !== value(source.end)) {
      anchor(end - step, value(source.end - step));
    } else {
      anchor(end, value(source.end));
      if (end < range.songEnd && value(end) !== value(source.end)) anchor(end + step, value(end + step));
    }
    changed = true;
    range.ids.add(lane.id);
    if (track) range.ids.add(track.id);
    return { ...lane, points: [...byTime.values()].sort((a, b) => a.time - b.time) };
  });
  return changed ? result : lanes;
}

function prepareEdit(source: Section, request: SectionRequest) {
  const current = state();
  if (current.lockSettings.markers) throw new Error('Die Projektregionen sind gesperrt.');
  const move = request.action === 'move';
  const originalEnd = songEnd(current);
  const at = request.at_beat === undefined ? originalEnd : secondsAt(request.at_beat);
  const end = at + source.end - source.start;
  if (source.end <= source.start + epsilon || !Number.isFinite(end)) throw new Error('Der Abschnitt hat ungültige Zeitgrenzen.');
  const original = current.regions.find(r => r.id === source.id)!;
  const name = request.name !== undefined ? availableName(request.name) : move ? source.name : copyName(source.name);
  const region = { ...original, id: move ? original.id : crypto.randomUUID(), name, startTime: at, endTime: end };
  const range: EditRange = { source, at, end, songEnd: originalEnd, move, groups: new Map(), ids: new Set([region.id]) };
  const before: Timeline = { regions: current.regions, tracks: new Map(), master: current.masterAutomationLanes };
  const after: Timeline = { regions: move ? current.regions.map(r => r.id === source.id ? region : r) :
    [...current.regions, region], tracks: new Map(), master: before.master };
  if (move && Math.abs(at - source.start) <= epsilon) {
    region.startTime = source.start;
    region.endTime = source.end;
    if (name === source.name) { after.regions = before.regions; range.ids.clear(); }
    return { before, after, section: asSection(region), ids: [...range.ids] };
  }
  if (current.regions.some(r => overlaps(r.startTime, r.endTime, at, end))) {
    throw new Error('Eine Region belegt den Zielbereich. Einen freien Bereich angeben oder am Songende anfügen.');
  }
  for (const track of current.tracks) {
    const clips = editClips(track.clips, track, range);
    const midiClips = editClips(track.midiClips, track, range);
    const automationLanes = editLanes(track.automationLanes, range, track);
    if (clips === track.clips && midiClips === track.midiClips && automationLanes === track.automationLanes) continue;
    before.tracks.set(track.id, { clips: track.clips, midiClips: track.midiClips, automationLanes: track.automationLanes });
    after.tracks.set(track.id, { clips, midiClips, automationLanes });
  }
  after.master = editLanes(current.masterAutomationLanes, range);
  return { before, after, section: asSection(region), ids: [...range.ids] };
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const conflict = () => new Error('Der Song wurde während der Abschnittsbearbeitung geändert. Die Session erneut abrufen.');
const contentKeys = ['clips', 'midiClips', 'automationLanes'] as const;

function materialize(current: DAW, from: Timeline, to: Timeline) {
  if (!same(current.regions, from.regions) || current.lockSettings.markers) throw conflict();
  const visited = new Set<string>();
  const tracks = current.tracks.map(track => {
    const previous = from.tracks.get(track.id);
    if (!previous) return track;
    const target = to.tracks.get(track.id)!;
    visited.add(track.id);
    const next = { ...track };
    for (const key of contentKeys) {
      if (previous[key] === target[key]) continue;
      const locked = key === 'automationLanes' ? current.lockSettings.envelopes : current.lockSettings.items;
      if (locked || track.frozen || !same(track[key], previous[key])) throw conflict();
    }
    if (previous.clips !== target.clips) next.clips = target.clips;
    if (previous.midiClips !== target.midiClips) next.midiClips = target.midiClips;
    if (previous.automationLanes !== target.automationLanes) next.automationLanes = target.automationLanes;
    return next;
  });
  if (visited.size !== from.tracks.size) throw conflict();
  if (from.master !== to.master && (current.lockSettings.envelopes || !same(current.masterAutomationLanes, from.master))) throw conflict();
  return { tracks, regions: to.regions, masterAutomationLanes: from.master === to.master ? current.masterAutomationLanes : to.master };
}

type Staged = Pick<DAW, 'tracks' | 'regions' | 'masterAutomationLanes'>;
type Method = 'getAudioDebugSnapshot' | 'clearPlaybackClips' | 'addPlaybackClipsBatch' |
  'removePlaybackClipById' | 'setClipGainEnvelope' | 'setTrackMIDIClips' | 'setAutomationPoints' | 'runScriptCode';
function requireNative(method: Method) {
  if (typeof window.__JUCE__?.backend[method] !== 'function') throw new Error(`Die native Funktion ${method} fehlt.`);
}

async function sync(staged: Staged, from: Timeline, to: Timeline, guard: () => void) {
  const affected = staged.tracks.filter(t => from.tracks.has(t.id));
  const audioChanged = affected.some(t => from.tracks.get(t.id)!.clips !== to.tracks.get(t.id)!.clips);
  const midi = affected.filter(t => from.tracks.get(t.id)!.midiClips !== to.tracks.get(t.id)!.midiClips);
  const envelopes: Array<{ id: string; lane: AutomationLane }> = [];
  function collect(id: string, lanes: AutomationLane[], previous: AutomationLane[], next: AutomationLane[]) {
    if (previous === next) return;
    lanes.forEach(lane => {
      if (previous.find(l => l.id === lane.id)?.points !== next.find(l => l.id === lane.id)?.points) envelopes.push({ id, lane });
    });
  }
  for (const t of affected) collect(t.id, t.automationLanes, from.tracks.get(t.id)!.automationLanes, to.tracks.get(t.id)!.automationLanes);
  collect('master', staged.masterAutomationLanes, from.master, to.master);
  if (midi.length) requireNative('setTrackMIDIClips');
  if (envelopes.length) requireNative('setAutomationPoints');
  if (audioChanged) {
    for (const m of ['getAudioDebugSnapshot', 'clearPlaybackClips', 'addPlaybackClipsBatch', 'removePlaybackClipById'] as const) requireNative(m);
    const withGain = affected.flatMap(track => track.clips.filter(c => c.filePath && !c.muted && c.gainEnvelope?.length)
      .map(clip => ({ track, clip })));
    if (withGain.length) requireNative('setClipGainEnvelope');
    // Use OpenStudio's shared cache and serialized native queue before publishing the store mutation.
    let readStaged = false;
    const stagedActions = clipActions(useDAWStore.setState, () => {
      guard();
      readStaged = true;
      return { ...state(), ...staged };
    });
    await stagedActions.syncClipsWithBackend();
    guard();
    if (!readStaged) throw conflict();
    const expected = staged.tracks.reduce((n, t) => n + t.clips.filter(c => c.filePath && !c.muted).length, 0);
    if ((await nativeBridge.getAudioDebugSnapshot()).playbackClipCount !== expected) {
      throw new Error('Die Audio-Engine meldet eine abweichende Anzahl von Audioclips.');
    }
    for (const { track, clip } of withGain) {
      guard();
      if (!await nativeBridge.setClipGainEnvelope(track.id, clip.id, clip.gainEnvelope!)) throw new Error('Die Engine hat die Clip-Hüllkurve abgelehnt.');
    }
  }
  for (const t of midi) {
    guard();
    if (!await nativeBridge.setTrackMIDIClips(t.id, serializeMIDIClipsForBackend(t.midiClips, t.midiEffects))) {
      throw new Error(`Die Engine hat die MIDI-Daten von „${t.name}“ abgelehnt.`);
    }
  }
  for (const { id, lane } of envelopes) {
    guard();
    const points = lane.points.map(p => ({ time: p.time, value: automationToBackend(lane.param, p.value) }));
    if (!await nativeBridge.setAutomationPoints(id, lane.param, points)) throw new Error(`Die Engine hat die Automation „${lane.param}“ abgelehnt.`);
  }
  guard();
}

function readable(error: unknown) { return error instanceof Error ? error.message : String(error); }

async function apply(from: Timeline, to: Timeline, epoch: number, guard: () => void) {
  const historyRevision = commandManager.getRevision();
  const editRevision = getProjectEditRevision();
  const protect = () => {
    requireProject(epoch, guard);
    if (historyRevision !== commandManager.getRevision() || editRevision !== getProjectEditRevision()) throw conflict();
  };
  protect();
  const staged = materialize(state(), from, to);
  try {
    await sync(staged, from, to, protect);
    protect();
    const current = state();
    const next = materialize(current, from, to);
    const oldClips = new Set<string>();
    for (const track of from.tracks.values()) for (const c of [...track.clips, ...track.midiClips]) oldClips.add(c.id);
    for (const track of next.tracks) for (const c of [...track.clips, ...track.midiClips]) oldClips.delete(c.id);
    const editor = cloneMIDIEditorSnapshot(current);
    const cleanup = oldClips.size ? buildPostDeleteMIDIEditorState(editor, oldClips) : {};
    useDAWStore.setState({ ...next, ...cleanup, isModified: true,
      selectedClipId: current.selectedClipId && oldClips.has(current.selectedClipId) ? null : current.selectedClipId,
      selectedClipIds: current.selectedClipIds.filter(id => !oldClips.has(id)),
      selectedRegionIds: current.selectedRegionIds.filter(id => next.regions.some(r => r.id === id)) });
    if (oldClips.size) closeDeletedWindowedMIDIEditors(editor, oldClips);
  } catch (error) {
    if (getProjectEpoch() === epoch && !state().isProjectLoading) {
      const recoveryGuard = () => {
        if (getProjectEpoch() !== epoch || state().isProjectLoading) throw new Error('Projektwechsel während der Wiederherstellung.');
      };
      try { await sync(state(), to, from, recoveryGuard); }
      catch (recoveryError) {
        throw new Error(`${readable(error)} Wiederherstellung der Audio-Engine: ${readable(recoveryError)}`);
      }
    }
    throw error;
  }
}

let tail: Promise<void> = Promise.resolve();
let historyFailure: { epoch: number; error: unknown } | undefined;
function enqueue<T>(job: () => Promise<T>) {
  const pending = tail.then(job);
  tail = pending.then(() => undefined, () => undefined);
  return pending;
}

export async function waitForSectionEdits() {
  let pending;
  do { pending = tail; await pending; } while (pending !== tail);
  const failure = historyFailure;
  historyFailure = undefined;
  if (failure?.epoch === getProjectEpoch()) throw failure.error;
}

function updateHistory() {
  useDAWStore.setState({ canUndo: commandManager.canUndo(), canRedo: commandManager.canRedo() });
}

async function commit(edit: ReturnType<typeof prepareEdit>, epoch: number, guard: () => void, description: string) {
  if (!edit.ids.length) return;
  await apply(edit.before, edit.after, epoch, guard);
  guard();
  if (epoch !== getProjectEpoch() || state().isProjectLoading) throw new Error('Das Projekt hat während der Bearbeitung gewechselt.');
  let applied = true;
  let restoringCursor = false;
  function replay(forward: boolean) {
    if (restoringCursor) return;
    void enqueue(async () => {
      if (epoch !== getProjectEpoch() || applied === forward) return;
      try {
        await apply(forward ? edit.before : edit.after, forward ? edit.after : edit.before, epoch, guard);
        applied = forward;
      } catch (error) {
        if (epoch !== getProjectEpoch()) return;
        const stack = forward ? commandManager.getUndoStack() : commandManager.getRedoStack();
        if (stack[stack.length - 1] === command) {
          restoringCursor = true;
          try {
            if (forward) commandManager.undo(); else commandManager.redo();
            updateHistory();
          } finally { restoringCursor = false; }
        }
        historyFailure = { epoch, error };
        state().showToast(readable(error), 'error');
      }
    });
  }
  const command: Command = { type: 'AI_DAW_SECTION', description, timestamp: Date.now(),
    execute: () => replay(true), undo: () => replay(false) };
  commandManager.push(command);
  updateHistory();
}

let stopWatching: (() => void) | undefined;
export function cancelSectionAudition() {
  stopWatching?.();
  stopWatching = undefined;
}

function stopAtSectionEnd(section: Section, epoch: number) {
  const check = (current: DAW) => {
    const t = current.transport;
    if (getProjectEpoch() !== epoch || current.isProjectLoading || t.isRecording || current.recordSession ||
      !t.isPlaying || t.loopEnabled || t.loopStart !== section.start || t.loopEnd !== section.end ||
      !current.regions.some(r => r.id === section.id && r.startTime === section.start && r.endTime === section.end)) {
      cancelSectionAudition();
    } else if (t.currentTime >= section.end) {
      cancelSectionAudition();
      void current.stop().catch(error => {
        if (epoch === getProjectEpoch()) state().showToast(`Vorhören beenden: ${readable(error)}`, 'error');
      });
    }
  };
  stopWatching = useDAWStore.subscribe(check);
  check(state());
}

async function audition(section: Section, request: SectionRequest, epoch: number, guard: () => void) {
  const loop = request.loop ?? true;
  const preRoll = nonnegative(request.pre_roll_beats ?? 0, 'Vorlauf');
  const start = secondsAt(Math.max(0, sectionBeatAt(section.start) - preRoll));
  requireNative('getAudioDebugSnapshot');
  const protect = () => requireProject(epoch, guard);
  protect();
  const previous = { ...state().transport };
  cancelSectionAudition();
  try {
    // The native play action snaps to an active loop or time selection. Arm the loop after starting the pre-roll.
    if (previous.loopEnabled) state().toggleLoop();
    await state().seekTo(start);
    protect();
    if (!state().transport.isPlaying) await state().play();
    protect();
    if (loop !== state().transport.loopEnabled) state().toggleLoop();
    state().setLoopRegion(section.start, section.end);
    if (!loop) stopAtSectionEnd(section, epoch);
    const report = await nativeBridge.getAudioDebugSnapshot();
    protect();
    if (!report.transportPlaying) throw new Error('Die Audio-Engine bestätigt die Wiedergabe nicht.');
  } catch (error) {
    cancelSectionAudition();
    if (getProjectEpoch() === epoch && !state().isProjectLoading && !state().transport.isRecording && !state().recordSession) {
      try {
        if (!previous.isPlaying && state().transport.isPlaying) await state().stop();
        protect();
        if (previous.loopEnabled !== state().transport.loopEnabled) state().toggleLoop();
        state().setLoopRegion(previous.loopStart, previous.loopEnd);
        await state().seekTo(previous.currentTime);
        protect();
        if (previous.isPlaying && !state().transport.isPlaying) await state().play();
      } catch (restoreError) {
        throw new Error(`${readable(error)} Transport wiederherstellen: ${readable(restoreError)}`);
      }
    }
    throw error;
  }
}

export function runSection(request: SectionRequest, guard: () => void): Promise<{ section: Section; changed_object_ids: string[] }> {
  const epoch = getProjectEpoch();
  return enqueue(async () => {
    requireProject(epoch, guard);
    if (request.pre_roll_beats !== undefined) nonnegative(request.pre_roll_beats, 'Vorlauf');
    if (request.action === 'define') {
      const section = defineSection(request);
      return { section, changed_object_ids: [section.id] };
    }
    const source = resolveSection(request.section ?? '');
    if (request.action === 'audition') {
      await audition(source, request, epoch, guard);
      return { section: source, changed_object_ids: [] };
    }
    if (request.action !== 'move' && request.action !== 'duplicate') throw new Error('Unbekannte Abschnittsaktion.');
    const edit = prepareEdit(source, request);
    await commit(edit, epoch, guard, `Abschnitt „${source.name}“ ${request.action === 'move' ? 'verschieben' : 'duplizieren'}`);
    if (request.audition) {
      try { await audition(edit.section, request, epoch, guard); }
      catch (error) { throw new Error(`Abschnitt „${edit.section.name}“ bearbeitet. Vorhören: ${readable(error)}`); }
    }
    return { section: edit.section, changed_object_ids: edit.ids };
  });
}
