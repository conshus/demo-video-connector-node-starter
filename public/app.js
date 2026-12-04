const ui = {
  roomName: document.getElementById('roomName'),
  joinBtn: document.getElementById('joinBtn'),
  connectorBtn: document.getElementById('connectorBtn'),
  statusMsg: document.getElementById('statusMsg'),
  connectorContainer: document.getElementById('connector'),
  connectorPlaceholder: document.getElementById('connectorPlaceholder'),
  effectBtns: document.querySelectorAll('.effect-btn'),
};

let session = null;
let publisher = null;
let currentSessionId = null;
let isJoined = false;
let isConnectorActive = false;
let selectedVideoEffect = 'ascii-green';
let selectedAudioEffect = 'mute';

function setStatus(msg, isError = false) {
  ui.statusMsg.textContent = msg;
  ui.statusMsg.style.color = isError ? '#ff4757' : '#00ff88';
}

function setEffectButtonsEnabled(enabled) {
  ui.effectBtns.forEach((btn) => {
    btn.disabled = !enabled;
  });
}

// 1. Join / Leave Vonage Video Session
ui.joinBtn.addEventListener('click', async () => {
  if (isJoined) {
    await leaveSession();
    return;
  }

  const room = ui.roomName.value.trim() || 'ascii-lab';
  ui.joinBtn.disabled = true;
  setStatus(`Joining room "${room}"...`);

  try {
    const res = await fetch(`/room/${encodeURIComponent(room)}`);
    if (!res.ok) throw new Error('Failed to fetch session credentials');
    const { applicationId, sessionId, token } = await res.json();

    currentSessionId = sessionId;
    session = OT.initSession(applicationId, sessionId);

    session.on('streamCreated', (event) => {
      const isConnectorStream = event.stream.connection?.data === 'video-connector';
      if (isConnectorStream) {
        ui.connectorPlaceholder.style.display = 'none';
      }

      session.subscribe(
        event.stream,
        'connector',
        { insertMode: 'append', width: '100%', height: '100%' },
        (err) => {
          if (err) setStatus(`Subscribe error: ${err.message}`, true);
        }
      );
    });

    session.on('streamDestroyed', (event) => {
      if (event.stream.connection?.data === 'video-connector') {
        ui.connectorPlaceholder.style.display = 'block';
      }
    });

    await new Promise((resolve, reject) => {
      session.connect(token, (err) => (err ? reject(err) : resolve()));
    });

    publisher = OT.initPublisher('publisher', {
      insertMode: 'append',
      width: '100%',
      height: '100%',
      resolution: '640x480',
      frameRate: 15,
    });

    await new Promise((resolve, reject) => {
      session.publish(publisher, (err) => (err ? reject(err) : resolve()));
    });

    isJoined = true;
    ui.joinBtn.textContent = 'Leave Room';
    ui.joinBtn.classList.add('danger');
    ui.joinBtn.disabled = false;
    ui.roomName.disabled = true;
    ui.connectorBtn.disabled = false;
    setStatus('Camera live. Click "Start Video Connector" to launch the server participant.');
  } catch (err) {
    console.error(err);
    setStatus(`Error: ${err.message}`, true);
    ui.joinBtn.disabled = false;
  }
});

async function leaveSession() {
  if (isConnectorActive) {
    await toggleConnector();
  }

  if (publisher && session) {
    session.unpublish(publisher);
    publisher.destroy();
    publisher = null;
  }

  if (session) {
    session.disconnect();
    session = null;
  }

  currentSessionId = null;
  isJoined = false;
  ui.joinBtn.textContent = 'Start Camera & Join';
  ui.joinBtn.classList.remove('danger');
  ui.roomName.disabled = false;
  ui.connectorBtn.disabled = true;
  ui.connectorPlaceholder.style.display = 'block';
  setStatus('Disconnected.');
}

// 2. Start / Stop Server-Side Video Connector
ui.connectorBtn.addEventListener('click', toggleConnector);

async function toggleConnector() {
  if (!currentSessionId) return;
  ui.connectorBtn.disabled = true;

  try {
    if (isConnectorActive) {
      await fetch('/api/connector/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: currentSessionId }),
      });

      isConnectorActive = false;
      ui.connectorBtn.textContent = 'Start Video Connector';
      ui.connectorBtn.classList.remove('danger');
      setEffectButtonsEnabled(false);
      setStatus('Video Connector stopped.');
    } else {
      setStatus('Connecting server-side Video Connector...');
      const res = await fetch('/api/connector/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: currentSessionId,
          videoEffect: selectedVideoEffect,
          audioEffect: selectedAudioEffect,
        }),
      });

      if (!res.ok) {
        const errData = await res.json();
        throw new Error(errData.details || errData.error || 'Connector failed to start');
      }

      isConnectorActive = true;
      ui.connectorBtn.textContent = 'Stop Video Connector';
      ui.connectorBtn.classList.add('danger');
      setEffectButtonsEnabled(true);
      setStatus('Video Connector active! Try switching effects below.');
    }
  } catch (err) {
    console.error(err);
    setStatus(`Connector error: ${err.message}`, true);
  } finally {
    ui.connectorBtn.disabled = false;
  }
}

// 3. Live Effect Switcher Buttons
ui.effectBtns.forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!isConnectorActive || !currentSessionId) return;

    const type = btn.dataset.type;
    const effect = btn.dataset.effect;

    if (type === 'video') selectedVideoEffect = effect;
    if (type === 'audio') selectedAudioEffect = effect;

    // Update active button state within this group
    document
      .querySelectorAll(`.effect-btn[data-type="${type}"]`)
      .forEach((b) => b.classList.toggle('active', b === btn));

    try {
      const res = await fetch('/api/connector/effects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: currentSessionId,
          videoEffect: selectedVideoEffect,
          audioEffect: selectedAudioEffect,
        }),
      });
      if (!res.ok) throw new Error('Failed to update effect');
      setStatus(`Active effects — Video: ${selectedVideoEffect} | Audio: ${selectedAudioEffect}`);
    } catch (err) {
      setStatus(`Effect update failed: ${err.message}`, true);
    }
  });
});

// Clean up if user closes the tab while connector is running
window.addEventListener('beforeunload', () => {
  if (isConnectorActive && currentSessionId) {
    navigator.sendBeacon(
      '/api/connector/stop',
      new Blob([JSON.stringify({ sessionId: currentSessionId })], { type: 'application/json' })
    );
  }
});
