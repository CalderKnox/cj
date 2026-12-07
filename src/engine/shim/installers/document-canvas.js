/**
 * Canvas 2D / WebGL / ImageData 补环境（作为 document installer 的 helpers
 * 注入 guest）。拆成多个函数以保持单函数复杂度与体积可控。
 */

export function documentDefineCanvasClasses(ctx) {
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
export function documentDefineCanvas2DClasses(ctx) {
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
    measureText(text) {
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
    getImageData(_x, _y, width, height) {
      return ctx.canvasCreateImageData(
        Math.max(1, Number(width) || 1),
        Math.max(1, Number(height) || 1)
      );
    },
    createImageData(width, height) {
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
export function documentDefineCanvasWebGLClasses(ctx) {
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
    getParameter(name) {
      return Object.hasOwn(parameters, String(name))
        ? parameters[String(name)]
        : null;
    },
    getExtension(name) {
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
export function documentDefineCanvasElement(ctx, Canvas) {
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
    getContext(type) {
      const key = String(type || "").toLowerCase();
      if (key === "2d") {
        let context = contextMap.get(this);
        if (!context) {
          context = Object.create(ctx.canvas2D.prototype);
          const state = { canvas: this };
          for (const name of Object.keys(ctx.canvas2DDefaults)) {
            state[name] = ctx.canvas2DDefaults[name];
          }
          ctx.canvas2DState.set(context, state);
          contextMap.set(this, context);
        }
        return context;
      }
      if (key === "webgl" || key === "experimental-webgl" || key === "webgl2") {
        let context = glMap.get(this);
        if (!context) {
          context = Object.create(ctx.canvasWebGL.prototype);
          glMap.set(this, context);
        }
        return context;
      }
      return null;
    },
    toDataURL() {
      return TRANSPARENT_PNG;
    },
    toBlob(callback) {
      if (typeof callback === "function") {
        h.schedule(() => callback(null), 0, [], false);
      }
    },
    captureStream() {
      return null;
    },
  });
}
