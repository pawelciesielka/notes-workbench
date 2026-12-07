//! Odczyt Skarbca: drzewo Folderów i Notatek, treść Notatki, Kosz.

use crate::crypto;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const APP_DIR: &str = amno_import::APP_DIR;
pub const TRASH_DIR: &str = amno_import::TRASH_DIR;

#[derive(Serialize, Clone)]
pub struct TreeNode {
    pub name: String,
    /// Ścieżka względem Skarbca, z ukośnikami `/`.
    pub path: String,
    pub kind: &'static str,
    pub title: String,
    pub order: Option<i64>,
    /// Notatka folderu (ścieżka), otwierana po wybraniu Folderu.
    pub folder_note: Option<String>,
    /// Czas ostatniej modyfikacji pliku (ms od 1970); dla Folderu: jego Notatki folderu.
    pub modified: Option<i64>,
    pub children: Vec<TreeNode>,
}

fn mtime_ms(meta: Option<fs::Metadata>) -> Option<i64> {
    let t = meta?.modified().ok()?;
    Some(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
}

#[derive(Serialize)]
pub struct NoteData {
    pub path: String,
    pub title: String,
    pub frontmatter: String,
    pub body: String,
    /// Pełna treść pliku; dla zaszyfrowanej Notatki: odszyfrowana (gdy jest klucz).
    pub raw: String,
    /// Plik Notatki jest zaszyfrowany na dysku (Notatka ukryta przed AI).
    pub encrypted: bool,
    /// Zaszyfrowana, a klucz nie jest dostępny: treści nie da się pokazać ani zmienić.
    pub locked: bool,
}

/// Treść pliku Notatki do pracy w aplikacji.
pub struct Loaded {
    pub raw: String,
    pub encrypted: bool,
    pub locked: bool,
}

/// Wczytuje plik Notatki; zaszyfrowany odszyfrowuje, jeśli jest klucz (inaczej zwraca jawny nagłówek i szyfrogram).
pub fn load(p: &Path) -> Result<Loaded, String> {
    let raw = fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?;
    if !crypto::is_encrypted_note(&raw) {
        return Ok(Loaded { raw, encrypted: false, locked: false });
    }
    match crypto::key() {
        Some(k) => Ok(Loaded { raw: crypto::decrypt_note(&k, &raw)?, encrypted: true, locked: false }),
        None => Ok(Loaded { raw, encrypted: true, locked: true }),
    }
}

/// Jak `load`, ale do zmiany: zaszyfrowanej Notatki bez klucza nie zmieniamy.
fn load_for_write(p: &Path) -> Result<Loaded, String> {
    let l = load(p)?;
    if l.locked {
        return Err(crypto::LOCKED.into());
    }
    Ok(l)
}

/// Zapisuje treść Notatki; zaszyfrowana zostaje zaszyfrowana.
fn store(p: &Path, plain: &str, encrypted: bool) -> Result<(), String> {
    if encrypted {
        let k = crypto::key().ok_or(crypto::LOCKED)?;
        return write_atomic(p, &crypto::encrypt_note(&k, plain));
    }
    write_atomic(p, plain)
}

/// Treść Notatki do indeksów: odszyfrowana, gdy się da; `None`, gdy pliku nie ma.
pub fn read_raw(p: &Path) -> Option<(String, bool)> {
    load(p).ok().map(|l| (l.raw, l.encrypted))
}

/// Zmienia treść pliku Notatki funkcją `f` (z szyfrowaniem). Zwraca, czy coś zapisano.
pub fn rewrite(p: &Path, f: impl FnOnce(&str) -> String) -> Result<bool, String> {
    let l = load_for_write(p)?;
    let new = f(&l.raw);
    if new == l.raw {
        return Ok(false);
    }
    store(p, &new, l.encrypted)?;
    Ok(true)
}

/// Rozdziela frontmatter (bez ograniczników `---`) i treść.
pub fn split_frontmatter(raw: &str) -> (&str, &str) {
    let r = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let Some(rest) = r.strip_prefix("---\n").or_else(|| r.strip_prefix("---\r\n")) else {
        return ("", r);
    };
    let mut pos = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            let fm = &rest[..pos];
            let body = &rest[pos + line.len()..];
            return (fm, body.trim_start_matches(['\r', '\n']));
        }
        pos += line.len();
    }
    ("", r)
}

