/* Help ▸ Documentation and Help ▸ About A Faraway Land.
   The book's text lives in docs-content.js (loaded by docs-content.js from ui/docs/<locale>/), not here. */

import React from "react";
import { version as EDITOR_VERSION } from "../package.json";
import { I } from "./icons.jsx";
import { docsUi, docsChapters, currentDocsLocale, loadDocs } from "./docs-content.js";
import { FIGURES } from "./docs/figures.jsx";
import { useHotkeys } from "./hotkey-ui.jsx";
import { useTranslation } from "react-i18next";

const ALAND_GITHUB_URL = "https://github.com/Dante83/a-faraway-land";

// Inline markup the chapter JSON may use: **bold**, `code`, [text](https://…) for a link, [[Key]] for a keycap, {{Icon}} for the
// editor's own icon (any name in icons.jsx). An unknown icon name shows as visible text, on purpose.
function inline(text, keyBase) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]\[]+\]\(https:\/\/[^)\s]+\)|\[\[[^\]]+\]\]|\{\{[^}]+\}\})/g;
  let last = 0, m, n = 0;
  const s = String(text == null ? "" : text);
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const t = m[0], k = keyBase + "-" + n++;
    if (t.startsWith("**")) out.push(<strong key={k}>{t.slice(2, -2)}</strong>);
    else if (t.startsWith("`")) out.push(<code key={k}>{t.slice(1, -1)}</code>);
    else if (t.startsWith("[") && t.indexOf("](") > 0) {
      const at = t.indexOf("](");
      out.push(<a key={k} href={t.slice(at + 2, -1)} target="_blank" rel="noopener noreferrer">{t.slice(1, at)}</a>);
    }
    else if (t.startsWith("{{")) {
      const name = t.slice(2, -2).trim(), C = I[name];
      out.push(C ? <span key={k} className="doc-ico" title={name}><C /></span> : <span key={k}>{`⟦${name}⟧`}</span>);
    }
    else out.push(<kbd key={k}>{t.slice(2, -2)}</kbd>);
    last = m.index + t.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

