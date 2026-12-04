import { resolveSection } from './aiDawSections';
import { nativeBridge, type BuiltInParamDescriptor, type PluginParameterInfo } from './services/NativeBridge';
import { automationParameterMetadata, builtInAutomationParamId, interpolateAtTime, pluginAutomationParamId, type AutomationParameterMetadata } from './store/automationParams';
import { commandManager, type Command } from './store/commands';
import { useDAWStore, type AutomationLane, type AutomationPoint, type Track } from './store/useDAWStore';
import { denormalizeParamValue, formatParamValue, normalizeParamValue } from './utils/builtInParamValue';
import { getProjectEpoch } from './utils/projectLifetime';

type Target = { track: string; slot?: number; instrument?: boolean };
type Edit = Target & { parameter: string; value?: number; delta?: number; section?: string };
type Knob = {
  id: string; name: string; value: number; text: string; min: number; max: number; unit: string;
  type: string; automatable: boolean; route?: string; index?: number; descriptor?: BuiltInParamDescriptor; step?: number;
  metadata?: AutomationParameterMetadata;
};
type Device = { trackId: string; index: number; identity: string; name: string; kind: 'fallback' | 'jsfx' | 'plugin' | 'builtin' };
const state = useDAWStore.getState;
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const modeNames = ['synth', 'piano', 'drums'] as const;

function requireNative(method: keyof NonNullable<Window['__JUCE__']>['backend']) {
  if (typeof window.__JUCE__?.backend[method] !== 'function') throw new Error(`Die native OpenStudio-Funktion ${method} fehlt.`);
}

function trackFor(query: string) {
  const tracks = state().tracks;
  const exact = tracks.find(track => track.id === query);
  if (exact) return exact;
  const matches = tracks.filter(track => track.name.trim().toLowerCase() === query.trim().toLowerCase());
  if (matches.length !== 1) throw new Error(`Spur „${query}“ ist nicht eindeutig auffindbar. Eine Spur-ID verwenden.`);
  return matches[0];
}

async function deviceFor(target: Target): Promise<Device> {
  const track = trackFor(target.track);
  if ((target.slot !== undefined) === (target.instrument === true)) throw new Error('Genau einen Effekt-Slot oder das Instrument angeben.');
  if (target.slot !== undefined) {
    if (!Number.isInteger(target.slot) || target.slot < 0) throw new Error('Der Effekt-Slot muss eine nichtnegative ganze Zahl sein.');
    requireNative('getTrackFX');
    const slots = await nativeBridge.getTrackFX(track.id);
    const slot = slots.find(item => item.index === target.slot);
    if (!slot?.name || !slot.pluginPath || slot.runtimeFault > 0) throw new Error(`Effekt-Slot ${target.slot} auf „${track.name}“ ist nicht verfügbar.`);
    return { trackId: track.id, index: target.slot, identity: slot.pluginPath, name: slot.name,
      kind: slot.type === 'jsfx' ? 'jsfx' : slot.type === 'builtin' ? 'builtin' : 'plugin' };
  }
  requireNative('getMidiDiagnostics');
  const report = (await nativeBridge.getMidiDiagnostics()).tracks?.find(entry => entry.trackId === track.id);
  if (!track.instrumentPlugin && report?.fallbackInstrumentActive) {
    return { trackId: track.id, index: -1, identity: 'fallback', kind: 'fallback', name: report.instrumentName || 'OpenStudio-Instrument' };
  }
  if (!track.instrumentPlugin || !report?.hasInstrument) throw new Error(`Auf „${track.name}“ ist kein aktives Instrument adressierbar.`);
  return { trackId: track.id, index: -1, identity: track.instrumentPlugin, name: report.instrumentName || track.instrumentPlugin, kind: 'plugin' };
}

const address = (device: Device) => ({ trackId: device.trackId, fxIndex: device.index, chain: device.index < 0 ? 'instrument' as const : 'track' as const });

