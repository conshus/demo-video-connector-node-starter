import { VonageVideoClient } from '@vonage/video-connector';
import { createEffectProcessor } from './effects.js';

// Per @vonage/video-connector docs: only one VonageVideoClient instance per Node.js process.
const client = new VonageVideoClient();

const TARGET_WIDTH = 640;
const TARGET_HEIGHT = 480;
const TARGET_FPS = 15;
const SAMPLE_RATE = 16000;
const CHANNELS = 1;

let activeState = null;

export async function startConnector({
  applicationId,
  sessionId,
  token,
  videoEffect = 'ascii-green',
  audioEffect = 'mute',
}) {
  // Already connected to this exact session: just update effects
  if (activeState && activeState.sessionId === sessionId && client.isConnected()) {
    activeState.videoEffect = videoEffect;
    activeState.audioEffect = audioEffect;
    client.clearMediaBuffers();
    return { alreadyRunning: true, videoEffect, audioEffect };
  }

  // If connected to a different room, disconnect cleanly before reconnecting
  if (activeState || client.isConnected()) {
    await stopAllConnectors();
  }

  const processor = createEffectProcessor(TARGET_WIDTH, TARGET_HEIGHT);

  const state = {
    sessionId,
    videoEffect,
    audioEffect,
    publisher: null,
    subscribedStream: null,
    readyForAudio: false,
  };
  activeState = state;

  try {
    await client.connect(applicationId, sessionId, token, {
      sessionSettings: {
        av: {
          videoPublisher: {
            width: TARGET_WIDTH,
            height: TARGET_HEIGHT,
            fps: TARGET_FPS,
            format: 'YUV420P',
          },
          audioPublisher: {
            sampleRate: SAMPLE_RATE,
            channels: CHANNELS,
          },
          audioSubscribersMix: {
            sampleRate: SAMPLE_RATE,
            channels: CHANNELS,
          },
        },
        logging: {
          level: 'WARN',
        },
      },

      onReadyForAudio: () => {
        state.readyForAudio = true;
      },

      onStreamReceived: async (session, stream) => {
        // Never subscribe to our own published stream
        const myConnectionId = client.getConnection()?.connectionId;
        if (
          stream.connection?.connectionId === myConnectionId ||
          stream.connection?.data === 'video-connector' ||
          stream.streamId === state.publisher?.stream?.streamId
        ) {
          return;
        }

        // Lock onto the first human participant for this mirror demo
        if (state.subscribedStream) return;
        state.subscribedStream = stream;

        console.log(`[Connector] Subscribing to stream ${stream.streamId}`);

        try {
          await client.subscribe(stream, {
            settings: {
              subscribeToAudio: true,
              subscribeToVideo: true,
              videoSettings: {
                preferredResolution: { width: TARGET_WIDTH, height: TARGET_HEIGHT },
                preferredFrameRate: TARGET_FPS,
              },
            },
            onRenderFrame: (subscriber, frame) => {
              if (!client.isPublishing()) return;

              try {
                const processedData = processor.processVideoFrame(frame, state.videoEffect);
                client.addVideo({
                  data: processedData,
                  width: TARGET_WIDTH,
                  height: TARGET_HEIGHT,
                  format: 'YUV420P',
                });
              } catch (err) {
                console.error('[Connector] Video frame error:', err);
              }
            },
            onError: (subscriber, description, code) => {
              console.error(`[Connector] Subscriber error (${code}): ${description}`);
            },
            onDisconnected: () => {
              if (state.subscribedStream?.streamId === stream.streamId) {
                state.subscribedStream = null;
              }
            },
          });
        } catch (err) {
          console.error('[Connector] Failed to subscribe:', err);
          state.subscribedStream = null;
        }
      },

      onStreamDropped: (session, stream) => {
        if (state.subscribedStream?.streamId === stream.streamId) {
          console.log(`[Connector] Source stream dropped: ${stream.streamId}`);
          state.subscribedStream = null;
        }
      },

      onAudioData: (session, audioData) => {
        if (!state.readyForAudio || !client.isPublishing()) return;

        try {
          const processedBuffer = processor.processAudioSamples(audioData, state.audioEffect);
          if (!processedBuffer) return;

          client.addAudio({
            data: processedBuffer,
            sampleRate: audioData.sampleRate,
            numberOfChannels: audioData.numberOfChannels,
            numberOfFrames: audioData.numberOfFrames,
          });
        } catch (err) {
          console.error('[Connector] Audio processing error:', err);
        }
      },

      onError: (session, description, code) => {
        console.error(`[Connector] Session error (${code}): ${description}`);
      },

      onDisconnected: () => {
        state.readyForAudio = false;
        state.subscribedStream = null;
        state.publisher = null;
        if (activeState === state) activeState = null;
      },
    });

    state.publisher = await client.publish({
      settings: {
        name: 'ASCII Video Connector',
        hasAudio: true,
        hasVideo: true,
        audioSettings: {
          enableStereoMode: false,
        },
      },
      onError: (publisher, description, code) => {
        console.error(`[Connector] Publisher error (${code}): ${description}`);
      },
      onStreamDestroyed: () => {
        console.log('[Connector] Publisher stream destroyed');
        state.publisher = null;
      },
    });

    console.log(`[Connector] Joined & publishing to session ${sessionId}`);
    return { alreadyRunning: false, videoEffect, audioEffect };
  } catch (err) {
    await stopAllConnectors();
    throw err;
  }
}

export function updateEffects(sessionId, { videoEffect, audioEffect }) {
  if (!activeState || activeState.sessionId !== sessionId) return null;

  if (videoEffect) activeState.videoEffect = videoEffect;
  if (audioEffect) activeState.audioEffect = audioEffect;

  // Flush queued audio/video so the newly selected effect appears immediately
  if (client.isConnected()) {
    client.clearMediaBuffers();
  }

  return {
    videoEffect: activeState.videoEffect,
    audioEffect: activeState.audioEffect,
  };
}

export async function stopConnector(sessionId) {
  if (!activeState || activeState.sessionId !== sessionId) return false;
  await stopAllConnectors();
  return true;
}

export async function stopAllConnectors() {
  const state = activeState;
  activeState = null;

  if (state) {
    state.readyForAudio = false;
  }

  try {
    if (state?.subscribedStream && client.isConnected()) {
      await client.unsubscribe(state.subscribedStream);
    }
  } catch (err) {
    console.error('[Connector] Unsubscribe error:', err);
  }

  try {
    if (client.isPublishing()) {
      await client.unpublish();
    }
  } catch (err) {
    console.error('[Connector] Unpublish error:', err);
  }

  try {
    if (client.isConnected()) {
      await client.disconnect();
      console.log(`[Connector] Disconnected from session ${state?.sessionId ?? 'active'}`);
    }
  } catch (err) {
    console.error('[Connector] Disconnect error:', err);
  }

  return true;
}