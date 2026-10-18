# The in-editor book — for translators

Help ▸ Documentation reads `ui/docs/<locale>/*.json`. English (`en`) is the source.

## Adding a language
1. Copy `en/` to a new folder named with the locale code (`fr`, `ja`, `pt-BR` …).
2. Translate the **values** (never the keys) in every file.
3. Anything you leave out falls back to English, string by string.

## Files
- `_ui.json` — the dialog's own labels and the group names.
- `<chapter>.json` — one chapter each.

## Chapter shape
`id`, `group`, `order` — **do not change** (the app uses them to place the chapter).
`title`, `blurb` — translate.
`blocks` — keep the **same number of blocks in the same order** (translations are matched by position). For each block translate:
`text`, `items`, `caption`, table `head`/`rows`, and the values inside `labels` (figure labels).
A `code` block holds code: translate only the comments inside it, never the code.
Never change `t` or a figure's `id`, or the keys inside `labels`.

## Inline markup (leave the markers, translate the words)
- `**bold**`
- `` `code` `` — file names, values, anything typed. Usually left alone.
- `{{Raise}}` — the editor's own icon, by its name in `icons.jsx`. Leave it exactly as is.
- `[text](https://…)` — a link (https only). Translate the text, never the address.
- `[[Shift]]` — a keycap. Key names may be localised if your keyboard labels them differently.

## Tone
Friendly, short sentences, a little silly where the English is. Keep jokes jokes — translate the feel, not the words.
