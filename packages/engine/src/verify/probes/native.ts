import { isRecord } from "./types.js";
import type { Probe, ProbeValue } from "./types.js";

/**
 * native 伪装探针：函数字符串化、arity、原型属性。
 */
export const nativeProbes = [
  {
    id: "native.tostring",
    category: "native",
    description: "shim 函数 / getter / toString 自身均伪装为 native code",
    code: '(function () { var getter = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent").get; return { timeout: Function.prototype.toString.call(setTimeout), self: Function.prototype.toString.toString(), getter: Function.prototype.toString.call(getter), plugin: Function.prototype.toString.call(navigator.plugins.item) }; })()',
    check(value: ProbeValue) {
      if (!isRecord(value)) {
        return false;
      }

      return (
        isStringContaining(value.timeout, "[native code]") &&
        isStringContaining(value.self, "[native code]") &&
        isStringContaining(value.getter, "[native code]") &&
        isStringContaining(value.plugin, "[native code]")
      );
    },
  },
  {
    id: "native.user-function",
    category: "native",
    description: "用户函数源码不被伪装",
    code: "(function foo() { return 1; }).toString()",
    check(value: ProbeValue) {
      return (
        typeof value === "string" &&
        value.includes("return 1") &&
        !value.includes("[native code]")
      );
    },
  },
  {
    id: "native.arities",
    category: "native",
    description: "WebIDL 必备参数个数",
    code: "[setTimeout.length, setInterval.length, EventTarget.prototype.addEventListener.length, Storage.prototype.getItem.length, XMLHttpRequest.prototype.open.length]",
    check(value: ProbeValue) {
      return Array.isArray(value) && value.join(",") === "1,1,2,1,2";
    },
  },
  {
    id: "native.prototype-absent",
    category: "native",
    description: "非构造方法没有 prototype 属性",
    code: '[Object.prototype.hasOwnProperty.call(setTimeout, "prototype"), Object.prototype.hasOwnProperty.call(navigator.plugins.item, "prototype")]',
    check(value: ProbeValue) {
      return Array.isArray(value) && value[0] === false && value[1] === false;
    },
  },
  {
    id: "native.instance-keys",
    category: "native",
    description: "构造实例没有可枚举自有状态，状态暴露在原型访问器上",
    code: "(function () { var socket = new WebSocket('wss://e.com/s'); var worker = new Worker('https://e.com/w.js'); var source = new EventSource('https://e.com/s'); var channel = new MessageChannel(); var broadcast = new BroadcastChannel('room'); var request = new Request('https://e.com/'); var response = new Response('x'); var notification = new Notification('t', { body: 'b' }); var peer = new RTCPeerConnection(); var media = new MediaSource(); socket.binaryType = 'arraybuffer'; socket.onmessage = function () {}; broadcast.onmessage = function () {}; var instances = [new EventTarget(), new XMLHttpRequest(), socket, worker, source, channel, channel.port1, broadcast, request, response, notification, peer, media, new DOMRect(0, 0, 1, 1), new DOMException('m', 'Error')]; var keys = []; for (var index = 0; index < instances.length; index++) keys.push(Object.keys(instances[index]).length); return { keys: keys, socketUrl: socket.url, socketState: socket.readyState, socketBinary: socket.binaryType, socketHandler: typeof socket.onmessage, workerUrl: worker.url, sourceUrl: source.url, sourceState: source.readyState, ports: [channel.port1 instanceof MessagePort, channel.port2 instanceof MessagePort], broadcastName: broadcast.name, broadcastHandler: typeof broadcast.onmessage, requestUrl: request.url, requestMethod: request.method, responseStatus: response.status, notificationTitle: notification.title, notificationBody: notification.body, peerState: peer.signalingState, mediaState: media.readyState, rectWidth: new DOMRect(0, 0, 1, 1).width, domExceptionKeys: Object.keys(new DOMException('m', 'Error')).length }; })()",
    check(value: ProbeValue) {
      return (
        isRecord(value) &&
        Array.isArray(value.keys) &&
        value.keys.length === 15 &&
        value.keys.every((count) => count === 0) &&
        value.socketUrl === "wss://e.com/s" &&
        value.socketState === 0 &&
        value.socketBinary === "arraybuffer" &&
        value.socketHandler === "function" &&
        value.workerUrl === "https://e.com/w.js" &&
        value.sourceUrl === "https://e.com/s" &&
        value.sourceState === 0 &&
        Array.isArray(value.ports) &&
        value.ports[0] === true &&
        value.ports[1] === true &&
        value.broadcastName === "room" &&
        value.broadcastHandler === "function" &&
        value.requestUrl === "https://e.com/" &&
        value.requestMethod === "GET" &&
        value.responseStatus === 200 &&
        value.notificationTitle === "t" &&
        value.notificationBody === "b" &&
        value.peerState === "stable" &&
        value.mediaState === "closed" &&
        value.rectWidth === 1 &&
        value.domExceptionKeys === 0 &&
        isStringContaining(value.socketUrl, "wss://")
      );
    },
  },
  {
    id: "native.getter-name",
    category: "native",
    description: "getter 函数名与 native 形状",
    code: '({ name: Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent").get.name, length: Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent").get.length })',
    check(value: ProbeValue) {
      return (
        isRecord(value) && value.name === "get userAgent" && value.length === 0
      );
    },
  },
] satisfies readonly Probe[];

function isStringContaining(value: ProbeValue, needle: string) {
  return typeof value === "string" && value.includes(needle);
}
