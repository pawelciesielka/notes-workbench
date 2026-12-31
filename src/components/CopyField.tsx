/** Pola „kopiuj” w podglądzie Notatki: kod w linii, bloki kodu i adresy e-mail. */
import { createContext, useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import { CheckIcon, CopyIcon } from "./Icons";

type Hast = { type: string; value?: string; children?: Hast[] };

const hastText = (n: Hast | undefined): string =>
  !n ? "" : n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(hastText).join("");

/** Kopiuje `text` do schowka; `copied` jest prawdą przez chwilę po udanym kopiowaniu. */
function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1400);
      },
      () => {},
    );
  };
  return [copied, copy] as const;
}

function Badge({ copied, onClick }: { copied: boolean; onClick?: () => void }) {
  const label = copied ? "Skopiowano" : "Kopiuj";
  return (
    <span className="copy-badge">
      <button type="button" className={copied ? "copied" : undefined} title={label} aria-label={label} onClick={onClick}>
        {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
      </button>
    </span>
  );
}

/** Ikona „kopiuj” doklejona za elementem; widoczna po najechaniu na `.copy-wrap`. */
export function CopyBadge({ text }: { text: string }) {
  const [copied, copy] = useCopy(text);
  return <Badge copied={copied} onClick={copy} />;
}

const InPre = createContext(false);

/** Kod w linii jako pole: kliknięcie w dowolne miejsce kopiuje całość. */
export function CopyCode({ node, children, className, ...rest }: ComponentProps<"code"> & { node?: unknown }) {
  const inPre = useContext(InPre);
  const [copied, copy] = useCopy(hastText(node as Hast | undefined));
  if (inPre)
    return (
      <code {...rest} className={className}>
        {children}
      </code>
    );
  return (
    <code
      {...rest}
      className={`copy-field${className ? ` ${className}` : ""}`}
      title={copied ? "Skopiowano" : "Kliknij, aby skopiować"}
      onClick={() => {
        // Zaznaczanie fragmentu myszką nie kopiuje całego pola.
        if (window.getSelection()?.isCollapsed !== false) copy();
      }}
    >
      {children}
      <Badge copied={copied} />
    </code>
  );
}

/** Blok kodu z przyciskiem „kopiuj” w rogu. */
export function CopyPre({ node, children, ...rest }: ComponentProps<"pre"> & { node?: unknown }) {
  const [copied, copy] = useCopy(hastText(node as Hast | undefined).replace(/\n$/, ""));
  const label = copied ? "Skopiowano" : "Kopiuj";
  return (
    <div className="code-block">
      <pre {...rest}>
        <InPre.Provider value={true}>{children}</InPre.Provider>
      </pre>
      <button type="button" className={`copy-btn${copied ? " copied" : ""}`} title={label} aria-label={label} onClick={copy}>
        {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      </button>
    </div>
  );
}
