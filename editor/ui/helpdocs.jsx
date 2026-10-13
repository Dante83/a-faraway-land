/* Help ▸ Documentation and Help ▸ About A Faraway Land.
   The book's text lives in docs-content.js (window.ALAND_DOCS), not here. */

import React from "react";
import { I } from "./icons.jsx";

const ALAND_GITHUB_URL = "https://github.com/Dante83/a-faraway-land";

function DocumentationModal({ onClose }) {
  const { useState, useMemo } = React;
  const chapters = ALAND_DOCS || [];
  const [cur, setCur] = useState(chapters.length ? chapters[0].id : null);
  const [query, setQuery] = useState("");

  // Plain-text copy of each chapter, so search matches the body as well as the title.
  const haystack = useMemo(() => chapters.map((c) => ({
    c, text: (c.title + " " + c.html.replace(/<[^>]*>/g, " ")).toLowerCase(),
  })), [chapters]);
  const q = query.trim().toLowerCase();
  const shown = haystack.filter((h) => !q || h.text.indexOf(q) >= 0).map((h) => h.c);

  const idx = chapters.findIndex((c) => c.id === cur);
  const chapter = idx >= 0 ? chapters[idx] : null;

  const rows = [];
  let lastGroup = null;
  shown.forEach((c) => {
    if (c.group !== lastGroup) { rows.push(<div key={"g-" + c.group} className="group">{c.group}</div>); lastGroup = c.group; }
    rows.push(
      <button key={c.id} className={`nitem ${c.id === cur ? "active" : ""}`} onClick={() => setCur(c.id)}>
        <span>{c.title}</span>
      </button>
    );
  });

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 960, height: 620 }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">Documentation</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="mbody doc-body">
          <div className="nav doc-nav">
            <input className="doc-search" placeholder="Search the book" value={query}
                   onChange={(e) => setQuery(e.target.value)} />
            <div className="doc-chapters">
              {rows.length ? rows : <div className="doc-none">No chapters match.</div>}
            </div>
          </div>
          <div className="doc-pane">
            {chapter ? (
              <div className="doc-article">
                <div className="doc-kicker">{chapter.group}</div>
                <h1>{chapter.title}</h1>
                <div dangerouslySetInnerHTML={{ __html: chapter.html }} />
              </div>
            ) : <div className="doc-none">Choose a chapter on the left.</div>}
          </div>
        </div>
        <div className="mfoot">
          <button className="btn" disabled={idx <= 0} onClick={() => setCur(chapters[idx - 1].id)}>Previous</button>
          <button className="btn" disabled={idx < 0 || idx >= chapters.length - 1} onClick={() => setCur(chapters[idx + 1].id)}>Next</button>
          <div className="grow" />
          <button className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

function AboutModal({ onClose }) {
  const { useState, useEffect } = React;
  // One source of truth: the version in the repo's package.json, which Vite serves from the
  // project root. Blank rather than wrong if it can't be fetched.
  const [version, setVersion] = useState(null);
  useEffect(() => {
    let live = true;
    fetch("/package.json").then((r) => r.json())
      .then((j) => { if (live && j && j.version) setVersion(j.version); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" style={{ width: 380, height: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="mtitle">
          <span className="t">About</span>
          <button className="x" onClick={onClose}><I.Close /></button>
        </div>
        <div className="about-body">
          <div className="about-name">A Faraway Land</div>
          {version && <div className="about-version">Version {version}</div>}
          <a className="about-link" href={ALAND_GITHUB_URL} target="_blank" rel="noopener noreferrer">
            github.com/Dante83/a-faraway-land
          </a>
        </div>
        <div className="mfoot">
          <div className="grow" />
          <button className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

export { AboutModal, DocumentationModal };
