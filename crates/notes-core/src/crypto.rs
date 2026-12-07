//! Szyfrowanie w spoczynku Notatek ukrytych przed AI (i ich Załączników).
//!
//! Klucz danych (losowe 32 bajty) szyfruje Notatki algorytmem XChaCha20-Poly1305. Sam klucz danych leży
//! w Skarbcu (`.notes-workbench/szyfrowanie.json`) zaszyfrowany kluczem wyprowadzonym z hasła (Argon2id),
//! więc na innym komputerze wystarczy to samo hasło. Zmiana hasła przeszyfrowuje tylko klucz danych.
//!
//! Klucz danych trzyma w pamięci wyłącznie aplikacja (`set_key`); serwer MCP go nie ładuje, więc
//! widzi tylko szyfrogram. Zaszyfrowany plik Notatki zachowuje jawnie tylko to, co już zdradza nazwa
//! pliku albo czego potrzebuje drzewo: tytuł, Kolejność i własny Tag `noai`.

use crate::index::{self, NOAI_TAG};
use crate::vault::{self, split_frontmatter, APP_DIR, TRASH_DIR};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::aead::rand_core::RngCore;
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

pub type Key = [u8; 32];

/// Pole frontmattera oznaczające zaszyfrowaną Notatkę.
pub const MARK_KEY: &str = "szyfrowanie";
pub const MARK_VALUE: &str = "nwb1";
const BLOB_PREFIX: &str = "NWB1:";
/// Początek zaszyfrowanego Załącznika.
const FILE_MAGIC: &[u8] = b"NWB1ENC\0";
const CONFIG: &str = "szyfrowanie.json";
const CHECK: &[u8] = b"notes-workbench";
const NONCE: usize = 24;
pub const MIN_PASSWORD: usize = 8;
pub const LOCKED: &str =
    "Notatka jest zaszyfrowana, a szyfrowanie nie jest odblokowane na tym komputerze. Podaj hasło w widoku „Połącz z AI” → Szyfrowanie.";

static KEY: RwLock<Option<Key>> = RwLock::new(None);

pub fn key() -> Option<Key> {
    *KEY.read().unwrap()
}

pub fn set_key(k: Option<Key>) {
    *KEY.write().unwrap() = k;
}

#[derive(Serialize, Deserialize, Clone)]
struct Config {
    version: u32,
    /// Identyfikator Skarbca (do zapamiętania klucza w Menedżerze poświadczeń Windows).
    id: String,
    salt: String,
    m_cost: u32,
    t_cost: u32,
    p_cost: u32,
    /// Klucz danych zaszyfrowany kluczem z hasła.
    wrapped: String,
    /// Stały tekst zaszyfrowany kluczem danych: sprawdza zapamiętany klucz bez hasła.
    check: String,
}

fn config_path(vault: &Path) -> PathBuf {
    vault.join(APP_DIR).join(CONFIG)
}

fn load_config(vault: &Path) -> Option<Config> {
    serde_json::from_str(&fs::read_to_string(config_path(vault)).ok()?).ok()
}

