// Validates ui/docs/**: JSON parses, schema fields exist, figures exist, locales match English block-for-block.
import fs from "node:fs"; import path from "node:path"; import url from "node:url";
const root = path.join(path.dirname(url.fileURLToPath(import.meta.url)), "..", "ui", "docs");
const figSrc = fs.readFileSync(path.join(root, "figures.jsx"), "utf8");
const figIds = new Set([...figSrc.matchAll(/^\s*"([a-z-]+)":\s*\w+,/gm)].map((m) => m[1]));
const TYPES = new Set(["h", "p", "list", "steps", "tip", "warn", "banter", "code", "keys", "hotkeys", "table", "fig", "icons", "story"]);
let bad = 0; const err = (f, m) => { bad++; console.error(`✗ ${f}: ${m}`); };
const en = {};
for (const loc of fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory())) {
  for (const f of fs.readdirSync(path.join(root, loc)).filter((n) => n.endsWith(".json"))) {
    const rel = `${loc}/${f}`; let j;
    try { j = JSON.parse(fs.readFileSync(path.join(root, loc, f), "utf8")); } catch (e) { err(rel, "bad JSON: " + e.message); continue; }
    if (f === "_ui.json") continue;
    for (const k of ["id", "group", "title", "blocks"]) if (j[k] == null) err(rel, "missing " + k);
    if (loc === "en") { en[j.id] = j; if (typeof j.order !== "number") err(rel, "missing numeric order"); }
    (j.blocks || []).forEach((b, i) => {
      if (!TYPES.has(b.t)) err(rel, `block ${i}: unknown type ${b.t}`);
      if (b.t === "fig" && !figIds.has(b.id)) err(rel, `block ${i}: no figure "${b.id}"`);
      const s = JSON.stringify(b).replace(/`[^`]*`/g, ""); if (b.t !== "code" && /<\/?(p|div|span|b|i|br|a|ul|ol|li|h[1-6]|img|table|tr|td|strong|em|kbd|code)\b/i.test(s.replace(/\\"/g, ""))) err(rel, `block ${i}: looks like HTML`);
    });
    if (loc !== "en" && en[j.id] && en[j.id].blocks.length !== j.blocks.length) err(rel, "block count differs from English");
  }
}
const groups = JSON.parse(fs.readFileSync(path.join(root, "en", "_ui.json"), "utf8")).groups;
for (const c of Object.values(en)) if (!groups[c.group]) err(c.id, "unknown group " + c.group);
console.log(`${Object.keys(en).length} English chapters, figures: ${[...figIds].join(", ")}`);
process.exit(bad ? 1 : 0);
