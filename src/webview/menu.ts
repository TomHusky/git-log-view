// 自绘的下拉菜单，替代浏览器自带的 <select> / <datalist>（那个在 VS Code 里很难看、也不能分组搜索）。
//   PopupMenu：弹出的菜单本身，可带搜索框、分组标题、当前项的勾；键盘 ↑ ↓ Home End 回车 Esc。
//   Dropdown：一个按钮 + PopupMenu，用法和 <select> 差不多（value / setItems / onChange）。
// 颜色全部取 VS Code 的菜单主题变量，样式在 main.css 的「下拉菜单」一节。

export interface MenuItem {
  value: string;
  label: string;
  /** 分组标题：相邻的同组项目放在一个标题下面 */
  group?: string;
  /** 右侧的灰色说明 */
  hint?: string;
  title?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svg(path: string, cls: string): SVGSVGElement {
  const s = document.createElementNS(SVG_NS, "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("class", cls);
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", path);
  s.appendChild(p);
  return s;
}

const caret = (): SVGSVGElement => svg("M4 6.2l4 4 4-4", "dd-caret");
const check = (): SVGSVGElement => svg("M3 8.4l3.3 3.3L13 5", "menu-check-icon");

function div(cls: string, text?: string): HTMLDivElement {
  const d = document.createElement("div");
  d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
}

/** 同一时间只开一个菜单 */
let current: PopupMenu | null = null;

export interface PopupOptions {
  anchor: HTMLElement;
  items: MenuItem[];
  selected?: string;
  searchable?: boolean;
  /** true：菜单自己接管键盘（下拉按钮）；false：焦点留在锚点输入框里，由外面调 move / pickActive（作者联想） */
  capture?: boolean;
  /** 菜单至少这么宽（默认跟锚点一样宽） */
  minWidth?: number;
  emptyText?: string;
  onPick: (value: string) => void;
  onClose?: () => void;
}

export class PopupMenu {
  private readonly root = div("menu");
  private readonly list = div("menu-list");
  private search: HTMLInputElement | undefined;
  private visible: MenuItem[] = [];
  private active = -1;
  private items: MenuItem[];
  private selected: string | undefined;
  private closed = false;

  constructor(private readonly opts: PopupOptions) {
    this.items = opts.items;
    this.selected = opts.selected;
  }

  open(): void {
    current?.close();
    current = this;
    const { root, opts } = this;
    root.setAttribute("role", "listbox");
    root.tabIndex = -1;
    if (opts.searchable) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "menu-search";
      input.placeholder = "搜索…";
      input.spellcheck = false;
      input.addEventListener("input", () => this.render(true));
      this.search = input;
      root.appendChild(input);
    }
    root.appendChild(this.list);
    document.body.appendChild(root);

    // 点菜单不要让锚点输入框失去焦点
    root.addEventListener("mousedown", (e) => {
      if (e.target !== this.search) e.preventDefault();
    });
    root.addEventListener("mouseover", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>(".menu-item");
      if (el) this.setActive(Number(el.dataset.i), false);
    });
    root.addEventListener("click", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>(".menu-item");
      if (el) this.pick(this.visible[Number(el.dataset.i)]);
    });
    if (opts.capture !== false) root.addEventListener("keydown", (e) => this.onKey(e));
    document.addEventListener("mousedown", this.onOutside, true);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("resize", this.onBlur);

    this.render(true);
    this.place();
    if (opts.capture !== false) (this.search ?? root).focus({ preventScroll: true });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (current === this) current = null;
    document.removeEventListener("mousedown", this.onOutside, true);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("resize", this.onBlur);
    this.root.remove();
    this.opts.onClose?.();
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** 联想：输入变化后换一批候选项 */
  update(items: MenuItem[]): void {
    this.items = items;
    this.render(true);
    this.place();
  }

  move(delta: number): void {
    if (!this.visible.length) return;
    const n = this.visible.length;
    this.setActive(this.active < 0 ? (delta > 0 ? 0 : n - 1) : (this.active + delta + n) % n, true);
  }

  /** 回车：选中高亮项；没有高亮项返回 false */
  pickActive(): boolean {
    const item = this.visible[this.active];
    if (!item) return false;
    this.pick(item);
    return true;
  }

  // ------------------------------------------------------------ 内部

  private readonly onOutside = (e: MouseEvent): void => {
    const t = e.target as Node;
    if (!this.root.contains(t) && !this.opts.anchor.contains(t)) this.close();
  };

  private readonly onBlur = (): void => this.close();

  private pick(item: MenuItem | undefined): void {
    if (!item) return;
    this.close();
    this.opts.onPick(item.value);
  }

