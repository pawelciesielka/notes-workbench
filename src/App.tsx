import { useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, folderOf, type Report, type Summary, type TreeNode } from "./lib/api";
import { Tree } from "./components/Tree";
import { NoteView } from "./components/NoteView";
import { ReportView } from "./components/ReportView";
import { ImportWizard } from "./components/ImportWizard";
import { TagsPanel } from "./components/TagsPanel";
import { GraphView } from "./components/GraphView";
import { SearchPanel } from "./components/SearchPanel";
import { ProposalsView } from "./components/ProposalsView";
import { McpView } from "./components/McpView";
import { ToolsView } from "./components/ToolsView";
import { BriefDialog } from "./components/Brief";
import { JarvisView } from "./components/JarvisView";
import { RecentView } from "./components/RecentView";
import { markViewed, moveViewed } from "./lib/recent";
import { useTheme, type ThemeMode } from "./lib/theme";
import { ContextMenu, FolderPicker, PromptDialog, type MenuItem } from "./components/Menu";
import { countLabel, sortItems } from "./components/Tree";
import { SORT_LABELS, useTreeSort } from "./lib/treeSort";
import { SIDEBAR_DEFAULT, useSidebarWidth } from "./lib/sidebarWidth";
import { UpdateBanner, UpdateFooter, useUpdates } from "./components/Updates";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  TargetIcon,
  CheckIcon,
  ClockIcon,
  FileIcon,
  FilePlusIcon,
  LinkIcon,
  LockIcon,
  MoveIcon,
  PencilIcon,
  RestoreIcon,
  TypeIcon,
  UnlockIcon,
  FolderIcon,
  FolderPlusIcon,
  FolderOpenAction,
  GraphIcon,
  ImportIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  ReportIcon,
  SearchIcon,
  SparkIcon,
  PlugIcon,
  SunIcon,
  TagIcon,
  ToolsIcon,
  TrashIcon,
  VaultIcon,
  XIcon,
} from "./components/Icons";

type Main =
  | { kind: "note"; path: string; edit?: boolean }
  | { kind: "graph" }
  | { kind: "proposals" }
  | { kind: "mcp" }
  | { kind: "tools" }
  | { kind: "brief" }
  | { kind: "jarvis" }
  | { kind: "report" }
  | { kind: "import" }
  | { kind: "empty" };

type Side = "notes" | "search" | "tags" | "trash";

function countNotes(nodes: TreeNode[]): number {
  return nodes.reduce((n, x) => n + (x.kind === "note" ? 1 : 0) + (x.folder_note ? 1 : 0) + countNotes(x.children), 0);
}

/** Węzeł o ścieżce `path` (dla Notatki folderu: jej Folder) i lista, w której leży. */
function findNode(nodes: TreeNode[], path: string): { node: TreeNode; siblings: TreeNode[] } | null {
  for (const n of nodes) {
    if (n.path === path || n.folder_note === path) return { node: n, siblings: nodes };
    if (n.kind === "folder" && path.startsWith(n.path + "/")) {
      const r = findNode(n.children, path);
      if (r) return r;
    }
  }
  return null;
}

/**
 * Gdzie wstawić nowy element obok zaznaczenia `anchor`: Folder (także przez jego Notatkę folderu) dostaje go
 * jako pierwszą pozycję, a obok Notatki ląduje on na tym samym poziomie, zaraz pod nią. `before` jak w `setPosition`.
 */
type Place = { folder: string; before?: string | null };
function placeNear(tree: TreeNode[], anchor: string | null): Place {
  const hit = anchor && !anchor.startsWith(".kosz/") ? findNode(tree, anchor) : null;
  if (!hit) return { folder: "" };
  const { node, siblings } = hit;
  if (node.kind === "folder") return { folder: node.path, before: node.children[0]?.path ?? null };
  const i = siblings.indexOf(node);
  return { folder: folderOf(node.path), before: siblings[i + 1]?.path ?? null };
}

