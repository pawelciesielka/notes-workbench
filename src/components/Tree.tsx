import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import type { TreeNode } from "../lib/api";
import { SORT_LABELS, sortTree, type SortMap, type SortMode } from "../lib/treeSort";
import {
  CheckIcon,
  ChevronRight,
  CollapseIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  LockIcon,
  SearchIcon,
  SortDateIcon,
  SortNameIcon,
  SortOrderIcon,
  XIcon,
} from "./Icons";
import { ContextMenu, type MenuItem } from "./Menu";

const SORT_ICONS: Record<SortMode, (p: { size?: number }) => JSX.Element> = {
  order: SortOrderIcon,
  name: SortNameIcon,
  date: SortDateIcon,
};

/** Pozycje menu wyboru sortowania Folderu (wspólne dla przycisku w drzewie i menu kontekstowego). */
export function sortItems(current: SortMode, pick: (m: SortMode) => void): MenuItem[] {
  return (Object.keys(SORT_LABELS) as SortMode[]).map((m) => {
    const Icon = SORT_ICONS[m];
    return {
      label: SORT_LABELS[m],
      icon: m === current ? <CheckIcon size={15} /> : <Icon size={15} />,
      onClick: () => pick(m),
    };
  });
}

function norm(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Progi filtra „Zmienione”: od najszerszego do najwęższego (pozycje suwaka). */
const AGES = [
  { short: "wszystkie", label: "Wszystkie Notatki", days: 0 },
  { short: "rok", label: "Zmienione w ostatnim roku", days: 365 },
  { short: "3 mies.", label: "Zmienione w ostatnich 3 miesiącach", days: 91 },
  { short: "miesiąc", label: "Zmienione w ostatnim miesiącu", days: 31 },
  { short: "tydzień", label: "Zmienione w ostatnim tygodniu", days: 7 },
  { short: "doba", label: "Zmienione w ostatniej dobie", days: 1 },
];
const AGE_KEY = "nw.tree.age";
const DAY = 86_400_000;

function loadAge(): number {
  try {
    const v = Number(localStorage.getItem(AGE_KEY));
    return Number.isInteger(v) && v >= 0 && v < AGES.length ? v : 0;
  } catch {
    return 0;
  }
}

/** Krótki opis czasu modyfikacji: „dziś 14:05”, „wczoraj”, „5 dni temu”, „12.03.2025”. */
export function ago(ms: number, now: number): string {
  const d = new Date(ms);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const days = Math.floor((midnight.getTime() - ms) / DAY) + 1;
  if (ms >= midnight.getTime()) return `dziś ${d.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })}`;
  if (days === 1) return "wczoraj";
  if (days < 7) return `${days} dni temu`;
  return d.toLocaleDateString("pl-PL");
}

type Match = (n: TreeNode) => boolean;

/** Drzewo z odfiltrowanymi węzłami: zostają pasujące i ich przodkowie. */
function filterTree(nodes: TreeNode[], match: Match | null): TreeNode[] {
  if (!match) return nodes;
  const out: TreeNode[] = [];
  for (const n of nodes) {
    const kids = filterTree(n.children, match);
    if (match(n) || kids.length > 0) out.push({ ...n, children: kids });
  }
  return out;
}

/** Liczba Notatek zmienionych od `since` (z Notatkami folderów). */
function countNotes(list: TreeNode[], since: number): number {
  return list.reduce(
    (s, n) => s + ((n.kind === "note" || n.folder_note) && (n.modified ?? 0) >= since ? 1 : 0) + countNotes(n.children, since),
    0,
  );
}

/** Liczba Notatek w Folderze (z podfolderami i Notatkami folderów). */
function countIn(n: TreeNode): number {
  return n.children.reduce((s, c) => s + (c.kind === "note" ? 1 : 0) + (c.folder_note ? 1 : 0) + countIn(c), 0);
}

/** Foldery nad Notatką (do rozwinięcia, gdy Notatkę otwarto spoza drzewa). */
function ancestors(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

type Row = { node: TreeNode; depth: number; open: boolean };

type Props = {
  nodes: TreeNode[];
  selected: string | null;
  /** Notatki ukryte przed AI (oznaczane kłódką). */
  noai?: Set<string>;
  onOpen: (notePath: string) => void;
  /**
   * Prawy przycisk (albo klawisz Menu) na węźle; `null` to puste miejsce drzewa. `group` podane, gdy kliknięty
   * węzeł należy do zaznaczenia kilku węzłów (Ctrl / Shift + klik): wszystkie zaznaczone, w kolejności drzewa.
   */
  onMenu?: (node: TreeNode | null, x: number, y: number, group?: TreeNode[]) => void;
  /** Sortowanie Folderów (ścieżka → sposób; `""` to korzeń). Bez niego drzewo zostaje w Kolejności. */
  sort?: SortMap;
  onSort?: (folder: string, mode: SortMode) => void;
  /**
   * Przeciągnięcie węzłów (jednego albo kilku zaznaczonych, w kolejności drzewa) do Folderu `folder` (`""` to główny
   * poziom). `before` podane: miejsce w Kolejności (przed tą ścieżką, `null` na końcu); bez niego tylko przeniesienie.
   * Bez `onMove` drzewo nie pozwala przeciągać ani zaznaczać kilku węzłów.
   */
  onMove?: (nodes: TreeNode[], folder: string, before?: string | null) => void;
  /** Wiersz zaznaczony w drzewie (kliknięty albo wybrany klawiaturą); `null`, gdy zaznaczenie to otwarta Notatka. */
  onFocusChange?: (path: string | null) => void;
  /** Pokaż i zaznacz ten węzeł (np. świeżo utworzony Folder); `key` pozwala powtórzyć prośbę o tę samą ścieżkę. */
  reveal?: { path: string; key: number } | null;
};

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** Czy Folder `folder` leży w przeciąganym Folderze (albo nim jest). */
function inside(node: TreeNode, folder: string): boolean {
  return node.kind === "folder" && (folder === node.path || folder.startsWith(node.path + "/"));
}

/** „1 Notatka”, „3 Notatki”, „5 Notatek” (albo elementy, gdy są wśród nich Foldery). */
export function countLabel(nodes: TreeNode[]): string {
  const n = nodes.length;
  const few = n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14);
  if (nodes.every((x) => x.kind === "note")) return `${n} ${n === 1 ? "Notatka" : few ? "Notatki" : "Notatek"}`;
  return `${n} ${n === 1 ? "element" : few ? "elementy" : "elementów"}`;
}

/** Ile pikseli trzeba przesunąć wciśniętą myszą, zanim kliknięcie stanie się przeciąganiem. */
const DRAG_PX = 5;
/** Po tylu ms trzymania nad zwiniętym Folderem rozwijamy go. */
const EXPAND_MS = 600;
/** Część wysokości wiersza Folderu przy górnej i dolnej krawędzi, która znaczy „przed / za”, a nie „do środka”. */
const EDGE = 0.28;
/** Pas przy górnej i dolnej krawędzi listy (px), w którym przeciąganie przewija drzewo. */
const SCROLL_ZONE = 36;
/** Największa prędkość przewijania w trakcie przeciągania (px na klatkę). */
const SCROLL_MAX = 18;

/** Miejsce upuszczenia: do Folderu albo przed / za wierszem `row` (zmiana Kolejności). */
type Target = { folder: string; before?: string | null; row: string | null; edge: "into" | "top" | "bottom" };
type Drag = { nodes: TreeNode[]; x: number; y: number; target: Target | null };

export function Tree({ nodes, selected, noai, onOpen, onMenu, sort, onSort, onMove, onFocusChange, reveal }: Props) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const justDragged = useRef(false);
  /** Węzły zaznaczone Ctrl / Shift + klik (do przeniesienia razem). */
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** Początek zakresu dla Shift + klik. */
  const anchor = useRef<string | null>(null);
  const [sortMenu, setSortMenu] = useState<{ folder: string; x: number; y: number } | null>(null);
  const modeOf = (folder: string): SortMode => sort?.[folder] ?? "order";
  const openSortMenu = (folder: string, el: HTMLElement) => {
    const b = el.getBoundingClientRect();
    setSortMenu({ folder, x: b.left, y: b.bottom + 2 });
  };
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** Foldery zwinięte ręcznie w trakcie filtrowania (filtr rozwija wszystko; nowy filtr zaczyna od zera). */
  const [shut, setShut] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState<string | null>(null);
  const [age, setAgeState] = useState(loadAge);
  const listRef = useRef<HTMLDivElement>(null);
  const q = norm(query.trim());
  // Zaokrąglone do minuty, żeby filtr nie przeliczał się przy każdym odświeżeniu.
  const since = age > 0 ? Math.floor(Date.now() / 60_000) * 60_000 - AGES[age].days * DAY : 0;
  // Filtr aktywny: Foldery rozwinięte, żeby było widać pasujące Notatki.
  const filtering = q !== "" || since > 0;
  const filteringRef = useRef(filtering);
  filteringRef.current = filtering;
  useEffect(() => setShut(new Set()), [q, age]);
  const isOpenPath = (path: string) => (filtering ? !shut.has(path) : expanded.has(path));
  /** Rozwija Foldery nad `path` (w zwykłym widoku i w trakcie filtrowania). */
  const openAncestors = (path: string) => {
    const up = ancestors(path);
    setExpanded((prev) => {
      const need = up.filter((a) => !prev.has(a));
      if (!need.length) return prev;
      const next = new Set(prev);
      need.forEach((a) => next.add(a));
      return next;
    });
    setShut((prev) => {
      if (!up.some((a) => prev.has(a))) return prev;
      const next = new Set(prev);
      up.forEach((a) => next.delete(a));
      return next;
    });
  };
  const setAge = (v: number) => {
    setAgeState(v);
    try {
      localStorage.setItem(AGE_KEY, String(v));
    } catch {
      /* bez zapamiętania */
    }
  };
  const visible = useMemo(() => {
    const sorted = sort ? sortTree(nodes, sort) : nodes;
    if (!filtering) return sorted;
    const match: Match = (n) =>
      (q === "" || norm(n.title).includes(q)) && (since === 0 || (n.modified !== null && n.modified >= since));
    return filterTree(sorted, match);
  }, [nodes, sort, q, since, filtering]);
  const matched = useMemo(() => (since > 0 ? countNotes(visible, since) : 0), [visible, since]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    const walk = (list: TreeNode[]) =>
      list.forEach((n) => {
        if (n.kind === "folder") {
          m.set(n.path, countIn(n));
          walk(n.children);
        }
      });
    walk(nodes);
    return m;
  }, [nodes]);
  /** Wszystkie węzły po ścieżce, z kolejnością wyświetlania (także te w zwiniętych Folderach). */
  const byPath = useMemo(() => {
    const m = new Map<string, { node: TreeNode; i: number }>();
    const walk = (list: TreeNode[]) =>
      list.forEach((n) => {
        m.set(n.path, { node: n, i: m.size });
        walk(n.children);
      });
    walk(sort ? sortTree(nodes, sort) : nodes);
    return m;
  }, [nodes, sort]);
  // Po odświeżeniu drzewa (np. po przeniesieniu) zostają zaznaczone tylko węzły, które nadal istnieją.
  useEffect(() => {
    setPicked((prev) => ([...prev].every((p) => byPath.has(p)) ? prev : new Set([...prev].filter((p) => byPath.has(p)))));
  }, [byPath]);
  /** Zaznaczone węzły w kolejności drzewa, bez tych leżących w zaznaczonym Folderze (przeniosą się z nim). */
  const pickedNodes = (): TreeNode[] => {
    const list = [...picked].flatMap((p) => (byPath.has(p) ? [byPath.get(p)!] : [])).sort((a, b) => a.i - b.i);
    const folders = list.filter((x) => x.node.kind === "folder").map((x) => x.node.path);
    return list.map((x) => x.node).filter((n) => !folders.some((f) => n.path.startsWith(f + "/")));
  };
  /** Węzły, których dotyczy działanie na `n`: całe zaznaczenie, gdy `n` do niego należy, inaczej sam `n`. */
  const groupOf = (n: TreeNode): TreeNode[] => (picked.size > 1 && picked.has(n.path) ? pickedNodes() : [n]);

  // Notatka otwarta z wyszukiwania, grafu albo Linku: rozwijamy drogę do niej i przewijamy.
  useEffect(() => {
    if (!selected) return;
    openAncestors(selected);
    setFocus(null);
    const t = window.setTimeout(() => {
      listRef.current?.querySelector(".tree-row.active")?.scrollIntoView({ block: "nearest" });
    }, 30);
    return () => window.clearTimeout(t);
  }, [selected]);

  useEffect(() => {
    onFocusChange?.(focus);
  }, [focus, onFocusChange]);

  // Prośba o pokazanie węzła (np. nowo utworzonego): rozwijamy drogę, zaznaczamy i przewijamy, gdy wiersz już jest.
  const revealed = useRef<number | null>(null);
  useEffect(() => {
    if (!reveal || revealed.current === reveal.key) return;
    const el = listRef.current?.querySelector(`[data-path="${CSS.escape(reveal.path)}"]`);
    openAncestors(reveal.path);
    if (!el) return; // Wiersza jeszcze nie ma (drzewo się wczytuje albo rozwija): spróbujemy po następnym renderze.
    revealed.current = reveal.key;
    setFocus(reveal.path);
    el.scrollIntoView({ block: "nearest" });
  });

  // Wiersze w kolejności wyświetlania (do nawigacji klawiaturą).
  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (list: TreeNode[], depth: number) =>
      list.forEach((n) => {
        const open = n.kind === "folder" && (filtering ? !shut.has(n.path) : expanded.has(n.path));
        out.push({ node: n, depth, open });
        if (open) walk(n.children, depth + 1);
      });
    walk(visible, 0);
    return out;
  }, [visible, expanded, shut, filtering]);

  const toggle = (path: string, open?: boolean) =>
    // W trakcie filtrowania Foldery są otwarte, dopóki ich nie zwiniesz: przełączamy listę zwiniętych.
    filteringRef.current
      ? setShut((prev) => {
          const next = new Set(prev);
          const want = open ?? next.has(path);
          if (want) next.delete(path);
          else next.add(path);
          return next;
        })
      : setExpanded((prev) => {
      const next = new Set(prev);
      const want = open ?? !next.has(path);
      if (want) next.add(path);
      else next.delete(path);
      return next;
    });

  const activate = (n: TreeNode) => {
    if (n.kind === "folder") {
      toggle(n.path);
      if (n.folder_note) onOpen(n.folder_note);
    } else onOpen(n.path);
  };

  const isActive = (n: TreeNode) => selected !== null && (selected === n.path || selected === n.folder_note);

  /** Ścieżka wiersza otwartej Notatki (Notatka albo Folder z jej Notatką folderu). */
  const activePath = () => rows.find((r) => isActive(r.node))?.node.path ?? null;

  /** Ctrl + klik: dodaje węzeł do zaznaczenia albo go z niego zdejmuje (za pierwszym razem dołącza też bieżący wiersz). */
  const togglePick = (path: string) => {
    const cur = focus ?? activePath();
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.size === 0 && cur && cur !== path) next.add(cur);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    anchor.current = path;
  };

  /** Shift + klik: zaznacza widoczne wiersze od początku zakresu do `path`. */
  const pickRange = (path: string) => {
    const from = anchor.current ?? focus ?? activePath() ?? path;
    const b = rows.findIndex((r) => r.node.path === path);
    let a = rows.findIndex((r) => r.node.path === from);
    if (a < 0) a = b;
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    setPicked(new Set(rows.slice(lo, hi + 1).map((r) => r.node.path)));
  };

  // Sąsiedzi w wyświetlanej kolejności: następny węzeł w tym samym Folderze i pierwszy w Folderze.
  const { nextOf, firstOf } = useMemo(() => {
    const nextOf = new Map<string, string | null>();
    const firstOf = new Map<string, string>();
    const walk = (list: TreeNode[], parent: string) => {
      if (list.length) firstOf.set(parent, list[0].path);
      list.forEach((n, i) => {
        nextOf.set(n.path, list[i + 1]?.path ?? null);
        if (n.kind === "folder") walk(n.children, n.path);
      });
    };
    walk(visible, "");
    return { nextOf, firstOf };
  }, [visible]);

  /** Kolejność da się zmieniać tylko tam, gdzie Folder jest w Kolejności i nic nie jest odfiltrowane. */
  const reorderable = (folder: string) => !filtering && modeOf(folder) === "order";

  /** Miejsce upuszczenia węzłów `group` pod kursorem albo `null`, gdy tam nie można. */
  const targetAt = (group: TreeNode[], x: number, y: number): Target | null => {
    const el = document.elementFromPoint(x, y);
    if (!el || !listRef.current?.contains(el)) return null;
    const node = group[0];
    const from = parentOf(node.path);
    // Wszystkie przeciągane leżą w jednym Folderze (wtedy „do tego samego Folderu” nic nie zmienia).
    const same = group.every((n) => parentOf(n.path) === from);
    const into = (folder: string): Target | null =>
      !(same && folder === from) && !group.some((n) => inside(n, folder)) ? { folder, row: null, edge: "into" } : null;
    const at = (folder: string, before: string | null, row: string, edge: "top" | "bottom"): Target | null => {
      if (group.some((n) => inside(n, folder) || before === n.path)) return null;
      // Już tu stoi: nic do zmiany.
      if (group.length === 1 && folder === from && (nextOf.get(node.path) ?? null) === before) return null;
      return { folder, before, row, edge };
    };
    const row = el.closest<HTMLElement>(".tree-row");
    if (!row) return reorderable("") && same && from === "" ? at("", null, "", "bottom") : into("");
    const path = row.dataset.path ?? "";
    if (group.some((n) => n.path === path)) return null;
    const b = row.getBoundingClientRect();
    const frac = (y - b.top) / b.height;
    const isFolder = row.dataset.kind === "folder";
    if (isFolder && frac >= EDGE && frac <= 1 - EDGE) return into(path);
    const parent = parentOf(path);
    const top = isFolder ? frac < EDGE : frac < 0.5;
    if (!reorderable(parent)) return into(parent);
    if (top) return at(parent, path, path, "top");
    // Pod rozwiniętym Folderem: na początek jego zawartości.
    if (isFolder && row.dataset.open === "1" && firstOf.has(path) && reorderable(path))
      return at(path, firstOf.get(path)!, path, "bottom");
    return at(parent, nextOf.get(path) ?? null, path, "bottom");
  };

  // Przeciąganie trwa dłużej niż jeden render: zawsze sięgamy po aktualne mapy sąsiadów (Foldery się rozwijają).
  const targetRef = useRef(targetAt);
  targetRef.current = targetAt;

  /** Wiersz pod kursorem (do rozwijania zwiniętych Folderów w trakcie przeciągania). */
  const rowAt = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y);
    return el && listRef.current?.contains(el) ? el.closest<HTMLElement>(".tree-row") : null;
  };

  // Przeciąganie na zdarzeniach myszy: działa tak samo w oknie aplikacji i w przeglądarce.
  const startDrag = (e: ReactMouseEvent, node: TreeNode) => {
    if (!onMove || e.button !== 0) return;
    // Shift / Ctrl + klik zaznacza wiersze, nie tekst.
    if (e.shiftKey || e.ctrlKey || e.metaKey) e.preventDefault();
    const group = groupOf(node);
    const sx = e.clientX;
    const sy = e.clientY;
    let active = false;
    let hover: { path: string; timer: number } | null = null;
    let pos = { x: sx, y: sy };
    let frame = 0;
    let lastTop = -1;
    const clearHover = () => {
      if (hover) window.clearTimeout(hover.timer);
      hover = null;
    };
    const update = () => {
      const { x, y } = pos;
      const target = targetRef.current(group, x, y);
      // Zwinięty Folder, na który celujemy „do środka”, rozwijamy po chwili, żeby dało się upuścić głębiej.
      const row = rowAt(x, y);
      const over = target?.edge === "into" && row?.dataset.kind === "folder" && row.dataset.open !== "1" ? row.dataset.path! : null;
      if (over !== hover?.path) {
        clearHover();
        if (over) hover = { path: over, timer: window.setTimeout(() => toggle(over, true), EXPAND_MS) };
      }
      setDrag({ nodes: group, x, y, target });
    };
    // Kursor przy górnej albo dolnej krawędzi listy (lub poza nią): lista sama się przewija, im bliżej brzegu, tym szybciej.
    const tick = () => {
      frame = 0;
      const list = listRef.current;
      if (!active || !list) return;
      const b = list.getBoundingClientRect();
      const inX = pos.x >= b.left - 40 && pos.x <= b.right + 40;
      let dy = 0;
      if (inX && pos.y < b.top + SCROLL_ZONE) dy = -Math.min(SCROLL_MAX, Math.ceil(((b.top + SCROLL_ZONE - pos.y) / SCROLL_ZONE) * SCROLL_MAX * 0.6));
      else if (inX && pos.y > b.bottom - SCROLL_ZONE)
        dy = Math.min(SCROLL_MAX, Math.ceil(((pos.y - (b.bottom - SCROLL_ZONE)) / SCROLL_ZONE) * SCROLL_MAX * 0.6));
      if (dy) list.scrollTop += dy;
      // Lista przewinęła się (sama albo kółkiem myszy): pod nieruchomym kursorem jest inny wiersz.
      if (list.scrollTop !== lastTop) {
        lastTop = list.scrollTop;
        update();
      }
      if (dy) frame = requestAnimationFrame(tick);
    };
    const move = (ev: MouseEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < DRAG_PX) return;
        active = true;
        document.body.classList.add("tree-dragging");
        lastTop = listRef.current?.scrollTop ?? -1;
      }
      pos = { x: ev.clientX, y: ev.clientY };
      update();
      if (!frame) frame = requestAnimationFrame(tick);
    };
    // Przewinięcie kółkiem myszy w trakcie przeciągania: cel pod kursorem trzeba wyznaczyć na nowo.
    const list = listRef.current;
    const scrolled = () => {
      if (!active || !list || list.scrollTop === lastTop) return;
      lastTop = list.scrollTop;
      update();
    };
    const end = (ev: MouseEvent | null) => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      list?.removeEventListener("scroll", scrolled);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      window.removeEventListener("keydown", key, true);
      clearHover();
      document.body.classList.remove("tree-dragging");
      setDrag(null);
      if (!active) return;
      // Kliknięcie, które przyjdzie zaraz po puszczeniu przycisku, nie otwiera Notatki.
      justDragged.current = true;
      window.setTimeout(() => (justDragged.current = false), 0);
      const t = ev ? targetRef.current(group, ev.clientX, ev.clientY) : null;
      if (!t) return;
      onMove(group, t.folder, t.before);
      setPicked(new Set());
    };
    const up = (ev: MouseEvent) => end(ev);
    const key = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      end(null);
    };
    window.addEventListener("mousemove", move);
    list?.addEventListener("scroll", scrolled);
    window.addEventListener("mouseup", up);
    window.addEventListener("keydown", key, true);
  };

  const onKey = (e: KeyboardEvent) => {
    if (!rows.length) return;
    const cur = focus ?? rows.find((r) => isActive(r.node))?.node.path ?? null;
    let i = rows.findIndex((r) => r.node.path === cur);
    const r = rows[i];
    const go = (j: number) => {
      const n = rows[Math.max(0, Math.min(rows.length - 1, j))];
      setFocus(n.node.path);
      listRef.current?.querySelector(`[data-path="${CSS.escape(n.node.path)}"]`)?.scrollIntoView({ block: "nearest" });
    };
    switch (e.key) {
      case "ArrowDown":
        go(i < 0 ? 0 : i + 1);
        break;
      case "ArrowUp":
        go(i < 0 ? 0 : i - 1);
        break;
      case "ArrowRight":
        if (r?.node.kind === "folder") {
          if (!r.open) toggle(r.node.path, true);
          else go(i + 1);
        }
        break;
      case "ArrowLeft":
        if (r?.node.kind === "folder" && r.open) toggle(r.node.path, false);
        else if (r) {
          // Do Folderu nadrzędnego.
          while (i > 0 && rows[i].depth >= r.depth) i--;
          if (rows[i].depth < r.depth) go(i);
        }
        break;
      case "Enter":
        if (r) activate(r.node);
        break;
      case "Escape":
        if (!picked.size) return;
        setPicked(new Set());
        break;
      case "Home":
        go(0);
        break;
      case "ContextMenu":
      case "F10": {
        if (e.key === "F10" && !e.shiftKey) return;
        const el = r && listRef.current?.querySelector(`[data-path="${CSS.escape(r.node.path)}"]`);
        const b = el?.getBoundingClientRect();
        if (r && b) {
          const group = groupOf(r.node);
          onMenu?.(r.node, b.left + 24, b.bottom, group.length > 1 ? group : undefined);
        }
        break;
      }
      case "End":
        go(rows.length - 1);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const render = (list: TreeNode[], depth: number, parent: string) =>
    list.map((n) => {
      const byDate = modeOf(parent) === "date";
      const mode = isFolderNode(n) ? modeOf(n.path) : "order";
      const SortIcon = SORT_ICONS[mode];
      const isFolder = n.kind === "folder";
      const isOpen = isFolder && isOpenPath(n.path);
      const locked = !!noai && (noai.has(n.path) || (n.folder_note !== null && noai.has(n.folder_note)));
      const cls = [
        "tree-row",
        isFolder ? "folder" : "leaf",
        isActive(n) ? "active" : "",
        focus === n.path ? "focused" : "",
        picked.has(n.path) ? "picked" : "",
        drag?.nodes.some((d) => d.path === n.path) ? "drag-source" : "",
        isFolder && drag?.target?.edge === "into" && drag.target.folder === n.path ? "drop-target" : "",
        drag?.target?.row === n.path ? `drop-${drag.target.edge}` : "",
      ].join(" ");
      return (
        <div key={n.path} role="treeitem" aria-expanded={isFolder ? isOpen : undefined} aria-selected={isActive(n)}>
          <div
            className={cls}
            data-path={n.path}
            data-kind={n.kind}
            data-open={isOpen ? "1" : undefined}
            title={n.title}
            onMouseDown={(e) => startDrag(e, n)}
            onClick={(e) => {
              if (justDragged.current) return;
              if (onMove && (e.ctrlKey || e.metaKey)) {
                togglePick(n.path);
                setFocus(n.path);
                return;
              }
              if (onMove && e.shiftKey) {
                pickRange(n.path);
                setFocus(n.path);
                return;
              }
              if (picked.size) setPicked(new Set());
              anchor.current = n.path;
              setFocus(n.path);
              activate(n);
            }}
            onContextMenu={(e) => {
              if (!onMenu) return;
              e.preventDefault();
              e.stopPropagation();
              const group = groupOf(n);
              // Prawy klik poza zaznaczeniem zaczyna od nowa.
              if (group.length === 1 && picked.size) setPicked(new Set());
              setFocus(n.path);
              onMenu(n, e.clientX, e.clientY, group.length > 1 ? group : undefined);
            }}
          >
            {isFolder ? (
              <span
                className={`tree-chevron${isOpen ? " open" : ""}`}
                onClick={(e) => {
                  // Strzałka tylko zwija i rozwija, bez otwierania Notatki folderu.
                  e.stopPropagation();
                  toggle(n.path);
                }}
              >
                <ChevronRight size={14} />
              </span>
            ) : (
              <span className="tree-chevron spacer" />
            )}
            <span className="tree-icon">
              {isFolder ? isOpen ? <FolderOpenIcon size={15} /> : <FolderIcon size={15} /> : <FileIcon size={15} />}
            </span>
            <span className="tree-label">{n.title}</span>
            {locked && (
              <span className="tree-lock" title="Ukryta przed AI (#noai)">
                <LockIcon size={12} />
              </span>
            )}
            {(since > 0 || byDate) && !isFolder && n.modified !== null && (
              <span className="tree-age" title={new Date(n.modified).toLocaleString("pl-PL")}>
                {ago(n.modified, Date.now())}
              </span>
            )}
            {isFolder && onSort && (
              <button
                className={`tree-sort${mode !== "order" ? " on" : ""}`}
                title={`Sortowanie: ${SORT_LABELS[mode]}`}
                aria-label={`Sortowanie Folderu „${n.title}”: ${SORT_LABELS[mode]}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  openSortMenu(n.path, e.currentTarget);
                }}
              >
                <SortIcon size={13} />
              </button>
            )}
            {isFolder && <span className="tree-count">{counts.get(n.path) ?? 0}</span>}
          </div>
          {isOpen && n.children.length > 0 && (
            <div className="tree-children" role="group">
              {render(n.children, depth + 1, n.path)}
            </div>
          )}
        </div>
      );
    });

  return (
    <div className="tree">
      <div className="tree-tools">
        <label className="search-field">
          <SearchIcon size={14} />
          <input placeholder="Filtruj po tytule…" value={query} onChange={(e) => setQuery(e.target.value)} />
          {query && (
            <button className="icon-btn tiny" onClick={() => setQuery("")} aria-label="Wyczyść filtr">
              <XIcon size={12} />
            </button>
          )}
        </label>
        <button
          className="icon-btn"
          title="Zwiń wszystkie Foldery"
          aria-label="Zwiń wszystkie Foldery"
          onClick={() => {
            setExpanded(new Set());
            if (!filtering) return;
            const all = new Set<string>();
            const walk = (list: TreeNode[]) => list.forEach((n) => n.kind === "folder" && (all.add(n.path), walk(n.children)));
            walk(visible);
            setShut(all);
          }}
        >
          <CollapseIcon size={15} />
        </button>
        {onSort &&
          (() => {
            const RootIcon = SORT_ICONS[modeOf("")];
            return (
              <button
                className={`icon-btn${modeOf("") !== "order" ? " on" : ""}`}
                title={`Sortowanie głównego poziomu: ${SORT_LABELS[modeOf("")]}`}
                aria-label="Sortowanie głównego poziomu"
                onClick={(e) => openSortMenu("", e.currentTarget)}
              >
                <RootIcon size={15} />
              </button>
            );
          })()}
      </div>
      <div className={`tree-age-filter${age > 0 ? " on" : ""}`}>
        <div className="tree-age-head">
          <span>{AGES[age].label}</span>
          {age > 0 && (
            <>
              <span className="tree-age-count">{matched}</span>
              <button className="icon-btn tiny" onClick={() => setAge(0)} aria-label="Pokaż wszystkie Notatki" title="Pokaż wszystkie">
                <XIcon size={12} />
              </button>
            </>
          )}
        </div>
        <input
          type="range"
          min={0}
          max={AGES.length - 1}
          step={1}
          value={age}
          onChange={(e) => setAge(Number(e.target.value))}
          aria-label="Filtr po dacie modyfikacji"
          aria-valuetext={AGES[age].label}
        />
        <div className="tree-age-ticks">
          {AGES.map((a, i) => (
            <button key={a.short} className={i === age ? "on" : ""} onClick={() => setAge(i)}>
              {a.short}
            </button>
          ))}
        </div>
      </div>
      <div
        className={`tree-list${drag?.target && drag.target.folder === "" && !drag.target.row ? " drop-root" : ""}`}
        ref={listRef}
        role="tree"
        tabIndex={0}
        onKeyDown={onKey}
        onContextMenu={(e) => {
          if (!onMenu) return;
          e.preventDefault();
          onMenu(null, e.clientX, e.clientY);
        }}
      >
        {visible.length === 0 ? (
          <div className="muted pad">{filtering ? "Brak pasujących Notatek" : "Pusto"}</div>
        ) : (
          render(visible, 0, "")
        )}
      </div>
      {drag && (
        <div className="tree-drag-ghost" style={{ left: drag.x + 14, top: drag.y + 10 }}>
          {drag.nodes.length === 1 && drag.nodes[0].kind === "folder" ? <FolderIcon size={14} /> : <FileIcon size={14} />}
          <span>{drag.nodes.length === 1 ? drag.nodes[0].title : countLabel(drag.nodes)}</span>
          <span className="muted">
            {!drag.target
              ? "— tu nie można"
              : `→ ${drag.target.folder === "" ? "główny poziom" : drag.target.folder.split("/").pop()}${
                  drag.target.before !== undefined ? " (miejsce w Kolejności)" : ""
                }`}
          </span>
        </div>
      )}
      {sortMenu && onSort && (
        <ContextMenu
          x={sortMenu.x}
          y={sortMenu.y}
          items={sortItems(modeOf(sortMenu.folder), (m) => onSort(sortMenu.folder, m))}
          onClose={() => setSortMenu(null)}
        />
      )}
    </div>
  );
}

function isFolderNode(n: TreeNode): boolean {
  return n.kind === "folder";
}