fn save_config(vault: &Path, c: &Config) -> Result<(), String> {
    let p = config_path(vault);
    if let Some(d) = p.parent() {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(c).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// Czy w Skarbcu ustawiono hasło szyfrowania.
pub fn configured(vault: &Path) -> bool {
    load_config(vault).is_some()
}

pub fn vault_id(vault: &Path) -> Option<String> {
    load_config(vault).map(|c| c.id)
}

fn seal(key: &Key, plain: &[u8]) -> Vec<u8> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let mut out = nonce.to_vec();
    out.extend(cipher.encrypt(&nonce, plain).expect("szyfrowanie"));
    out
}

fn open(key: &Key, data: &[u8]) -> Option<Vec<u8>> {
    if data.len() < NONCE {
        return None;
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher.decrypt(XNonce::from_slice(&data[..NONCE]), &data[NONCE..]).ok()
}

fn kek(password: &str, c: &Config) -> Result<Key, String> {
    let salt = B64.decode(&c.salt).map_err(|e| e.to_string())?;
    let params = Params::new(c.m_cost, c.t_cost, c.p_cost, Some(32)).map_err(|e| e.to_string())?;
    let mut out = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), &salt, &mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn wrap(password: &str, data_key: &Key, id: String) -> Result<Config, String> {
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let mut c = Config {
        version: 1,
        id,
        salt: B64.encode(salt),
        m_cost: 64 * 1024,
        t_cost: 3,
        p_cost: 1,
        wrapped: String::new(),
        check: B64.encode(seal(data_key, CHECK)),
    };
    c.wrapped = B64.encode(seal(&kek(password, &c)?, data_key));
    Ok(c)
}

fn unwrap_key(password: &str, c: &Config) -> Result<Key, String> {
    let wrapped = B64.decode(&c.wrapped).map_err(|e| e.to_string())?;
    let k = open(&kek(password, c)?, &wrapped).ok_or("Złe hasło.")?;
    k.try_into().map_err(|_| "Uszkodzony plik szyfrowania.".to_string())
}

/// Ustawia hasło w Skarbcu, który jeszcze go nie ma; zwraca nowy klucz danych.
pub fn setup(vault: &Path, password: &str) -> Result<Key, String> {
    if configured(vault) {
        return Err("Hasło szyfrowania jest już ustawione.".into());
    }
    if password.chars().count() < MIN_PASSWORD {
        return Err(format!("Hasło musi mieć co najmniej {MIN_PASSWORD} znaków."));
    }
    let key: Key = XChaCha20Poly1305::generate_key(&mut OsRng).into();
    let mut id = [0u8; 12];
    OsRng.fill_bytes(&mut id);
    let id: String = id.iter().map(|b| format!("{b:02x}")).collect();
    save_config(vault, &wrap(password, &key, id)?)?;
    Ok(key)
}

/// Klucz danych z hasła (np. na innym komputerze).
pub fn unlock(vault: &Path, password: &str) -> Result<Key, String> {
    let c = load_config(vault).ok_or("W tym Skarbcu nie ustawiono hasła szyfrowania.")?;
    unwrap_key(password, &c)
}

/// Czy zapamiętany klucz pasuje do tego Skarbca.
pub fn verify(vault: &Path, key: &Key) -> bool {
    load_config(vault)
        .and_then(|c| B64.decode(&c.check).ok())
        .and_then(|b| open(key, &b))
        .is_some_and(|p| p == CHECK)
}

pub fn change_password(vault: &Path, old: &str, new: &str) -> Result<(), String> {
    let c = load_config(vault).ok_or("W tym Skarbcu nie ustawiono hasła szyfrowania.")?;
    let key = unwrap_key(old, &c)?;
    if new.chars().count() < MIN_PASSWORD {
        return Err(format!("Hasło musi mieć co najmniej {MIN_PASSWORD} znaków."));
    }
    save_config(vault, &wrap(new, &key, c.id)?)
}

// ---------- Notatki ----------

pub fn is_encrypted_note(raw: &str) -> bool {
    let (fm, _) = split_frontmatter(raw);
    vault::fm_value(fm, MARK_KEY).as_deref() == Some(MARK_VALUE)
}

/// Plik zaszyfrowanej Notatki: jawny nagłówek (tytuł, Kolejność, własny Tag noai) i szyfrogram całej Notatki.
pub fn encrypt_note(key: &Key, plain: &str) -> String {
    let (fm, _) = split_frontmatter(plain);
    let mut head = String::new();
    if let Some(t) = vault::fm_value(fm, "title").filter(|t| !t.is_empty()) {
        head += &format!("title: {}\n", serde_json::to_string(&t).unwrap());
    }
    if let Some(o) = vault::fm_value(fm, "order").filter(|o| o.parse::<i64>().is_ok()) {
        head += &format!("order: {o}\n");
    }
    if index::note_tags("x.md", plain).iter().any(|t| index::tag_key(t) == NOAI_TAG) {
        head += &format!("tags: [\"{NOAI_TAG}\"]\n");
    }
    head += &format!("{MARK_KEY}: {MARK_VALUE}\n");
    let b64 = B64.encode(seal(key, plain.as_bytes()));
    let lines: Vec<&str> = b64.as_bytes().chunks(76).map(|c| std::str::from_utf8(c).unwrap()).collect();
    format!("---\n{head}---\n\n{BLOB_PREFIX}\n{}\n", lines.join("\n"))
}

pub fn decrypt_note(key: &Key, raw: &str) -> Result<String, String> {
    let (_, body) = split_frontmatter(raw);
    let b64: String = body.trim_start().strip_prefix(BLOB_PREFIX).ok_or("Uszkodzona zaszyfrowana Notatka.")?.split_whitespace().collect();
    let data = B64.decode(b64).map_err(|_| "Uszkodzona zaszyfrowana Notatka.")?;
    let plain = open(key, &data).ok_or("Nie udało się odszyfrować Notatki (inny klucz albo uszkodzony plik).")?;
    String::from_utf8(plain).map_err(|e| e.to_string())
}

// ---------- Załączniki ----------

pub fn is_encrypted_bytes(b: &[u8]) -> bool {
    b.starts_with(FILE_MAGIC)
}

pub fn encrypt_bytes(key: &Key, plain: &[u8]) -> Vec<u8> {
    let mut out = FILE_MAGIC.to_vec();
    out.extend(seal(key, plain));
    out
}

pub fn decrypt_bytes(key: &Key, data: &[u8]) -> Result<Vec<u8>, String> {
    let inner = data.strip_prefix(FILE_MAGIC).ok_or("To nie jest zaszyfrowany plik")?;
    open(key, inner).ok_or_else(|| "Nie udało się odszyfrować Załącznika.".to_string())
}

/// Plik ze Skarbca do pokazania w aplikacji: zaszyfrowany Załącznik odszyfrowany, jeśli jest klucz.
pub fn read_file(p: &Path) -> Result<Vec<u8>, String> {
    let b = fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?;
    if !is_encrypted_bytes(&b) {
        return Ok(b);
    }
    decrypt_bytes(&key().ok_or(LOCKED)?, &b)
}

fn write_atomic(p: &Path, data: &[u8]) -> Result<(), String> {
    let mut tmp = p.as_os_str().to_owned();
    tmp.push(".nwtmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, data).map_err(|e| format!("{}: {e}", tmp.display()))?;
    fs::rename(&tmp, p).map_err(|e| format!("{}: {e}", p.display()))
}

fn asset_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            asset_files(&p, out);
        } else {
            out.push(p);
        }
    }
}

