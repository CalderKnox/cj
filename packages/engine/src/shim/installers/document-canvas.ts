import type { GuestGlobal, GuestClass, HelperBag } from "./types.js";

/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- guest Canvas API shims accept and expose arbitrary realm values */
/**
 * Canvas 2D / WebGL / ImageData 补环境（作为 document installer 的 helpers
 * 注入 guest）。拆成多个函数以保持单函数复杂度与体积可控。
 */

interface CanvasImageState {
  readonly width: number;
  readonly height: number;
  readonly data: unknown;
}

interface Canvas2DState {
  canvas?: object;
  [key: string]: unknown;
}

interface CanvasElementState {
  canvasWidth?: number;
  canvasHeight?: number;
}

/** Context shared with the document installer and Canvas helpers. */
interface CanvasInstallerContext {
  readonly h: HelperBag;
  readonly g: GuestGlobal;
  elementClasses: Record<string, GuestClass> | null;
  canvasImageData?: GuestClass;
  canvasImageWords?: WeakMap<object, CanvasImageState>;
  canvasCreateImageData?: (
    width: number,
    height: number,
    data?: unknown
  ) => object;
  canvas2D?: GuestClass;
  canvas2DState?: WeakMap<object, Canvas2DState>;
  canvas2DDefaults?: Record<string, unknown>;
  canvasWebGL?: GuestClass;
}

declare function documentElementState(
  ctx: CanvasInstallerContext,
  element: object
): CanvasElementState;

/** Define ImageData and install the 2D / WebGL Canvas subclasses. */
export function documentDefineCanvasClasses(ctx: CanvasInstallerContext) {
  const { h, g } = ctx;
  const Canvas = ctx.elementClasses && ctx.elementClasses.CANVAS;

  if (!Canvas) {
    return;
  }

  const ImageData = h.defineClass("ImageData");
  const imageWords = new WeakMap();

  ctx.canvasImageData = ImageData;
  ctx.canvasImageWords = imageWords;
  ctx.canvasCreateImageData = function canvasCreateImageData(
    width,
    height,
    data
  ) {
    const image = Object.create(ImageData.prototype);
    imageWords.set(image, {
      width: Number(width) || 0,
      height: Number(height) || 0,
      data: data || new Uint8ClampedArray(Math.max(0, width * height * 4)),
    });
    return image;
  };

  h.accessors(ImageData.prototype, {
    get width() {
      return imageWords.get(this).width;
    },
    get height() {
      return imageWords.get(this).height;
    },
    get data() {
      return imageWords.get(this).data;
    },
    get colorSpace() {
      return "srgb";
    },
  });
  h.define(g, "ImageData", ImageData, { enumerable: true });

  documentDefineCanvas2DClasses(ctx);
  documentDefineCanvasWebGLClasses(ctx);
  documentDefineCanvasElement(ctx, Canvas);
}

/** 安装 Canvas 2D 渲染上下文类与绘图状态默认值。 */
export function documentDefineCanvas2DClasses(ctx: CanvasInstallerContext) {
  const { h, g } = ctx;
  const Context2D = h.defineClass("CanvasRenderingContext2D");
  const contextState = new WeakMap();
  const defaults = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    font: "10px sans-serif",
    textAlign: "start",
    textBaseline: "alphabetic",
    direction: "ltr",
    imageSmoothingEnabled: true,
    shadowBlur: 0,
    shadowColor: "rgba(0, 0, 0, 0)",
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    filter: "none",
  };

  ctx.canvas2D = Context2D;
  ctx.canvas2DState = contextState;
  ctx.canvas2DDefaults = defaults;

  for (const name of Object.keys(defaults)) {
    h.accessor(
      Context2D.prototype,
      name,
      {
        get() {
          return contextState.get(this)[name];
        },
        set(value) {
          contextState.get(this)[name] = value;
        },
      },
      { enumerable: true }
    );
  }
  h.accessor(
    Context2D.prototype,
    "canvas",
    {
      get() {
        return contextState.get(this).canvas;
      },
    },
    { enumerable: true }
  );

  const noop = function noop() {};

  h.methods(Context2D.prototype, {
    save: noop,
    restore: noop,
    scale: noop,
    rotate: noop,
    translate: noop,
    transform: noop,
    setTransform: noop,
    resetTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    bezierCurveTo: noop,
    quadraticCurveTo: noop,
    arc: noop,
    arcTo: noop,
    ellipse: noop,
    rect: noop,
    roundRect: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    fillText: noop,
    strokeText: noop,
    drawImage: noop,
    putImageData: noop,
    setLineDash: noop,
    isPointInPath() {
      return false;
    },
    isPointInStroke() {
      return false;
    },
    getLineDash() {
      return [];
    },
    measureText(text: unknown) {
      const value = String(text);
      return {
        width: value.length * 7,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: value.length * 7,
        actualBoundingBoxAscent: 9,
        actualBoundingBoxDescent: 3,
        fontBoundingBoxAscent: 11,
        fontBoundingBoxDescent: 3,
      };
    },
    createLinearGradient() {
      return { addColorStop() {} };
    },
    createRadialGradient() {
      return { addColorStop() {} };
    },
    createConicGradient() {
      return { addColorStop() {} };
    },
    createPattern() {
      return null;
    },
    getImageData(_x: unknown, _y: unknown, width: unknown, height: unknown) {
      if (!ctx.canvasCreateImageData) {
        return null;
      }

      return ctx.canvasCreateImageData(
        Math.max(1, Number(width) || 1),
        Math.max(1, Number(height) || 1)
      );
    },
    createImageData(width: unknown, height: unknown) {
      if (!ctx.canvasCreateImageData) {
        return null;
      }

      return ctx.canvasCreateImageData(
        Math.max(1, Number(width) || 1),
        Math.max(1, Number(height) || 1)
      );
    },
  });
  h.tag(Context2D.prototype, "CanvasRenderingContext2D");
  h.define(g, "CanvasRenderingContext2D", Context2D, { enumerable: true });
}