  private onKey(e: KeyboardEvent): void {
    switch (e.key) {
      case "ArrowDown":
        this.move(1);
        break;
      case "ArrowUp":
        this.move(-1);
        break;
      case "Home":
        if (this.search) return; // 搜索框里 Home / End 是移动光标
        this.setActive(0, true);
        break;
      case "End":
        if (this.search) return;
        this.setActive(this.visible.length - 1, true);
        break;
      case "Enter":
        this.pickActive();
        break;
      case "Escape":
        this.close();
        this.opts.anchor.focus();
        break;
      case "Tab":
        this.close();
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private render(resetActive: boolean): void {
    const q = this.search?.value.trim().toLowerCase() ?? "";
    this.visible = q ? this.items.filter((i) => i.label.toLowerCase().includes(q)) : this.items;
    this.list.textContent = "";
    let group: string | undefined;
    this.visible.forEach((item, i) => {
      if (item.group !== group) {
        group = item.group;
        if (group) this.list.appendChild(div("menu-group", group));
      }
      const row = div(`menu-item${item.value === this.selected ? " selected" : ""}`);
      row.dataset.i = String(i);
      row.dataset.value = item.value;
      row.setAttribute("role", "option");
      if (item.title) row.title = item.title;
      const mark = div("menu-check");
      if (item.value === this.selected) mark.appendChild(check());
      row.append(mark, div("menu-label", item.label));
      if (item.hint) row.appendChild(div("menu-hint", item.hint));
      this.list.appendChild(row);
    });
    if (!this.visible.length) this.list.appendChild(div("menu-empty", this.opts.emptyText ?? "没有匹配的项"));
    if (resetActive) {
      const sel = this.visible.findIndex((i) => i.value === this.selected);
      this.active = this.opts.capture === false ? -1 : sel >= 0 ? sel : this.search ? 0 : -1;
    }
    this.setActive(this.active, resetActive);
  }

  private setActive(i: number, scroll: boolean): void {
    this.active = i;
    this.list.querySelectorAll(".menu-item").forEach((el) => el.classList.toggle("active", Number((el as HTMLElement).dataset.i) === i));
    if (scroll) this.list.querySelector(".menu-item.active")?.scrollIntoView({ block: "nearest" });
  }

  /** 放在锚点下面；下面放不下、上面更宽裕时翻到上面 */
  private place(): void {
    const { root, list, search } = this;
    const a = this.opts.anchor.getBoundingClientRect();
    const margin = 6;
    root.style.visibility = "hidden";
    root.style.maxHeight = "";
    list.style.maxHeight = "";
    root.style.minWidth = `${Math.max(this.opts.minWidth ?? 0, Math.min(a.width, 360))}px`;
    root.style.maxWidth = `${Math.min(520, window.innerWidth - margin * 2)}px`;
    const below = window.innerHeight - a.bottom - margin - 4;
    const above = a.top - margin - 4;
    const natural = root.offsetHeight;
    const up = natural > below && above > below;
    const room = Math.max(96, up ? above : below);
    root.style.maxHeight = `${room}px`;
    list.style.maxHeight = `${room - 10 - (search ? search.offsetHeight + 8 : 0)}px`;
    const h = Math.min(root.offsetHeight, room);
    root.style.top = `${up ? a.top - 4 - h : a.bottom + 4}px`;
    root.style.left = `${Math.max(margin, Math.min(a.left, window.innerWidth - root.offsetWidth - margin))}px`;
    root.style.visibility = "";
  }
}

/** 测试用：当前打开的菜单里有什么 */
export function menuState(): { open: boolean; items: string[]; groups: string[]; selected: string | null; active: string | null } {
  const root = document.querySelector<HTMLElement>(".menu");
  if (!root) return { open: false, items: [], groups: [], selected: null, active: null };
  const text = (e: Element | null): string | null => e?.querySelector(".menu-label")?.textContent ?? null;
  return {
    open: true,
    items: [...root.querySelectorAll(".menu-item")].map((e) => text(e) ?? ""),
    groups: [...root.querySelectorAll(".menu-group")].map((e) => e.textContent ?? ""),
    selected: text(root.querySelector(".menu-item.selected")),
    active: text(root.querySelector(".menu-item.active")),
  };
}

export function clickMenuItem(value: string): boolean {
  const el = [...document.querySelectorAll<HTMLElement>(".menu-item")].find((e) => e.dataset.value === value);
  el?.click();
  return !!el;
}

export interface DropdownOptions {
  /** 测试里认这个按钮用 */
  name: string;
  title: string;
  searchable?: boolean;
  /** 按钮前面的小图标 */
  icon?: SVGSVGElement;
  /** 没有匹配项时按钮上显示什么 */
  placeholder?: string;
}

export class Dropdown {
  readonly el: HTMLButtonElement;
  onChange: (value: string) => void = () => undefined;
  private items: MenuItem[] = [];
  private current = "";
  private menu: PopupMenu | undefined;
  private readonly labelEl = document.createElement("span");

  constructor(private readonly opts: DropdownOptions) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `dd ${opts.name}`;
    b.dataset.name = opts.name;
    b.title = opts.title;
    b.setAttribute("aria-haspopup", "listbox");
    b.setAttribute("aria-expanded", "false");
    this.labelEl.className = "dd-label";
    if (opts.icon) b.appendChild(opts.icon);
    b.append(this.labelEl, caret());
    b.addEventListener("click", () => (this.menu?.isOpen ? this.menu.close() : this.open()));
    b.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        this.open();
      }
    });
    this.el = b;
    this.refresh();
  }

  get value(): string {
    return this.current;
  }

  set value(v: string) {
    this.current = v;
    this.refresh();
  }

  get options(): readonly MenuItem[] {
    return this.items;
  }

  has(value: string): boolean {
    return this.items.some((i) => i.value === value);
  }

  setItems(items: MenuItem[]): void {
    this.items = items;
    this.refresh();
  }

  open(): void {
    if (this.menu?.isOpen) return;
    this.el.setAttribute("aria-expanded", "true");
    this.menu = new PopupMenu({
      anchor: this.el,
      items: this.items,
      selected: this.current,
      searchable: this.opts.searchable ?? this.items.length > 14,
      onPick: (v) => {
        if (v !== this.current) {
          this.current = v;
          this.refresh();
          this.onChange(v);
        }
        this.el.focus();
      },
      onClose: () => this.el.setAttribute("aria-expanded", "false"),
    });
    this.menu.open();
  }

  close(): void {
    this.menu?.close();
  }

  private refresh(): void {
    const item = this.items.find((i) => i.value === this.current);
    this.labelEl.textContent = item?.label ?? this.opts.placeholder ?? "";
    this.el.title = item?.title ? `${this.opts.title}：${item.title}` : this.opts.title;
  }
}
