import { VonageVideoClient } from '@vonage/video-connector';
import { createEffectProcessor } from './effects.js';

const activeConnectors = new Map();

const TARGET_WIDTH = 640;
const TARGET_HEIGHT = 480;
const TARGET_FPS = 15;
const SAMPLE_RATE = 16000;
const CHANNELS = 1;

export async function startConnector({
  applicationId,
  sessionId,
  token,
  videoEffect = 'ascii-green',
  audioEffect = 'mute',
}) {
  if (activeConnectors.has(sessionId)) {
    const existing = activeConnectors.get(sessionId);
    existing.videoEffect = videoEffect;
    existing.audioEffect = audioEffect;
    return { alreadyRunning: true, videoEffect, audioEffect };
  }

  const client = new VonageVideoClient();
  const processor = createEffectProcessor();

  const state = {
    client,
    sessionId,
    videoEffect,
    audioEffect,
    publisher: null,
    subscribedStreamId: null,
  };

  // VERIFY SDK SIGNATURE against node_modules/@vonage/video-connector/*.d.ts
  await client.connect(applicationId, sessionId, token, {
    sessionSettings: {
      av: {
        videoPublisher: {
          resolution: { width: TARGET_WIDTH, height: TARGET_HEIGHT },
          fps: TARGET_FPS,
          format: 'RGB24',
        },
        audioPublisher: {
          sampleRate: SAMPLE_RATE,
          numberOfChannels: CHANNELS,
        },
        audioSubscribersMix: {
          sampleRate: SAMPLE_RATE,
          numberOfChannels: CHANNELS,
        },
      },
    },

    onStreamReceived: async (session, stream) => {
      // Never subscribe to our own published stream
      if (stream.connection?.data === 'video-connector') return;
      if (state.publisher && stream.id === state.publisher.stream?.id) return;

      // For a 1-on-1 mirror demo, lock onto the first human stream
      if (state.subscribedStreamId) return;
      state.subscribedStreamId = stream.id;

      console.log(`[Connector] Subscribing to stream ${stream.id}`);

      // VERIFY SDK SIGNATURE: subscribe options & onVideoFrame callback shape
      await client.subscribe(stream, {
        hasAudio: true,
        hasVideo: true,
        video: {
          preferredResolution: { width: TARGET_WIDTH, height: TARGET_HEIGHT },
          preferredFrameRate: TARGET_FPS,
          format: 'RGB24',
        },
        onVideoFrame: (subscriber, frame) => {
          try {
            const width = frame.width ?? frame.resolution?.width ?? TARGET_WIDTH;
            const height = frame.height ?? frame.resolution?.height ?? TARGET_HEIGHT;
            const rawBuffer = frame.data ?? frame.frameBuffer;

            const processed = processor.processVideoFrame(
              rawBuffer,
              width,
              height,
              state.videoEffect
            );

            // VERIFY SDK SIGNATURE: outbound video frame push method
            client.addVideoFrame({
              data: processed,
              width,
              height,
              format: 'RGB24',
            });
          } catch (err) {
            console.error('[Connector] Video frame processing error:', err);
          }
        },
      });
    },

    onStreamDropped: (session, stream) => {
      if (state.subscribedStreamId === stream.id) {
        console.log(`[Connector] Source stream dropped: ${stream.id}`);
        state.subscribedStreamId = null;
      }
    },

    onAudioData: (session, audioData) => {
      try {
        const rawSamples = audioData.sampleBuffer ?? audioData.data;
        const rate = audioData.sampleRate ?? SAMPLE_RATE;

        const processed = processor.processAudioSamples(
          rawSamples,
          rate,
          state.audioEffect
        );

        if (!processed) return;

        // VERIFY SDK SIGNATURE: outbound audio push method
        client.addAudio({
          sampleBuffer: processed,
          sampleRate: rate,
          numberOfChannels: audioData.numberOfChannels ?? CHANNELS,
          numberOfFrames: processed.length / (audioData.numberOfChannels ?? CHANNELS),
        });
      } catch (err) {
        console.error('[Connector] Audio processing error:', err);
      }
    },

    onError: (session, description, code) => {
      console.error(`[Connector] Session error (${code}): ${description}`);
    },
  });

  state.publisher = await client.publish({ hasAudio: true, hasVideo: true });
  activeConnectors.set(sessionId, state);

  console.log(`[Connector] Joined & publishing to session ${sessionId}`);
  return { alreadyRunning: false, videoEffect, audioEffect };
}

export function updateEffects(sessionId, { videoEffect, audioEffect }) {
  const state = activeConnectors.get(sessionId);
  if (!state) return null;

  if (videoEffect) state.videoEffect = videoEffect;
  if (audioEffect) state.audioEffect = audioEffect;

  return {
    videoEffect: state.videoEffect,
    audioEffect: state.audioEffect,
  };
}

export async function stopConnector(sessionId) {
  const state = activeConnectors.get(sessionId);
  if (!state) return false;

  activeConnectors.delete(sessionId);
  try {
    await state.client.unpublish();
    await state.client.disconnect();
    console.log(`[Connector] Disconnected from session ${sessionId}`);
  } catch (err) {
    console.error('[Connector] Error while stopping:', err);
  }
  return true;
}

export async function stopAllConnectors() {
  const stops = [...activeConnectors.keys()].map((sessionId) => stopConnector(sessionId));
  await Promise.allSettled(stops);
}