async function builtInDescriptors(trackId: string, index: number) {
  requireNative('getBuiltInPluginSchema');
  const device = { trackId, chain: index < 0 ? 'instrument' as const : 'track' as const, fxIndex: index };
  let schema = await nativeBridge.getBuiltInPluginSchema(device);
  // OpenStudio returns an empty schema while the fallback instrument's audio graph lock is busy.
  for (let retry = 0; index < 0 && !schema?.parameters?.length && retry < 3; retry++) {
    await new Promise(resolve => setTimeout(resolve, 12));
    schema = await nativeBridge.getBuiltInPluginSchema(device);
  }
  if (!schema?.parameters?.length) throw new Error('Die Engine liefert kein lesbares Parameterschema für dieses Gerät.');
  return schema.parameters.filter(p => ['toggle', 'continuous', 'enum'].includes(p.type) && Number.isFinite(p.value) && p.max > p.min);
}

function builtinKnob(descriptor: BuiltInParamDescriptor, parameter?: PluginParameterInfo, route?: string): Knob {
  const { id, label, min, max, type, unit } = descriptor;
  return { id, name: label, min, max, type, unit: unit || '', value: normalizeParamValue(descriptor, descriptor.value),
    text: formatParamValue(descriptor), descriptor, route, automatable: !!route,
    metadata: parameter && automationParameterMetadata(parameter) };
}

function hostedKnob(device: Device, p: PluginParameterInfo): Knob {
  if (!Number.isInteger(p.index) || p.index < 0 || !Number.isFinite(p.value) || p.value < 0 || p.value > 1) {
    throw new Error('Das Plugin meldet ungültige Parameterdaten.');
  }
  return { id: String(p.index), name: p.name, value: p.value, text: p.text, min: 0, max: 1,
    unit: 'normalized', index: p.index, type: p.type ?? 'plugin', automatable: true,
    route: p.automationId ?? pluginAutomationParamId(false, device.index, p.index), metadata: automationParameterMetadata(p) };
}

type UnavailableParameter = { id: string; name: string; reason: string };

async function discover(device: Device, unavailable?: UnavailableParameter[]): Promise<Knob[]> {
  if (device.kind === 'jsfx') {
    requireNative('getJSFXSliders');
    return (await nativeBridge.getJSFXSliders(device.trackId, device.index, false)).filter(p => p.max > p.min).map(p => ({
      id: String(p.index), name: p.name, index: p.index, min: p.min, max: p.max, unit: '', type: p.isEnum ? 'enum' : 'continuous',
      value: (p.value - p.min) / (p.max - p.min), text: p.enumNames?.[Math.round(p.value - p.min)] ?? String(p.value),
      step: p.inc, automatable: false,
    }));
  }
  requireNative('getPluginParameters');
  const params = await nativeBridge.getPluginParameters(device.trackId, device.index, false);
  if (device.kind === 'builtin' || device.kind === 'fallback') {
    // Only the native automation registry knows which stable IDs have a realtime playback route.
    const routed = new Map(params.filter(p => p.builtIn && p.paramId).map(p => [p.paramId, p]));
    const descriptors = await builtInDescriptors(device.trackId, device.index);
    return descriptors.map(p => {
      const parameter = routed.get(p.id);
      const route = parameter?.automationId ?? (parameter && device.index >= 0 ? builtInAutomationParamId(false, device.index, p.id) : undefined);
      return builtinKnob(p, parameter, route);
    });
  }
  // The instrument-schema bridge addresses the fallback synth, even with a hosted instrument loaded.
  const knobs: Knob[] = [];
  for (const p of params) {
    if (p.builtIn) continue;
    // JUCE can expose a negative Program value when no factory program is selected.
    if (p.name === 'Program' && p.text === '' && Number.isInteger(p.index) && p.index >= 0 &&
        Number.isFinite(p.value) && p.value < 0) {
      unavailable?.push({ id: String(p.index), name: p.name, reason: 'Kein Werksprogramm ausgewählt.' });
      continue;
    }
    knobs.push(hostedKnob(device, p));
  }
  return knobs;
}

function targetFields(device: Device) {
  return { track_id: device.trackId, ...(device.index < 0 ? { instrument: true as const } : { slot: device.index }) };
}