pub fn fm_value(fm: &str, key: &str) -> Option<String> {
    for line in fm.lines() {
        if let Some(v) = line.strip_prefix(&format!("{key}:")) {
            let v = v.trim();
            if v.starts_with('"') {
                if let Ok(s) = serde_json::from_str::<String>(v) {
                    return Some(s);
                }
            }
            let v = v.trim_matches(|c| c == '\'' || c == '"');
            return Some(v.to_string());
        }
    }
    None
}

/// Początek pliku (frontmatter); zaszyfrowana Notatka ma tu jawny nagłówek.
pub fn head(path: &Path) -> String {
    // Frontmatter jest na początku pliku; 4 KB wystarcza.
    use std::io::Read;
    let mut buf = vec![0u8; 4096];
    let n = fs::File::open(path).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

fn folder_orders(vault: &Path) -> HashMap<String, i64> {
    fs::read_to_string(vault.join(APP_DIR).join("kolejnosc-folderow.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// `deep`: z podfolderami; bez tego tylko jeden poziom (Foldery bez zawartości i bez Notatki folderu).
fn read_dir_tree(vault: &Path, dir: &Path, orders: &HashMap<String, i64>, deep: bool) -> Vec<TreeNode> {
    let Ok(rd) = fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            if name.ends_with(".assets") {
                continue;
            }
            let r = rel(vault, &p);
            let mut children = if deep { read_dir_tree(vault, &p, orders, true) } else { Vec::new() };
            let fnote = children.iter().position(|c| c.kind == "note" && c.name == name);
            let folder_note = fnote.map(|i| children.remove(i));
            out.push(TreeNode {
                title: name.clone(),
                name,
                order: orders.get(&r).copied(),
                path: r,
                kind: "folder",
                modified: folder_note.as_ref().and_then(|n| n.modified),
                folder_note: folder_note.map(|n| n.path),
                children,
            });
        } else if name.to_lowercase().ends_with(".md") {
            let stem = name[..name.len() - 3].to_string();
            let (fm, _) = {
                let head = head(&p);
                let (fm, b) = split_frontmatter(&head);
                (fm.to_string(), b.len())
            };
            out.push(TreeNode {
                title: fm_value(&fm, "title").filter(|t| !t.is_empty()).unwrap_or_else(|| stem.clone()),
                order: fm_value(&fm, "order").and_then(|o| o.parse().ok()),
                name: stem,
                path: rel(vault, &p),
                kind: "note",
                folder_note: None,
                modified: mtime_ms(e.metadata().ok()),
                children: Vec::new(),
            });
        }
    }
    out.sort_by(|a, b| {
        let ka = (a.order.is_none(), a.order.unwrap_or(0), a.title.to_lowercase());
        let kb = (b.order.is_none(), b.order.unwrap_or(0), b.title.to_lowercase());
        ka.cmp(&kb)
    });
    out
}

pub fn tree(vault: &Path, trash: bool) -> Vec<TreeNode> {
    let orders = folder_orders(vault);
    let root = if trash { vault.join(TRASH_DIR) } else { vault.to_path_buf() };
    read_dir_tree(vault, &root, &orders, true)
}

/// Zawartość jednego Folderu (`""` to korzeń) w Kolejności, bez zaglądania w podfoldery.
pub fn folder_level(vault: &Path, folder: &str) -> Result<Vec<TreeNode>, String> {
    let own = folder.rsplit('/').next().unwrap_or("");
    let mut list = read_dir_tree(vault, &resolve(vault, folder)?, &folder_orders(vault), false);
    // Notatka folderu nie jest w drzewie osobnym wierszem.
    list.retain(|n| !(n.kind == "note" && !own.is_empty() && n.name == own));
    Ok(list)
}

/// Ustawia pole `order` Notatki, zachowując czas modyfikacji pliku: Kolejność to nie zmiana treści,
/// więc indeksy i wektory nie muszą jej przeliczać, a sortowanie po dacie się nie zmienia.
pub fn set_note_order(vault: &Path, rel_path: &str, order: i64) -> Result<(), String> {
    let p = note_file(vault, rel_path)?;
    let l = load_for_write(&p)?;
    let (fm, body) = split_frontmatter(&l.raw);
    let v = order.to_string();
    if fm_value(fm, "order").as_deref() == Some(v.as_str()) {
        return Ok(());
    }
    let modified = fs::metadata(&p).and_then(|m| m.modified());
    store(&p, &compose(&set_fm(fm, "order", Some(&v)), body), l.encrypted)?;
    if let Ok(t) = modified {
        let _ = fs::File::options().write(true).open(&p).and_then(|f| f.set_modified(t));
    }
    Ok(())
}

/// Zapisuje Kolejność Folderów (`ścieżka → order`), dopisując do istniejących wpisów.
pub fn set_folder_orders(vault: &Path, changes: &HashMap<String, i64>) -> Result<(), String> {
    if changes.is_empty() {
        return Ok(());
    }
    let mut map = folder_orders(vault);
    map.extend(changes.iter().map(|(k, v)| (k.clone(), *v)));
    let dir = vault.join(APP_DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let sorted: std::collections::BTreeMap<_, _> = map.into_iter().collect();
    fs::write(dir.join("kolejnosc-folderow.json"), serde_json::to_string_pretty(&sorted).unwrap()).map_err(|e| e.to_string())
}

/// Ścieżka w Skarbcu z adresu względnego; odrzuca wyjście poza Skarbiec.
pub fn resolve(vault: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let rel_path = rel_path.trim_start_matches(['/', '\\']);
    let mut p = vault.to_path_buf();
    for c in Path::new(rel_path).components() {
        match c {
            Component::Normal(s) => p.push(s),
            Component::CurDir => {}
            _ => return Err("Ścieżka poza Skarbcem".into()),
        }
    }
    Ok(p)
}

pub fn read_note(vault: &Path, rel_path: &str) -> Result<NoteData, String> {
    let p = resolve(vault, rel_path)?;
    let Loaded { raw, encrypted, locked } = load(&p)?;
    let (fm, body) = split_frontmatter(&raw);
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    Ok(NoteData {
        path: rel_path.to_string(),
        title: fm_value(fm, "title").filter(|t| !t.is_empty()).unwrap_or(stem),
        frontmatter: if locked { String::new() } else { fm.to_string() },
        body: if locked { String::new() } else { body.to_string() },
        raw: raw.clone(),
        encrypted,
        locked,
    })
}

/// Składa plik Notatki z frontmattera (bez ograniczników) i treści.
fn compose(fm: &str, body: &str) -> String {
    if fm.trim().is_empty() {
        return body.to_string();
    }
    let fm = fm.trim_end_matches(['\r', '\n']);
    format!("---\n{fm}\n---\n\n{body}")
}

/// Ustawia (albo dodaje na początku) pole frontmattera; `None` usuwa pole.
fn set_fm(fm: &str, key: &str, value: Option<&str>) -> String {
    let mut lines: Vec<String> = fm.lines().map(str::to_string).collect();
    let prefix = format!("{key}:");
    let pos = lines.iter().position(|l| l.starts_with(&prefix));
    // Usuwamy też ewentualne elementy listy `- …` pod kluczem.
    if let Some(i) = pos {
        let mut j = i + 1;
        while j < lines.len() && (lines[j].starts_with(' ') || lines[j].starts_with('-')) {
            j += 1;
        }
        lines.drain(i..j);
    }
    if let Some(v) = value {
        lines.insert(pos.unwrap_or(0), format!("{key}: {v}"));
    }
    let mut s = lines.join("\n");
    s.push('\n');
    s
}

/// Zapis atomowy: najpierw plik tymczasowy obok, potem podmiana.
fn write_atomic(p: &Path, content: &str) -> Result<(), String> {
    let tmp = p.with_extension("md.tmp");
    fs::write(&tmp, content).map_err(|e| format!("{}: {e}", tmp.display()))?;
    fs::rename(&tmp, p).map_err(|e| format!("{}: {e}", p.display()))
}

fn note_file(vault: &Path, rel_path: &str) -> Result<PathBuf, String> {
    if !rel_path.to_lowercase().ends_with(".md") {
        return Err("To nie jest Notatka".into());
    }
    resolve(vault, rel_path)
}

/// Zapisuje treść Notatki, zachowując jej frontmatter. `expected` to treść pliku, którą
/// edytor wczytał; jeśli plik zmienił się w międzyczasie z zewnątrz, nie nadpisujemy go.
pub fn save_body(vault: &Path, rel_path: &str, body: &str, expected: &str) -> Result<NoteData, String> {
    let p = note_file(vault, rel_path)?;
    let l = load_for_write(&p)?;
    if l.raw != expected {
        return Err("Notatka zmieniła się na dysku poza edytorem. Wczytaj ją ponownie, zanim zapiszesz.".into());
    }
    let (fm, _) = split_frontmatter(&l.raw);
    store(&p, &compose(fm, body), l.encrypted)?;
    read_note(vault, rel_path)
}

pub fn set_title(vault: &Path, rel_path: &str, title: &str) -> Result<NoteData, String> {
    let p = note_file(vault, rel_path)?;
    let l = load_for_write(&p)?;
    let (fm, body) = split_frontmatter(&l.raw);
    let t = title.trim();
    let v = (!t.is_empty()).then(|| serde_json::to_string(t).unwrap());
    store(&p, &compose(&set_fm(fm, "title", v.as_deref()), body), l.encrypted)?;
    read_note(vault, rel_path)
}

/// Dopisuje wartość do listy we frontmatterze (np. `powiazane: ["[[X]]"]`), jeśli jej tam nie ma.
pub fn add_fm_list_item(vault: &Path, rel_path: &str, key: &str, item: &str) -> Result<NoteData, String> {
    let p = note_file(vault, rel_path)?;
    let l = load_for_write(&p)?;
    let (fm, body) = split_frontmatter(&l.raw);
    let mut items = crate::index::fm_list(fm, key);
    if !items.iter().any(|x| x.eq_ignore_ascii_case(item)) {
        items.push(item.to_string());
        let fm = set_fm(fm, key, Some(&serde_json::to_string(&items).unwrap()));
        store(&p, &compose(&fm, body), l.encrypted)?;
    }
    read_note(vault, rel_path)
}

/// Dodaje albo usuwa Tag we frontmatterze (`tags: [...]`), nie ruszając treści.
pub fn set_fm_tag(vault: &Path, rel_path: &str, tag: &str, on: bool) -> Result<NoteData, String> {
    let p = note_file(vault, rel_path)?;
    let l = load_for_write(&p)?;
    let (fm, body) = split_frontmatter(&l.raw);
    let mut tags: Vec<String> = crate::index::fm_list(fm, "tags").into_iter().map(|t| t.trim_start_matches('#').to_string()).collect();
    let key = tag.to_lowercase();
    tags.retain(|t| t.to_lowercase() != key);
    if on {
        tags.push(tag.to_string());
    }
    let v = (!tags.is_empty()).then(|| serde_json::to_string(&tags).unwrap());
    let fm = set_fm(fm, "tags", v.as_deref());
    // Notatka bez frontmattera dostaje go tylko wtedy, gdy jest co zapisać.
    store(&p, &compose(&fm, body), l.encrypted)?;
    read_note(vault, rel_path)
}

pub fn used_names(dir: &Path) -> std::collections::HashSet<String> {
    fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().to_lowercase()).collect())
        .unwrap_or_default()
}

/// Tworzy Notatkę w Folderze (`""` to korzeń Skarbca); nazwa pliku z tytułu.
pub fn create_note(vault: &Path, folder: &str, title: &str) -> Result<String, String> {
    let dir = resolve(vault, folder)?;
    if folder.starts_with(TRASH_DIR) || folder.starts_with(APP_DIR) {
        return Err("Nie można tworzyć Notatek w tym miejscu".into());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let t = title.trim();
    let base = amno_import::names::sanitize(if t.is_empty() { "Nowa Notatka" } else { t });
    let stem = amno_import::names::unique(&base, &[".md", ".assets"], &mut used_names(&dir));
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let fm = format!("title: {}\ncreated: {date}\n", serde_json::to_string(if t.is_empty() { stem.as_str() } else { t }).unwrap());
    let rel = if folder.is_empty() { format!("{stem}.md") } else { format!("{}/{stem}.md", folder.trim_matches('/')) };
    fs::write(dir.join(format!("{stem}.md")), compose(&fm, "")).map_err(|e| e.to_string())?;
    Ok(rel)
}

/// Przenosi Notatkę razem z jej Załącznikami (`<nazwa>.assets`) pod nową ścieżkę katalogu.
pub fn move_note(vault: &Path, rel_path: &str, to_dir_rel: &str) -> Result<String, String> {
    let src = note_file(vault, rel_path)?;
    if !src.exists() {
        return Err(format!("Nie ma Notatki {rel_path}"));
    }
    let stem = src.file_stem().unwrap().to_string_lossy().to_string();
    let dest_dir = resolve(vault, to_dir_rel)?;
    fs::create_dir_all(&dest_dir).map_err(|e| e.to_string())?;
    let new_stem = amno_import::names::unique(&stem, &[".md", ".assets"], &mut used_names(&dest_dir));
    let assets = src.with_file_name(format!("{stem}.assets"));
    fs::rename(&src, dest_dir.join(format!("{new_stem}.md"))).map_err(|e| e.to_string())?;
    if assets.is_dir() {
        fs::rename(&assets, dest_dir.join(format!("{new_stem}.assets"))).map_err(|e| e.to_string())?;
    }
    let dir = to_dir_rel.trim_matches('/');
    Ok(if dir.is_empty() { format!("{new_stem}.md") } else { format!("{dir}/{new_stem}.md") })
}

pub fn parent_rel(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i])
}

