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
    description: "事件 / XHR 实例没有可枚举私有字段",
    code: "[Object.keys(new EventTarget()).length, Object.keys(new XMLHttpRequest()).length]",
    check(value: ProbeValue) {
      return Array.isArray(value) && value[0] === 0 && value[1] === 0;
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