export async function listParameters(target: Target) {
  const epoch = getProjectEpoch();
  const device = await deviceFor(target);
  const unavailable: UnavailableParameter[] = [];
  const knobs = await discover(device, unavailable);
  if (epoch !== getProjectEpoch()) throw new Error('Das Projekt wurde während der Parameterabfrage gewechselt.');
  return { ...targetFields(device), device: device.name, normalized_range: [0, 1],
    ...(unavailable.length > 0 && { unavailable_parameters: unavailable }),
    parameters: knobs.map(({ id, name, min, max, unit, value, text, type, automatable, descriptor, step }) => ({
      id, name, value, text, min, max, unit, type, automatable,
      ...(step && step > 0 ? { step } : {}), ...(descriptor?.enumOptions?.length ? { options: descriptor.enumOptions } : {}),
    })) };
}

function knobFor(knobs: Knob[], query: string) {
  const byId = knobs.find(k => k.id === query);
  if (byId) return byId;
  const matches = knobs.filter(k => k.name.trim().toLowerCase() === query.trim().toLowerCase());
  if (matches.length !== 1) throw new Error(`Regler „${query}“ ist nicht eindeutig auffindbar. Eine ID aus daw_parameters verwenden.`);
  return matches[0];
}

function rawValue(knob: Knob, normalized: number) {
  if (knob.descriptor) {
    const raw = denormalizeParamValue(knob.descriptor, normalized);
    if (knob.type === 'toggle' || knob.type === 'enum') return Math.round(raw);
    return raw;
  }
  const raw = knob.min + normalized * (knob.max - knob.min);
  return knob.step && knob.step > 0 ? Math.min(knob.max, knob.min + Math.round((raw - knob.min) / knob.step) * knob.step) : raw;
}

function requested(knob: Knob, base: number, edit: Edit) {
  const desired = edit.value ?? clamp(base + edit.delta!);
  const raw = rawValue(knob, desired);
  return knob.descriptor ? normalizeParamValue(knob.descriptor, raw) : (raw - knob.min) / (knob.max - knob.min);
}

async function writeValue(device: Device, knob: Knob, value: number) {
  let ok: boolean;
  if (knob.descriptor) {
    requireNative('setBuiltInPluginParam');
    ok = await nativeBridge.setBuiltInPluginParam(address(device), knob.id, rawValue(knob, value));
  } else if (device.kind === 'jsfx') {
    requireNative('setJSFXSlider');
    ok = await nativeBridge.setJSFXSlider(device.trackId, device.index, false, knob.index!, rawValue(knob, value));
  } else {
    requireNative('setPluginParameter');
    ok = await nativeBridge.setPluginParameter(device.trackId, device.index, false, knob.index!, value);
  }
  if (ok !== true) throw new Error(`Die Audio-Engine hat die Änderung an „${knob.name}“ abgelehnt.`);
  return knobFor(await discover(device), knob.id).value;
}

type LaneState = Pick<Track, 'automationLanes' | 'automationReadEnabled' | 'automationEnabled'>;
type Region = ReturnType<typeof resolveSection>;
type Replay = (forward: boolean, initial?: boolean) => Promise<void>;

function laneState(track: Track): LaneState {
  return { automationLanes: track.automationLanes, automationReadEnabled: track.automationReadEnabled, automationEnabled: track.automationEnabled };
}

function mergeLane(track: Track, snapshot: LaneState, route: string): LaneState {
  const lane = snapshot.automationLanes.find(l => l.param === route);
  const index = track.automationLanes.findIndex(l => l.param === route);
  const lanes = [...track.automationLanes];
  if (index >= 0) lanes.splice(index, 1, ...(lane ? [lane] : []));
  else if (lane) lanes.push(lane);
  return { ...snapshot, automationLanes: lanes };
}

