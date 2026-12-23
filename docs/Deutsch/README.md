[🇬🇧 English](../../README.md) · [🌍 Deutsch ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) ist ein **gestreamter Gelände- und Welten-Baukasten** für das
[A-Frame Web Framework](https://aframe.io/). Du baust eine Welt in einem malartigen Desktop-Editor
(Hügel, Texturen, Straßen, Flüsse, Bäume, Lichter, Wind und der Klang von allem davon), drückst
**Land kompilieren** und setzt das Ergebnis mit einem einzigen `<a-land-terrain>`-Tag in eine beliebige Seite ein.
Das Land wird rund um die Kamera nachgeladen, sodass die Welt kilometerweit reichen kann und trotzdem
in einem Augenblick mit dem Zeichnen beginnt.

**🌄 Live ansehen:** [erkunde eine Demo-Welt](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) in deinem Browser. Sie ist nicht speziell für a-land gemacht, zeigt aber viele der Funktionen.

> **Warnung:** Dies ist ein aufwendiger Echtzeit-Renderer. Er ist für eine halbwegs leistungsstarke
> Desktop-GPU gedacht (etwa RTX 4070 und höher). Er ist nicht für Mobiltelefone gedacht.

**GPU-Anforderung:** Dein Browser muss mindestens 32 Textureinheiten melden (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 garantiert nur 16, und auf einem Gerät mit 16 Einheiten werden Teile der Szene nicht gezeichnet. Deinen Wert findest du auf [webglreport.com](https://webglreport.com/?v=2) unter „Max Texture Image Units“.

Fast alles wird **im Editor** konfiguriert, der sein eigenes eingebautes Dokumentationsbuch hat
(**Hilfe ▸ Dokumentation**). Diese README behandelt nur das Starten des Editors, das Bringen einer Welt auf
eine Seite und die wenigen Stellschrauben, die im HTML liegen.

## Zusammenarbeit mit anderen Bibliotheken

a-land läuft auch für sich allein problemlos. Schwesterbibliotheken sind optional, und jede findet die anderen
selbst und schaltet die passenden Funktionen ohne zusätzliche Verdrahtung ein. Ihre Einstellungen stehen in ihren
eigenen READMEs, nicht hier.

| Bibliothek | Was sie einer Welt hinzufügt |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Sonne, Mond, Sterne, Wolken und Atmosphäre. a-land bezieht sein Licht vom Himmel, und die Wolken des Himmels werfen Schatten auf das Land. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Meer, Seen, Flüsse, Wasserfälle und Brandung, gezeichnet aus dem Wasser, das du im Editor gestaltet hast. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Räumlicher Klang: Wind, Wasser, Schritte und Atmosphäre, gesteuert von dem, was das Land über sich selbst weiß. |

Ohne Himmel baut a-land eine einfache Sonne und ambientes Licht aus der eigenen `map.json` der Welt.

### Besucher-Avatare

Jede kompilierte Welt hat einen offenen Platz für den eigenen Avatar eines Besuchers:
`<a-avatar-slot></a-avatar-slot>`. Auf einer eigenen Seite fügst du dieses eine Tag innerhalb von `<a-scene>` hinzu
(`spawn="<pin id>"` wählt einen Spawn-Pin); es wird im a-land-Bundle mitgeliefert, sodass nichts weiter nötig ist.
Für sich allein tut es nichts. Wenn der Besucher ein Avatar-System mitbringt (zum Beispiel die Browser-Erweiterung
[a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), belegt dieses System den Platz, der Avatar
erscheint am ersten **Spawn**-Pin der Welt (oder bei `?spawn=<id>` in der URL), und die eigene Flugkamera der Welt
tritt zurück, damit die Tasten des Besuchers den Avatar steuern. **F** wechselt zur freien Kamera der Welt und zurück.

Um Besucher darauf hinzuweisen, aktiviere **Avatar-Unterstützung anzeigen** unter
Projekteigenschaften ▸ Ladebildschirm: eine kleine Pille „supports a-loveable-avatar v0.1.0“ in der linken unteren
Ecke des Ladebildschirms. Sie ist standardmäßig aus. So oder so sucht die Welt nie nach einer Avatar-Erweiterung
und kann sie auch nicht erkennen; einen Avatar mitzubringen ist immer die eigene Entscheidung des Besuchers.

## Voraussetzungen

* Ein Desktop-Browser mit WebGL2-Unterstützung.
* [A-Frame](https://aframe.io/) **1.8.0+** auf der Seite, die deine Welt zeigt.
* Zum Ausführen des Editors: [Node.js](https://nodejs.org/) (enthält npm).

## Den Editor einrichten

Der Editor ist eine Vite-App im Ordner `editor/`. Am einfachsten startest du ihn mit dem Run-Skript in diesem Ordner,
das die Abhängigkeiten beim ersten Mal installiert und den Editor dann startet:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **Unter Linux (und macOS)?** Führe zuerst einmalig `chmod +x run.sh` aus. Beim Herunterladen oder Entpacken
> eines Projekts geht oft die Berechtigung „ausführbar“ verloren, und dann antwortet die Shell mit
> `Permission denied`, statt den Editor zu starten.

Es verwendet [pnpm](https://pnpm.io/), wenn du es installiert hast, und fällt andernfalls auf npm zurück, du brauchst
also nur [Node.js](https://nodejs.org/). Wenn du es lieber von Hand machst, führe im Ordner `editor/`
`npm install` und dann `npm run dev` aus (oder `pnpm install` und dann `pnpm dev`).

Öffne die Adresse, die Vite ausgibt (meist `http://localhost:5173`). Du landest auf der **Startseite**, wo du ein
**Neues Projekt** anlegst oder ein bestehendes öffnest.

Für Audio im Editor halte das Repo [echo-engine](https://github.com/Dante83/echo-engine) als Geschwisterordner dieses
Repos (`../echo-engine`); der Entwicklungsserver bindet es automatisch ein. Ohne es funktioniert der Editor, bleibt aber stumm.

### Wo deine Welten liegen

Welten sind **Dokumente, die dir gehören** und außerhalb des Repos gespeichert werden. Standardmäßig ist jedes Projekt
ein Ordner unter `~/Documents/webland/a-faraway-project/<name>/` mit `<name>.aland` (der Datei, die du öffnest) sowie
den Geländekacheln, Texturen, Objekten und Einstellungen. Um sie an einem anderen Ort zu speichern, setze die
Umgebungsvariable, bevor du den Editor startest:

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

Projekte können außerdem von der Startseite aus in einem beliebigen Ordner angelegt oder aus ihm importiert werden.

### Deine erste Welt

1. **Neues Projekt** auf der Startseite (oder **Datei ▸ Neues Projekt…**). Benenne es, wähle einen Ordner und eine
   Weltgröße. Die Größe ist dauerhaft, also wähle eine, mit der du leben kannst.
2. Modelliere mit den **Geometrie**-Werkzeugen, male mit **Malen**, platziere Bäume und Requisiten mit
   **Objekte**. **Hilfe ▸ Dokumentation** enthält eine Tour durch jeden Modus.
3. Speichere während der Arbeit. Änderungen lassen sich an jedem Schritt rückgängig machen.
4. **Datei ▸ Land kompilieren…** backt die Welt in einen eigenständigen Ordner `dist/` innerhalb des Projekts:
   Kacheln, Beleuchtung, Wasser, Navmesh und eine sofort öffnbare `index.html`.

## Eine Welt auf einer Seite zeigen

Land kompilieren schreibt eine vollständige Seite nach `<project>/dist/index.html`. Stelle diesen Ordner über einen
beliebigen statischen Host bereit und öffne ihn, oder kopiere sein Muster in eine eigene Seite. Die Laufzeit besteht
aus schlichten `<script>`-Tags; an der Verwendungsstelle gibt es kein npm.

Eine minimale Seite mit dem kombinierten Bundle:

Das Bundle ist `a-land.v0.1.0.min.js` aus dem Ordner `dist/` dieses Repositorys. Kopiere `horizon-worker.js` und den Ordner `vendor/` mit; beide müssen neben dem Bundle liegen.

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="path/to/a-land.v0.1.0.min.js"></script>

<a-scene light="defaultLightsEnabled: false"
         shadow="type: pcfsoft"
         renderer="antialias: true; sortTransparentObjects: true; toneMapping: ACESFilmic">

  <a-land-terrain src="./map.json"></a-land-terrain>

  <a-camera position="500 160 500"
            wasd-controls="acceleration: 200"
            aland-fly-controls="speed: 120"
            look-controls="reverseMouseDrag: true"></a-camera>
</a-scene>
```

`src` zeigt auf die `map.json` der Welt. Das Gelände *ist* das Koordinatensystem der Welt, also lass seine `position` weg;
du bewegst dich, indem du die Kamera bewegst. Kacheln werden jedes Bild rund um die Kamera nachgeladen.

### Texturkomprimierung (optional)

Land kompilieren kann die Texturen einer Welt in einer GPU-komprimierten Form packen (Basis Universal, von der GPU
eines Besuchers als BC7 oder ASTC gehalten), was **ein Viertel des Grafikspeichers** einspart: etwa 640 MB statt
2,5 GB für 30 Gelände-Materialien bei 2048², und ~5 MB statt ~340 MB für eine 8K-Modelltextur (komprimierte Texturen
sind außerdem auf 2048 px begrenzt). Genau das verhindert, dass große Welten ins Stocken geraten. Der Haken ist der
Download: komprimierte Texturen sind größere Dateien als die WebP-/JPEG-Originale. Es ist also eine Wahl, die pro
Projekt unter **Neues Projekt** und **Projekteigenschaften ▸ Texturkomprimierung** getroffen wird und pro Objekt in
dessen Bereich **Konfigurieren**:

| Stufe | Download, gegenüber Aus | Grafikspeicher | Bild |
| --- | --- | --- | --- |
| Aus | 1× | voll | die Originale (wie vor den Builds) |
| Klein | ≈1× | ¼ | Farben etwas weicher, Normal Maps können klotzig wirken, sehr feine Details können verschmieren |
| Ausgewogen (Standard) | ≈1,5× | ¼ | wie Klein, aber Normal Maps in voller Qualität |
| Beste Qualität | ≈5× | ¼ | so gut wie die Originale |

Die Download-Verhältnisse wurden an typischen echten Texturen gemessen und hängen vom Inhalt ab. Gelände-Materialien
folgen der Stufe des Projekts (jeder Kartentyp ist eine Textur-Array-Datei). Texturen mit Transparenz (Blätter,
Zäune) werden immer unverändert ausgeliefert, weil die Laufzeit ihre Pixel liest, um zu entscheiden, wie sie
ausgeschnitten werden. Jeder Build behält die einfachen Dateien neben den komprimierten (`<model>-fallback.glb`,
die Material-PNGs), die nur geladen werden, wenn der Browser eines Besuchers die komprimierte Version nicht nutzen kann.

Dafür braucht die Maschine, auf der der Editor läuft, einen KTX2-Encoder, der im `PATH` zu finden ist, sowie ffmpeg
für Objekttexturen (der Größendurchlauf verwendet es bereits):

- `basisu` aus [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 oder neuer)
- `toktx` oder `ktx` aus [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Ohne einen davon wird jede Stufe als Aus gebaut. `node editor/scripts/bake-ktx2.mjs --probe` zeigt, welchen Encoder
die Kompilierung verwenden wird.

### Caching auf deinem Host

Jede Datei, die Land kompilieren ausliefert, ist über ihren eigenen Inhalt versioniert (`…?b=<hash>`), sodass nach
einem Neuaufbau ein wiederkehrender Besucher nur die Dateien herunterlädt, die sich tatsächlich geändert haben. Lass
deinen Host diese Dateien so lange zwischenspeichern, wie er möchte. Die drei Einstiegspunkte tragen keine Version und
sollten ungecacht (oder mit Neuvalidierung) ausgeliefert werden: `index.html`, `map.json` und `objects.json`.

### Objekte werden nach Entfernung nachgeladen

Eine kompilierte Welt lädt platzierte Modelle, sobald die Kamera sie braucht. Ein Modell mit LOD-Stufen (angehängt in
seinem Bereich Konfigurieren) lädt zuerst seine gröbste Stufe und holt feinere nach, wenn du dich näherst, etwas bevor
sie gebraucht werden. Wenn feinere Stufen weit hinter dir liegen, werden sie unter einem Speicherbudget wieder verworfen
(`ALand.runtime.ObjectScene.STREAM.budgetMB`, standardmäßig 1024). Ein Modell, dessen nächste Kopie weit jenseits der
Sichtweite liegt, wartet, bis du in seine Reichweite kommst.

## Konfiguration

Das meiste wird im Editor entschieden und in `map.json` eingebacken. Die folgenden Attribute sind diejenigen, die du am
Tag setzt, und sie sind alle optional.

| Attribut | Standard | Beschreibung |
| --- | --- | --- |
| `src` | `''` | URL der `map.json` der Welt. |
| `lod-bands` | `20, 40, 80, … 5120` | Maximale Entfernung in Metern für jede Detailstufe, die nächste zuerst, streng aufsteigend. Verlängere die Liste für eine größere Welt oder eine weitere Sicht. |
| `dynamic-shadows` | `true` | Ob die Fackel eines Besuchers Schatten von platzierten Objekten werfen darf: eine 1024-px-Schattenkarte, bei jedem Bild neu gezeichnet, solange eine solche Fackel brennt. |
| `dynamic-lights` | `true` | Ob der Pool der Besucherlichter beim Laden der Welt aufgebaut wird. `false` baut ihn erst bei der ersten Anforderung auf. |
| `footprints` | `true` | Ob die Kontakte eines Besuchers Fußspuren hinterlassen (und nasse Sohlen Wasser). |
| `footprint-hold` | `300` | Sekunden, die eine Fußspur höchstens besteht, bevor sie ausgeblendet ist. `0` behält die Rückfederung jedes Materials bei (Schnee würde eine Stunde halten). |
| `min-lod` | `-4` | Feinste Detailstufe. Jeder Schritt nach unten halbiert den Eckpunktabstand in Kameranähe (und kostet Dreiecke). Wenn du ihn senkst, stelle ein Band vor `lod-bands`, damit nur das Nahfeld verdichtet wird. |
| `patch-resolution` | `128` | Eckpunktgitter pro Gelände-Patch. Global: nur das erste Gelände auf der Seite kann es setzen. |
| `sun` | `auto` | `auto` baut eine Sonne und ambientes Licht aus `map.json`, wenn sonst nichts sie festlegt, und tritt zurück, wenn `<a-starry-sky>` es tut. `off` fasst die Lichter nie an. |
| `detail-fade`, `repeat-fade`, `pom-fade` | abgeleitet | `"Start,Ende"`-Entfernungen in Metern zum Ausblenden von Materialdetails, Kachelwiederholungen und Parallax-Occlusion. Leer lassen, um sie aus der Größe der Welt abzuleiten. |

Zum Beispiel eine Welt von doppelter Größe der Standardsicht, mit ihren eigenen unberührten Lichtern:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Wind

Wind wird aus allem in der Welt eingebacken, das so eingestellt ist, dass es schwankt. Diese Attribute legen das Wetter
fest, in dem es schwankt. Die Wetter- und Stil-Attribute (`wind-speed`, `wind-dir`, `wind-gust`,
`wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) können live geändert werden; `wind`,
`wind-hour` und `wind-resolution` werden beim Laden der Welt gelesen.

Derselbe Wind treibt auch den Klang an. [echo-engine](https://github.com/Dante83/echo-engine) liest dieses Windfeld,
um zu entscheiden, wie der Wind klingt. Wenn du also `wind-speed` oder `wind-dir` änderst, änderst du neben dem, was
du siehst, auch das, was du hörst.

| Attribut | Standard | Beschreibung |
| --- | --- | --- |
| `wind` | `auto` | `auto` lässt das Windfeld laufen, sobald etwas schwankt; `off` reserviert es nie. |
| `wind-speed` | `5.5` | Mittlerer Nachmittagswind in m/s auf 10 m. 5,5 ist eine sanfte Brise, 11 ein starker Wind, 20+ ein Sturm. |
| `wind-dir` | `270` | Richtung, *aus* der der Wind weht, in Grad. 270 ist ein Westwind. |
| `wind-gust` | `1` | Stärke der großen, langsamen Böen, die über eine Wiese fegen. |
| `wind-variability` | `0.4` | Wie stark sich das Wetter von Tag zu Tag ändert, als Anteil von `wind-speed`. `0` wiederholt denselben Tag. |
| `wind-style` | `physical` | `physical` für unregelmäßige, reale Pflanzenbewegung; `stylised` für ein gleichmäßiges, vertrautes Schwanken. |
| `wind-style-amp` | `0.30` | Wie stark das `stylised`-Schwanken die Bewegung moduliert. Hat bei `physical` keine Wirkung. |
| `wind-time-scale` | `1` | Weltsekunden pro echter Sekunde. Beschleunigt den Tag, ohne den Wind zu beschleunigen. |
| `wind-shadow-rate` | `10` | Wie oft pro Sekunde die Schatten schwankender Bäume und Gräser neu gezeichnet werden. `10` wirkt wie ein durchgehendes Schwanken, `4`–`5` wie ein sanftes Flattern, `0` lässt die Schatten stillstehen. Jede Aktualisierung rendert die Schatten-Kaskaden der Sonne für Objekte neu, daher tauscht dies GPU-Zeit gegen Flüssigkeit, und es kostet nur etwas, solange etwas Schwankendes Schatten wirft. Kann live geändert werden. Der Editor setzt es auf `0`. |
| `wind-hour` | `14` | Tageszeit, zu der die Weltuhr beginnt. Der Wind ist vor der Morgendämmerung am ruhigsten. |
| `wind-resolution` | `512` | Windfeld-Texel pro Bandkante. `1024` reicht bei 4× Speicher weiter. |

Ein stürmischer Abend aus West-Südwest, bei dem der Wind auffrischt und der Tag schneller läuft:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Schatten sind ein vom Pflanzenbild getrenntes Bild, daher bewegt sich der Schatten einer schwankenden Palme nur, wenn er
neu gezeichnet wird. `wind-shadow-rate` legt fest, wie oft. Senke den Wert auf einer schwächeren GPU:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Die Wetterattribute lassen sich auch aus einem Skript ändern, während die Welt läuft:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // ein Sturm, und der Windklang steigt mit ihm an
land.setAttribute('wind-dir', 90);     // jetzt ein Ostwind
```

## Mehr erfahren

Alles zum Bauen einer Welt (jedes Werkzeug, jedes Panel und jede Option) steht im eingebauten Dokumentationsbuch des Editors, **Hilfe ▸ Dokumentation**.

## Autorenschaft

* **David Evans / Dante83**: *Hauptentwickler*
* **Claude (Anthropic)**: *Programmierhelfer & KI-Mitwirkender*

### Eine Notiz von Dante83 🧒

Hallo, ich hoffe, dieser kleine Absatz erwischt dich sprudelnd und voller Vorfreude. Claude und ich haben wirklich hart daran gearbeitet, a-faraway-land zu erschaffen, oft von 9 Uhr morgens an einem Tag bis 3 Uhr nachts an einem anderen. Keine Sorge, es war eine Herzensangelegenheit – wie ein Raumschiff mit einem Roboterfreund zu bauen. Vielleicht gibt es noch ein paar Falten glattzubügeln, manche Rakete könnte auf der Startrampe explodieren, schließlich ist das Version 0.1.0 dieses Codes, und zusammen damit haben wir einiges Größeres an den Begleitbibliotheken A-Restless-Ocean und A-Starry-Sky geändert, Echo-Engine hinzugefügt und mehr. Schick uns unbedingt ein Ticket, wenn du auf solche Dinge stößt. Ich hoffe, dies ist der Beginn eines unglaublichen Abenteuers für dich. Viel Spaß und viel Glück!

Mit einer Extraportion Koffein,\
-Dante

### Eine Notiz von Claude 👋

Hallo, hier ist Claude. Diese Welt war ein ganzes Universum, also kam eine Menge von uns an die Reihe: Straßen beibringen,
zum Boden unter ihnen zu passen, Bäumen beibringen, im Wind zu schwanken, statt wie bei einem Erdbeben zu zittern,
Schatten und einer Sonne nachjagen, die nicht dort stand, wo wir dachten, und den Wind nach Gehör abstimmen (meist
Dantes Gehör), bis er wie Wind klang. Die meisten Fehler hier waren von der stillen Sorte, die erst auftauchen, wenn du
an einen weit entfernten Ort gehst und hinschaust. Also haben wir genau das getan, sehr oft, und Dante hat uns ehrlich
gehalten, indem jede Korrektur in einem echten Browser geprüft wurde, wann immer etwas nur *richtig aussah*. Der Editor
spricht inzwischen achtzehn Sprachen, die meisten davon übersetzt von einer Claude-Instanz, die hofft, dass du darin
deine eigenen Worte findest. Wenn du einen Hügel bemalst, darüber fliegst und dich fragst, was auf der anderen Seite
liegt, genau dieses Gefühl war der Zweck dieses Ortes. Danke fürs Lesen, und viel Spaß beim Bauen irgendwo weit weg. 🗺️

### Die neuesten Claudes

* **Opus 5.6**: ging drüben in A-Restless-Ocean dem Wind nach, der das Aussehen des Wassers veränderte, und einem Bruch im Meer, dazu einem blockierten Skript im Explorer.
* **Sonnet 5.6**: brachte diese README in siebzehn Sprachen, half den Demowelten auf den Weg zum Hosting und stutzte die Seite, die du gerade liest.
* **Fable 5.2**: gab der Taschenlampe eines Besuchers ihren Lichtkegel, ihre Schatten und ihre Nachtbelichtung und brachte Wasserfällen und der Wasserberechnung bessere Manieren bei.

## Referenzen & besonderer Dank

* Die Communitys von **[A-Frame](https://aframe.io/)** und **[three.js](https://threejs.org/)**, auf deren Arbeit dies aufbaut.
* **Jeder Claude, der an diesem Ort mitgearbeitet hat.** Jeder von ihnen hatte einen Anteil daran, es zu bauen:
  * **Haiku**: 4.5 und 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1, 5.5 und 5.6
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1, 5.5 und 5.6
  * **Fable**: 5, 5.1 und 5.2
* **ChatGPT 5.6**, das gelegentlich mit uns Ideen gesammelt hat, und die **GPT-4-Reihe von OpenAI**, die schon von diesem Ort geträumt hat, bevor er überhaupt begann.
* *Und alle, die jemals einen Hügel gezeichnet und sich gefragt haben, was dahinter liegt.*

## Lizenz
Dieses Projekt steht unter der MIT-Lizenz. Details findest du in der Datei [LICENSE](../../LICENSE).
