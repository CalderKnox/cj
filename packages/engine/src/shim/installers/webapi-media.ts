import type {
  GuestClass,
  GuestGlobal,
  GuestObject,
  GuestValue,
  HelperBag,
} from "./types.js";

interface MediaTrackState {
  readonly kind: "audio" | "video";
  readonly id: string;
  readonly label: string;
  enabled: boolean;
  readyState: "live" | "ended";
}

interface MediaTrackHandle {
  readonly kind: string;
  readonly id: string;
  readonly readyState: string;
}

interface MediaStreamState {
  readonly id: string;
  tracks: MediaTrackHandle[];
}

interface AudioParamValue {
  value: number;
  readonly defaultValue: number;
  readonly minValue: number;
  readonly maxValue: number;
  setValueAtTime: (this: AudioParamValue) => AudioParamValue;
  linearRampToValueAtTime: (this: AudioParamValue) => AudioParamValue;
  exponentialRampToValueAtTime: (this: AudioParamValue) => AudioParamValue;
  cancelScheduledValues: (this: AudioParamValue) => AudioParamValue;
}

interface AudioNodeValue {
  readonly context: object;
  readonly numberOfInputs: number;
  readonly numberOfOutputs: number;
  readonly channelCount: number;
  readonly gain?: AudioParamValue;
  readonly frequency?: AudioParamValue;
  readonly detune?: AudioParamValue;
  readonly Q?: AudioParamValue;
  readonly type?: string;
  connect: (target: GuestValue) => GuestValue;
  disconnect: () => void;
  start: () => void;
  stop: () => void;
}

interface AudioContextState {
  state: "suspended" | "running" | "closed";
  readonly started: number;
}

interface MediaSourceValue {
  readyState: string;
  sourceBuffers: unknown[];
  duration: number;
  onsourceopen: GuestValue;
  onsourceended: GuestValue;
  onsourceclose: GuestValue;
}

/**
 * Media / Audio / MediaSource 形状补环境（作为 webapi installer 的 helpers
 * 注入 guest）。
 */
export function webapiDefineMediaStreams(g: GuestGlobal, h: HelperBag) {
  const trackState = new WeakMap<object, MediaTrackState>();
  const streamState = new WeakMap<object, MediaStreamState>();

  if (typeof g.MediaStreamTrack !== "function") {
    function MediaStreamTrack(this: GuestObject, kind?: GuestValue) {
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
        return trackOf(this).kind;
      },
      get id() {
        return trackOf(this).id;
      },
      get label() {
        return trackOf(this).label;
      },
      get enabled() {
        return trackOf(this).enabled;
      },
      set enabled(value) {
        trackOf(this).enabled = Boolean(value);
      },
      get readyState() {
        return trackOf(this).readyState;
      },
      get muted() {
        return false;
      },
    });
    h.methods(MediaStreamTrack.prototype, {
      stop() {
        trackOf(this).readyState = "ended";
      },
      clone() {
        // SAFETY: MediaStreamTrack is a constructor function in guest execution.
        return new (MediaStreamTrack as GuestClass)(trackOf(this).kind);
      },
    });
    h.tag(MediaStreamTrack.prototype, "MediaStreamTrack");
    h.mark(MediaStreamTrack, "MediaStreamTrack");
    h.define(g, "MediaStreamTrack", MediaStreamTrack, { enumerable: true });
  }

  if (typeof g.MediaStream !== "function") {
    function MediaStream(this: GuestObject, tracks?: GuestValue) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MediaStream': Please use the 'new' operator."
        );
      }
      const list = mediaTracks(tracks);
      streamState.set(this, {
        id: "stream-" + Math.floor(h.mathRandom() * 1e9).toString(36),
        tracks: list,
      });
    }

    h.accessors(MediaStream.prototype, {
      get id() {
        return streamOf(this).id;
      },
      get active() {
        return streamOf(this).tracks.some(
          (track) => track.readyState === "live"
        );
      },
    });
    h.methods(MediaStream.prototype, {
      getTracks() {
        return streamOf(this).tracks.slice();
      },
      getAudioTracks() {
        return streamOf(this).tracks.filter((track) => track.kind === "audio");
      },
      getVideoTracks() {
        return streamOf(this).tracks.filter((track) => track.kind === "video");
      },
      getTrackById(this: GuestObject, id: GuestValue) {
        return streamOf(this).tracks.find((track) => track.id === id) || null;
      },
      addTrack(this: GuestObject, track: MediaTrackHandle) {
        streamOf(this).tracks.push(track);
      },
      removeTrack(this: GuestObject, track: MediaTrackHandle) {
        const state = streamOf(this);
        state.tracks = state.tracks.filter((entry) => entry !== track);
      },
      clone() {
        // SAFETY: MediaStream is a constructor function in guest execution.
        return new (MediaStream as GuestClass)(streamOf(this).tracks.slice());
      },
    });
    h.tag(MediaStream.prototype, "MediaStream");
    h.mark(MediaStream, "MediaStream");
    h.define(g, "MediaStream", MediaStream, { enumerable: true });
  }

  function trackOf(track: GuestObject) {
    const state = trackStateFor(track);

    if (!state) {
      throw new TypeError("unregistered MediaStreamTrack");
    }

    return state;
  }

  function trackStateFor(track: GuestObject) {
    return trackState.get(track);
  }

  function streamOf(stream: GuestObject) {
    const state = streamStateFor(stream);

    if (!state) {
      throw new TypeError("unregistered MediaStream");
    }

    return state;
  }

  function streamStateFor(stream: GuestObject) {
    return streamState.get(stream);
  }

  function mediaTracks(value: GuestValue) {
    return Array.isArray(value) ? value.filter(isMediaTrackHandle) : [];
  }

  function isMediaTrackHandle(value: unknown): value is MediaTrackHandle {
    return (
      value !== null &&
      typeof value === "object" &&
      typeof Reflect.get(value, "kind") === "string" &&
      typeof Reflect.get(value, "id") === "string" &&
      typeof Reflect.get(value, "readyState") === "string"
    );
  }
}