function regionPoints(knob: Knob, original: AutomationPoint[], region: Region, edit: Edit) {
  const { start, end } = region;
  if (!(start >= 0 && end > start && Number.isFinite(end))) throw new Error('Die Region hat ungültige Zeitgrenzen.');
  const points = [...original].sort((a, b) => a.time - b.time);
  if (points.some((p, i) => !Number.isFinite(p.time) || p.time < 0 || !Number.isFinite(p.value) || p.value < 0 || p.value > 1 ||
      (i > 0 && p.time === points[i - 1].time))) throw new Error('Die vorhandene Hüllkurve enthält ungültige oder überlagerte Punkte.');
  const at = (time: number) => points.length ? interpolateAtTime(points, time) : knob.value;
  // Linear lanes need a pair of boundary points. Keep both transitions inside the region and below one audio sample.
  const edge = Math.min(0.000001, (end - start) / 4);
  const first = start === 0 ? 0 : start + edge;
  const last = end - edge;
  const interior = points.filter(p => p.time > first && p.time < last);
  const baseline: AutomationPoint[] = [{ time: first, value: at(first) }, ...interior, { time: last, value: at(last) }];
  const control = (time: number, value: number, id = crypto.randomUUID() as string) => ({ id, time, value });
  const changes = baseline.map(p => control(p.time, requested(knob, p.value, edit), p.id));
  if (changes.every((p, i) => close(p.value, baseline[i].value))) throw new Error('Der Regler hat in diesem Songteil bereits den gewünschten Wert.');
  const result = points.filter(p => p.time < start || p.time > end);
  if (first !== start) result.push(control(start, at(start), points.find(p => p.time === start)?.id));
  if (edit.value !== undefined) result.push(changes[0], changes[changes.length - 1]);
  else {
    for (let i = 0; i < baseline.length; i++) {
      result.push(changes[i]);
      const a = baseline[i], b = baseline[i + 1];
      if (!b || a.value === b.value || knob.type === 'toggle' || knob.type === 'enum') continue;
      // Preserve a sloping segment up to the point where a relative move reaches 0 or 1.
      const limit = edit.delta! > 0 ? 1 : 0;
      const fraction = (limit - edit.delta! - a.value) / (b.value - a.value);
      if (fraction > 0 && fraction < 1) result.push(control(a.time + fraction * (b.time - a.time), limit));
    }
  }
  result.push(control(end, at(end), points.find(p => p.time === end)?.id));
  return { points: result.sort((a, b) => a.time - b.time), value: changes[0].value };
}

function prepareLane(track: Track, knob: Knob, region: Region, edit: Edit) {
  if (!knob.route) throw new Error(`Die Audio-Engine bietet für „${knob.name}“ auf diesem Gerät keine Songteil-Automation an.`);
  if (track.suspendedAutomationState || track.automationWriteEnabled) throw new Error('Die Spurautomation ist ausgesetzt oder zum Schreiben aktiviert.');
  const before = laneState(track);
  const matching = before.automationLanes.filter(l => l.param === knob.route);
  if (matching.length > 1) throw new Error('Für diesen Regler sind mehrere Automationsspuren vorhanden.');
  const current = matching[0];
  if (current?.points.length && (!current.readEnabled || !before.automationReadEnabled)) {
    throw new Error('Die vorhandene Hüllkurve ist deaktiviert. Zuerst das Lesen dieser Automation einschalten.');
  }
  if (!before.automationReadEnabled && before.automationLanes.some(l => l !== current && l.readEnabled && l.points.length)) {
    throw new Error('Das Aktivieren der Spurautomation würde weitere ausgeschaltete Hüllkurven einschalten.');
  }
  const { points, value } = regionPoints(knob, current?.points ?? [], region, edit);
  const lane: AutomationLane = { ...(current ?? { id: crypto.randomUUID(), visible: true, armed: false }),
    param: knob.route, metadata: knob.metadata, points, mode: 'read', readEnabled: true };
  const after: LaneState = { automationReadEnabled: true, automationEnabled: true,
    automationLanes: current ? before.automationLanes.map(l => l === current ? lane : l) : [...before.automationLanes, lane] };
  return { before, after, value };
}

