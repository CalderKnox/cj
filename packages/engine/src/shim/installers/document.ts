import {
  documentDefineCanvas2DClasses,
  documentDefineCanvasClasses,
  documentDefineCanvasElement,
  documentDefineCanvasWebGLClasses,
} from "./document-canvas.js";
/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion -- guest DOM shims intentionally model arbitrary browser realm values */
import type {
  GuestClass,
  GuestGlobal,
  GuestInstallerSpec,
  GuestSourceFunction,
  HelperBag,
} from "./types.js";

interface DocumentConfig {
  readonly profile?: string;
  readonly screen: {
    readonly innerWidth: number;
    readonly innerHeight: number;
  };
  readonly document: {
    title: string;
    readonly referrer: string;
    readonly cookie: string;
    readonly readyState: string;
    readonly contentType: string;
    readonly characterSet: string;
    readonly compatMode: string;
  };
  readonly location: {
    readonly href: string;
    readonly hostname: string;
  };
}

interface DocumentHelperBag extends HelperBag {
  collections: Record<string, GuestClass>;
}

interface ElementState {
  tagName: string;
  readonly attributes: Record<string, string>;
  readonly children: unknown[];
  parent: ElementLike | null;
  text: string;
  html: string;
  style: StyleValue;
  classList: ClassListValue;
  readonly dataset: Record<string, unknown>;
}

interface StyleValue extends Record<string, unknown> {
  getPropertyValue: (name: unknown) => string;
  setProperty: (name: unknown, value: unknown) => void;
  removeProperty: (name: unknown) => string;
}

interface ClassListValue extends Record<string, unknown> {
  readonly add: (token: unknown) => void;
  readonly remove: (token: unknown) => void;
  readonly contains: (token: unknown) => boolean;
  readonly toggle: (token: unknown, force?: unknown) => boolean;
  readonly replace: (from: unknown, to: unknown) => boolean;
  readonly item: (index: unknown) => string | null;
  readonly toString: () => string;
}

interface DocumentElementValue extends ElementLike {
  readonly setAttribute: (name: unknown, value: unknown) => void;
}

interface ElementLike {
  readonly appendChild: (child: unknown) => unknown;
  readonly removeChild: (child: unknown) => unknown;
}

interface DocumentValue {
  readonly createElement: (tag: unknown) => DocumentElementValue;
  readonly createTextNode: (text: unknown) => object;
  readonly body: DocumentElementValue;
}

interface FontFaceSetValue extends Record<string, unknown> {
  readonly status: string;
  readonly size: number;
  readonly ready: Promise<void>;
  readonly check: () => boolean;
  readonly add: () => void;
  readonly delete: () => void;
  readonly clear: () => void;
  readonly forEach: () => void;
  readonly load: () => Promise<unknown[]>;
}

interface StyleSheetListValue extends Record<string, unknown> {
  readonly length: number;
  readonly item: () => null;
}

interface DocumentInstallerContext {
  readonly g: GuestGlobal;
  readonly config: DocumentConfig;
  readonly h: DocumentHelperBag;
  readonly elementState: WeakMap<object, ElementState>;
  readonly nodeState: WeakMap<object, string>;
  Node: GuestClass | null;
  Element: GuestClass | null;
  HTMLElement: GuestClass | null;
  HTMLUnknownElement: GuestClass | null;
  elementClasses: Record<string, GuestClass> | null;
  Text: GuestClass | null;
  DocumentFragment: GuestClass | null;
  Document: GuestClass | null;
  document: DocumentValue | null;
  documentElement: DocumentElementValue | null;
  head: DocumentElementValue | null;
  body: DocumentElementValue | null;
  fonts: FontFaceSetValue | null;
  styleSheets?: StyleSheetListValue;
  timeline?: object;
}

interface CanvasHelpers {
  readonly documentDefineCanvasClasses: (ctx: DocumentInstallerContext) => void;
}

interface DocumentInstallerHelpers extends CanvasHelpers {
  readonly documentDefineCanvas2DClasses: (
    ctx: DocumentInstallerContext
  ) => void;
  readonly documentDefineCanvasWebGLClasses: (
    ctx: DocumentInstallerContext
  ) => void;
  readonly documentDefineCanvasElement: (
    ctx: DocumentInstallerContext,
    Canvas: GuestClass
  ) => void;
}

