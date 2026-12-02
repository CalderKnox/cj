/**
 * screen / orientation：尺寸、色深、设备像素比。
 */
export function installScreen(g, config, h) {
  const spec = config.screen;
  const Screen = h.defineClass("Screen");

  h.accessors(Screen.prototype, {
    get width() {
      return spec.width;
    },
    get height() {
      return spec.height;
    },
    get availWidth() {
      return spec.availWidth;
    },
    get availHeight() {
      return spec.availHeight;
    },
    get availLeft() {
      return spec.availLeft;
    },
    get availTop() {
      return spec.availTop;
    },
    get colorDepth() {
      return spec.colorDepth;
    },
    get pixelDepth() {
      return spec.pixelDepth;
    },
    get orientation() {
      return orientation;
    },
    get mozOrientation() {
      return spec.orientation.type;
    },
  });

  var orientation = {
    type: spec.orientation.type,
    angle: spec.orientation.angle,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    lock() {
      return Promise.resolve();
    },
    unlock() {},
  };

  for (const key in orientation) {
    if (typeof orientation[key] === "function") {
      h.mark(orientation[key], key);
    }
  }

  const screen = Object.create(Screen.prototype);

  h.windowAccessors({
    get screen() {
      return screen;
    },
    get orientation() {
      return spec.orientation.angle;
    },
  });

  h.define(g, "Screen", Screen, { enumerable: true });
}
