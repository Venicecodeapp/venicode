/**
 * Just enough of a document to draw markdown into, for tests that have to
 * know which nodes were kept and which were made anew. No library: the
 * workspace has none, and the drawing code uses a small part of the DOM.
 */
export class FakeNode {
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  nodeType = 0;

  remove(): void {
    const siblings = this.parentNode?.childNodes;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }

  replaceWith(next: FakeNode): void {
    this.parentNode?.replaceChild(next, this);
  }

  isEqualNode(other: FakeNode): boolean {
    return write(this) === write(other);
  }

  cloneNode(_deep: boolean): FakeNode {
    throw new Error("only elements and text are cloned");
  }
}

export class FakeText extends FakeNode {
  override nodeType = 3;
  constructor(public data: string) {
    super();
  }
  appendData(more: string): void {
    this.data += more;
  }
  override cloneNode(): FakeText {
    return new FakeText(this.data);
  }
}

export class FakeElement extends FakeNode {
  override nodeType = 1;
  readonly attributes = new Map<string, string>();
  constructor(readonly tagName: string) {
    super();
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }
  get lastElementChild(): FakeElement | null {
    return this.children.at(-1) ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((node) => (node instanceof FakeText ? node.data : (node as FakeElement).textContent)).join("");
  }
  set textContent(text: string) {
    for (const child of [...this.childNodes]) child.remove();
    if (text) this.appendChild(new FakeText(text));
  }
  set className(value: string) { this.attributes.set("class", value); }
  get className(): string { return this.attributes.get("class") ?? ""; }
  /** Only what the drawing code uses of it. */
  get classList(): { add(name: string): void; contains(name: string): boolean } {
    return {
      add: (name) => { if (!this.className.split(" ").includes(name)) this.className = [this.className, name].filter(Boolean).join(" "); },
      contains: (name) => this.className.split(" ").includes(name),
    };
  }
  set hidden(value: boolean) { if (value) this.attributes.set("hidden", ""); else this.attributes.delete("hidden"); }
  get hidden(): boolean { return this.attributes.has("hidden"); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  /** The first element inside with this class or tag name: `.mark`, `code`. */
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      const fits = selector.startsWith(".") ? child.classList.contains(selector.slice(1)) : child.tagName === selector.toUpperCase();
      const found = fits ? child : child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  /** Call what listens for `type`, as a click would. */
  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ stopPropagation() {}, preventDefault() {} });
  }
  set type(value: string) { this.attributes.set("type", value); }
  set href(value: string) { this.attributes.set("href", value); }
  set title(value: string) { this.attributes.set("title", value); }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  appendChild(node: FakeNode): void {
    node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const node of nodes) this.appendChild(typeof node === "string" ? new FakeText(node) : node);
  }
  replaceChild(next: FakeNode, now: FakeNode): void {
    next.remove();
    next.parentNode = this;
    this.childNodes[this.childNodes.indexOf(now)] = next;
    now.parentNode = null;
  }
  removeChild(node: FakeNode): void {
    node.remove();
  }
  override cloneNode(deep: boolean): FakeElement {
    const copy = new FakeElement(this.tagName);
    for (const [name, value] of this.attributes) copy.attributes.set(name, value);
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
}

/** A node written out, to compare two drawings. */
export function write(node: FakeNode): string {
  if (node instanceof FakeText) return JSON.stringify(node.data);
  const el = node as FakeElement;
  const attributes = [...el.attributes].sort().map(([name, value]) => ` ${name}=${JSON.stringify(value)}`).join("");
  return `<${el.tagName}${attributes}>${el.childNodes.map(write).join("")}</${el.tagName}>`;
}

export const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
  createTextNode: (text: string) => new FakeText(text),
  createDocumentFragment: () => new FakeElement("#fragment"),
} as unknown as Document;

export const fakeElement = (tag = "DIV"): FakeElement => new FakeElement(tag);
