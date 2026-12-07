/**
 * Media / Audio / MediaSource 形状补环境（作为 webapi installer 的 helpers
 * 注入 guest）。
 */

export function webapiDefineMediaStreams(g, h) {
  if (typeof g.MediaStreamTrack !== "function") {
    const trackState = new WeakMap();

    function MediaStreamTrack(kind) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MediaStreamTrack': Please use the 'new' operator."
        );
      }
      trackState.set(this, {
        kind: kind === "video" ? "video" : "audio",
        id: "track-" + Math.floor(h.mathRandom() * 1e9).toString(36),
        label: "MediaStreamTrack",
        enabled: true,
        readyState: "live",
      });
    }

    h.accessors(MediaStreamTrack.prototype, {
      get kind() {
        return trackState.get(this).kind;
      },
      get id() {
        return trackState.get(this).id;
      },
      get label() {
        return trackState.get(this).label;
      },
      get enabled() {
        return trackState.get(this).enabled;
      },
      set enabled(value) {
        trackState.get(this).enabled = Boolean(value);
      },
      get readyState() {
        return trackState.get(this).readyState;
      },
      get muted() {
        return false;
      },
    });
    h.methods(MediaStreamTrack.prototype, {
      stop() {
        trackState.get(this).readyState = "ended";
      },
      clone() {
        return new MediaStreamTrack(trackState.get(this).kind);
      },
    });
    h.tag(MediaStreamTrack.prototype, "MediaStreamTrack");
    h.mark(MediaStreamTrack, "MediaStreamTrack");
    h.define(g, "MediaStreamTrack", MediaStreamTrack, { enumerable: true });
  }

  if (typeof g.MediaStream !== "function") {
    const streamState = new WeakMap();

    function MediaStream(tracks) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MediaStream': Please use the 'new' operator."
        );
      }
      const list = Array.isArray(tracks) ? tracks.slice() : [];
      streamState.set(this, {
        id: "stream-" + Math.floor(h.mathRandom() * 1e9).toString(36),
        tracks: list,
      });
    }

    h.accessors(MediaStream.prototype, {
      get id() {
        return streamState.get(this).id;
      },
      get active() {
        return streamState
          .get(this)
          .tracks.some((track) => track.readyState === "live");
      },
    });
    h.methods(MediaStream.prototype, {
      getTracks() {
        return streamState.get(this).tracks.slice();
      },
      getAudioTracks() {
        return streamState
          .get(this)
          .tracks.filter((track) => track.kind === "audio");
      },
      getVideoTracks() {
        return streamState
          .get(this)
          .tracks.filter((track) => track.kind === "video");
      },
      getTrackById(id) {
        return (
          streamState.get(this).tracks.find((track) => track.id === id) || null
        );
      },
      addTrack(track) {
        streamState.get(this).tracks.push(track);
      },
      removeTrack(track) {
        const state = streamState.get(this);
        state.tracks = state.tracks.filter((entry) => entry !== track);
      },
      clone() {
        return new MediaStream(streamState.get(this).tracks.slice());
      },
    });
    h.tag(MediaStream.prototype, "MediaStream");
    h.mark(MediaStream, "MediaStream");
    h.define(g, "MediaStream", MediaStream, { enumerable: true });
  }
}

/** 在 guest 中补上 AudioContext 及常用音频节点 / 参数形状。 */
export function webapiDefineAudioContext(g, h) {
  if (typeof g.AudioContext !== "function") {
    const audioState = new WeakMap();

    function createParam(value) {
      return {
        value,
        defaultValue: value,
        minValue: -3.4e38,
        maxValue: 3.4e38,
        setValueAtTime() {
          return this;
        },
        linearRampToValueAtTime() {
          return this;
        },
        exponentialRampToValueAtTime() {
          return this;
        },
        cancelScheduledValues() {
          return this;
        },
      };
    }

    function createNode(context, type) {
      return {
        context,
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        gain: type === "gain" ? createParam(1) : undefined,
        frequency:
          type === "oscillator" || type === "filter"
            ? createParam(440)
            : undefined,
        detune: type === "oscillator" ? createParam(0) : undefined,
        Q: type === "filter" ? createParam(1) : undefined,
        type:
          type === "oscillator"
            ? "sine"
            : type === "filter"
              ? "lowpass"
              : undefined,
        connect(target) {
          return target;
        },
        disconnect() {},
        start() {},
        stop() {},
      };
    }

    function AudioContext() {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'AudioContext': Please use the 'new' operator."
        );
      }
      const now = h.now();
      audioState.set(this, { state: "suspended", started: now });
    }

    h.accessors(AudioContext.prototype, {
      get currentTime() {
        return Math.max(0, (h.now() - audioState.get(this).started) / 1000);
      },
      get sampleRate() {
        return 48_000;
      },
      get state() {
        return audioState.get(this).state;
      },
      get baseLatency() {
        return 0.01;
      },
      get outputLatency() {
        return 0.02;
      },
      get destination() {
        return createNode(this, "destination");
      },
      get listener() {
        return {
          positionX: createParam(0),
          positionY: createParam(0),
          positionZ: createParam(0),
        };
      },
    });
    h.methods(AudioContext.prototype, {
      createGain() {
        return createNode(this, "gain");
      },
      createOscillator() {
        return createNode(this, "oscillator");
      },
      createBiquadFilter() {
        return createNode(this, "filter");
      },
      createAnalyser() {
        return createNode(this, "analyser");
      },
      createDynamicsCompressor() {
        return createNode(this, "compressor");
      },
      createBufferSource() {
        return createNode(this, "buffer");
      },
      createMediaElementSource() {
        return createNode(this, "media");
      },
      createMediaStreamSource() {
        return createNode(this, "media");
      },
      createMediaStreamDestination() {
        return createNode(this, "destination");
      },
      decodeAudioData() {
        return Promise.resolve(new ArrayBuffer(0));
      },
      resume() {
        audioState.get(this).state = "running";
        return Promise.resolve();
      },
      suspend() {
        audioState.get(this).state = "suspended";
        return Promise.resolve();
      },
      close() {
        audioState.get(this).state = "closed";
        return Promise.resolve();
      },
    });
    h.tag(AudioContext.prototype, "AudioContext");
    h.mark(AudioContext, "AudioContext");
    h.define(g, "AudioContext", AudioContext, { enumerable: true });
    h.define(g, "webkitAudioContext", AudioContext, { enumerable: true });
  }
}

/** 在 guest 中补上 MediaSource 形状，不支持时按规范抛错。 */
export function webapiDefineMediaSource(g, h) {
  if (typeof g.MediaSource !== "function") {
    function MediaSource() {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MediaSource': Please use the 'new' operator."
        );
      }
      this.readyState = "closed";
      this.sourceBuffers = [];
      this.duration = Number.NaN;
      this.onsourceopen = null;
      this.onsourceended = null;
      this.onsourceclose = null;
    }

    h.methods(MediaSource.prototype, {
      addSourceBuffer() {
        throw new TypeError("NotSupportedError: MediaSource is unavailable");
      },
      removeSourceBuffer() {},
      endOfStream() {},
      setLiveSeekableRange() {},
      clearLiveSeekableRange() {},
    });
    h.define(
      MediaSource,
      "isTypeSupported",
      h.mark(() => {
        return false;
      }, "isTypeSupported"),
      { writable: true, enumerable: true, configurable: true }
    );
    h.tag(MediaSource.prototype, "MediaSource");
    h.mark(MediaSource, "MediaSource");
    h.define(g, "MediaSource", MediaSource, { enumerable: true });
  }
}