export const documentInstaller: GuestInstallerSpec = Object.freeze({
  main: installDocument,
  helpers: [
    documentCreateContext,
    documentElementState,
    documentCreateStyle,
    documentCreateClassList,
    documentCollection,
    documentDefineElementClass,
    documentDefineElementHierarchy,
    documentDefineCanvasClasses,
    documentDefineCanvas2DClasses,
    documentDefineCanvasWebGLClasses,
    documentDefineCanvasElement,
    documentDefineElementAccessors,
    documentDefineElementMethods,
    documentDefineTextClasses,
    documentDefineDocumentClass,
    documentDefineDocumentAccessors,
    documentDefineDocumentMethods,
    documentCreateInstance,
  ],
});

/**
 * document / Element 安装器（注入 guest 执行）。
 *
 * 目标不是完整 DOM，而是覆盖反分析代码常用的探测面：readyState、URL、
 * cookie、createElement 的标签与属性、style/classList、空集合查询、事件
 * 监听与 ownerDocument 关系。
 */
function installDocument(
  g: GuestGlobal,
  config: DocumentConfig,
  h: DocumentHelperBag,
  helpers: DocumentInstallerHelpers
) {
  const ctx = documentCreateContext(g, config, h);

  documentDefineElementClass(ctx);
  documentDefineElementHierarchy(ctx);
  helpers.documentDefineCanvasClasses(ctx);
  documentDefineTextClasses(ctx);
  documentDefineDocumentClass(ctx);
  documentCreateInstance(ctx);

  h.windowAccessors({
    get document() {
      return ctx.document;
    },
  });

  h.define(g, "Element", ctx.Element, { enumerable: true });
  h.define(g, "Text", ctx.Text, { enumerable: true });
  h.define(g, "DocumentFragment", ctx.DocumentFragment, { enumerable: true });
  h.define(g, "Document", ctx.Document, { enumerable: true });
}

function documentCreateContext(
  g: GuestGlobal,
  config: DocumentConfig,
  h: DocumentHelperBag
) {
  const context: DocumentInstallerContext = {
    g,
    config,
    h,
    elementState: new WeakMap(),
    nodeState: new WeakMap(),
    Node: null,
    Element: null,
    HTMLElement: null,
    HTMLUnknownElement: null,
    elementClasses: null,
    Text: null,
    DocumentFragment: null,
    Document: null,
    document: null,
    documentElement: null,
    head: null,
    body: null,
    fonts: null,
  };

  return context;
}

function documentElementState(ctx: DocumentInstallerContext, element: object) {
  let state = ctx.elementState.get(element);

  if (!state) {
    state = {
      tagName: "DIV",
      attributes: Object.create(null),
      children: [],
      parent: null,
      text: "",
      html: "",
      style: documentCreateStyle(ctx.h),
      classList: documentCreateClassList(ctx.h),
      dataset: Object.create(null),
    };
    ctx.h.tag(state.dataset, "DOMStringMap");
    ctx.elementState.set(element, state);
  }

  return state;
}

function documentCreateStyle(h: HelperBag) {
  const values: Record<string, string> = Object.create(null);

  const style: StyleValue = {
    getPropertyValue(name: unknown) {
      return values[String(name)] || "";
    },
    setProperty(name: unknown, value: unknown) {
      values[String(name)] = String(value);
    },
    removeProperty(name: unknown) {
      var key = String(name);
      var previous = values[key] || "";
      delete values[key];
      return previous;
    },
  };

  for (const key in style) {
    const member = style[key];

    if (typeof member === "function") {
      // SAFETY: every enumerable function is a callable guest helper defined above.
      h.mark(member as GuestSourceFunction, key);
    }
  }

  h.tag(style, "CSSStyleDeclaration");

  return style;
}

