import {calibrationMs, measure, lookingAway, stabilize, parseStatus, formatTime, timeMinutes, encodeName, parseProfile, isSetupPhrase} from './tracking.mjs';

const byId = id => document.getElementById(id);
const ui = Object.fromEntries(['connect','connection','tracking','calibrate','camera','video','schedule',
  'voice','save','preview','reminders','test','sleep','reset','testResult','deviceName',
  'openSetup','closeSetup','setupDialog','setupConnection','setupConnect','name','color','mic','micStatus'].map(id => [id, byId(id)]));
const timeFields = [0, 1, 2].map(i => byId('time' + i));
const names = {READY:'Idle', FOCUS:'Focus', PAUSED:'Focus paused', BREAK_READY:'Break ready', BREAK:'On break', BREAK_DONE:'Break finished'};
const encoder = new TextEncoder();
let port, reader, writer, status, ping, pendingHello, writeQueue = Promise.resolve();
let loadSettings = true, loadProfile = true, savedProfile, configSaved = false;
let previewPending = false, clockAction = '';
let usbMessage = '', connecting = false, saving = false, pendingSave;
const draftKey = 'guru.setup.draft';
let draft;
try { draft = JSON.parse(localStorage.getItem(draftKey)); } catch {}

function saveDraft() {
  draft = {name:ui.name.value, color:ui.color.value, voice:ui.voice.value, times:timeFields.map(input => input.value)};
  try { localStorage.setItem(draftKey, JSON.stringify(draft)); } catch {}
}

if (draft?.times?.length === 3) {
  ui.name.value = draft.name;
  ui.color.value = draft.color;
  ui.voice.value = draft.voice;
  timeFields.forEach((input, i) => { input.value = draft.times[i]; });
}
ui.schedule.addEventListener('input', saveDraft);
let recognition, micRequested = false, micGeneration = 0;
let awaitingAnswer = false;
let trackingEnabled = false, stream, tracker, timer, cameraGeneration = 0, cameraPending = false;
let baseline, samples = [], calibrationStart, lastVideo = -1, lastSent = 0;
let filter = {candidate:false, away:false, since:0};

function setControls() {
  const connected = Boolean(status);
  for (const button of [ui.preview, ui.test, ui.sleep, ui.reset, ui.tracking]) button.disabled = !connected;
  ui.preview.disabled = !status?.audio;
  ui.save.disabled = !status?.storage || !savedProfile || saving;
  ui.connect.disabled = ui.setupConnect.disabled = connecting;
  ui.setupConnect.hidden = Boolean(savedProfile);
  ui.setupConnect.textContent = port ? 'Disconnect' : 'Connect Guru';
  ui.setupConnection.textContent = savedProfile ? 'Changes are stored on the device.' :
    status ? 'Guru needs the personalization update before you can save these settings.' :
    usbMessage || 'Connect Guru to save. You can enter your changes now.';
  ui.calibrate.disabled = !stream;
}

function send(line) {
  const active = writer;
  if (!active) return Promise.resolve();
  const task = writeQueue.then(() => writer === active && active.write(encoder.encode(line + '\n')));
  writeQueue = task.catch(() => { ui.connection.textContent = 'USB write failed. Disconnect and reconnect the device.'; });
  return writeQueue;
}

function syncClock() {
  const d = new Date();
  return send(['CLOCK', d.getFullYear(), d.getMonth() + 1, d.getDate(),
    d.getHours(), d.getMinutes(), d.getSeconds()].join(' '));
}

