import { useCallback, useEffect, useState } from "react";
import { api, type CryptoStatus } from "../lib/api";
import { CheckIcon, LockIcon } from "./Icons";

type Props = { onError: (msg: string) => void };

/** Szyfrowanie w spoczynku Notatek ukrytych przed AI: hasło, odblokowanie, zmiana hasła. */
export function CryptoSection({ onError }: Props) {
  const [st, setSt] = useState<CryptoStatus | null>(null);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [oldPw, setOldPw] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"none" | "change" | "disable">("none");
  const [info, setInfo] = useState<string | null>(null);

  const load = useCallback(() => {
    api.cryptoStatus().then(setSt).catch((e) => onError(String(e)));
  }, [onError]);
  useEffect(load, [load]);

  const run = async (f: () => Promise<CryptoStatus>, done: string) => {
    setBusy(true);
    setInfo(null);
    try {
      setSt(await f());
      setPw("");
      setPw2("");
      setOldPw("");
      setMode("none");
      setInfo(done);
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const mismatch = pw2 !== "" && pw !== pw2;
  const short = pw.length > 0 && pw.length < 8;

  return (
    <section className="mcp-section crypto">
      <h2>Szyfrowanie Notatek ukrytych przed AI</h2>
      <p className="muted small">
        Notatki oznaczone „Ukryj przed AI” (także w ukrytych Folderach) są na dysku zaszyfrowane razem z Załącznikami, a
        ich treść nie trafia do indeksów. W aplikacji widzisz je normalnie. Hasło jest zapisane w Skarbcu w postaci
        zaszyfrowanej, więc na innym komputerze wystarczy je podać, bez kopiowania kluczy.
      </p>
      {!st && <div className="muted">Sprawdzanie…</div>}
      {st && (
        <div className="crypto-state">
          {st.configured ? (
            st.unlocked ? (
              <span className="pill ok">
                <CheckIcon size={12} /> Włączone
              </span>
            ) : (
              <span className="pill warn-pill">
                <LockIcon size={12} /> Zablokowane na tym komputerze
              </span>
            )
          ) : (
            <span className="pill">Wyłączone</span>
          )}
          <span className="muted small">
            Zaszyfrowanych Notatek: {st.encrypted}
            {st.pending > 0 && ` · ukrytych przed AI, jeszcze niezaszyfrowanych: ${st.pending}`}
            {st.unlocked && (st.remembered ? " · klucz zapamiętany na tym komputerze" : " · klucz tylko do zamknięcia aplikacji")}
          </span>
        </div>
      )}

      {st && !st.configured && (
        <form
          className="crypto-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.cryptoSetup(pw, remember), "Hasło ustawione, Notatki ukryte przed AI zostały zaszyfrowane.");
          }}
        >
          <input type="password" placeholder="Hasło (co najmniej 8 znaków)" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
          <input type="password" placeholder="Powtórz hasło" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" />
          <RememberBox remember={remember} setRemember={setRemember} />
          <button className="primary" disabled={busy || pw.length < 8 || pw !== pw2}>
            <LockIcon size={15} /> {busy ? "Szyfrowanie…" : "Ustaw hasło i zaszyfruj"}
          </button>
          {(mismatch || short) && <div className="crypto-hint">{short ? "Hasło jest za krótkie." : "Hasła się różnią."}</div>}
          <div className="crypto-hint">Hasła nie da się odzyskać: bez niego zaszyfrowanych Notatek nie da się odczytać.</div>
        </form>
      )}

      {st && st.configured && !st.unlocked && (
        <form
          className="crypto-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.cryptoUnlock(pw, remember), "Odblokowano.");
          }}
        >
          <input type="password" placeholder="Hasło szyfrowania" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" autoFocus />
          <RememberBox remember={remember} setRemember={setRemember} />
          <button className="primary" disabled={busy || !pw}>
            {busy ? "Sprawdzanie…" : "Odblokuj"}
          </button>
        </form>
      )}

      {st && st.configured && st.unlocked && (
        <div className="crypto-actions">
          <button disabled={busy} onClick={() => setMode(mode === "change" ? "none" : "change")}>
            Zmień hasło
          </button>
          <button
            disabled={busy}
            onClick={() => void run(() => api.cryptoForget(), "Klucz zapomniany na tym komputerze.")}
            title="Usuwa klucz z tego komputera; Notatki zostają zaszyfrowane, do odczytu trzeba podać hasło."
          >
            Zablokuj na tym komputerze
          </button>
          <button className="danger" disabled={busy} onClick={() => setMode(mode === "disable" ? "none" : "disable")}>
            Wyłącz szyfrowanie
          </button>
        </div>
      )}

      {mode === "change" && st?.unlocked && (
        <form
          className="crypto-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.cryptoChange(oldPw, pw), "Hasło zmienione.");
          }}
        >
          <input type="password" placeholder="Obecne hasło" value={oldPw} onChange={(e) => setOldPw(e.target.value)} autoComplete="current-password" />
          <input type="password" placeholder="Nowe hasło (co najmniej 8 znaków)" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
          <input type="password" placeholder="Powtórz nowe hasło" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" />
          <button className="primary" disabled={busy || !oldPw || pw.length < 8 || pw !== pw2}>
            Zmień hasło
          </button>
          {(mismatch || short) && <div className="crypto-hint">{short ? "Hasło jest za krótkie." : "Hasła się różnią."}</div>}
        </form>
      )}

      {mode === "disable" && st?.unlocked && (
        <form
          className="crypto-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.cryptoDisable(pw), "Szyfrowanie wyłączone, wszystkie Notatki są odszyfrowane.");
          }}
        >
          <div className="crypto-hint">
            Odszyfruje wszystkie Notatki (także w Koszu) i usunie hasło ze Skarbca. Notatki ukryte przed AI dalej będą
            ukryte, ale ich pliki będą jawne na dysku.
          </div>
          <input type="password" placeholder="Hasło szyfrowania" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" />
          <button className="danger" disabled={busy || !pw}>
            Wyłącz szyfrowanie
          </button>
        </form>
      )}

      {info && <div className="mcp-after">{info}</div>}
    </section>
  );
}

function RememberBox({ remember, setRemember }: { remember: boolean; setRemember: (v: boolean) => void }) {
  return (
    <label className="crypto-remember" title="Klucz trafia do Menedżera poświadczeń Windows tego konta, a nie do plików aplikacji.">
      <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
      Pamiętaj na tym komputerze (bez tego hasło trzeba podawać po każdym uruchomieniu)
    </label>
  );
}
