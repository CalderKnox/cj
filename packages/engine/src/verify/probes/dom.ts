import { isRecord } from "./types.js";
import type { Probe } from "./types.js";

/**
 * DOM / 事件 / 网络表面探针。
 */
export const domProbes = [
  {
    id: "dom.ready-state",
    category: "dom",
    description: "document.readyState 与页面可见性",
    code: "({ ready: document.readyState, visibility: document.visibilityState, hidden: document.hidden, title: document.title, charset: document.characterSet })",
    check(value, context) {
      return (
        isRecord(value) &&
        value.ready === context.config.document.readyState &&
        value.visibility === "visible" &&
        value.hidden === false &&
        value.title === context.config.document.title &&
        value.charset === context.config.document.characterSet
      );
    },
  },
  {
    id: "dom.document-shape",
    category: "dom",
    description: "documentElement / head / body / defaultView 关系",
    code: "({ html: document.documentElement.tagName, head: document.head.tagName, body: document.body.tagName, view: document.defaultView === window, nodeType: document.nodeType, tag: Object.prototype.toString.call(document) })",
    check(value) {
      return (
        isRecord(value) &&
        value.html === "HTML" &&
        value.head === "HEAD" &&
        value.body === "BODY" &&
        value.view === true &&
        value.nodeType === 9 &&
        value.tag === "[object Document]"
      );
    },
  },
  {
    id: "dom.create-element",
    category: "dom",
    description: "createElement 标签、toStringTag 与 appendChild",
    code: '(function () { var element = document.createElement("div"); var child = document.createTextNode("x"); element.appendChild(child); element.setAttribute("data-x", "1"); return { tag: element.tagName, tagString: Object.prototype.toString.call(element), attr: element.getAttribute("data-x"), hasChild: element.firstChild === child, owner: element.ownerDocument === document }; })()',
    check(value) {
      return (
        isRecord(value) &&
        value.tag === "DIV" &&
        value.tagString === "[object HTMLDivElement]" &&
        value.attr === "1" &&
        value.hasChild === true &&
        value.owner === true
      );
    },
  },
  {
    id: "dom.cookie",
    category: "dom",
    description: "document.cookie 可写可读",
    code: '(function () { document.cookie = "cj=1; path=/"; return document.cookie; })()',
    check(value) {
      return typeof value === "string" && value.indexOf("cj=1") >= 0;
    },
  },
  {
    id: "dom.query-empty",
    category: "dom",
    description: "空文档查询返回 null / 空集合",
    code: '({ byId: document.getElementById("x"), bySelector: document.querySelector("div"), selectorLength: document.querySelectorAll("div").length, tagLength: document.getElementsByTagName("div").length })',
    check(value) {
      return (
        isRecord(value) &&
        value.byId === null &&
        value.bySelector === null &&
        value.selectorLength === 0 &&
        value.tagLength === 0
      );
    },
  },
  {
    id: "dom.title-mutation",
    category: "dom",
    description: "document.title setter 生效",
    code: '(document.title = "probe", document.title)',
    check(value) {
      return value === "probe";
    },
  },
  {
    id: "events.dispatch",
    category: "dom",
    description: "EventTarget 监听与派发",
    code: '(function () { var target = new EventTarget(); var seen = 0; target.addEventListener("x", function () { seen += 1; }); var ok = target.dispatchEvent(new Event("x")); return { seen: seen, ok: ok, tag: Object.prototype.toString.call(new Event("x")) }; })()',
    check(value) {
      return (
        isRecord(value) &&
        value.seen === 1 &&
        value.ok === true &&
        value.tag === "[object Event]"
      );
    },
  },
  {
    id: "events.window-target",
    category: "dom",
    description: "window 自身是 EventTarget",
    code: "({ add: typeof window.addEventListener, remove: typeof window.removeEventListener, dispatch: typeof window.dispatchEvent, removeCb: typeof window.removeEventListener })",
    check(value) {
      return (
        isRecord(value) &&
        value.add === "function" &&
        value.remove === "function" &&
        value.dispatch === "function" &&
        value.removeCb === "function"
      );
    },
  },
  {
    id: "events.observers",
    category: "dom",
    description: "Observer 构造器与实例方法",
    code: "({ mutation: typeof MutationObserver, resize: typeof ResizeObserver, intersection: typeof IntersectionObserver, methods: [typeof new MutationObserver(function () {}).observe, typeof new MutationObserver(function () {}).disconnect] })",
    check(value) {
      return (
        isRecord(value) &&
        value.mutation === "function" &&
        value.resize === "function" &&
        value.intersection === "function" &&
        Array.isArray(value.methods) &&
        value.methods[0] === "function" &&
        value.methods[1] === "function"
      );
    },
  },
  {
    id: "network.surface",
    category: "dom",
    description: "XHR / fetch / WebSocket / Worker 构造表面",
    code: "({ xhr: typeof XMLHttpRequest, fetch: typeof fetch, socket: typeof WebSocket, worker: typeof Worker, xhrSend: typeof XMLHttpRequest.prototype.send, xhrOpen: typeof XMLHttpRequest.prototype.open })",
    check(value) {
      return (
        isRecord(value) &&
        value.xhr === "function" &&
        value.fetch === "function" &&
        value.socket === "function" &&
        value.worker === "function" &&
        value.xhrSend === "function" &&
        value.xhrOpen === "function"
      );
    },
  },
  {
    id: "network.fetch-rejects",
    category: "dom",
    description: "fetch 返回 Promise 并拒绝（离线）",
    code: '(function () { var promise = fetch("https://example.com/"); promise.catch(function () {}); return { tag: Object.prototype.toString.call(promise), then: typeof promise.then }; })()',
    check(value) {
      return (
        isRecord(value) &&
        value.tag === "[object Promise]" &&
        value.then === "function"
      );
    },
  },
  {
    id: "dom.element-classes",
    category: "dom",
    description: "createElement 返回对应 HTML*Element 原型与标签",
    code: "(function () { var div = document.createElement('div'); var canvas = document.createElement('canvas'); var context = canvas.getContext('2d'); var gl = canvas.getContext('webgl'); return { divTag: Object.prototype.toString.call(div), divClass: div instanceof HTMLDivElement, htmlClass: div instanceof HTMLElement, nodeClass: div instanceof Node, elementClass: div instanceof Element, canvasTag: Object.prototype.toString.call(canvas), contextTag: Object.prototype.toString.call(context), contextClass: context instanceof CanvasRenderingContext2D, glTag: Object.prototype.toString.call(gl), glClass: gl instanceof WebGLRenderingContext, listTag: Object.prototype.toString.call(document.querySelectorAll('div')), listClass: document.querySelectorAll('div') instanceof NodeList, styleTag: Object.prototype.toString.call(div.style), classTag: Object.prototype.toString.call(div.classList), datasetTag: Object.prototype.toString.call(div.dataset) }; })()",
    check(value) {
      return (
        isRecord(value) &&
        value.divTag === "[object HTMLDivElement]" &&
        value.divClass === true &&
        value.htmlClass === true &&
        value.nodeClass === true &&
        value.elementClass === true &&
        value.canvasTag === "[object HTMLCanvasElement]" &&
        value.contextTag === "[object CanvasRenderingContext2D]" &&
        value.contextClass === true &&
        value.glTag === "[object WebGLRenderingContext]" &&
        value.glClass === true &&
        value.listTag === "[object NodeList]" &&
        value.listClass === true &&
        value.styleTag === "[object CSSStyleDeclaration]" &&
        value.classTag === "[object DOMTokenList]" &&
        value.datasetTag === "[object DOMStringMap]"
      );
    },
  },
  {
    id: "dom.canvas-surface",
    category: "dom",
    description: "Canvas 2D 度量与像素数据形状",
    code: "(function () { var canvas = document.createElement('canvas'); var context = canvas.getContext('2d'); var image = context.getImageData(0, 0, 2, 2); return { width: canvas.width, height: canvas.height, metric: context.measureText('abc').width, imageTag: Object.prototype.toString.call(image), imageWidth: image.width, pixels: image.data.length, dataUrl: canvas.toDataURL().indexOf('data:image/png;base64,') === 0 }; })()",
    check(value) {
      return (
        isRecord(value) &&
        value.width === 300 &&
        value.height === 150 &&
        value.metric === 21 &&
        value.imageTag === "[object ImageData]" &&
        value.imageWidth === 2 &&
        value.pixels === 16 &&
        value.dataUrl === true
      );
    },
  },
] satisfies readonly Probe[];