function onLine(line) {
  if (line.trim() === 'SETUP REQUEST') { showSetup(); return; }
  const incomingProfile = parseProfile(line);
  if (incomingProfile) {
    savedProfile = incomingProfile;
    ui.deviceName.textContent = incomingProfile.name;
    document.title = incomingProfile.name + ' · Buddy Setup';
    if (loadProfile) {
      if (!draft) {
        ui.name.value = incomingProfile.name;
        ui.color.value = incomingProfile.color;
      }
      loadProfile = false;
    }
    setControls();
    return;
  }
  const incoming = parseStatus(line);
  if (incoming) {
    const wasFocus = status?.stage === 'FOCUS' && !status.asleep;
    status = incoming;
    clearTimeout(pendingHello);
    ui.connection.textContent = 'Connected · ' + (status.asleep ? 'Sleeping' : names[status.stage]) +
      (status.demo ? ' · Short test' : '');
    if (loadSettings) {
      if (!draft) {
        ui.voice.value = String(status.voice);
        timeFields.forEach((input, i) => { input.value = formatTime(status.times[i]); });
      }
      loadSettings = false;
      clockAction = 'connect';
      void syncClock();
      ui.testResult.textContent = status.touch ? 'Touch controller detected. Tap the display to test it.' :
        'Touch controller unavailable.';
    }
    const isFocus = status.stage === 'FOCUS' && !status.asleep;
    if (wasFocus !== isFocus) void updateCamera();
    setControls();
    return;
  }
  if (line === 'TAP') ui.testResult.textContent = 'Touch received · ' + names[status?.stage ?? 'READY'];
  if (line === 'FACE ANGRY') ui.camera.textContent = 'Looking away · your buddy is angry.';
  if (line === 'FACE CALM' && stream) ui.camera.textContent = 'Your buddy’s face is calm.';
  if (line === 'OK CONFIG') {
    configSaved = true;
    saving = false;
    clearTimeout(pendingSave);
    draft = undefined;
    try { localStorage.removeItem(draftKey); } catch {}
    setControls();
    loadProfile = true;
    clockAction = 'save';
    void syncClock();
  }
  if (line === 'OK CLOCK') {
    ui.reminders.textContent = clockAction === 'save' && configSaved ? 'Settings saved. Clock synced.' : 'Device clock synced.';
    clockAction = '';
  }
  if (line === 'OK PREVIEW' && previewPending) {
    ui.reminders.textContent = 'Playing the reminder on the device.';
    previewPending = false;
  }
  if (line.startsWith('REMINDER ')) ui.reminders.textContent = 'Scheduled reminder started at ' + line.slice(9) + '.';
  if (line.startsWith('ACK ')) {
    awaitingAnswer = line === 'ACK LISTEN';
    if (awaitingAnswer) ui.reminders.textContent = 'Guru is waiting for an answer.';
    if (line === 'ACK WAIT') ui.reminders.textContent = 'Guru will ask again in five minutes.';
    if (line === 'ACK YES') ui.reminders.textContent = 'Reminder acknowledged.';
  }
  if (line.startsWith('ERR ')) {
    previewPending = false;
    const errors = {CLOCK:'Clock sync failed. Check the USB connection and save again.',
      SPEAKER:'Speaker unavailable or already playing. Check the SPK plug and try again.',
      SAVE:'Could not save settings on the device.', PROFILE:'Check the name, color and reminder times.', TIMES:'Choose different times for each reminder.',
      COMMAND:'The device rejected the action. Check that the latest firmware is installed.', DISPLAY:'The device could not initialize the screen.'};
    ui.reminders.textContent = errors[line.slice(4)] ?? 'The device reported an error.';
    if (saving && ['SAVE','PROFILE','TIMES','COMMAND'].includes(line.slice(4))) {
      clearTimeout(pendingSave);
      saving = false;
      setControls();
    }
  }
}

async function readPort(active) {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (reader && port === active) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream:true});
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        onLine(buffer.slice(0, end).trim());
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > 2048) buffer = '';
    }
  } catch {
    if (port === active) void closePort('USB disconnected.');
  }
}

async function closePort(message = 'Disconnected.') {
  const active = port;
  port = undefined;
  status = undefined;
  awaitingAnswer = false;
  savedProfile = undefined;
  clearInterval(ping);
  clearTimeout(pendingHello);
  clearTimeout(pendingSave);
  saving = false;
  await stopCamera();
  const oldReader = reader, oldWriter = writer;
  reader = writer = undefined;
  try { await oldReader?.cancel(); } catch {}
  oldReader?.releaseLock();
  try { await writeQueue; } catch {}
  oldWriter?.releaseLock();
  try { await active?.close(); } catch {}
  ui.connect.textContent = 'Connect via USB';
  ui.connection.textContent = usbMessage = message;
  setControls();
}