/// Szyfruje (`on`) albo odszyfrowuje Załączniki Notatki `note` (plik .md). Zwraca liczbę zmienionych plików.
fn convert_assets(key: &Key, note: &Path, on: bool) -> Result<usize, String> {
    let stem = note.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let mut files = Vec::new();
    asset_files(&note.with_file_name(format!("{stem}.assets")), &mut files);
    let mut n = 0;
    for f in files {
        let b = fs::read(&f).map_err(|e| format!("{}: {e}", f.display()))?;
        match (on, is_encrypted_bytes(&b)) {
            (true, false) => write_atomic(&f, &encrypt_bytes(key, &b))?,
            (false, true) => write_atomic(&f, &decrypt_bytes(key, &b)?)?,
            _ => continue,
        }
        n += 1;
    }
    Ok(n)
}

/// Szyfruje albo odszyfrowuje jedną Notatkę (z Załącznikami). Zwraca, czy plik Notatki się zmienił.
fn convert_note(key: &Key, p: &Path, on: bool) -> Result<bool, String> {
    let raw = fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?;
    let enc = is_encrypted_note(&raw);
    let changed = match (on, enc) {
        (true, false) => {
            write_atomic(p, encrypt_note(key, &raw).as_bytes())?;
            true
        }
        (false, true) => {
            write_atomic(p, decrypt_note(key, &raw)?.as_bytes())?;
            true
        }
        _ => false,
    };
    convert_assets(key, p, on)?;
    Ok(changed)
}

#[derive(Serialize, Default, Debug)]
pub struct Reconciled {
    /// Notatki, których plik się zmienił (zaszyfrowane albo odszyfrowane).
    pub changed: Vec<String>,
    pub encrypted: usize,
    pub decrypted: usize,
}

