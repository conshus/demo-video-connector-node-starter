import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { Vonage } from '@vonage/server-sdk';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  startConnector,
  stopConnector,
  updateEffects,
  stopAllConnectors,
} from './connector.js';
import { VIDEO_EFFECTS, AUDIO_EFFECTS } from './effects.js';

// Reconstruct __dirname for ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const codespaceUrl = process.env.CODESPACE_URL;

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Check for required env vars
if (!process.env.VONAGE_APPLICATION_ID || !process.env.VONAGE_PRIVATE_KEY || !process.env.FAL_KEY) {
  console.error("Missing required environment variables. Please check your .env file.");
  process.exit(1);
}

// Initialize Vonage SDK
const vonage = new Vonage({
  applicationId: process.env.VONAGE_APPLICATION_ID,
  privateKey: process.env.VONAGE_PRIVATE_KEY
});

// In-memory store for room sessions (for hackathon simplicity)
const roomToSessionIdDictionary = {};

// Endpoint to generate/retrieve Vonage Sessions and Tokens
app.get('/room/:name', async (req, res) => {
  const roomName = req.params.name;

  try {
    let sessionId = roomToSessionIdDictionary[roomName];
    if (!sessionId) {
      const session = await vonage.video.createSession({ mediaMode: 'routed' });
      sessionId = session.sessionId;
      roomToSessionIdDictionary[roomName] = sessionId;
    }

    const token = vonage.video.generateClientToken(sessionId, {
      role: 'publisher',
      data: 'browser-user',
    });

    res.json({
      applicationId: process.env.VONAGE_APPLICATION_ID,
      sessionId,
      token,
    });
  } catch (err) {
    console.error('Error generating session:', err);
    res.status(500).json({ error: 'Error generating Vonage session' });
  }
});

// Redirect /session to a specific room named "session"
app.get('/session', function (req, res) {
  res.redirect('/room/session');
});


// Join the Video Connector as a server-side participant
app.post('/api/connector/start', async (req, res) => {
  const { sessionId, videoEffect = 'ascii-green', audioEffect = 'mute' } = req.body;
  if (!sessionId) {
    return res.status(400).json({ error: 'sessionId is required' });
  }

  try {
    const connectorToken = vonage.video.generateClientToken(sessionId, {
      role: 'publisher',
      data: 'video-connector',
    });

    const result = await startConnector({
      applicationId: process.env.VONAGE_APPLICATION_ID,
      sessionId,
      token: connectorToken,
      videoEffect,
      audioEffect,
    });

    res.json({ status: 'connected', ...result });
  } catch (err) {
    console.error('Failed to start Video Connector:', err);
    res.status(500).json({ error: 'Failed to start Video Connector', details: err.message });
  }
});

// Switch video/audio effects in real time without reconnecting
app.post('/api/connector/effects', (req, res) => {
  const { sessionId, videoEffect, audioEffect } = req.body;

  if (videoEffect && !VIDEO_EFFECTS.includes(videoEffect)) {
    return res.status(400).json({ error: `Invalid videoEffect: ${videoEffect}` });
  }
  if (audioEffect && !AUDIO_EFFECTS.includes(audioEffect)) {
    return res.status(400).json({ error: `Invalid audioEffect: ${audioEffect}` });
  }

  const updated = updateEffects(sessionId, { videoEffect, audioEffect });
  if (!updated) {
    return res.status(404).json({ error: 'No active Video Connector for this session' });
  }

  res.json(updated);
});

// Disconnect the Video Connector
app.post('/api/connector/stop', async (req, res) => {
  const { sessionId } = req.body;
  if (!sessionId) {
    return res.status(400).json({ error: 'sessionId is required' });
  }

  await stopConnector(sessionId);
  res.json({ status: 'disconnected' });
});

const server = app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});

// Clean up server-side participants on Ctrl+C or `node --watch` reload
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await stopAllConnectors();
    server.close(() => process.exit(0));
  });
}