async function toggleConnection() {
  if (connecting) return;
  if (port) { await closePort(); return; }
  if (!navigator.serial) {
    ui.connection.textContent = usbMessage = 'Open Guru Setup in desktop Chrome or Edge.';
    setControls();
    return;
  }
  connecting = true;
  setControls();
  try {
    const approved = await navigator.serial.getPorts?.() ?? [];
    const selected = approved.length === 1 ? approved[0] : await navigator.serial.requestPort();
    await selected.open({baudRate:115200});
    port = selected;
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    ui.connect.textContent = 'Disconnect';
    ui.connection.textContent = usbMessage = 'USB open. Waiting for Guru to reply…';
    try { await selected.setSignals?.({dataTerminalReady:true, requestToSend:false}); } catch {}
    loadSettings = loadProfile = true;
    void readPort(port);
    void send('STATUS');
    ping = setInterval(() => { if (!status) void send('STATUS'); }, 1200);
    pendingHello = setTimeout(() => {
      void closePort('Guru did not reply. Unplug and reconnect USB, then try Connect Guru again.');
    }, 5000);
  } catch (error) {
    if (error.name !== 'NotFoundError') await closePort('Could not open USB. Close any other Guru or flashing tab and try again.');
  } finally {
    connecting = false;
    setControls();
  }
}
ui.connect.onclick = ui.setupConnect.onclick = toggleConnection;
navigator.serial?.addEventListener('disconnect', event => {
  if (event.target === port) void closePort('USB disconnected.');
});

ui.schedule.onsubmit = async event => {
  event.preventDefault();
  const times = timeFields.map(input => timeMinutes(input.value));
  const enabled = times.filter(n => n >= 0);
  if (new Set(enabled).size !== enabled.length) {
    ui.reminders.textContent = 'Choose different times for each reminder.';
    return;
  }
  const name = encodeName(ui.name.value);
  if (!name) {
    ui.reminders.textContent = 'Use a shorter name (up to 24 letters and spaces for English).';
    return;
  }
  if (!status?.storage || !savedProfile || saving) return;
  saveDraft();
  configSaved = false;
  saving = true;
  setControls();
  ui.reminders.textContent = 'Saving…';
  pendingSave = setTimeout(() => {
    saving = false;
    ui.reminders.textContent = 'Guru did not confirm the save. Your draft is still here.';
    setControls();
  }, 6000);
  await send(['CONFIG2', ui.voice.value, ...times, ui.color.value.slice(1), name].join(' '));
};
ui.preview.onclick = async () => {
  const times = status?.times ?? [-1,-1,-1];
  if (!status?.audio) return;
  previewPending = true;
  if (Number(ui.voice.value) !== status.voice) {
    // Preview the chosen voice with a temporary command. Keep saved settings intact.
    await send('PREVIEW ' + ui.voice.value);
  } else {
    await send('PREVIEW');
  }
};
ui.test.onclick = () => send('TEST');
ui.sleep.onclick = () => send('SLEEP');
ui.reset.onclick = () => send('RESET');

function showSetup() {
  if (!ui.setupDialog.open) ui.setupDialog.showModal();
}
ui.openSetup.onclick = () => { showSetup(); if (!port) void toggleConnection(); };
ui.closeSetup.onclick = () => ui.setupDialog.close();

function stopMic(message = 'Microphone off.') {
  micRequested = false;
  ++micGeneration;
  recognition?.abort();
  recognition = undefined;
  ui.mic.textContent = 'Enable voice shortcut';
  ui.micStatus.textContent = message;
}

async function startMic() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    ui.micStatus.textContent = 'Voice shortcut is unavailable in this browser. Use Setup.';
    return;
  }
  const generation = ++micGeneration;
  micRequested = true;
  ui.mic.textContent = 'Disable voice shortcut';
  ui.micStatus.textContent = 'Waiting for microphone permission…';
  const active = recognition = new SpeechRecognition();
  active.lang = 'en-US';
  active.continuous = true;
  active.interimResults = false;
  try {
    if ('processLocally' in active && SpeechRecognition.available &&
        await SpeechRecognition.available({langs:['en-US'], processLocally:true}) === 'available') {
      active.processLocally = true;
    }
  } catch {}
  if (generation !== micGeneration) return;
  active.onstart = () => {
    if (generation === micGeneration) ui.micStatus.textContent = 'Listening for “setup mode” and reminder answers.';
  };
  active.onresult = event => {
    if (generation !== micGeneration) return;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (!result.isFinal) continue;
      const transcript = result[0].transcript;
      if (isSetupPhrase(transcript)) {
        showSetup();
      } else if (awaitingAnswer && writer) {
        const answer = transcript.toLowerCase().replace(/[^a-z\s-]/g, '').trim().replace(/[\s-]+/g, ' ');
        if (/^(yes|yeah|uh huh|uhuh)$/.test(answer)) void send('MED_YES');
        if (/^(no|nope)$/.test(answer)) void send('MED_NO');
      }
    }
  };
  active.onerror = event => {
    if (generation !== micGeneration || event.error === 'no-speech') return;
    stopMic('Voice shortcut could not listen. Check microphone permission or use Setup.');
  };
  active.onend = () => {
    if (generation !== micGeneration || !micRequested) return;
    setTimeout(() => {
      if (generation !== micGeneration || !micRequested) return;
      try { active.start(); }
      catch { stopMic('Voice shortcut stopped. Use Setup or enable the microphone again.'); }
    }, 350);
  };
  try { active.start(); }
  catch { stopMic('Could not start voice recognition. Use Setup.'); }
}
ui.mic.onclick = () => micRequested ? stopMic() : void startMic();
window.addEventListener('pagehide', () => stopMic());