async function writeLane(device: Device, knob: Knob, snapshot: LaneState, validate: () => void) {
  const lane = snapshot.automationLanes.find(l => l.param === knob.route);
  const mode = lane?.readEnabled && snapshot.automationReadEnabled ? lane.mode : 'off';
  requireNative('setAutomationPoints');
  requireNative('setAutomationMode');
  requireNative('getAutomationMode');
  validate();
  if (!await nativeBridge.setAutomationPoints(device.trackId, knob.route!, (lane?.points ?? []).map(({ time, value }) => ({ time, value })))) {
    throw new Error('Die Audio-Engine hat die Automationspunkte abgelehnt.');
  }
  validate();
  if (!await nativeBridge.setAutomationMode(device.trackId, knob.route!, mode) ||
      await nativeBridge.getAutomationMode(device.trackId, knob.route!) !== mode) throw new Error('Die Audio-Engine bestätigt den Automationsmodus nicht.');
}

function updateTrack(id: string, update: Partial<Track>) {
  useDAWStore.setState(s => ({ tracks: s.tracks.map(t => t.id === id ? { ...t, ...update } : t), isModified: true }));
}

let tail: Promise<void> = Promise.resolve();
let historyFailure: { epoch: number; error: unknown } | undefined;
function queue<T>(action: () => Promise<T>) {
  const result = tail.then(action);
  tail = result.then(() => undefined, () => undefined);
  return result;
}

export async function waitForParameterEdits() {
  let observed;
  do { observed = tail; await observed; } while (observed !== tail);
  const failure = historyFailure;
  historyFailure = undefined;
  if (failure?.epoch === getProjectEpoch()) throw failure.error;
}

function history(epoch: number, description: string, apply: Replay) {
  let forward = true;
  let repairing = false;
  const update = () => useDAWStore.setState({ canUndo: commandManager.canUndo(), canRedo: commandManager.canRedo() });
  const command: Command = { type: 'AI_DAW_PARAMETER', description, timestamp: Date.now(), execute: () => replay(true), undo: () => replay(false) };
  function replay(next: boolean) {
    if (repairing) return;
    void queue(async () => {
      if (epoch !== getProjectEpoch() || next === forward) return;
      try { await apply(next); forward = next; }
      catch (error) {
        if (epoch !== getProjectEpoch()) return;
        const stack = next ? commandManager.getUndoStack() : commandManager.getRedoStack();
        if (stack[stack.length - 1] === command) {
          repairing = true;
          try { if (next) commandManager.undo(); else commandManager.redo(); update(); }
          finally { repairing = false; }
        }
        historyFailure = { epoch, error };
        state().showToast(message(error), 'error');
      }
    });
  }
  commandManager.push(command);
  update();
}