function documentCreateClassList(h: HelperBag) {
  let tokens: string[] = [];

  const classList: ClassListValue = {
    add(token: unknown) {
      const value = String(token);
      if (tokens.indexOf(value) < 0) {
        tokens.push(value);
      }
    },
    remove(token: unknown) {
      const index = tokens.indexOf(String(token));
      if (index >= 0) {
        tokens.splice(index, 1);
      }
    },
    contains(token: unknown) {
      return tokens.indexOf(String(token)) >= 0;
    },
    toggle(token: unknown, force?: unknown) {
      const value = String(token);
      const present = tokens.indexOf(value) >= 0;
      if (force === true || (force === undefined && !present)) {
        if (!present) {
          tokens.push(value);
        }
        return true;
      }

      if (present) {
        tokens.splice(tokens.indexOf(value), 1);
      }
      return false;
    },
    replace(from: unknown, to: unknown) {
      const index = tokens.indexOf(String(from));
      if (index < 0) {
        return false;
      }
      tokens[index] = String(to);

      return true;
    },
    item(index: unknown) {
      return tokens[Number(index)] || null;
    },
    toString() {
      return tokens.join(" ");
    },
  };

  for (const key in classList) {
    const member = classList[key];

    if (typeof member === "function") {
      // SAFETY: every enumerable function is a callable guest helper defined above.
      h.mark(member as GuestSourceFunction, key);
    }
  }

  h.accessor(
    classList,
    "length",
    {
      get() {
        return tokens.length;
      },
    },
    { enumerable: false }
  );
  h.accessor(
    classList,
    "value",
    {
      get() {
        return tokens.join(" ");
      },
      set(value: unknown) {
        tokens = String(value).split(/\s+/).filter(Boolean);
      },
    },
    { enumerable: false }
  );
  h.tag(classList, "DOMTokenList");

  return classList;
}

function documentCollection(
  h: DocumentHelperBag,
  items: readonly unknown[],
  kind?: string
) {
  const Constructor = h.collections && h.collections[kind || "NodeList"];
  const list = Constructor ? Object.create(Constructor.prototype) : {};

  h.define(
    list,
    "item",
    h.mark((index: unknown) => {
      return items[Number(index)] || null;
    }, "item"),
    { writable: true, enumerable: false, configurable: true }
  );
  h.define(
    list,
    "namedItem",
    h.mark(() => {
      return null;
    }, "namedItem"),
    { writable: true, enumerable: false, configurable: true }
  );
  h.define(list, "length", items.length, {
    writable: false,
    enumerable: false,
    configurable: true,
  });
  h.define(list, Symbol.iterator, () => items[Symbol.iterator](), {
    writable: true,
    enumerable: false,
    configurable: true,
  });

  return list;
}

function documentDefineElementClass(ctx: DocumentInstallerContext) {
  // SAFETY: the events installer guarantees a constructable EventTarget; Node may already be defined.
  let Node = ctx.g.Node as GuestClass | undefined;

  if (typeof Node !== "function") {
    // SAFETY: EventTarget is installed by the events shim before this helper.
    const EventTarget = ctx.g.EventTarget as GuestClass;
    Node = ctx.h.defineClass("Node", EventTarget.prototype);
    ctx.h.define(ctx.g, "Node", Node, { enumerable: true });
  }

  ctx.Node = Node;
  const Element = ctx.h.defineClass("Element", Node.prototype);
  ctx.Element = Element;
  documentDefineElementAccessors(ctx, Element);
  documentDefineElementMethods(ctx, Element);

  return Element;
}