function plain(b) {
  return [b.text, b.caption, ...(b.paras || []), b.title, ...(b.items || []).flatMap((x) => typeof x === "string" ? [x] : [x.title, x.text]), ...((b.rows || []).flat()), ...Object.values(b.labels || {})]
    .filter((x) => typeof x === "string").join(" ").replace(/\{\{[^}]*\}\}/g, "").replace(/[`*\[\]]/g, "");
}

// {"t":"hotkeys"}: every rebindable action with the key it has RIGHT NOW (so the book follows a
// rebind), straight from the registry in src/hotkeys.js. Tool keys are grouped per mode, since a
// tool's key only works while its mode is on.
function HotkeysBlock() {
  const { t } = useTranslation();
  const hk = useHotkeys();
  if (!hk) return null;
  const groups = [];
  hk.actions().forEach((a) => {
    let g = groups[groups.length - 1];
    if (!g || g.name !== a.group) groups.push((g = { name: a.group, rows: [] }));
    g.rows.push(a);
  });
  return (
    <div className="doc-hotkeys">
      {groups.map((g) => (
        <React.Fragment key={g.name}>
          <h3 className="doc-hk-group">{t(g.name)}</h3>
          <table className="keys"><tbody>{g.rows.map((a) => {
            const caps = hk.caps(a.id);
            return (
              <tr key={a.id}>
                <td>{caps.length ? caps.map((c, j) => <kbd key={j}>{c}</kbd>) : <span className="todo">{t("unbound")}</span>}</td>
                <td>{t(a.label)}</td>
              </tr>
            );
          })}</tbody></table>
        </React.Fragment>
      ))}
    </div>
  );
}

function Block({ b, i, ui }) {
  const { t } = useTranslation();
  if (b.hidden) return null;   // authored but not shown yet ("hidden": true in the chapter JSON)
  const k = "b" + i;
  switch (b.t) {
    case "h":      return <h2 id={"h-" + i}>{inline(b.text, k)}</h2>;
    case "p":      return <p>{inline(b.text, k)}</p>;
    case "list":   return <ul>{b.items.map((x, j) => <li key={j}>{inline(x, k + j)}</li>)}</ul>;
    case "steps":  return <ol>{b.items.map((x, j) => <li key={j}>{inline(x, k + j)}</li>)}</ol>;
    case "tip":    return <div className="tip">{inline(b.text, k)}</div>;
    case "warn":   return <div className="warn">{inline(b.text, k)}</div>;
    case "banter": return <div className="banter">{inline(b.text, k)}</div>;
    case "code":   return <pre className="doc-code"><code>{b.text}</code></pre>;
    case "hotkeys": return <HotkeysBlock />;
    case "keys":   return (
      <table className="keys"><tbody>{b.rows.map((r, j) => (
        <tr key={j}><td>{inline(r[0], k + j + "a")}</td><td>{inline(r[1], k + j + "b")}</td></tr>
      ))}</tbody></table>
    );
    case "table":  return (
      <table><thead><tr>{b.head.map((x, j) => <th key={j}>{inline(x, k + "h" + j)}</th>)}</tr></thead>
        <tbody>{b.rows.map((r, j) => <tr key={j}>{r.map((x, c) => <td key={c}>{inline(x, k + j + "-" + c)}</td>)}</tr>)}</tbody></table>
    );
    case "story":  return (
      <aside className="doc-story">
        <div className="ds-title">{inline(b.title, k)}</div>
        {b.paras.map((x, j) => <p key={j}>{inline(x, k + j)}</p>)}
      </aside>
    );
    case "icons":  return (
      <div className="doc-icons">{b.items.map((it, j) => {
        const C = I[it.icon];
        return (
          <div className="di" key={j}>
            <span className="di-ico">{C ? <C /> : null}</span>
            <div><strong>{inline(it.title, k + j + "t")}</strong><div>{inline(it.text, k + j + "x")}</div></div>
          </div>
        );
      })}</div>
    );
    case "fig": {
      const F = FIGURES[b.id];
      return (
        <figure className="doc-fig">
          {F ? <F labels={b.labels || {}} /> : <div className="todo">{t("[figure “{id}” missing]", { id: b.id })}</div>}
          {b.caption && <figcaption>{inline(b.caption, k)}</figcaption>}
        </figure>
      );
    }
    default: return null;
  }
}

function DocumentationModal({ onClose }) {
  const { useState, useMemo, useRef, useEffect } = React;
  const { i18n } = useTranslation();
  const locale = i18n.language || currentDocsLocale();
  // The book's files load on demand (one chunk per file), so the first open waits a moment.
  const [loaded, setLoaded] = useState(null);
  useEffect(() => { let live = true; loadDocs(locale).then(() => { if (live) setLoaded(locale); }); return () => { live = false; }; }, [locale]);
  const ui = useMemo(() => docsUi(locale), [locale, loaded]);
  const chapters = useMemo(() => docsChapters(locale), [locale, loaded]);
  const [cur, setCur] = useState(chapters.length ? chapters[0].id : null);
  useEffect(() => { if (!cur && chapters.length) setCur(chapters[0].id); }, [chapters]);
  const [query, setQuery] = useState("");
  const paneRef = useRef(null);
  useEffect(() => { if (paneRef.current) paneRef.current.scrollTop = 0; }, [cur]);

  // Plain-text copy of each chapter, so search matches the body as well as the title.
  const haystack = useMemo(() => chapters.map((c) => ({
    c, text: [c.title, c.blurb, ...c.blocks.filter((b) => !b.hidden).map(plain)].join(" ").toLowerCase(),
  })), [chapters]);
  const q = query.trim().toLowerCase();
  const shown = haystack.filter((h) => !q || h.text.indexOf(q) >= 0).map((h) => h.c);

  const idx = chapters.findIndex((c) => c.id === cur);
  const chapter = idx >= 0 ? chapters[idx] : null;
  const heads = chapter ? chapter.blocks.map((b, i) => [b, i]).filter(([b]) => b.t === "h" && !b.hidden) : [];

  const rows = [];
  let lastGroup = null;
  shown.forEach((c) => {
    if (c.group !== lastGroup) { rows.push(<div key={"g-" + c.group} className="group">{ui.groups[c.group] || c.group}</div>); lastGroup = c.group; }
    rows.push(
      <button key={c.id} className={`nitem ${c.id === cur ? "active" : ""}`} onClick={() => setCur(c.id)}>
        <span>{c.title}</span>
      </button>
    );
  });
  const jump = (i) => {
    const el = paneRef.current && paneRef.current.querySelector("#h-" + i);
    if (el) el.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 1100, height: 700, maxWidth: "96vw", maxHeight: "94vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{ui.title}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody doc-body">
          <div className="nav doc-nav">
            <input className="doc-search" placeholder={ui.search} value={query}
                   onChange={(e) => setQuery(e.target.value)} />
            <div className="doc-chapters">
              {/* A small easter egg: the goose is searchable, and has nothing to say. */}
              {q === "goose" && ui.goose && <div className="doc-none">{ui.goose}</div>}
              {rows.length ? rows : <div className="doc-none">{ui.noMatch}</div>}
            </div>
          </div>
          <div className="doc-pane" ref={paneRef}>
            {chapter ? (
              <div className="doc-article">
                <div className="doc-kicker">{ui.groups[chapter.group] || chapter.group}</div>
                <h1>{chapter.title}</h1>
                {chapter.blurb && <p className="doc-blurb">{inline(chapter.blurb, "blurb")}</p>}
                {heads.length >= 3 && (
                  <div className="doc-toc"><span>{ui.onThisPage}</span>
                    {heads.map(([b, i]) => <button key={i} onClick={() => jump(i)}>{inline(b.text.replace(/[`*]/g, ""), "toc" + i)}</button>)}
                  </div>
                )}
                {chapter.blocks.map((b, i) => <Block key={i} b={b} i={i} ui={ui} />)}
              </div>
            ) : <div className="doc-none">{ui.choose}</div>}
          </div>
        </div>
        <div className="mfoot">
          <button className="btn" disabled={idx <= 0} onClick={() => setCur(chapters[idx - 1].id)}>{ui.prev}</button>
          <button className="btn" disabled={idx < 0 || idx >= chapters.length - 1} onClick={() => setCur(chapters[idx + 1].id)}>{ui.next}</button>
          <div className="grow" />
          <button className="btn" onClick={onClose}>{ui.close}</button>
        </div>
      </div>
    </div>
  );
}

function AboutModal({ onClose }) {
  const { t } = useTranslation();
  // One source of truth: the editor's package.json, compiled in. (It used to be fetched from
  // /package.json at the repo root — where there is no package.json, so it never showed.)
  const version = EDITOR_VERSION;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 380, height: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">{t("About")}</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="about-body">
          <div className="about-name">{t("A Faraway Land")}</div>
          {version && <div className="about-version">{t("Version {version}", { version })}</div>}
          <a className="about-link" href={ALAND_GITHUB_URL} target="_blank" rel="noopener noreferrer">{t("github.com/Dante83/a-faraway-land")}</a>
        </div>
        <div className="mfoot">
          <div className="grow" />
          <button className="btn" onClick={onClose}>{t("Close")}</button>
        </div>
      </div>
    </div>
  );
}

export { AboutModal, DocumentationModal };
