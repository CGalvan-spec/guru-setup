export const calibrationMs = 2300;

function irisPosition(points, center, a, b) {
  const low = Math.min(points[a].x, points[b].x);
  const width = Math.abs(points[a].x - points[b].x);
  return width > 0.005 ? (points[center].x - low) / width : 0.5;
}

export function measure(result) {
  const matrix = result.facialTransformationMatrixes?.[0]?.data;
  const points = result.faceLandmarks?.[0];
  if (!matrix || !points || points.length < 478) return null;
  const degrees = 180 / Math.PI;
  return {
    yaw: Math.atan2(matrix[8], matrix[10]) * degrees,
    pitch: Math.atan2(-matrix[9], Math.hypot(matrix[8], matrix[10])) * degrees,
    gaze: (irisPosition(points, 468, 33, 133) + irisPosition(points, 473, 362, 263)) / 2,
  };
}

export function lookingAway(observation, baseline) {
  if (!observation) return true;
  return Math.abs(observation.yaw - baseline.yaw) > 17 ||
    Math.abs(observation.pitch - baseline.pitch) > 15 ||
    Math.abs(observation.gaze - baseline.gaze) > 0.24;
}

export function stabilize(now, candidate, state) {
  if (candidate !== state.candidate) {
    state.candidate = candidate;
    state.since = now;
  }
  if (now - state.since >= (candidate ? 1400 : 450)) state.away = candidate;
  return state.away;
}

export function parseStatus(line) {
  const match = /^GURU (READY|FOCUS|PAUSED|BREAK_READY|BREAK|BREAK_DONE) ([01]) ([01]) ([01]) ([01]) ([01]) ([01]) (-?\d+) (-?\d+) (-?\d+) ([01])$/.exec(line);
  if (!match) return null;
  const [, stage, asleep, demo, audio, clock, storage, voice, ...tail] = match;
  const times = tail.slice(0, 3).map(Number);
  if (times.some(value => value < -1 || value > 1439)) return null;
  return {stage, asleep: asleep === '1', demo: demo === '1', audio: audio === '1',
    clock: clock === '1', storage: storage === '1', voice: Number(voice), times, touch: tail[3] === '1'};
}

export function formatTime(minutes) {
  return minutes < 0 ? '' : [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function timeMinutes(value) {
  if (!value) return -1;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

export function encodeName(value) {
  const name = value.trim();
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) return null;
  const bytes = new TextEncoder().encode(name);
  if (bytes.length > 24) return null;
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function parseProfile(line) {
  const match = /^PROFILE ([0-9a-fA-F]{6}) ((?:[0-9a-fA-F]{2}){1,24})$/.exec(line);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(match[2].match(/../g), pair => parseInt(pair, 16));
    const name = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
    if (!encodeName(name)) return null;
    return {name, color:'#' + match[1].toLowerCase()};
  } catch {
    return null;
  }
}

export function isSetupPhrase(transcript) {
  const words = transcript.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return /^(?:hey )?(?:guru )?(?:setup|set up) mode$/.test(words);
}
