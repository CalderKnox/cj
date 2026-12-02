export const documentInstaller = Object.freeze({
  main: installDocument,
  helpers: [
    documentCreateContext,
    documentElementState,
    documentCreateStyle,
    documentCreateClassList,
    documentCollection,
    documentDefineElementClass,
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
function installDocument(g, config, h) {
  const ctx = documentCreateContext(g, config, h);

  documentDefineElementClass(ctx);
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

function documentCreateContext(g, config, h) {
  return {
    g,
    config,
    h,
    elementState: new WeakMap(),
    nodeState: new WeakMap(),
    Element: null,
    Text: null,
    DocumentFragment: null,
    Document: null,
    document: null,
    documentElement: null,
    head: null,
    body: null,
    fonts: null,
  };
}

function documentElementState(ctx, element) {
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
    ctx.elementState.set(element, state);
  }

  return state;
}

function documentCreateStyle(h) {
  const values = Object.create(null);

  const style = {
    getPropertyValue(name) {
      return values[String(name)] || "";
    },
    setProperty(name, value) {
      values[String(name)] = String(value);
    },
    removeProperty(name) {
      var key = String(name);
      var previous = values[key] || "";
      delete values[key];
      return previous;
    },
  };

  for (const key in style) {
    if (typeof style[key] === "function") {
      h.mark(style[key], key);
    }
  }

  return style;
}

function documentCreateClassList(h) {
  let tokens = [];

  const classList = {
    add(token) {
      const value = String(token);
      if (tokens.indexOf(value) < 0) {
        tokens.push(value);
      }
    },
    remove(token) {
      const index = tokens.indexOf(String(token));
      if (index >= 0) {
        tokens.splice(index, 1);
      }
    },
    contains(token) {
      return tokens.indexOf(String(token)) >= 0;
    },
    toggle(token, force) {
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
    replace(from, to) {
      const index = tokens.indexOf(String(from));
      if (index < 0) {
        return false;
      }
      tokens[index] = String(to);

      return true;
    },
    item(index) {
      return tokens[Number(index)] || null;
    },
    toString() {
      return tokens.join(" ");
    },
  };

  for (const key in classList) {
    if (typeof classList[key] === "function") {
      h.mark(classList[key], key);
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
      set(value) {
        tokens = String(value).split(/\s+/).filter(Boolean);
      },
    },
    { enumerable: false }
  );

  return classList;
}

function documentCollection(h, items) {
  const list = {
    item(index) {
      return items[Number(index)] || null;
    },
    namedItem() {
      return null;
    },
  };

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

  for (const key in list) {
    if (typeof list[key] === "function") {
      h.mark(list[key], key);
    }
  }

  return list;
}

function documentDefineElementClass(ctx) {
  const Element = ctx.h.defineClass("Element", ctx.g.EventTarget.prototype);
  ctx.Element = Element;
  documentDefineElementAccessors(ctx, Element);
  documentDefineElementMethods(ctx, Element);

  return Element;
}

function documentDefineElementAccessors(ctx, Element) {
  const { h } = ctx;
  h.accessors(Element.prototype, {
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
        documentElementState(ctx, this).children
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
    set className(value) {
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
    set id(value) {
      documentElementState(ctx, this).attributes.id = String(value);
    },
    get innerHTML() {
      return documentElementState(ctx, this).html;
    },
    set innerHTML(value) {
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
    set textContent(value) {
      documentElementState(ctx, this).text = String(value);
    },
    get innerText() {
      return documentElementState(ctx, this).text;
    },
    set innerText(value) {
      documentElementState(ctx, this).text = String(value);
    },
    get offsetWidth() {
      return 0;
    },
    get offsetHeight() {
      return 0;
    },
    get clientWidth() {
      return 0;
    },
    get clientHeight() {
      return 0;
    },
    get scrollWidth() {
      return 0;
    },
    get scrollHeight() {
      return 0;
    },
    get src() {
      return documentElementState(ctx, this).attributes.src || "";
    },
    set src(value) {
      documentElementState(ctx, this).attributes.src = String(value);
    },
    get href() {
      return documentElementState(ctx, this).attributes.href || "";
    },
    set href(value) {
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
  });
  void h;
}

function documentDefineElementMethods(ctx, Element) {
  ctx.h.methods(Element.prototype, {
    setAttribute(name, value) {
      documentElementState(ctx, this).attributes[String(name)] = String(value);
    },
    getAttribute(name) {
      const key = String(name);
      const { attributes } = documentElementState(ctx, this);

      return Object.hasOwn(attributes, key) ? attributes[key] : null;
    },
    removeAttribute(name) {
      delete documentElementState(ctx, this).attributes[String(name)];
    },
    hasAttribute(name) {
      return Object.hasOwn(
        documentElementState(ctx, this).attributes,
        String(name)
      );
    },
    getAttributeNames() {
      return Object.keys(documentElementState(ctx, this).attributes);
    },
    appendChild(child) {
      if (!child) {
        throw new TypeError(
          "Failed to execute 'appendChild': parameter 1 is not of type 'Node'."
        );
      }

      const state = documentElementState(ctx, this);
      state.children.push(child);

      if (ctx.elementState.has(child)) {
        documentElementState(ctx, child).parent = this;
      }

      return child;
    },
    removeChild(child) {
      const { children } = documentElementState(ctx, this);
      const index = children.indexOf(child);

      if (index !== -1) {
        children.splice(index, 1);

        if (ctx.elementState.has(child)) {
          documentElementState(ctx, child).parent = null;
        }
      }

      return child;
    },
    insertBefore(child) {
      return this.appendChild(child);
    },
    replaceChild(child) {
      return this.appendChild(child);
    },
    contains(other) {
      let current = other;

      while (current) {
        if (current === this) {
          return true;
        }

        current = ctx.elementState.has(current)
          ? documentElementState(ctx, current).parent
          : null;
      }

      return false;
    },
    cloneNode() {
      const clone = ctx.document.createElement(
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
    focus() {},
    blur() {},
    click() {},
    scrollIntoView() {},
    dispatchEvent(event) {
      return ctx.g.EventTarget.prototype.dispatchEvent.call(this, event);
    },
  });
}

function documentDefineTextClasses(ctx) {
  const { h } = ctx;
  const Text = h.defineClass("Text", ctx.g.EventTarget.prototype);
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

  const DocumentFragment = h.defineClass(
    "DocumentFragment",
    ctx.g.EventTarget.prototype
  );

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

function documentDefineDocumentClass(ctx) {
  const Document = ctx.h.defineClass("Document", ctx.g.EventTarget.prototype);
  ctx.Document = Document;
  documentDefineDocumentAccessors(ctx, Document);
  documentDefineDocumentMethods(ctx, Document);

  return Document;
}

function documentDefineDocumentAccessors(ctx, Document) {
  const { h } = ctx;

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
    get referrer() {
      return ctx.config.document.referrer;
    },
    get domain() {
      return ctx.config.location.hostname;
    },
    get cookie() {
      return cookieJar.join("; ");
    },
    set cookie(value) {
      const text = String(value).split(";")[0].trim();

      if (!text) {
        return;
      }

      const name = text.split("=")[0];
      cookieJar = cookieJar.filter((entry) => entry.split("=")[0] !== name);
      cookieJar.push(text);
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
    set title(value) {
      ctx.config.document.title = String(value);
    },
    get designMode() {
      return "off";
    },
    get dir() {
      return "ltr";
    },
    get activeElement() {
      return ctx.document.body;
    },
    get defaultView() {
      return ctx.g;
    },
    get location() {
      return ctx.g.location;
    },
    set location(value) {
      ctx.g.location.href = value;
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
  });
  void h;
}

function documentDefineDocumentMethods(ctx, Document) {
  ctx.h.methods(Document.prototype, {
    createElement(tagName) {
      const name = String(tagName || "div").toUpperCase();
      const element = Object.create(ctx.Element.prototype);
      const state = documentElementState(ctx, element);
      state.tagName = name;
      ctx.h.tag(
        element,
        `HTML${name.charAt(0)}${name.slice(1).toLowerCase()}Element`
      );

      return element;
    },
    createElementNS(namespace, tagName) {
      void namespace;

      return this.createElement(tagName);
    },
    createTextNode(text) {
      const node = Object.create(ctx.Text.prototype);
      ctx.nodeState.set(node, String(text));

      return node;
    },
    createComment(text) {
      return this.createTextNode(text);
    },
    createDocumentFragment() {
      return Object.create(ctx.DocumentFragment.prototype);
    },
    createEvent() {
      return new ctx.g.Event("");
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
  });
}

function documentCreateInstance(ctx) {
  const fonts = {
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
    if (typeof fonts[fontKey] === "function") {
      ctx.h.mark(fonts[fontKey], fontKey);
    }
  }

  ctx.fonts = fonts;

  const document = Object.create(ctx.Document.prototype);
  ctx.document = document;
  ctx.documentElement = document.createElement("html");
  ctx.head = document.createElement("head");
  ctx.body = document.createElement("body");
}
