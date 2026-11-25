/* Texture compression — how Compile Land packs a world's textures for visitors.

   One PROJECT setting (settings.compression.textures in the .aland, editor/src/project-file.js
   B.textureCompression), chosen in New Project and changed in Project Properties, and a per-OBJECT
   override in its Configure pane (config.textureCompression; "" = the project's). Terrain materials
   always take the project's: each of their map types is one texture-array file, which holds one
   format.

   The four levels trade DOWNLOAD SIZE against PICTURE; all three compressed ones take a quarter of
   the graphics memory (BC7 / ASTC on the GPU). The numbers below were measured on ten real textures
   (three.js's DamagedHelmet PBR set and others) against what builds shipped before: see
   editor/scripts/bake-ktx2.mjs MODES. They are typical, not promises — a texture full of fine
   detail compresses worse. */
import React from "react";
import { useTranslation } from "react-i18next";
import { InfoTip } from "./leftrail.jsx";

export const TEXTURE_COMPRESSION_OPTS = [
  { value: "off",      label: "Off",          title: "Textures ship as they are" },
  { value: "small",    label: "Small",        title: "Smallest compressed download" },
  { value: "balanced", label: "Balanced",     title: "Compressed, normal maps at full quality" },
  { value: "quality",  label: "Best quality", title: "Compressed, as good as the originals, biggest download" },
];

// One line under the control: what the chosen level costs and gives.
export function TextureCompressionSummary({ value }) {
  const { t } = useTranslation();
  const line = {
    off: t("As builds shipped before: a small download, the full graphics memory."),
    small: t("About the same download as Off · a quarter of the graphics memory · softer colours, blockier normal maps."),
    balanced: t("About 1.5× the download of Off · a quarter of the graphics memory · softer colours, full-quality normal maps."),
    quality: t("About 5× the download of Off · a quarter of the graphics memory · as good as the originals."),
  }[value];
  return line ? <div style={{ fontSize: 10, color: "var(--text-faint)", lineHeight: 1.45 }}>{line}</div> : null;
}

// The ⓘ: every level's trade-off, and what the setting does and does not reach.
export function TextureCompressionInfo() {
  const { t } = useTranslation();
  const p = { margin: "0 0 6px" };
  return (
    <InfoTip>
      <div style={p}>{t("How Compile Land packs this world's textures for visitors. Compressed textures take a quarter of the graphics memory, which keeps big worlds from stalling, but they are bigger downloads than the original images. Typical sizes:")}</div>
      <div style={p}><b>{t("Off")}</b> — {t("textures ship as they are: a small download, but the full graphics memory.")}</div>
      <div style={p}><b>{t("Small")}</b> — {t("about the same download as Off. Colours a little softer; normal maps can look blocky; very fine detail (grass, gravel) can smear.")}</div>
      <div style={p}><b>{t("Balanced")}</b> — {t("about 1.5× the download of Off. Like Small, but normal maps keep their full quality.")}</div>
      <div style={p}><b>{t("Best quality")}</b> — {t("about 5× the download of Off. Looks as good as the originals.")}</div>
      <div style={p}>{t("Terrain materials always follow the project's setting; each object can choose its own in its Configure pane. Transparent textures (leaves, fences) always ship as they are.")}</div>
      <div>{t("Needs a KTX2 encoder on this computer (basisu, or toktx / ktx from KTX-Software). Without one, every level ships as Off.")}</div>
    </InfoTip>
  );
}

// The project-level control (New Project, Project Properties).
export function TextureCompressionField({ value, onChange }) {
  const { t } = useTranslation();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text-dim)" }}>
        {t("Texture compression")}
        <TextureCompressionInfo />
      </div>
      {/* The editor's segmented pills (Seg's markup), without Seg's own label row: the heading above
          already says what this is, and a second label under it only repeated it. */}
      <div className="seg">
        {TEXTURE_COMPRESSION_OPTS.map((o) => (
          <div key={o.value} title={t(o.title)} className={`opt ${value === o.value ? "active" : ""}`} onClick={() => onChange && onChange(o.value)}>{t(o.label)}</div>
        ))}
      </div>
      <TextureCompressionSummary value={value} />
    </div>
  );
}

// The per-object override (Configure pane): "" follows the project.
export function TextureCompressionSelect({ value, projectValue, onChange }) {
  const { t } = useTranslation();
  const name = (v) => { const o = TEXTURE_COMPRESSION_OPTS.find((x) => x.value === v); return o ? t(o.label) : v; };
  const v = TEXTURE_COMPRESSION_OPTS.some((o) => o.value === value) ? value : "";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: ".06em" }}>
        {t("Texture compression")}
        <TextureCompressionInfo />
      </div>
      <select className="dd" value={v} onChange={(e) => onChange(e.target.value)}
              title={t("How this object's textures ship in a compiled world. Project default follows Project Properties.")}>
        <option value="">{t("Project default ({mode})", { mode: name(projectValue) })}</option>
        {TEXTURE_COMPRESSION_OPTS.map((o) => <option key={o.value} value={o.value}>{t(o.label)}</option>)}
      </select>
      <TextureCompressionSummary value={v || projectValue} />
    </div>
  );
}