function documentDefineElementHierarchy(ctx: DocumentInstallerContext) {
  const { h, g } = ctx;
  // SAFETY: documentDefineElementClass runs immediately before this helper.
  const Node = ctx.Node as GuestClass;
  const NODE_TYPES = {
    ELEMENT_NODE: 1,
    ATTRIBUTE_NODE: 2,
    TEXT_NODE: 3,
    CDATA_SECTION_NODE: 4,
    PROCESSING_INSTRUCTION_NODE: 7,
    COMMENT_NODE: 8,
    DOCUMENT_NODE: 9,
    DOCUMENT_TYPE_NODE: 10,
    DOCUMENT_FRAGMENT_NODE: 11,
  };

  for (const [name, value] of Object.entries(NODE_TYPES)) {
    h.define(Node, name, value, {
      writable: false,
      enumerable: true,
      configurable: false,
    });
    h.define(Node.prototype, name, value, {
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }

  h.collections = Object.create(null);

  for (const name of [
    "NodeList",
    "HTMLCollection",
    "DOMTokenList",
    "DOMStringMap",
    "CSSStyleDeclaration",
  ]) {
    h.collections[name] = h.defineClass(name);
    h.define(g, name, h.collections[name], { enumerable: true });
  }

  // SAFETY: documentDefineElementClass runs immediately before this helper.
  const Element = ctx.Element as GuestClass;
  const HTMLElement = h.defineClass("HTMLElement", Element.prototype);
  const interfaces: Record<string, GuestClass> = Object.create(null);
  const tags = {
    HTML: "HTMLHtmlElement",
    HEAD: "HTMLHeadElement",
    BODY: "HTMLBodyElement",
    DIV: "HTMLDivElement",
    SPAN: "HTMLSpanElement",
    P: "HTMLParagraphElement",
    A: "HTMLAnchorElement",
    IMG: "HTMLImageElement",
    SCRIPT: "HTMLScriptElement",
    STYLE: "HTMLStyleElement",
    LINK: "HTMLLinkElement",
    META: "HTMLMetaElement",
    INPUT: "HTMLInputElement",
    FORM: "HTMLFormElement",
    BUTTON: "HTMLButtonElement",
    CANVAS: "HTMLCanvasElement",
    TEXTAREA: "HTMLTextAreaElement",
    SELECT: "HTMLSelectElement",
    OPTION: "HTMLOptionElement",
    IFRAME: "HTMLIFrameElement",
    VIDEO: "HTMLVideoElement",
    AUDIO: "HTMLAudioElement",
    SOURCE: "HTMLSourceElement",
    TABLE: "HTMLTableElement",
    TR: "HTMLTableRowElement",
    TD: "HTMLTableCellElement",
    TH: "HTMLTableCellElement",
    UL: "HTMLUListElement",
    OL: "HTMLOListElement",
    LI: "HTMLLIElement",
    BR: "HTMLBRElement",
    HR: "HTMLHRElement",
    PRE: "HTMLPreElement",
    LABEL: "HTMLLabelElement",
    H1: "HTMLHeadingElement",
    H2: "HTMLHeadingElement",
    H3: "HTMLHeadingElement",
    H4: "HTMLHeadingElement",
    H5: "HTMLHeadingElement",
    H6: "HTMLHeadingElement",
  };

  function interfaceFor(name: string) {
    if (!interfaces[name]) {
      interfaces[name] = h.defineClass(name, HTMLElement.prototype);
      h.define(g, name, interfaces[name], { enumerable: true });
    }
    return interfaces[name];
  }

  const classes: Record<string, GuestClass> = Object.create(null);

  for (const [tag, interfaceName] of Object.entries(tags)) {
    classes[tag] = interfaceFor(interfaceName);
  }

  const HTMLUnknownElement = interfaceFor("HTMLUnknownElement");
  ctx.HTMLElement = HTMLElement;
  ctx.HTMLUnknownElement = HTMLUnknownElement;
  ctx.elementClasses = classes;
  h.define(g, "HTMLElement", HTMLElement, { enumerable: true });
}

function documentDefineElementAccessors(
  ctx: DocumentInstallerContext,
  Element: GuestClass
) {
  const { h } = ctx;

  function viewportElement(element: ElementLike) {
    return element === ctx.documentElement || element === ctx.body;
  }

  function elementWidth(element: ElementLike) {
    return viewportElement(element) ? ctx.config.screen.innerWidth : 0;
  }

  function elementHeight(element: ElementLike) {
    return viewportElement(element) ? ctx.config.screen.innerHeight : 0;
  }

  const accessorSource: Record<string, unknown> & ThisType<ElementLike> = {
    get tagName() {
      return documentElementState(ctx, this).tagName;
    },
    get nodeName() {
      return documentElementState(ctx, this).tagName;
    },
    get localName() {
      return documentElementState(ctx, this).tagName.toLowerCase();
    },
    get nodeType() {
      return 1;
    },
    get namespaceURI() {
      return "http://www.w3.org/1999/xhtml";
    },
    get parentNode() {
      return documentElementState(ctx, this).parent;
    },
    get parentElement() {
      return documentElementState(ctx, this).parent;
    },
    get ownerDocument() {
      return ctx.document;
    },
    get children() {
      return documentCollection(
        ctx.h,
        documentElementState(ctx, this).children,
        "HTMLCollection"
      );
    },
    get childNodes() {
      return documentCollection(
        ctx.h,
        documentElementState(ctx, this).children
      );
    },
    get firstChild() {
      return documentElementState(ctx, this).children[0] || null;
    },
    get lastChild() {
      const { children } = documentElementState(ctx, this);

      return children.at(-1) || null;
    },
    get nextSibling() {
      return null;
    },
    get previousSibling() {
      return null;
    },
    get style() {
      return documentElementState(ctx, this).style;
    },
    get classList() {
      return documentElementState(ctx, this).classList;
    },
    get dataset() {
      return documentElementState(ctx, this).dataset;
    },
    get className() {
      return documentElementState(ctx, this).classList.toString();
    },
    set className(value: unknown) {
      const state = documentElementState(ctx, this);
      state.classList = documentCreateClassList(ctx.h);
      String(value)
        .split(/\s+/)
        .forEach((token) => {
          if (token) {
            state.classList.add(token);
          }
        });
    },
    get id() {
      return documentElementState(ctx, this).attributes.id || "";
    },
    set id(value: unknown) {
      documentElementState(ctx, this).attributes.id = String(value);
    },
    get innerHTML() {
      return documentElementState(ctx, this).html;
    },
    set innerHTML(value: unknown) {
      documentElementState(ctx, this).html = String(value);
    },
    get outerHTML() {
      const state = documentElementState(ctx, this);

      return `<${state.tagName.toLowerCase()}>${
        state.html
      }</${state.tagName.toLowerCase()}>`;
    },
    get textContent() {
      return documentElementState(ctx, this).text;
    },
    set textContent(value: unknown) {
      documentElementState(ctx, this).text = String(value);
    },
    get innerText() {
      return documentElementState(ctx, this).text;
    },
    set innerText(value: unknown) {
      documentElementState(ctx, this).text = String(value);
    },
    get offsetWidth() {
      return elementWidth(this);
    },
    get offsetHeight() {
      return elementHeight(this);
    },
    get clientWidth() {
      return elementWidth(this);
    },
    get clientHeight() {
      return elementHeight(this);
    },
    get scrollWidth() {
      return elementWidth(this);
    },
    get scrollHeight() {
      return elementHeight(this);
    },
    get src() {
      return documentElementState(ctx, this).attributes.src || "";
    },
    set src(value: unknown) {
      documentElementState(ctx, this).attributes.src = String(value);
    },
    get href() {
      return documentElementState(ctx, this).attributes.href || "";
    },
    set href(value: unknown) {
      documentElementState(ctx, this).attributes.href = String(value);
    },
    get complete() {
      return true;
    },
    get naturalWidth() {
      return 0;
    },
    get naturalHeight() {
      return 0;
    },
  };

  h.accessors(Element.prototype, accessorSource);
  void h;
}

function documentDefineElementMethods(
  ctx: DocumentInstallerContext,
  Element: GuestClass
) {
  const methodSource: Record<string, unknown> & ThisType<ElementLike> = {
    setAttribute(name: unknown, value: unknown) {
      documentElementState(ctx, this).attributes[String(name)] = String(value);
    },
    getAttribute(name: unknown) {
      const key = String(name);
      const { attributes } = documentElementState(ctx, this);

      return Object.hasOwn(attributes, key) ? attributes[key] : null;
    },
    removeAttribute(name: unknown) {
      delete documentElementState(ctx, this).attributes[String(name)];
    },
    hasAttribute(name: unknown) {
      return Object.hasOwn(
        documentElementState(ctx, this).attributes,
        String(name)
      );
    },
    getAttributeNames() {
      return Object.keys(documentElementState(ctx, this).attributes);
    },
    appendChild(child: unknown) {
      if (!child) {
        throw new TypeError(
          "Failed to execute 'appendChild': parameter 1 is not of type 'Node'."
        );
      }

      const state = documentElementState(ctx, this);
      state.children.push(child);

      // SAFETY: elementState only contains object keys created by this DOM shim.
      const childObject = child as object;

      if (ctx.elementState.has(childObject)) {
        documentElementState(ctx, childObject).parent = this;
      }

      return child;
    },
    removeChild(child: unknown) {
      const { children } = documentElementState(ctx, this);
      const index = children.indexOf(child);

      if (index !== -1) {
        children.splice(index, 1);

        // SAFETY: elementState only contains object keys created by this DOM shim.
        const childObject = child as object;

        if (ctx.elementState.has(childObject)) {
          documentElementState(ctx, childObject).parent = null;
        }
      }

      return child;
    },
    insertBefore(child: unknown) {
      return this.appendChild(child);
    },
    replaceChild(child: unknown) {
      return this.appendChild(child);
    },
    contains(other: unknown) {
      let current = other;

      while (current) {
        if (current === this) {
          return true;
        }

        // SAFETY: WeakMap membership checks accept only object keys.
        const currentObject = current as object;
        current = ctx.elementState.has(currentObject)
          ? documentElementState(ctx, currentObject).parent
          : null;
      }

      return false;
    },
    cloneNode() {
      // SAFETY: documentCreateInstance installs the document before elements are used.
      const document = ctx.document as DocumentValue;
      const clone = document.createElement(
        documentElementState(ctx, this).tagName
      );

      const { attributes } = documentElementState(ctx, this);

      for (const key in attributes) {
        clone.setAttribute(key, attributes[key]);
      }

      return clone;
    },
    remove() {
      const { parent } = documentElementState(ctx, this);

      if (parent) {
        parent.removeChild(this);
      }
    },
    matches() {
      return false;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return documentCollection(ctx.h, []);
    },
    getElementsByTagName() {
      return documentCollection(ctx.h, []);
    },
    getElementsByClassName() {
      return documentCollection(ctx.h, []);
    },
    getBoundingClientRect() {
      const viewport = this === ctx.documentElement || this === ctx.body;
      const width = viewport ? ctx.config.screen.innerWidth : 0;
      const height = viewport ? ctx.config.screen.innerHeight : 0;

      if (typeof ctx.g.DOMRect === "function") {
        // SAFETY: DOMRect is the constructable guest class installed by the Web API shim.
        const DomRect = ctx.g.DOMRect as GuestClass;
        return new DomRect(0, 0, width, height);
      }

      return {
        x: 0,
        y: 0,
        width,
        height,
        top: 0,
        right: width,
        bottom: height,
        left: 0,
      };
    },
    focus() {},
    blur() {},
    click() {},
    scrollIntoView() {},
    dispatchEvent(event: unknown) {
      // SAFETY: EventTarget and its callable prototype are installed by the events shim.
      const EventTarget = ctx.g.EventTarget as GuestClass;
      // SAFETY: the events shim defines dispatchEvent on EventTarget.prototype.
      const { dispatchEvent } = EventTarget.prototype as {
        dispatchEvent: (this: ElementLike, event: unknown) => unknown;
      };

      return dispatchEvent.call(this, event);
    },
  };

  ctx.h.methods(Element.prototype, methodSource);
}

function documentDefineTextClasses(ctx: DocumentInstallerContext) {
  const { h } = ctx;
  // SAFETY: documentDefineElementClass installs Node before this helper.
  const Node = ctx.Node as GuestClass;
  const Text = h.defineClass("Text", Node.prototype);
  h.accessors(Text.prototype, {
    get nodeType() {
      return 3;
    },
    get nodeName() {
      return "#text";
    },
    get data() {
      return ctx.nodeState.get(this) || "";
    },
    set data(value) {
      ctx.nodeState.set(this, String(value));
    },
    get textContent() {
      return ctx.nodeState.get(this) || "";
    },
    set textContent(value) {
      ctx.nodeState.set(this, String(value));
    },
    get nodeValue() {
      return ctx.nodeState.get(this) || "";
    },
    set nodeValue(value) {
      ctx.nodeState.set(this, String(value));
    },
    get length() {
      return (ctx.nodeState.get(this) || "").length;
    },
    get ownerDocument() {
      return ctx.document;
    },
    get parentNode() {
      return null;
    },
  });
  ctx.Text = Text;
  h.define(ctx.g, "Text", Text, { enumerable: true });

  const DocumentFragment = h.defineClass("DocumentFragment", Node.prototype);

  h.accessors(DocumentFragment.prototype, {
    get nodeType() {
      return 11;
    },
    get nodeName() {
      return "#document-fragment";
    },
    get childNodes() {
      return documentCollection(ctx.h, []);
    },
    get ownerDocument() {
      return ctx.document;
    },
  });
  ctx.DocumentFragment = DocumentFragment;
  h.define(ctx.g, "DocumentFragment", DocumentFragment, { enumerable: true });
}

function documentDefineDocumentClass(ctx: DocumentInstallerContext) {
  // SAFETY: documentDefineElementClass installs Node before this helper.
  const Node = ctx.Node as GuestClass;
  const Document = ctx.h.defineClass("Document", Node.prototype);
  ctx.Document = Document;
  documentDefineDocumentAccessors(ctx, Document);
  documentDefineDocumentMethods(ctx, Document);

  return Document;
}

function documentDefineDocumentAccessors(
  ctx: DocumentInstallerContext,
  Document: GuestClass
) {
  const { h } = ctx;
  const stringSplit = String.prototype.split;
  const stringSlice = String.prototype.slice;
  const stringIndexOf = String.prototype.indexOf;
  const stringTrim = String.prototype.trim;
  const stringToLowerCase = String.prototype.toLowerCase;
  const arrayJoin = Array.prototype.join;
  const arrayFilter = Array.prototype.filter;
  const arrayPush = Array.prototype.push;
  const reflectApply = Reflect.apply;
  const trimText = (text: string) => reflectApply(stringTrim, text, []);
  const lowerText = (text: string) => reflectApply(stringToLowerCase, text, []);
  const sliceText = (text: string, start: number, end?: number) =>
    reflectApply(stringSlice, text, end === undefined ? [start] : [start, end]);
  const splitText = (text: string, separator: string) =>
    reflectApply(stringSplit, text, [separator]);
  const indexText = (text: string, search: string) =>
    reflectApply(stringIndexOf, text, [search]);

  let cookieJar = String(ctx.config.document.cookie || "")
    .split(";")
    .map((entry) => {
      return entry.trim();
    })
    .filter(Boolean);

  h.accessors(Document.prototype, {
    get nodeType() {
      return 9;
    },
    get nodeName() {
      return "#document";
    },
    get ownerDocument() {
      return null;
    },
    get URL() {
      return ctx.config.location.href;
    },
    get documentURI() {
      return ctx.config.location.href;
    },
    get baseURI() {
      return ctx.config.location.href;
    },
    get referrer() {
      return ctx.config.document.referrer;
    },
    get domain() {
      return ctx.config.location.hostname;
    },
    get cookie() {
      return reflectApply(arrayJoin, cookieJar, ["; "]);
    },
    set cookie(value) {
      const raw = String(value);
      const parts = splitText(raw, ";");
      const text = trimText(parts[0] || "");
      if (!text) return;
      const name = splitText(text, "=")[0] || "";
      let expired = false;
      for (let index = 1; index < parts.length; index++) {
        const attribute = trimText(parts[index] || "");
        const equals = indexText(attribute, "=");
        if (equals <= 0) continue;
        const key = lowerText(trimText(sliceText(attribute, 0, equals)));
        const rawValue = trimText(sliceText(attribute, equals + 1));
        if (key !== "expires") continue;
        let when = Date.parse(rawValue);
        const match = /(\d{1,2})[ -]([A-Za-z]{3})[ -](\d{2,4})/.exec(rawValue);
        if (!Number.isFinite(when) && match) {
          const months = "jan feb mar apr may jun jul aug sep oct nov dec";
          const month = indexText(months, lowerText(match[2] || "")) / 4 + 1;
          let year = Number(match[3]);
          if (year < 100) year += 2000;
          const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(Number(match[1])).padStart(2, "0")}T00:00:00.000Z`;
          when = Date.parse(iso);
        }
        if (Number.isFinite(when) && when <= ctx.h.now()) expired = true;
      }
      cookieJar = reflectApply(arrayFilter, cookieJar, [
        (entry: string) => splitText(entry, "=")[0] !== name,
      ]);
      if (!expired) reflectApply(arrayPush, cookieJar, [text]);
    },
    get readyState() {
      return ctx.config.document.readyState;
    },
    get visibilityState() {
      return "visible";
    },
    get hidden() {
      return false;
    },
    get characterSet() {
      return ctx.config.document.characterSet;
    },
    get charset() {
      return ctx.config.document.characterSet;
    },
    get inputEncoding() {
      return ctx.config.document.characterSet;
    },
    get contentType() {
      return ctx.config.document.contentType;
    },
    get compatMode() {
      return ctx.config.document.compatMode;
    },
    get title() {
      return ctx.config.document.title;
    },
    set title(value: unknown) {
      ctx.config.document.title = String(value);
    },
    get designMode() {
      return "off";
    },
    get dir() {
      return "ltr";
    },
    get activeElement() {
      // SAFETY: documentCreateInstance installs the document before accessors are observed.
      const document = ctx.document as DocumentValue;
      return document.body;
    },
    get defaultView() {
      return ctx.g;
    },
    get location() {
      return ctx.g.location;
    },
    set location(value: unknown) {
      // SAFETY: the location installer provides the mutable guest location object.
      const location = ctx.g.location as { href: unknown };
      location.href = value;
    },
    get documentElement() {
      return ctx.documentElement;
    },
    get head() {
      return ctx.head;
    },
    get body() {
      return ctx.body;
    },
    get currentScript() {
      return null;
    },
    get doctype() {
      return { name: "html", publicId: "", systemId: "" };
    },
    get forms() {
      return documentCollection(ctx.h, []);
    },
    get images() {
      return documentCollection(ctx.h, []);
    },
    get links() {
      return documentCollection(ctx.h, []);
    },
    get scripts() {
      return documentCollection(ctx.h, []);
    },
    get fonts() {
      return ctx.fonts;
    },
    get styleSheets() {
      return ctx.styleSheets;
    },
    get adoptedStyleSheets() {
      return [];
    },
    set adoptedStyleSheets(value) {
      void value;
    },
    get timeline() {
      return ctx.timeline;
    },
  });
  void h;
}

function documentDefineDocumentMethods(
  ctx: DocumentInstallerContext,
  Document: GuestClass
) {
  const methodSource: Record<string, unknown> & ThisType<DocumentValue> = {
    createElement(tagName: unknown) {
      const name = String(tagName || "div").toUpperCase();
      // SAFETY: documentDefineElementHierarchy installs Element before the document class.
      const Element = ctx.Element as GuestClass;
      const Constructor =
        (ctx.elementClasses && ctx.elementClasses[name]) ||
        ctx.HTMLUnknownElement ||
        Element;
      const element = Object.create(Constructor.prototype);
      const state = documentElementState(ctx, element);
      state.tagName = name;

      return element;
    },
    createElementNS(namespace: unknown, tagName: unknown) {
      void namespace;

      return this.createElement(tagName);
    },
    createTextNode(text: unknown) {
      // SAFETY: documentDefineTextClasses installs Text before the document class.
      const Text = ctx.Text as GuestClass;
      const node = Object.create(Text.prototype);
      ctx.nodeState.set(node, String(text));

      return node;
    },
    createComment(text: unknown) {
      return this.createTextNode(text);
    },
    createDocumentFragment() {
      // SAFETY: documentDefineTextClasses installs DocumentFragment before the document class.
      const DocumentFragment = ctx.DocumentFragment as GuestClass;
      return Object.create(DocumentFragment.prototype);
    },
    createEvent() {
      // SAFETY: Event is the constructable guest class installed by the events shim.
      const Event = ctx.g.Event as GuestClass;
      return new Event("");
    },
    createRange() {
      return {
        setStart() {},
        setEnd() {},
        commonAncestorContainer: null,
        getBoundingClientRect() {
          return {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
          };
        },
      };
    },
    getElementById() {
      return null;
    },
    getElementsByTagName() {
      return documentCollection(ctx.h, []);
    },
    getElementsByClassName() {
      return documentCollection(ctx.h, []);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return documentCollection(ctx.h, []);
    },
    elementFromPoint() {
      return null;
    },
    hasFocus() {
      return true;
    },
    write() {},
    writeln() {},
    open() {
      return this;
    },
    close() {},
    execCommand() {
      return false;
    },
    getSelection() {
      return null;
    },
  };

  ctx.h.methods(Document.prototype, methodSource);
}

function documentCreateInstance(ctx: DocumentInstallerContext) {
  const fonts: FontFaceSetValue = {
    status: "loaded",
    size: 0,
    ready: Promise.resolve(),
    check() {
      return true;
    },
    add() {},
    delete() {},
    clear() {},
    forEach() {},
    load() {
      return Promise.resolve([]);
    },
  };

  for (const fontKey in fonts) {
    const member = fonts[fontKey];

    if (typeof member === "function") {
      // SAFETY: every enumerable function is a callable guest helper defined above.
      ctx.h.mark(member as GuestSourceFunction, fontKey);
    }
  }
  ctx.h.tag(fonts, "FontFaceSet");

  ctx.fonts = fonts;

  const styleSheets: StyleSheetListValue = {
    length: 0,
    item() {
      return null;
    },
  };
  ctx.h.mark(styleSheets.item, "item");
  ctx.h.tag(styleSheets, "StyleSheetList");
  ctx.styleSheets = styleSheets;

  const timeline = {};
  ctx.h.accessor(timeline, "currentTime", {
    get() {
      // SAFETY: the performance installer exposes a now() clock on the guest global.
      const performance = ctx.g.performance as
        | { now: () => number }
        | undefined;
      return performance ? performance.now() : 0;
    },
  });
  ctx.h.tag(timeline, "DocumentTimeline");
  ctx.timeline = timeline;

  // SAFETY: documentDefineDocumentClass installs the document constructor before this helper.
  const Document = ctx.Document as GuestClass;
  const document: DocumentValue = Object.create(Document.prototype);
  ctx.document = document;
  ctx.documentElement = document.createElement("html");
  ctx.head = document.createElement("head");
  ctx.body = document.createElement("body");
}