export default function App() {
  const [vault, setVault] = useState<string | null | undefined>(undefined);
  const [side, setSide] = useState<Side>("notes");
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [trashTree, setTrashTree] = useState<TreeNode[]>([]);
  /** Wiersz zaznaczony w drzewie Notatek; `null`, gdy zaznaczeniem jest otwarta Notatka. */
  const [treeFocus, setTreeFocus] = useState<string | null>(null);
  /** Węzeł do pokazania w drzewie (świeżo utworzony). */
  const [reveal, setReveal] = useState<{ path: string; key: number } | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [main, setMain] = useState<Main>({ kind: "empty" });
  // Ostatnio otwarta Notatka: środek grafu lokalnego.
  const [lastNote, setLastNote] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [proposalCount, setProposalCount] = useState(0);
  const [themeMode, setThemeMode, theme] = useTheme();
  const [error, setError] = useState("");

  useEffect(() => {
    api.getVault().then((v) => {
      api.startMark(v ? "Skarbiec znany" : "brak Skarbca");
      setVault(v ?? null);
    });
  }, []);

  const loadTrees = useCallback(async () => {
    const [t, k] = await Promise.all([api.tree(false), api.tree(true)]);
    setTree(t);
    setTrashTree(k);
  }, []);

  const loadVault = useCallback(
    async (rebuild: boolean) => {
      try {
        // Raport importu pokazujemy tylko zaraz po imporcie (onImported), nie przy każdym otwarciu Skarbca.
        const [, s] = await Promise.all([
          loadTrees().then(() => api.startMark("drzewo wyświetlone")),
          api.index(rebuild),
        ]);
        setSummary(s);
        setReport(null);
        api.startMark(`dane wczytane (${s.notes.length} Notatek)`);
        api
          .proposals()
          .then((p) => setProposalCount(p.length))
          .catch(() => {});
      } catch (e) {
        setError(String(e));
      }
    },
    [loadTrees],
  );

  useEffect(() => {
    if (vault) loadVault(true);
  }, [vault, loadVault]);

  // Daily brief: przy pierwszym otwarciu aplikacji danego dnia (jeśli nie pokazało go już okno z Harmonogramu).
  useEffect(() => {
    if (!vault) return;
    let gone = false;
    (async () => {
      if (await api.briefSeen()) return;
      const b = await api.briefToday();
      if (!b || gone) return;
      await api.briefMarkSeen();
      setDialog(<BriefDialog brief={b} onClose={() => setDialog(null)} onOpenNote={(p) => openNote(p)} onError={setError} />);
    })().catch(() => {});
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault]);

  // Pliki mogły zmienić się poza aplikacją: po powrocie do okna odtwarzamy indeks.
  useEffect(() => {
    if (!vault) return;
    const onFocus = () => {
      api.startMark("powrót do okna: odświeżenie");
      loadVault(true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [vault, loadVault]);

  const onError = useCallback((m: string) => setError(m), []);

  // Ctrl+Shift+F: przejście do wyszukiwania z kursorem w polu.
  const [searchFocus, setSearchFocus] = useState(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSide("search");
        setSearchFocus((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const openNote = useCallback(
    (path: string, edit?: boolean) => {
      if (!path) return setMain({ kind: "empty" });
      if (path.startsWith(".kosz/")) setSide("trash");
      if (vault) markViewed(vault, path);
      setLastNote(path);
      setMain({ kind: "note", path, edit });
    },
    [vault],
  );

  const openTag = useCallback((t: string) => {
    setSide("tags");
    setTag(t);
  }, []);

  const onChanged = useCallback(
    (_treeChanged: boolean) => {
      api.index(false).then(setSummary).catch(() => {});
      // Drzewo odświeżane zawsze, bo niesie też daty modyfikacji (filtr „Zmienione”).
      loadTrees().catch((e) => setError(String(e)));
    },
    [loadTrees],
  );

  /** Zaznaczenie, obok którego powstają nowe elementy: wiersz wybrany w drzewie albo otwarta Notatka. */
  const anchor = treeFocus ?? (main.kind === "note" && !main.path.startsWith(".kosz/") ? main.path : null);
  const place = placeNear(tree, anchor);
  const placeLabel = (pl: Place) => (pl.folder ? `„${pl.folder.replace(/\//g, " / ")}”` : "głównym poziomie Skarbca");

  /** Tworzy Notatkę albo Folder w miejscu `pl`, odświeża drzewo i pokazuje w nim nowy element. */
  const createAt = async (pl: Place, kind: "note" | "folder", name = "") => {
    const p = kind === "note" ? await api.createNote(pl.folder, "") : await api.createFolder(pl.folder, name);
    if (pl.before !== undefined) await api.setPosition(p, pl.before).catch((e) => setError(String(e)));
    api.index(false).then(setSummary).catch(() => {});
    await loadTrees().catch((e) => setError(String(e)));
    if (kind === "note") openNote(p, true);
    else setReveal({ path: p, key: Date.now() });
  };

  const newNote = (pl: Place = place) => run(() => createAt(pl, "note"));

  const newFolder = (pl: Place = place) =>
    setDialog(
      <PromptDialog
        title={pl.folder ? `Nowy Folder w ${placeLabel(pl)}` : "Nowy Folder"}
        label="Nazwa"
        initial="Nowy Folder"
        okLabel="Utwórz"
        onClose={closeDialog}
        onOk={(name) => run(() => createAt(pl, "folder", name))}
      />,
    );

  const updates = useUpdates();
  const [sideWidth, setSideWidth] = useSidebarWidth();
  const [sideDragging, setSideDragging] = useState(false);

  // ===== Menu kontekstowe drzewa =====
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const treeSort = useTreeSort();
  const [dialog, setDialog] = useState<ReactNode>(null);
  const [info, setInfo] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const closeMenu = useCallback(() => setMenu(null), []);
  const closeDialog = () => setDialog(null);

  useEffect(() => {
    if (!info) return;
    const t = window.setTimeout(() => setInfo(""), 3500);
    return () => window.clearTimeout(t);
  }, [info]);

  const run = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      setError(String(e));
    }
  };

  const openPath = main.kind === "note" ? main.path : null;
  /** Otwarta Notatka zmieniła ścieżkę (przeniesienie, zmiana nazwy Folderu). */
  const followMove = (from: string, to: string, isFolder: boolean) => {
    if (vault && from !== to) moveViewed(vault, from, to, isFolder);
    if (!openPath) return;
    if (!isFolder && openPath === from) openNote(to);
    else if (isFolder && openPath.startsWith(from + "/")) openNote(to + openPath.slice(from.length));
  };
  const fixedMsg = (n: number) => (n > 0 ? ` Poprawiono Linki w ${n} Notatkach.` : "");

  /**
   * Przeciągnięcie w drzewie: Notatka albo Folder do Folderu `folder` (`""` to główny poziom), a gdy podano
   * `before`, także na to miejsce w Kolejności (przed tą ścieżką, `null` na końcu).
   */
  const onTreeMove = (nodes: TreeNode[], folder: string, before?: string | null) =>
    run(async () => {
      let moved = 0;
      let fixed = 0;
      // Po kolei: każdy staje przed `before`, więc zaznaczone zachowują między sobą kolejność z drzewa.
      try {
        for (const n of nodes) {
          const isFolder = n.kind === "folder";
          const moving = folder !== folderOf(n.path);
          let path = n.path;
          if (moving) {
            const r = isFolder ? await api.moveFolder(n.path, folder) : await api.moveNote(n.path, folder);
            path = r.path;
            fixed += r.fixed;
            moved++;
            followMove(n.path, path, isFolder);
          }
          if (before !== undefined) await api.setPosition(path, before);
        }
      } finally {
        onChanged(true);
        // Kolejność zapisuje się we frontmatterze, więc otwarta Notatka musi wczytać nową wersję pliku.
        if (!moved) setReloadKey((k) => k + 1);
      }
      const what = nodes.length === 1 ? `„${nodes[0].title}”` : countLabel(nodes);
      setInfo(moved ? `Przeniesiono ${what} do ${folder || "głównego poziomu"}.${fixedMsg(fixed)}` : `Zmieniono Kolejność: ${what}.`);
    });

  /** Menu kontekstowe dla kilku zaznaczonych węzłów (Ctrl / Shift + klik w drzewie). */
  const groupMenu = (nodes: TreeNode[]): MenuItem[] => {
    const label = countLabel(nodes);
    const notes = nodes.filter((n) => n.kind === "note");
    return [
      {
        label: `Przenieś ${label} do Folderu…`,
        icon: <MoveIcon size={15} />,
        onClick: () =>
          setDialog(
            <FolderPicker
              title={`Przenieś ${label}`}
              tree={tree}
              current={nodes.every((n) => folderOf(n.path) === folderOf(nodes[0].path)) ? folderOf(nodes[0].path) : null}
              onClose={closeDialog}
              onPick={(f) => {
                const bad = nodes.find((n) => n.kind === "folder" && (f === n.path || f.startsWith(n.path + "/")));
                if (bad) return setError(`Nie można przenieść Folderu „${bad.title}” do niego samego.`);
                onTreeMove(nodes, f);
              }}
            />,
          ),
      },
      ...(notes.length === nodes.length
        ? [
            { separator: true } as MenuItem,
            {
              label: `Przenieś ${label} do Kosza`,
              icon: <TrashIcon size={15} />,
              danger: true,
              onClick: () =>
                run(async () => {
                  if (!(await ask(`Przenieść ${label} do Kosza? Można je potem przywrócić.`, { title: "Do Kosza", kind: "warning" })))
                    return;
                  try {
                    for (const n of notes) await api.trashNote(n.path);
                  } finally {
                    onChanged(true);
                  }
                  if (openPath && notes.some((n) => n.path === openPath)) setMain({ kind: "empty" });
                }),
            },
          ]
        : []),
    ];
  };

  const noteMenu = (n: TreeNode): MenuItem[] => {
    const locked = summary?.noai.includes(n.path) ?? false;
    const stem = n.path.split("/").pop()!.replace(/\.md$/, "");
    const link = stem === n.title ? `[[${stem}]]` : `[[${stem}|${n.title}]]`;
    return [
      { label: "Otwórz", icon: <FileIcon size={15} />, onClick: () => openNote(n.path) },
      { label: "Edytuj", icon: <PencilIcon size={15} />, hint: "Ctrl+E", onClick: () => openNote(n.path, true) },
      {
        label: "Zmień tytuł…",
        icon: <TypeIcon size={15} />,
        onClick: () =>
          setDialog(
            <PromptDialog
              title="Zmień tytuł Notatki"
              label="Tytuł"
              initial={n.title}
              okLabel="Zmień"
              hint="Nazwa pliku zmieni się razem z tytułem; Linki w innych Notatkach zostaną poprawione."
              onClose={closeDialog}
              onOk={(t) =>
                run(async () => {
                  const r = await api.setTitle(n.path, t);
                  onChanged(true);
                  if (r.path !== n.path) followMove(n.path, r.path, false);
                  else setReloadKey((k) => k + 1);
                })
              }
            />,
          ),
      },
      { separator: true },
      {
        label: "Nowa Notatka obok",
        icon: <PlusIcon size={15} />,
        onClick: () => newNote(placeNear(tree, n.path)),
      },
      {
        label: "Nowy Folder obok…",
        icon: <FolderIcon size={15} />,
        onClick: () => newFolder(placeNear(tree, n.path)),
      },
      {
        label: "Przenieś do Folderu…",
        icon: <MoveIcon size={15} />,
        onClick: () =>
          setDialog(
            <FolderPicker
              title={`Przenieś „${n.title}”`}
              tree={tree}
              current={folderOf(n.path)}
              onClose={closeDialog}
              onPick={(f) =>
                run(async () => {
                  const r = await api.moveNote(n.path, f);
                  onChanged(true);
                  followMove(n.path, r.path, false);
                  setInfo(`Przeniesiono do ${f || "głównego katalogu"}.${fixedMsg(r.fixed)}`);
                })
              }
            />,
          ),
      },
      {
        label: "Kopiuj Link",
        icon: <LinkIcon size={15} />,
        hint: link.length > 22 ? undefined : link,
        title: link,
        onClick: () =>
          run(async () => {
            await navigator.clipboard.writeText(link);
            setInfo(`Skopiowano ${link}`);
          }),
      },
      {
        label: locked ? "Udostępnij AI" : "Ukryj przed AI",
        icon: locked ? <UnlockIcon size={15} /> : <LockIcon size={15} />,
        onClick: () =>
          run(async () => {
            await api.setNoai(n.path, !locked);
            const s = await api.index(false);
            setSummary(s);
            setReloadKey((k) => k + 1);
            if (locked && s.noai.includes(n.path))
              setError("Notatka nadal jest ukryta: Tag #noai ma w treści albo ma go Notatka folderu nad nią.");
          }),
      },
      { label: "Pokaż w Eksploratorze", icon: <FolderOpenAction size={15} />, onClick: () => run(() => api.revealPath(n.path)) },
      { separator: true },
      {
        label: "Przenieś do Kosza",
        icon: <TrashIcon size={15} />,
        danger: true,
        onClick: () =>
          run(async () => {
            if (!(await ask(`Przenieść Notatkę „${n.title}” do Kosza? Można ją potem przywrócić.`, { title: "Do Kosza", kind: "warning" })))
              return;
            await api.trashNote(n.path);
            onChanged(true);
            if (openPath === n.path) setMain({ kind: "empty" });
          }),
      },
    ];
  };

  const folderMenu = (n: TreeNode): MenuItem[] => {
    const locked = !!n.folder_note && (summary?.noai.includes(n.folder_note) ?? false);
    const count = (function c(x: TreeNode): number {
      return x.children.reduce((s, k) => s + (k.kind === "note" ? 1 : 0) + (k.folder_note ? 1 : 0) + c(k), 0);
    })(n) + (n.folder_note ? 1 : 0);
    return [
      ...(n.folder_note
        ? [{ label: "Otwórz Notatkę folderu", icon: <FileIcon size={15} />, onClick: () => openNote(n.folder_note!) }, { separator: true } as MenuItem]
        : []),
      {
        label: "Nowa Notatka w tym Folderze",
        icon: <PlusIcon size={15} />,
        onClick: () => newNote(placeNear(tree, n.path)),
      },
      {
        label: "Nowy Folder…",
        icon: <FolderIcon size={15} />,
        onClick: () => newFolder(placeNear(tree, n.path)),
      },
      {
        label: "Zmień nazwę…",
        icon: <TypeIcon size={15} />,
        onClick: () =>
          setDialog(
            <PromptDialog
              title="Zmień nazwę Folderu"
              label="Nazwa"
              initial={n.name}
              okLabel="Zmień"
              hint="Notatka folderu zmieni nazwę razem z nim, a Linki zapisane ze ścieżką zostaną poprawione."
              onClose={closeDialog}
              onOk={(name) =>
                run(async () => {
                  const r = await api.renameFolder(n.path, name);
                  onChanged(true);
                  followMove(n.path, r.path, true);
                  if (r.path !== n.path) setInfo(`Zmieniono nazwę Folderu.${fixedMsg(r.fixed)}`);
                })
              }
            />,
          ),
      },
      { separator: true },
      {
        label: locked ? "Udostępnij Folder AI" : "Ukryj Folder przed AI",
        icon: locked ? <UnlockIcon size={15} /> : <LockIcon size={15} />,
        title: locked ? undefined : "Dodaje Tag noai do Notatki folderu (tworzy ją, jeśli jej nie ma).",
        onClick: () =>
          run(async () => {
            await api.setFolderNoai(n.path, !locked);
            onChanged(true);
            setReloadKey((k) => k + 1);
          }),
      },
      { label: "Pokaż w Eksploratorze", icon: <FolderOpenAction size={15} />, onClick: () => run(() => api.revealPath(n.path)) },
      { separator: true },
      {
        label: "Przenieś Folder do Kosza",
        icon: <TrashIcon size={15} />,
        danger: true,
        onClick: () =>
          run(async () => {
            const msg = `Przenieść Folder „${n.title}”${count ? ` razem z ${count} Notatkami` : ""} do Kosza? Można go potem przywrócić.`;
            if (!(await ask(msg, { title: "Do Kosza", kind: "warning" }))) return;
            await api.trashFolder(n.path);
            onChanged(true);
            if (openPath && (openPath.startsWith(n.path + "/") || openPath === n.folder_note)) setMain({ kind: "empty" });
          }),
      },
    ];
  };

  const trashMenu = (n: TreeNode): MenuItem[] => [
    ...(n.kind === "note" ? [{ label: "Otwórz", icon: <FileIcon size={15} />, onClick: () => openNote(n.path) }] : []),
    {
      label: n.kind === "folder" ? "Przywróć Folder" : "Przywróć",
      icon: <RestoreIcon size={15} />,
      onClick: () =>
        run(async () => {
          const p = n.kind === "folder" ? await api.restoreFolder(n.path) : await api.restoreNote(n.path);
          onChanged(true);
          setInfo(`Przywrócono: ${p}`);
          if (openPath === n.path) openNote(p);
        }),
    },
    { label: "Pokaż w Eksploratorze", icon: <FolderOpenAction size={15} />, onClick: () => run(() => api.revealPath(n.path)) },
  ];

  const rootMenu = (): MenuItem[] => [
    {
      label: "Nowa Notatka",
      icon: <PlusIcon size={15} />,
      onClick: () =>
        run(async () => {
          const p = await api.createNote("", "");
          onChanged(true);
          openNote(p, true);
        }),
    },
    {
      label: "Nowy Folder…",
      icon: <FolderIcon size={15} />,
      onClick: () =>
        setDialog(
          <PromptDialog
            title="Nowy Folder"
            label="Nazwa"
            initial="Nowy Folder"
            okLabel="Utwórz"
            onClose={closeDialog}
            onOk={(name) =>
              run(async () => {
                await api.createFolder("", name);
                onChanged(true);
              })
            }
          />,
        ),
    },
    { label: "Pokaż Skarbiec w Eksploratorze", icon: <FolderOpenAction size={15} />, onClick: () => run(() => api.revealVault()) },
  ];

  const onTreeMenu = (n: TreeNode | null, x: number, y: number, group?: TreeNode[]) => {
    if (group && side !== "trash") return setMenu({ x, y, items: groupMenu(group) });
    let items =
      side === "trash" ? (n ? trashMenu(n) : []) : !n ? rootMenu() : n.kind === "folder" ? folderMenu(n) : noteMenu(n);
    if (side !== "trash" && (!n || n.kind === "folder")) {
      const folder = n ? n.path : "";
      const mode = treeSort.sort[folder] ?? "order";
      items = [
        ...items,
        { separator: true },
        {
          label: `Sortowanie: ${SORT_LABELS[mode]}…`,
          onClick: () => setMenu({ x, y, items: sortItems(mode, (m) => treeSort.setSort(folder, m)) }),
        },
      ];
    }
    if (items.length) setMenu({ x, y, items });
  };

  const openVault = async () => {
    const p = await open({ directory: true, title: "Wskaż katalog Skarbca" });
    if (typeof p !== "string") return;
    try {
      await api.setVault(p);
      setVault(p);
      setMain({ kind: "empty" });
    } catch (e) {
      setError(String(e));
    }
  };

  const onImported = (r: Report) => {
    setReport(r);
    setSide("notes");
    setVault(r.vault);
    setMain({ kind: "report" });
  };

  if (vault === undefined) return null;

  if (!vault) {
    return (
      <div className="welcome">
        {main.kind === "import" ? (
          <ImportWizard onDone={onImported} onCancel={() => setMain({ kind: "empty" })} />
        ) : (
          <div className="wizard">
            <h1>Notes Workbench</h1>
            <p className="muted">Notatki w plikach Markdown. Zacznij od Importu z All My Notes Organizer albo otwórz istniejący Skarbiec.</p>
            <div className="actions">
              <button onClick={openVault}>Otwórz Skarbiec…</button>
              <button className="primary" onClick={() => setMain({ kind: "import" })}>
                Importuj z AMNO…
              </button>
            </div>
            {error && <div className="banner bad">{error}</div>}
          </div>
        )}
      </div>
    );
  }

  const vaultName = vault.split(/[\\/]/).filter(Boolean).pop();
  const noaiSet = new Set(summary?.noai ?? []);
  const selected = main.kind === "note" ? main.path : null;

  const nextTheme: Record<ThemeMode, ThemeMode> = { auto: "light", light: "dark", dark: "auto" };
  const themeLabel: Record<ThemeMode, string> = {
    auto: "Motyw: jak w Windows",
    light: "Motyw: jasny",
    dark: "Motyw: ciemny",
  };
  const trashCount = countNotes(trashTree);

  const startSideDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const w0 = sideWidth;
    setSideDragging(true);
    const move = (ev: PointerEvent) => setSideWidth(w0 + ev.clientX - x0, false);
    const up = (ev: PointerEvent) => {
      setSideWidth(w0 + ev.clientX - x0);
      setSideDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div className={`app${sideDragging ? " side-dragging" : ""}`}>
      <aside className="sidebar" style={{ width: sideWidth }}>
        <div className="side-head">
          <div className="vault-name">
            <span className="vault-icon">
              <VaultIcon size={15} />
            </span>
            <div className="vault-text">
              <span className="vault-title">{vaultName}</span>
              <button
                className="vault-path"
                title={`Skarbiec: ${vault}\nKliknij, aby otworzyć katalog w Eksploratorze`}
                onClick={() => api.revealVault().catch((e) => setError(String(e)))}
              >
                <bdi dir="ltr">{vault}</bdi>
              </button>
            </div>
          </div>
          <div className="side-actions">
            <button
              className="icon-btn"
              onClick={() => setThemeMode(nextTheme[themeMode])}
              title={`${themeLabel[themeMode]} (kliknij, aby zmienić)`}
              aria-label={themeLabel[themeMode]}
            >
              {themeMode === "auto" ? <MonitorIcon /> : themeMode === "light" ? <SunIcon /> : <MoonIcon />}
            </button>
            <button className="icon-btn" onClick={openVault} title="Otwórz inny Skarbiec" aria-label="Otwórz inny Skarbiec">
              <FolderOpenAction />
            </button>
            <button
              className="icon-btn"
              onClick={() => setMain({ kind: "import" })}
              title="Import z AMNO do nowego Skarbca"
              aria-label="Import z AMNO"
            >
              <ImportIcon />
            </button>
          </div>
        </div>
        <div className="side-tools">
          <button
            className="primary new-note"
            onClick={() => void newNote()}
            title={`Nowa Notatka w ${placeLabel(place)}${place.before !== undefined ? " (obok zaznaczenia)" : ""}`}
            aria-label="Nowa Notatka"
          >
            <FilePlusIcon />
          </button>
          <button
            className="icon-btn"
            onClick={() => newFolder()}
            title={`Nowy Folder w ${placeLabel(place)}${place.before !== undefined ? " (obok zaznaczenia)" : ""}`}
            aria-label="Nowy Folder"
          >
            <FolderPlusIcon />
          </button>
          <button
            className={`icon-btn${main.kind === "empty" ? " on" : ""}`}
            onClick={() => setMain({ kind: "empty" })}
            title="Ostatnie Notatki: otwierane i zmieniane"
            aria-label="Ostatnie Notatki"
          >
            <ClockIcon />
          </button>
          <button
            className={`icon-btn${main.kind === "graph" ? " on" : ""}`}
            onClick={() => setMain({ kind: "graph" })}
            title="Graf wiedzy"
            aria-label="Graf wiedzy"
          >
            <GraphIcon />
          </button>
          <button
            className={`icon-btn${main.kind === "proposals" ? " on" : ""}`}
            onClick={() => setMain({ kind: "proposals" })}
            title="Propozycje powiązań i Tagów od AI"
            aria-label="Propozycje"
          >
            <SparkIcon />
            {proposalCount > 0 && <span className="badge">{proposalCount}</span>}
          </button>
          <button
            className={`icon-btn${main.kind === "jarvis" || main.kind === "brief" ? " on" : ""}`}
            onClick={() => setMain({ kind: "jarvis" })}
            title="Jarvis: zadania, fokus, podsumowanie dnia i Daily brief"
            aria-label="Jarvis"
          >
            <TargetIcon />
          </button>
          <button
            className={`icon-btn${main.kind === "mcp" ? " on" : ""}`}
            onClick={() => setMain({ kind: "mcp" })}
            title="Połącz z AI: Claude Desktop, Claude Code, Codex (MCP)"
            aria-label="Połącz z AI"
          >
            <PlugIcon />
          </button>
          <button
            className={`icon-btn${main.kind === "tools" ? " on" : ""}`}
            onClick={() => setMain({ kind: "tools" })}
            title="Narzędzia: często używane akcje"
            aria-label="Narzędzia"
          >
            <ToolsIcon />
          </button>
        </div>
        <div className="side-tabs" role="tablist">
          <button className={`tab${side === "notes" ? " on" : ""}`} onClick={() => setSide("notes")} title="Drzewo Notatek">
            <FolderIcon size={14} /> Notatki
          </button>
          <button className={`tab${side === "search" ? " on" : ""}`} onClick={() => setSide("search")} title="Szukaj (Ctrl+Shift+F)">
            <SearchIcon size={14} /> Szukaj
          </button>
          <button className={`tab${side === "tags" ? " on" : ""}`} onClick={() => setSide("tags")} title="Tagi">
            <TagIcon size={14} /> Tagi
            {(summary?.tags.length ?? 0) > 0 && <span className="tab-count">{summary?.tags.length}</span>}
          </button>
          <button className={`tab${side === "trash" ? " on" : ""}`} onClick={() => setSide("trash")} title="Kosz">
            <TrashIcon size={14} /> Kosz
            {trashCount > 0 && <span className="tab-count">{trashCount}</span>}
          </button>
        </div>
        {/* Panel wyszukiwania zostaje w drzewie DOM, żeby po przełączeniu zakładek nie gubić wyników. */}
        <div className="tree" style={{ display: side === "search" ? undefined : "none" }}>
          <SearchPanel active={side === "search"} activeNote={selected} focusKey={searchFocus} onOpen={openNote} onError={onError} />
        </div>
        {side === "search" ? null : side === "tags" ? (
          <div className="tree">
            <TagsPanel summary={summary} selected={tag} activeNote={selected} onSelect={setTag} onOpen={openNote} />
          </div>
        ) : (
          <Tree
            nodes={side === "trash" ? trashTree : tree}
            selected={selected}
            noai={noaiSet}
            onOpen={openNote}
            onMenu={onTreeMenu}
            onMove={side === "trash" ? undefined : onTreeMove}
            onFocusChange={side === "trash" ? undefined : setTreeFocus}
            reveal={side === "trash" ? null : reveal}
            sort={side === "trash" ? undefined : treeSort.sort}
            onSort={side === "trash" ? undefined : treeSort.setSort}
          />
        )}
        <div className="side-foot">
          {report && (
            <button
              className={`ghost side-report${report.ok ? "" : " bad"}${main.kind === "report" ? " on" : ""}`}
              onClick={() => setMain({ kind: "report" })}
            >
              <ReportIcon size={15} /> Raport importu {report.ok ? <CheckIcon size={14} /> : `(${report.errors} błędów)`}
            </button>
          )}
          <UpdateFooter updates={updates} />
        </div>
      </aside>
      <UpdateBanner updates={updates} />
      <div
        className="side-divider"
        role="separator"
        aria-orientation="vertical"
        aria-label="Szerokość panelu z drzewem"
        aria-valuenow={sideWidth}
        tabIndex={0}
        title="Przeciągnij, aby zmienić szerokość drzewa. Dwuklik: domyślna."
        onPointerDown={startSideDrag}
        onDoubleClick={() => setSideWidth(SIDEBAR_DEFAULT)}
        onKeyDown={(e) => {
          const d = e.key === "ArrowRight" ? 20 : e.key === "ArrowLeft" ? -20 : 0;
          if (!d) return;
          e.preventDefault();
          setSideWidth(sideWidth + d);
        }}
      />
      <main className="main">
        {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
        {dialog}
        {info && !error && (
          <div className="banner ok toast" onClick={() => setInfo("")} role="status">
            <CheckIcon size={15} />
            <span>{info}</span>
          </div>
        )}
        {error && (
          <div className="banner bad toast" onClick={() => setError("")} title="Kliknij, aby zamknąć" role="alert">
            <span>{error}</span>
            <XIcon size={14} />
          </div>
        )}
        {main.kind === "note" && (
          <NoteView
            key={`${main.path}#${reloadKey}`}
            path={main.path}
            startEditing={main.edit}
            summary={summary}
            onError={onError}
            onOpen={openNote}
            onTag={openTag}
            onChanged={onChanged}
            onRenamed={(from, to) => {
              if (vault) moveViewed(vault, from, to, false);
              openNote(to, true);
            }}
          />
        )}
        {main.kind === "graph" && (
          <GraphView center={lastNote} theme={theme} onOpen={openNote} onTag={openTag} onError={onError} />
        )}
        {(main.kind === "jarvis" || main.kind === "brief") && (
          <JarvisView onError={onError} onOpenNote={openNote} initialTab={main.kind === "brief" ? "brief" : "tasks"} />
        )}
        {main.kind === "tools" && <ToolsView onError={onError} />}
        {main.kind === "mcp" && <McpView onError={onError} onOpenProposals={() => setMain({ kind: "proposals" })} />}
        {main.kind === "proposals" && (
          <ProposalsView
            onOpen={openNote}
            onError={onError}
            onChanged={() => {
              onChanged(false);
              api
                .proposals()
                .then((p) => setProposalCount(p.length))
                .catch(() => {});
            }}
          />
        )}
        {main.kind === "report" && report && <ReportView report={report} onOpen={openNote} />}
        {main.kind === "import" && (
          <div className="welcome">
            <ImportWizard onDone={onImported} onCancel={() => setMain({ kind: "empty" })} />
          </div>
        )}
        {main.kind === "empty" && (
          <RecentView vault={vault} tree={tree} onOpen={openNote}>
            <details className="recent-keys">
              <summary>Skróty klawiszowe</summary>
              <div className="shortcuts">
                <kbd>Ctrl+Shift+F</kbd>
                <span>Szukaj w treści</span>
                <kbd>Ctrl+E</kbd>
                <span>Edycja i podgląd Notatki</span>
                <kbd>Ctrl+S</kbd>
                <span>Zapisz od razu (zapis i tak dzieje się sam)</span>
                <kbd>↑ ↓ ← →</kbd>
                <span>Poruszanie się po drzewie</span>
                <kbd>[[</kbd>
                <span>Link do innej Notatki (w edycji)</span>
                <kbd>Ctrl+;</kbd>
                <span>Wstaw datę (Ctrl+Shift+; z godziną)</span>
              </div>
            </details>
          </RecentView>
        )}
      </main>
    </div>
  );
}