/// Do Kosza: ta sama ścieżka pod `.kosz/`, żeby dało się przywrócić na miejsce.
pub fn trash_note(vault: &Path, rel_path: &str) -> Result<String, String> {
    if rel_path.starts_with(&format!("{TRASH_DIR}/")) {
        return Err("Notatka jest już w Koszu".into());
    }
    let to = format!("{TRASH_DIR}/{}", parent_rel(rel_path));
    move_note(vault, rel_path, to.trim_end_matches('/'))
}

pub fn restore_note(vault: &Path, rel_path: &str) -> Result<String, String> {
    let inner = rel_path
        .strip_prefix(&format!("{TRASH_DIR}/"))
        .ok_or("Notatka nie jest w Koszu")?;
    move_note(vault, rel_path, parent_rel(inner))
}

pub fn mime(path: &Path) -> &'static str {
    match path.extension().map(|e| e.to_string_lossy().to_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("pdf") => "application/pdf",
        Some("txt" | "md" | "sh" | "py" | "xml" | "wsdl" | "json" | "csv") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_frontmatter() {
        let (fm, body) = split_frontmatter("---\ntitle: \"A\"\norder: 2\n---\n\nTreść\n");
        assert_eq!(fm, "title: \"A\"\norder: 2\n");
        assert_eq!(body, "Treść\n");
        assert_eq!(fm_value(fm, "title").as_deref(), Some("A"));
        assert_eq!(split_frontmatter("bez").1, "bez");
    }

    #[test]
    fn edits_files() {
        let dir = std::env::temp_dir().join(format!("nw-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("F")).unwrap();
        let p = create_note(&dir, "F", "Moja: notatka").unwrap();
        assert_eq!(p, "F/Moja_ notatka.md");
        let n = read_note(&dir, &p).unwrap();
        assert_eq!(n.title, "Moja: notatka");
        let n = save_body(&dir, &p, "Treść [[X]]\n", &n.raw).unwrap();
        assert!(n.raw.starts_with("---\ntitle: \"Moja: notatka\"\ncreated: "));
        assert_eq!(n.body, "Treść [[X]]\n");
        assert!(save_body(&dir, &p, "inna", "stara").is_err());
        let n = set_title(&dir, &p, "Nowy").unwrap();
        assert_eq!(n.title, "Nowy");
        assert_eq!(n.body, "Treść [[X]]\n");
        let n = set_fm_tag(&dir, &p, "noai", true).unwrap();
        assert!(n.frontmatter.contains("tags: [\"noai\"]"), "{}", n.frontmatter);
        assert_eq!(n.body, "Treść [[X]]\n");
        let n = set_fm_tag(&dir, &p, "noai", false).unwrap();
        assert!(!n.frontmatter.contains("tags"), "{}", n.frontmatter);
        assert_eq!(n.title, "Nowy");
        fs::create_dir_all(dir.join("F/Moja_ notatka.assets")).unwrap();
        let t = trash_note(&dir, &p).unwrap();
        assert_eq!(t, ".kosz/F/Moja_ notatka.md");
        assert!(dir.join(".kosz/F/Moja_ notatka.assets").is_dir());
        assert_eq!(restore_note(&dir, &t).unwrap(), p);
        assert!(dir.join("F/Moja_ notatka.assets").is_dir());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rejects_escape() {
        let v = Path::new("C:/v");
        assert!(resolve(v, "../x").is_err());
        assert!(resolve(v, "a/b.md").is_ok());
    }
}

#[derive(Serialize, Debug)]
pub struct Attachment {
    /// Nazwa pliku w `<Notatka>.assets`.
    pub name: String,
    /// Adres względem katalogu Notatki, gotowy do Markdownu (`Notatka.assets/plik.png`).
    pub link: String,
    pub image: bool,
}

const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico"];

/// Zapisuje plik jako Załącznik Notatki (`<nazwa>.assets/`), z unikalną nazwą.
pub fn add_attachment(vault: &Path, note_rel: &str, name: &str, data: &[u8]) -> Result<Attachment, String> {
    if note_rel.starts_with(&format!("{TRASH_DIR}/")) {
        return Err("Notatki w Koszu nie można zmieniać".into());
    }
    let note = resolve(vault, note_rel)?;
    if !note.is_file() {
        return Err(format!("Nie ma Notatki {note_rel}"));
    }
    let stem = note.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let assets_name = format!("{stem}.assets");
    let dir = note.with_file_name(&assets_name);
    fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;

    let file = Path::new(name).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let (base, ext) = match file.rfind('.') {
        Some(i) if i > 0 => (&file[..i], file[i + 1..].to_lowercase()),
        _ => (file.as_str(), String::new()),
    };
    let base = amno_import::names::sanitize(if base.is_empty() { "plik" } else { base });
    let ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let dot = if ext.is_empty() { String::new() } else { format!(".{ext}") };
    let mut n = 1;
    let final_name = loop {
        let cand = if n == 1 { format!("{base}{dot}") } else { format!("{base}-{n}{dot}") };
        if !dir.join(&cand).exists() {
            break cand;
        }
        n += 1;
    };
    let dest = dir.join(&final_name);
    // Załącznik zaszyfrowanej Notatki od razu trafia na dysk zaszyfrowany.
    let data = if crypto::is_encrypted_note(&head(&note)) { crypto::encrypt_bytes(&crypto::key().ok_or(crypto::LOCKED)?, data) } else { data.to_vec() };
    fs::write(&dest, data).map_err(|e| format!("{}: {e}", dest.display()))?;
    Ok(Attachment {
        link: amno_import::names::enc_url_path(&format!("{assets_name}/{final_name}")),
        image: IMAGE_EXTS.contains(&ext.as_str()),
        name: final_name,
    })
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[test]
    fn saves_with_unique_name_and_encoded_link() {
        let d = std::env::temp_dir().join(format!("nw-att-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("Projekty")).unwrap();
        fs::write(d.join("Projekty/Moja notatka.md"), "x").unwrap();
        let a = add_attachment(&d, "Projekty/Moja notatka.md", "zrzut ekranu.PNG", b"1").unwrap();
        assert_eq!(a.name, "zrzut ekranu.png");
        assert_eq!(a.link, "Moja%20notatka.assets/zrzut%20ekranu.png");
        assert!(a.image);
        let b = add_attachment(&d, "Projekty/Moja notatka.md", "../zrzut ekranu.png", b"2").unwrap();
        assert_eq!(b.name, "zrzut ekranu-2.png");
        assert_eq!(fs::read(d.join("Projekty/Moja notatka.assets/zrzut ekranu-2.png")).unwrap(), b"2");
        let c = add_attachment(&d, "Projekty/Moja notatka.md", "umowa.pdf", b"3").unwrap();
        assert!(!c.image);
        assert!(add_attachment(&d, ".kosz/x.md", "a.png", b"").is_err());
        let _ = fs::remove_dir_all(&d);
    }
}