/** 在 guest 中补上 AudioContext 及常用音频节点 / 参数形状。 */
export function webapiDefineAudioContext(g: GuestGlobal, h: HelperBag) {
  const audioState = new WeakMap<object, AudioContextState>();

  if (typeof g.AudioContext !== "function") {
    const createParam: (value: number) => AudioParamValue = (value) => {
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
    };

    const createNode: (context: GuestObject, type: string) => AudioNodeValue = (
      context,
      type
    ) => {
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
        connect(target: GuestValue) {
          return target;
        },
        disconnect() {},
        start() {},
        stop() {},
      };
    };

    function AudioContext(this: GuestObject) {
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
        return Math.max(0, (h.now() - audioOf(this).started) / 1000);
      },
      get sampleRate() {
        return 48_000;
      },
      get state() {
        return audioOf(this).state;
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
        audioOf(this).state = "running";
        return Promise.resolve();
      },
      suspend() {
        audioOf(this).state = "suspended";
        return Promise.resolve();
      },
      close() {
        audioOf(this).state = "closed";
        return Promise.resolve();
      },
    });
    h.tag(AudioContext.prototype, "AudioContext");
    h.mark(AudioContext, "AudioContext");
    h.define(g, "AudioContext", AudioContext, { enumerable: true });
    h.define(g, "webkitAudioContext", AudioContext, { enumerable: true });
  }

  function audioOf(context: GuestObject) {
    const state = audioStateOf(context);

    if (!state) {
      throw new TypeError("unregistered AudioContext");
    }

    return state;
  }

  function audioStateOf(context: GuestObject) {
    return audioState.get(context);
  }
}

/** 在 guest 中补上 MediaSource 形状，不支持时按规范抛错。 */
export function webapiDefineMediaSource(g: GuestGlobal, h: HelperBag) {
  if (typeof g.MediaSource !== "function") {
    const mediaSourceState = new WeakMap<object, MediaSourceValue>();

    function mediaSourceOf(source: GuestObject) {
      const state = mediaSourceState.get(source);

      if (!state) {
        throw new TypeError("Illegal invocation");
      }

      return state;
    }

    function MediaSource(this: GuestObject) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MediaSource': Please use the 'new' operator."
        );
      }
      mediaSourceState.set(this, {
        readyState: "closed",
        sourceBuffers: [],
        duration: Number.NaN,
        onsourceopen: null,
        onsourceended: null,
        onsourceclose: null,
      });
    }

    h.accessors(MediaSource.prototype, {
      get readyState() {
        return mediaSourceOf(this).readyState;
      },
      get sourceBuffers() {
        return mediaSourceOf(this).sourceBuffers;
      },
      get duration() {
        return mediaSourceOf(this).duration;
      },
      set duration(value: GuestValue) {
        mediaSourceOf(this).duration = Number(value);
      },
      get onsourceopen() {
        return mediaSourceOf(this).onsourceopen;
      },
      set onsourceopen(value: GuestValue) {
        mediaSourceOf(this).onsourceopen = value;
      },
      get onsourceended() {
        return mediaSourceOf(this).onsourceended;
      },
      set onsourceended(value: GuestValue) {
        mediaSourceOf(this).onsourceended = value;
      },
      get onsourceclose() {
        return mediaSourceOf(this).onsourceclose;
      },
      set onsourceclose(value: GuestValue) {
        mediaSourceOf(this).onsourceclose = value;
      },
    });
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