export function runParameter(edit: Edit, guard: () => void) {
  const epoch = getProjectEpoch();
  const revision = commandManager.getRevision();
  return queue(async () => {
    const validate = () => {
      guard();
      if (getProjectEpoch() !== epoch || state().isProjectLoading) throw new Error('Das Projekt hat während der Regleränderung gewechselt.');
      if (state().globalLocked || state().transport.isRecording || state().recordSession) throw new Error('Das Projekt ist gesperrt oder nimmt auf.');
    };
    validate();
    if ((edit.value !== undefined) === (edit.delta !== undefined)) throw new Error('Genau einen absoluten Wert oder eine relative Änderung angeben.');
    if (edit.value !== undefined && (!Number.isFinite(edit.value) || edit.value < 0 || edit.value > 1)) throw new Error('Der Reglerwert muss zwischen 0 und 1 liegen.');
    if (edit.delta !== undefined && (!Number.isFinite(edit.delta) || Math.abs(edit.delta) > 1)) throw new Error('Die relative Regleränderung muss zwischen −1 und 1 liegen.');
    const device = await deviceFor(edit);
    const target = { ...edit, track: device.trackId };
    const knob = knobFor(await discover(device), edit.parameter);
    const track = trackFor(device.trackId);
    const region = edit.section === undefined ? undefined : resolveSection(edit.section);
    const lanes = region ? prepareLane(track, knob, region, edit) : undefined;
    let value = lanes?.value ?? requested(knob, knob.value, edit);
    const currentLane = () => trackFor(device.trackId).automationLanes.find(l => l.param === knob.route);
    if (!lanes && close(value, knob.value)) throw new Error('Der Regler hat bereits den gewünschten Wert.');
    const assertDevice = async () => {
      const live = await deviceFor(target);
      if (live.trackId !== device.trackId || live.kind !== device.kind || live.identity !== device.identity) throw new Error('Das Gerät auf der Zielspur wurde gewechselt.');
    };
    const assertEditable = () => {
      validate();
      const t = trackFor(device.trackId);
      if (t.frozen || (lanes && state().lockSettings.envelopes)) throw new Error('Die Zielspur oder ihre Hüllkurven sind gesperrt.');
      if (t.automationWriteEnabled || t.suspendedAutomationState) throw new Error('Die Spurautomation ist ausgesetzt oder zum Schreiben aktiviert.');
      if (knob.route && lanes && t.automationSafeParams?.includes(knob.route)) throw new Error('Automation Safe schützt diesen Regler.');
      if (!lanes && t.automationReadEnabled && currentLane()?.readEnabled && currentLane()?.points.length) {
        throw new Error('Eine aktive Hüllkurve steuert diesen Regler. Einen Songteil für die Änderung angeben.');
      }
    };
    const apply: Replay = async (forward, initial = false) => {
      const check = () => {
        assertEditable();
        if (initial && commandManager.getRevision() !== revision) throw new Error('Versionskonflikt während der Regleränderung.');
        if (initial && region) {
          const live = resolveSection(region.id);
          if (live.start !== region.start || live.end !== region.end) throw new Error('Die Zeitgrenzen des Songteils haben sich geändert.');
        }
      };
      check();
      await assertDevice();
      const actual = knobFor(await discover(device), knob.id);
      if (actual.name !== knob.name || actual.min !== knob.min || actual.max !== knob.max || actual.route !== knob.route
          || actual.metadata?.hostParamId !== knob.metadata?.hostParamId || actual.metadata?.meaningSignature !== knob.metadata?.meaningSignature
          || actual.metadata?.referenceGeneration !== knob.metadata?.referenceGeneration) throw new Error('Die Parameterliste des Geräts hat sich geändert.');
      const previous = forward ? knob.value : value;
      const next = forward ? value : knob.value;
      const source = lanes && (forward ? lanes.before : lanes.after);
      const destination = lanes && (forward ? lanes.after : lanes.before);
      const confirmSource = () => {
        check();
        if (source) {
          const live = trackFor(device.trackId);
          const original = source.automationLanes.find(l => l.param === knob.route);
          if (live.automationReadEnabled !== source.automationReadEnabled || live.automationEnabled !== source.automationEnabled ||
              JSON.stringify(currentLane()) !== JSON.stringify(original)) throw new Error('Die Spurautomation wurde zwischenzeitlich bearbeitet.');
          if (destination && source.automationReadEnabled !== destination.automationReadEnabled && live.automationLanes.some(
            l => l.param !== knob.route && l.readEnabled && l.points.length,
          )) throw new Error('Der Wechsel des Lesemodus würde weitere Hüllkurven beeinflussen.');
        }
      };
      confirmSource();
      if (!lanes && !close(actual.value, previous)) throw new Error('Der Regler wurde zwischenzeitlich verstellt.');
      try {
        if (destination) {
          await writeLane(device, knob, destination, confirmSource);
          const restored = destination.automationLanes.find(l => l.param === knob.route);
          if (!forward && !(destination.automationReadEnabled && restored?.readEnabled && restored.points.length)) {
            // Removing the lane leaves the DSP at the last playback value. Restore its original manual setting.
            confirmSource();
            if (!close(await writeValue(device, knob, knob.value), knob.value)) throw new Error('Die Engine bestätigt den ursprünglichen Reglerwert nicht.');
          }
        } else {
          const observed = await writeValue(device, knob, next);
          // Hosted plugins can quantize values without providing a step count through JUCE.
          if (initial && device.kind === 'plugin' && actual.index !== undefined) {
            if (close(previous, observed)) throw new Error('Das Plugin meldet nach der Änderung denselben Reglerwert.');
            value = observed;
          } else if (!close(observed, next)) throw new Error(`Die Audio-Engine meldet für „${knob.name}“ einen anderen Wert.`);
        }
        await assertDevice();
        confirmSource();
        if (destination) updateTrack(device.trackId, mergeLane(trackFor(device.trackId), destination, knob.route!));
        else if (device.kind === 'fallback' && knob.id === 'instrumentMode') {
          updateTrack(device.trackId, { builtInInstrument: !forward ? track.builtInInstrument : modeNames[Math.round(rawValue(knob, next))] });
        } else useDAWStore.setState({ isModified: true });
      } catch (error) {
        if (getProjectEpoch() === epoch && !state().isProjectLoading) {
          try {
            await assertDevice();
            const rollback = () => {
              if (getProjectEpoch() !== epoch) throw new Error('Projektwechsel während der Wiederherstellung.');
            };
            rollback();
            if (source) {
              const latest = laneState(trackFor(device.trackId));
              await writeLane(device, knob, latest, rollback);
              const lane = latest.automationLanes.find(l => l.param === knob.route);
              if (!(latest.automationReadEnabled && lane?.readEnabled && lane.points.length)) {
                rollback();
                if (!close(await writeValue(device, knob, actual.value), actual.value)) throw new Error('Die Engine bestätigt den Ausgangswert nicht.');
              }
            } else if (!close(await writeValue(device, knob, previous), previous)) throw new Error('Die Engine bestätigt den Ausgangswert nicht.');
          } catch (failure) {
            throw new Error(`${message(error)} Wiederherstellung fehlgeschlagen: ${message(failure)}`);
          }
        }
        throw error;
      }
    };
    await apply(true, true);
    history(epoch, `${knob.name} auf „${track.name}“${region ? ` in „${region.name}“` : ''} ändern`, apply);
    return { ...targetFields(device), parameter: knob.id, parameter_name: knob.name, value, ...(region && { section: region.id }) };
  });
}