/// Doprowadza pliki do zgodności z oznaczeniem `noai`: Notatki ukryte przed AI zaszyfrowane, pozostałe jawne.
/// `only`: tylko te Notatki (np. po zmianie jednej); `None`: cały Skarbiec (bez Kosza). Bez klucza nic nie robi.
pub fn reconcile(vault: &Path, idx: &index::Index, only: Option<&[String]>) -> Result<Reconciled, String> {
    let mut r = Reconciled::default();
    let Some(key) = key() else { return Ok(r) };
    let paths: Vec<String> = match only {
        Some(list) => list.to_vec(),
        None => idx.paths(),
    };
    for p in paths {
        if p.starts_with(&format!("{TRASH_DIR}/")) || p.starts_with(&format!("{APP_DIR}/")) {
            continue;
        }
        let abs = vault::resolve(vault, &p)?;
        if !abs.is_file() {
            continue;
        }
        let on = idx.is_noai(&p);
        if convert_note(&key, &abs, on)? {
            if on {
                r.encrypted += 1;
            } else {
                r.decrypted += 1;
            }
            r.changed.push(p);
        }
    }
    let encrypted: Vec<String> = r.changed.iter().filter(|p| idx.is_noai(p)).cloned().collect();
    crate::proposals::forget_notes(vault, &encrypted)?;
    Ok(r)
}

/// Ile Notatek jest zaszyfrowanych i ile ukrytych przed AI czeka na zaszyfrowanie.
pub fn counts(vault: &Path, idx: &index::Index) -> (usize, usize) {
    let (mut enc, mut pending) = (0, 0);
    for p in idx.paths() {
        let head = vault::head(&vault.join(&p));
        if is_encrypted_note(&head) {
            enc += 1;
        } else if idx.is_noai(&p) {
            pending += 1;
        }
    }
    (enc, pending)
}

fn all_notes(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if p.is_dir() {
            if name != APP_DIR && !name.ends_with(".assets") {
                all_notes(&p, out);
            }
        } else if name.to_lowercase().ends_with(".md") {
            out.push(p);
        }
    }
}