function calibrate() {
  baseline = null;
  samples = [];
  calibrationStart = undefined;
  filter = {candidate:false, away:false, since:0};
  void send('HERE');
  ui.camera.textContent = 'Look at the laptop screen to calibrate.';
}
ui.calibrate.onclick = calibrate;

async function stopCamera() {
  cameraGeneration++;
  cameraPending = false;
  clearInterval(timer);
  timer = undefined;
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  ui.video.srcObject = null;
  ui.video.hidden = true;
  await send('HERE');
  ui.camera.textContent = trackingEnabled ? 'Camera armed for the next focus session.' : 'Camera off.';
  setControls();
}

async function updateCamera() {
  if (!trackingEnabled || status?.stage !== 'FOCUS' || status.asleep) {
    await stopCamera();
    return;
  }
  if (stream || cameraPending) return;
  const generation = ++cameraGeneration;
  cameraPending = true;
  ui.camera.textContent = 'Starting the laptop camera…';
  try {
    const capture = await navigator.mediaDevices.getUserMedia({audio:false,
      video:{width:{ideal:640}, height:{ideal:480}, facingMode:'user'}});
    if (generation !== cameraGeneration) { capture.getTracks().forEach(track => track.stop()); return; }
    stream = capture;
    ui.video.srcObject = stream;
    ui.video.hidden = false;
    await ui.video.play();
    if (!tracker) {
      const {FaceLandmarker, FilesetResolver} = await import('./assets/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks('./assets/wasm');
      tracker = await FaceLandmarker.createFromOptions(files, {
        baseOptions:{modelAssetPath:'./assets/face_landmarker.task',delegate:'CPU'},
        runningMode:'VIDEO',numFaces:1,outputFacialTransformationMatrixes:true,
      });
    }
    if (generation !== cameraGeneration) return;
    lastVideo = -1;
    calibrate();
    setControls();
    timer = setInterval(() => {
      if (!stream || ui.video.readyState < 2 || ui.video.currentTime === lastVideo) return;
      lastVideo = ui.video.currentTime;
      const now = performance.now();
      let observation;
      try { observation = measure(tracker.detectForVideo(ui.video, now)); }
      catch { void stopCamera().then(() => { ui.camera.textContent = 'Tracking stopped. Toggle the camera to retry.'; }); return; }
      if (!baseline) {
        if (!observation) {
          samples = [];
          calibrationStart = undefined;
          return;
        }
        calibrationStart ??= now;
        samples.push(observation);
        if (now - calibrationStart < calibrationMs || samples.length < 6) return;
        baseline = Object.fromEntries(Object.keys(observation).map(key => [
          key, samples.reduce((sum, sample) => sum + sample[key], 0) / samples.length]));
        ui.camera.textContent = 'Tracking your face on this laptop.';
      }
      const away = stabilize(now, lookingAway(observation, baseline), filter);
      if (now - lastSent >= 320) {
        lastSent = now;
        void send(away ? 'AWAY' : 'HERE');
      }
    }, 100);
  } catch (error) {
    if (generation === cameraGeneration) {
      await stopCamera();
      ui.camera.textContent = error.name === 'NotAllowedError' ? 'Allow camera access in the browser, then try again.' :
        'Could not start the camera or load the model. Check the camera and extracted companion files.';
    }
  } finally {
    if (generation === cameraGeneration) cameraPending = false;
  }
}
ui.tracking.onclick = async () => {
  trackingEnabled = !trackingEnabled;
  ui.tracking.textContent = trackingEnabled ? 'Disable camera' : 'Enable camera';
  await updateCamera();
};
setControls();