/** 安装 WebGL 渲染上下文类并返回固定的驱动 / 着色器信息。 */
export function documentDefineCanvasWebGLClasses(ctx: CanvasInstallerContext) {
  const { h, g } = ctx;
  const WebGL = h.defineClass("WebGLRenderingContext");
  const parameters = {
    7936: "WebKit",
    7937: "WebKit WebGL",
    7938: "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
    35724: "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)",
    3379: 16_384,
    34921: 16,
    36347: 1024,
    36348: 32,
    36349: 1024,
    37445: "Intel Inc.",
    37446: "Intel Iris OpenGL Engine",
  };
  function noop() {}

  ctx.canvasWebGL = WebGL;

  h.methods(WebGL.prototype, {
    getParameter(name: unknown) {
      const key = Number(name);

      if (!Object.hasOwn(parameters, key)) {
        return null;
      }

      const value: unknown = Reflect.get(parameters, key);
      return typeof value === "string" || typeof value === "number"
        ? value
        : null;
    },
    getExtension(name: unknown) {
      if (name === "WEBGL_debug_renderer_info") {
        return {
          UNMASKED_VENDOR_WEBGL: 37_445,
          UNMASKED_RENDERER_WEBGL: 37_446,
        };
      }
      return null;
    },
    getSupportedExtensions() {
      return ["WEBGL_debug_renderer_info"];
    },
    getShaderPrecisionFormat() {
      return { rangeMin: 127, rangeMax: 127, precision: 23 };
    },
    getContextAttributes() {
      return {
        alpha: true,
        antialias: true,
        depth: true,
        failIfMajorPerformanceCaveat: false,
        powerPreference: "default",
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        stencil: false,
        desynchronized: false,
      };
    },
    createShader() {
      return {};
    },
    createProgram() {
      return {};
    },
    createBuffer() {
      return {};
    },
    createTexture() {
      return {};
    },
    createFramebuffer() {
      return {};
    },
    createRenderbuffer() {
      return {};
    },
    getUniformLocation() {
      return {};
    },
    getAttribLocation() {
      return 0;
    },
    getShaderParameter() {
      return true;
    },
    getProgramParameter() {
      return true;
    },
    isContextLost() {
      return false;
    },
    attachShader: noop,
    bindAttribLocation: noop,
    bindBuffer: noop,
    bindTexture: noop,
    blendFunc: noop,
    clear: noop,
    clearColor: noop,
    compileShader: noop,
    deleteBuffer: noop,
    deleteShader: noop,
    disable: noop,
    drawArrays: noop,
    drawElements: noop,
    enable: noop,
    enableVertexAttribArray: noop,
    linkProgram: noop,
    shaderSource: noop,
    texImage2D: noop,
    texParameteri: noop,
    uniform1i: noop,
    uniform4f: noop,
    useProgram: noop,
    vertexAttribPointer: noop,
    viewport: noop,
  });
  h.tag(WebGL.prototype, "WebGLRenderingContext");
  h.define(g, "WebGLRenderingContext", WebGL, { enumerable: true });
}

/** 为 Canvas 元素补上尺寸、getContext、toDataURL 等成员。 */
export function documentDefineCanvasElement(
  ctx: CanvasInstallerContext,
  Canvas: GuestClass
) {
  const { h } = ctx;
  const contextMap = new WeakMap();
  const glMap = new WeakMap();
  const TRANSPARENT_PNG =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  h.accessors(Canvas.prototype, {
    get width() {
      const state = documentElementState(ctx, this);
      return state.canvasWidth === undefined ? 300 : state.canvasWidth;
    },
    set width(value) {
      documentElementState(ctx, this).canvasWidth = Math.max(
        0,
        Number(value) || 0
      );
    },
    get height() {
      const state = documentElementState(ctx, this);
      return state.canvasHeight === undefined ? 150 : state.canvasHeight;
    },
    set height(value) {
      documentElementState(ctx, this).canvasHeight = Math.max(
        0,
        Number(value) || 0
      );
    },
  });
  h.methods(Canvas.prototype, {
    getContext(type: unknown) {
      const key = String(type || "").toLowerCase();
      const Context2D = ctx.canvas2D;
      const defaults = ctx.canvas2DDefaults;
      const stateMap = ctx.canvas2DState;
      const WebGL = ctx.canvasWebGL;

      if (key === "2d") {
        if (!Context2D || !defaults || !stateMap) {
          return null;
        }

        let context = contextMap.get(this);
        if (!context) {
          context = Object.create(Context2D.prototype);
          const state: Canvas2DState = { canvas: this };

          for (const [name, value] of Object.entries(defaults)) {
            state[name] = value;
          }

          stateMap.set(context, state);
          contextMap.set(this, context);
        }
        return context;
      }
      if (key === "webgl" || key === "experimental-webgl" || key === "webgl2") {
        if (!WebGL) {
          return null;
        }

        let context = glMap.get(this);
        if (!context) {
          context = Object.create(WebGL.prototype);
          glMap.set(this, context);
        }
        return context;
      }
      return null;
    },
    toDataURL() {
      return TRANSPARENT_PNG;
    },
    toBlob(callback: unknown) {
      if (typeof callback === "function") {
        // SAFETY: the typeof guard above establishes a callable callback.
        const hostCallback = callback as (...args: unknown[]) => unknown;
        h.schedule(() => hostCallback(null), 0, [], false);
      }
    },
    captureStream() {
      return null;
    },
  });
}