/// Wyłącza szyfrowanie: odszyfrowuje wszystko (także w Koszu) i usuwa hasło ze Skarbca.
pub fn disable(vault: &Path, password: &str) -> Result<usize, String> {
    let key = unlock(vault, password)?;
    let mut notes = Vec::new();
    all_notes(vault, &mut notes);
    let mut n = 0;
    for p in notes {
        if convert_note(&key, &p, false)? {
            n += 1;
        }
    }
    fs::remove_file(config_path(vault)).map_err(|e| e.to_string())?;
    set_key(None);
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nw-crypto-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn note_roundtrip_keeps_only_safe_header() {
        let key = [7u8; 32];
        let plain = "---\ntitle: \"Hasła\"\norder: 3\ntags: [\"noai\", \"bank\"]\ncreated: 2026-01-01\n---\n\nPIN 1234 [[Inna]] #klucze\n";
        let enc = encrypt_note(&key, plain);
        assert!(is_encrypted_note(&enc));
        assert!(!enc.contains("1234") && !enc.contains("bank") && !enc.contains("klucze") && !enc.contains("Inna"));
        let (fm, _) = split_frontmatter(&enc);
        assert_eq!(vault::fm_value(fm, "title").as_deref(), Some("Hasła"));
        assert_eq!(vault::fm_value(fm, "order").as_deref(), Some("3"));
        assert_eq!(index::note_tags("a.md", &enc), vec!["noai".to_string()]);
        assert_eq!(decrypt_note(&key, &enc).unwrap(), plain);
        assert!(decrypt_note(&[8u8; 32], &enc).is_err());
        let b = encrypt_bytes(&key, b"obraz");
        assert!(is_encrypted_bytes(&b));
        assert_eq!(decrypt_bytes(&key, &b).unwrap(), b"obraz");
    }

    /// Jedyny test ustawiający globalny klucz (inne testy go nie używają).
    #[test]
    fn reconcile_encrypts_noai_notes_and_assets() {
        let d = tmp("rec");
        fs::create_dir_all(d.join("Tajne/A.assets")).unwrap();
        fs::write(d.join("Tajne/Tajne.md"), "---\ntitle: \"Tajne\"\ntags: [\"noai\"]\n---\n\nopis\n").unwrap();
        fs::write(d.join("Tajne/A.md"), "---\ntitle: \"Bank\"\n---\n\nPIN 9876 [[Jawna]]\n").unwrap();
        fs::write(d.join("Tajne/A.assets/skan.png"), b"PNGDATA").unwrap();
        fs::write(d.join("Jawna.md"), "zwykła [[A]]\n").unwrap();
        let key = setup(&d, "hasło testowe").unwrap();
        set_key(Some(key));
        let idx = index::Index::build(&d);
        let r = reconcile(&d, &idx, None).unwrap();
        assert_eq!(r.encrypted, 2, "{r:?}");
        let disk = fs::read_to_string(d.join("Tajne/A.md")).unwrap();
        assert!(is_encrypted_note(&disk) && !disk.contains("9876"));
        assert!(is_encrypted_bytes(&fs::read(d.join("Tajne/A.assets/skan.png")).unwrap()));
        assert!(!is_encrypted_note(&fs::read_to_string(d.join("Jawna.md")).unwrap()));
        assert_eq!(counts(&d, &idx), (2, 0));
        // Aplikacja widzi zwykły tekst i Linki; zapis zostaje zaszyfrowany.
        let n = vault::read_note(&d, "Tajne/A.md").unwrap();
        assert!(n.encrypted && !n.locked && n.body.contains("9876"));
        assert_eq!(index::Index::build(&d).note_links("Jawna.md", "zwykła [[A]]\n").backlinks.len(), 1);
        vault::save_body(&d, "Tajne/A.md", "PIN 1111\n", &n.raw).unwrap();
        assert!(!fs::read_to_string(d.join("Tajne/A.md")).unwrap().contains("1111"));
        assert_eq!(read_file(&d.join("Tajne/A.assets/skan.png")).unwrap(), b"PNGDATA");
        let mut s = crate::search::Search::new();
        s.sync(&d);
        assert!(s.search("1111", 10).unwrap().hits.is_empty());
        assert_eq!(s.search("Bank", 10).unwrap().hits.len(), 1);
        // Bez klucza (serwer MCP, inny komputer przed podaniem hasła): tylko szyfrogram.
        set_key(None);
        let n = vault::read_note(&d, "Tajne/A.md").unwrap();
        assert!(n.locked && n.body.is_empty() && n.title == "Bank");
        assert!(vault::save_body(&d, "Tajne/A.md", "x", &n.raw).is_err());
        assert!(index::Index::build(&d).is_noai("Tajne/A.md"));
        // Zdjęcie noai z Folderu odszyfrowuje Notatki.
        set_key(Some(key));
        vault::set_fm_tag(&d, "Tajne/Tajne.md", NOAI_TAG, false).unwrap();
        let r = reconcile(&d, &index::Index::build(&d), None).unwrap();
        assert_eq!(r.decrypted, 2, "{r:?}");
        assert!(fs::read_to_string(d.join("Tajne/A.md")).unwrap().contains("PIN 1111"));
        assert_eq!(fs::read(d.join("Tajne/A.assets/skan.png")).unwrap(), b"PNGDATA");
        set_key(None);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn password_unlocks_on_other_machine_and_can_change() {
        let d = tmp("pw");
        assert!(setup(&d, "krótkie").is_err());
        let k = setup(&d, "dobre hasło").unwrap();
        assert!(setup(&d, "dobre hasło").is_err());
        assert_eq!(unlock(&d, "dobre hasło").unwrap(), k);
        assert!(unlock(&d, "złe hasło!").is_err());
        assert!(verify(&d, &k) && !verify(&d, &[0u8; 32]));
        change_password(&d, "dobre hasło", "nowe hasło 2").unwrap();
        assert!(unlock(&d, "dobre hasło").is_err());
        assert_eq!(unlock(&d, "nowe hasło 2").unwrap(), k);
        fs::remove_dir_all(&d).unwrap();
    }
}