export async function captureBuiltInInstrumentState(track: Track) {
  if (track.instrumentPlugin || track.type !== 'instrument' || !nativeBridge.hasNativeBackend()) return undefined;
  const descriptors = await builtInDescriptors(track.id, -1);
  if (!descriptors.length) throw new Error(`Die Einstellungen des Instruments „${track.name}“ konnten nicht gelesen werden.`);
  return { values: Object.fromEntries(descriptors.map(p => [p.id, p.value])) };
}

export async function restoreBuiltInInstrumentState(track: Track, saved: unknown) {
  if (saved == null) return;
  if (track.type !== 'instrument' || track.instrumentPlugin || typeof saved !== 'object' || !('values' in saved) ||
      !saved.values || typeof saved.values !== 'object' || Array.isArray(saved.values)) throw new Error('Ungültiger gespeicherter OpenStudio-Instrumentenzustand.');
  const schema = await builtInDescriptors(track.id, -1);
  const entries = Object.entries(saved.values);
  if (!entries.length) throw new Error('Der gespeicherte Instrumentenzustand enthält keine Parameter.');
  for (const [id, value] of entries) {
    const p = schema.find(p => p.id === id);
    if (!p || typeof value !== 'number' || !Number.isFinite(value) || value < p.min || value > p.max) {
      throw new Error(`Ungültiger gespeicherter Instrumentenregler „${id}“.`);
    }
  }
  requireNative('setBuiltInPluginState');
  const device = { trackId: track.id, chain: 'instrument' as const, fxIndex: -1 };
  if (!await nativeBridge.setBuiltInPluginState(device, { values: Object.fromEntries(entries) })) throw new Error('Die Engine hat die Instrumenteneinstellungen abgelehnt.');
  const restored = await builtInDescriptors(track.id, -1);
  if (entries.some(([id, value]) => !close(restored.find(p => p.id === id)?.value ?? NaN, value))) {
    throw new Error(`Die Engine bestätigt die wiederhergestellten Einstellungen von „${track.name}“ nicht.`);
  }
}
