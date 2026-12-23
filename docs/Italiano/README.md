[🇬🇧 English](../../README.md) · [🌍 Italiano ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) è un **costruttore di terreni e mondi in streaming** per il
[A-Frame Web Framework](https://aframe.io/). Costruisci un mondo in un editor desktop in stile pittura (colline, texture, strade, fiumi, alberi, luci, vento e il suono di tutto questo),
premi **Compila terreno**, e inserisci il risultato in qualsiasi pagina con un singolo
tag `<a-land-terrain>`. Il terreno viene caricato in streaming intorno alla telecamera, quindi il mondo può
estendersi per chilometri e iniziare comunque a essere disegnato in un istante.

**🌄 Guardalo dal vivo:** [esplora un mondo dimostrativo](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) nel tuo browser. Non è specifico di a-land, ma ne mette in mostra molte funzionalità.

> **Avvertenza:** si tratta di un renderer in tempo reale pesante. È progettato per una GPU desktop ragionevolmente potente
> (pensa a una RTX 4070 o superiore). Non è destinato ai telefoni cellulari.

**Requisito GPU:** il browser deve segnalare almeno 32 unità texture (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 ne garantisce solo 16, e su un dispositivo con 16 unità alcune parti della scena non verranno disegnate. Puoi controllare il tuo valore su [webglreport.com](https://webglreport.com/?v=2) alla voce "Max Texture Image Units".

Quasi tutto si configura **dentro l'editor**, che dispone di un proprio libro di documentazione integrato
(**Aiuto ▸ Documentazione**). Questo README riguarda solo l'avvio dell'editor, la pubblicazione di un mondo su una pagina
e le poche opzioni che si trovano nell'HTML.

## Lavorare con altre librerie

a-land funziona benissimo da solo. Le librerie sorelle sono facoltative, e ognuna trova le altre
e attiva le funzionalità corrispondenti senza alcuna configurazione aggiuntiva. Le loro impostazioni si trovano nei rispettivi
README, non qui.

| Libreria | Cosa aggiunge a un mondo |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Sole, luna, stelle, nuvole e atmosfera. a-land prende la sua luce dal cielo, e le nuvole del cielo proiettano ombre sul terreno. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Mare, laghi, fiumi, cascate e risacca, disegnati a partire dall'acqua che hai creato nell'editor. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Audio spaziale: vento, acqua, passi e ambienti, guidati da ciò che il terreno sa di sé. |

Senza un cielo, a-land costruisce un sole semplice e una luce ambientale dal `map.json` del mondo.

### Avatar dei visitatori

Ogni mondo compilato dispone di un posto libero per l'avatar di un visitatore: `<a-avatar-slot></a-avatar-slot>`.
In una pagina tua, aggiungi questo unico tag dentro `<a-scene>` (`spawn="<pin id>"` sceglie un punto di comparsa);
è incluso nel bundle di a-land, quindi non serve altro.
Da solo non fa nulla. Quando il visitatore porta con sé un sistema di avatar (per esempio l'estensione per browser
[a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), quel sistema occupa il posto, l'avatar arriva al primo
punto **Spawn** del mondo (o `?spawn=<id>` nell'URL), e la telecamera di volo propria del mondo si ritira così che i tasti
del visitatore guidino l'avatar. **F** passa dalla telecamera libera del mondo e viceversa.

Per avvisare i visitatori, attiva **Mostra badge avatar** in Proprietà del progetto ▸ Schermata di caricamento: una piccola
pillola «compatibile con a-loveable-avatar v0.1.0» nell'angolo in basso a sinistra della schermata di caricamento. È disattivata
per impostazione predefinita. In ogni caso il mondo non cerca né può rilevare un'estensione per avatar; portare un avatar
dentro è sempre un'azione del visitatore stesso.

Un visitatore lascia delle **impronte**. I contatti dell'avatar (`api.contacts`) imprimono vere orme in un terreno morbido,
che tornano a posto alla velocità propria di ciascun materiale (l'erba in pochi secondi, il fango e la neve lentamente) e
svaniscono alle spalle del visitatore entro `footprint-hold` secondi (300 per impostazione predefinita; 0 mantiene il rimbalzo
proprio di ogni materiale), dissolvendosi dolcemente anziché sparire di colpo; una scia da cui ti allontani è ancora lì quando
torni, finché dura. La profondità di un'orma dipende dalla legge del terreno stesso: il suo `surfaceType` (sabbia, neve, fango...)
e gli eventuali override di movimento, scalati dal peso del visitatore sulla superficie del piede (l'avatar di un visitatore può
anche scalare le proprie impronte: la Profondità impronta di a-loveable-avatar). `api.footprints()` sul terreno elenca le ultime
impronte, cosa le ha lasciate, su quale suolo e con quale profondità. Un sistema di avatar che cuoce le proprie suole
(a-loveable-avatar lo fa, a partire da ciò che si trova sotto i suoi piedi) stampa una forma propria: il battistrada di uno scarpone,
un tallone e una punta, dita nude senza arco, i bordi che cedono come cede il terreno (la sabbia asciutta fa un po' di rilievo,
la neve resta netta) e il terreno spostato ammucchiato intorno. Una suola bagnata lascia acqua anche sulla pietra, più scura su
un suolo poroso e lucida su uno sigillato, asciugandosi in circa mezzo minuto.
`footprints="false"` su `<a-land-terrain>` disattiva tutto questo. Lo schema si trova in
`docs/a-land-avatar-contract.md` §5a del repository a-loveable-avatar.

La torcia o la lanterna di un visitatore prende in prestito la sua luce dal mondo: `api.addDynamicLight({ type:
'spot', candela, angle, kelvin })` di `land-terrain` ne presta una da un piccolo pool fisso, quindi accenderla non fa mai
ricompilare i materiali del mondo. Uno spot prestato può portare il motivo del raggio del visitatore (`cookie: { size, data }`,
semplici byte: il punto caldo, la dispersione e gli anelli di una torcia) e disegnare un fascio di luce nell'aria, tenue in una
notte serena e pieno nella nebbia (`beam` ne regola l'intensità, 0 per nessuno). Uno spot del pool appartiene alla torcia:
porta il motivo e proietta ombre dagli oggetti posizionati, ridisegnate a ogni fotogramma finché è accesa
(`dynamic-shadows="false"` su `<a-land-terrain>` lo vieta). Le luci del pool sono nella scena fin dall'inizio
(`dynamic-lights`, true per impostazione predefinita), così gli shader del mondo si compilano una volta sola con esse, e
accendere una torcia non ricompila nulla; `dynamic-lights="false"` le costruisce invece alla prima richiesta. Mentre una
torcia è accesa, la sua luce fa parte di ciò che misurano le esposizioni del mondo, in base a quanta parte della vista
riempie la macchia illuminata (i suoi lumen, non il picco), così un punto caldo concentrato è un bagliore, un fascio ampio
è un velo tenue, e una piccola macchia non oscura la notte illuminata dalla luna intorno a sé. Sotto un cielo notturno la
torcia viene anche DISEGNATA come la vede un occhio adattato, con la luminosità come potenza della luminanza
(`EXPOSURE.PERCEIVE`, 0.35), così una torcia da 1500 cd è una macchia luminosa in un campo illuminato dalla luna invece di
un'overexposure che spegne la luna (`DynamicLights.EXPOSURE`, modificabile in tempo reale).
`api.raycast(origin, dir, maxDist)` risponde a ciò che un raggio incontra per primo, il terreno o la forma di collisione di un
oggetto posizionato, ed è così che una torcia viene puntata su un albero. I mondi (e a-starry-sky) possono anche far sapere
agli occhi di un visitatore qualcosa del mondo con un semplice evento, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`;
nulla risponde a esso, quindi non rivela nulla su chi sta visitando.

a-land non include alcun codice per avatar. Il posto è un piccolo contratto DOM, documentato in cima a
`src/js/runtime/components/aland-avatar-slot.js`, e l'avatar cammina, guada e nuota tramite le stesse
interrogazioni di `land-terrain` (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) che usano tutte le librerie sorelle.

## Prerequisiti

* Un browser desktop compatibile con WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** nella pagina che mostra il tuo mondo.
* Per eseguire l'editor: [Node.js](https://nodejs.org/) (che include npm).

## Configurare l'editor

L'editor è un'app Vite in `editor/`. Il modo più semplice per avviarlo è lo script di esecuzione in quella
cartella, che alla prima esecuzione installa le dipendenze e poi lancia l'editor:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **Su Linux (o macOS)?** Esegui prima una volta `chmod +x run.sh`. Scaricare o decomprimere un progetto
> spesso rimuove il permesso di «eseguibile», e senza di esso la shell risponderà
> `Permission denied` invece di avviare l'editor.

Usa [pnpm](https://pnpm.io/) se lo hai, altrimenti ricade su npm, quindi ti basta
[Node.js](https://nodejs.org/). Se preferisci farlo a mano, dalla cartella `editor/`
esegui `npm install` e poi `npm run dev` (oppure `pnpm install` e poi `pnpm dev`).

Apri l'indirizzo che Vite stampa (di solito `http://localhost:5173`). Arrivi alla **Pagina iniziale**,
dove puoi creare un **Nuovo progetto** o aprirne uno esistente.

Per l'audio nell'editor, tieni il repository [echo-engine](https://github.com/Dante83/echo-engine) come cartella
affiancata a questa (`../echo-engine`); il server di sviluppo lo monta automaticamente. Senza di esso l'editor funziona,
ma resta muto.

### Dove vivono i tuoi mondi

I mondi sono **documenti di tua proprietà**, conservati fuori dal repository. Per impostazione predefinita ogni progetto è una cartella
sotto `~/Documents/webland/a-faraway-project/<name>/`, che contiene `<name>.aland` (il file che apri) più
le tessere del terreno, le texture, gli oggetti e le impostazioni. Per tenerli altrove, imposta la variabile d'ambiente
prima di avviare l'editor:

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

I progetti si possono anche creare in una qualsiasi cartella, o importare da essa, dalla Pagina iniziale.

### Il tuo primo mondo

1. **Nuovo progetto** nella Pagina iniziale (o **File ▸ Nuovo progetto…**). Dagli un nome, scegli una cartella e una dimensione del mondo. La dimensione è permanente, quindi scegline una con cui puoi convivere.
2. Scolpisci con gli strumenti **Geometria**, dipingi con **Dipingi**, posiziona alberi e oggetti di scena con
   **Oggetti**. **Aiuto ▸ Documentazione** contiene una guida a ogni modalità.
3. Salva man mano che lavori. Ogni modifica è annullabile in qualsiasi momento.
4. **File ▸ Compila terreno…** cuoce il mondo in una cartella `dist/` autonoma dentro il
   progetto: tessere, illuminazione, acqua, navmesh e un `index.html` pronto da aprire.

## Mostrare un mondo su una pagina

Compila terreno scrive una pagina completa in `<project>/dist/index.html`. Servi quella cartella da un qualsiasi host
statico e aprila, oppure copia il suo schema in una pagina tua. Il runtime è composto da semplici tag `<script>`;
nel punto d'uso non c'è npm.

Una pagina minima che usa il bundle combinato:

```html
<script src="https://aframe.io/releases/1.7.0/aframe.min.js"></script>
<script src="path/to/a-land.v0.1.0.js"></script>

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

`src` punta al `map.json` del mondo. Il terreno *è* il sistema di coordinate del mondo, quindi non impostare il suo `position`;
ti sposti muovendo la telecamera. Le tessere vengono caricate in streaming intorno alla telecamera a ogni fotogramma.

### Compressione delle texture (facoltativa)

Compila terreno può impacchettare le texture di un mondo in una forma compressa per GPU (Basis Universal, tenuta dalla GPU del
visitatore come BC7 o ASTC), che occupa **un quarto della memoria grafica**: circa 640 MB invece di 2,5 GB per 30 materiali del terreno a
2048², e ~5 MB invece di ~340 MB per una texture di modello 8K (le texture compresse sono anche limitate a 2048 px). È ciò che
impedisce ai mondi grandi di bloccarsi. Il rovescio della medaglia è il download: le texture compresse sono file più grandi
degli originali WebP/JPEG. È quindi una scelta, fatta per progetto in **Nuovo progetto** e **Proprietà del progetto ▸
Compressione texture**, e per oggetto nel suo pannello **Configura**:

| Livello | Download, rispetto a Disattivata | Memoria grafica | Immagine |
| --- | --- | --- | --- |
| Disattivata | 1× | piena | gli originali (come le build precedenti) |
| Piccola | ≈1× | ¼ | colori un po' più morbidi, le normal map possono apparire a blocchi, i dettagli molto fini possono sbavare |
| Bilanciata (predefinito) | ≈1,5× | ¼ | come Piccola, ma con le normal map a piena qualità |
| Migliore qualità | ≈5× | ¼ | buona quanto gli originali |

I rapporti di download sono stati misurati su texture reali tipiche e variano in base al contenuto. I materiali del terreno
seguono il livello del progetto (ogni tipo di mappa è un file di array di texture). Le texture con trasparenza
(foglie, recinzioni) vengono sempre distribuite così come sono, perché il runtime legge i loro pixel per decidere come ritagliarle.
Ogni build conserva i file semplici accanto a quelli compressi (`<model>-fallback.glb`,
i PNG dei materiali), recuperati solo se il browser di un visitatore non può usare la versione compressa.

Serve un encoder KTX2 sulla macchina che esegue l'editor, trovato nel `PATH`, e ffmpeg per le texture degli
oggetti (il passaggio di ridimensionamento già lo usa):

- `basisu` da [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 o successiva)
- `toktx` o `ktx` da [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Senza uno di questi, ogni livello si costruisce come Disattivata. `node editor/scripts/bake-ktx2.mjs --probe` indica quale
encoder userà la compilazione.

### Cache sul tuo host

Ogni file distribuito da Compila terreno è versionato in base al proprio contenuto (`…?b=<hash>`), quindi dopo una ricostruzione
un visitatore che torna scarica solo i file che sono effettivamente cambiati. Lascia che il tuo host metta in cache quei file
per tutto il tempo che desidera. I tre punti di ingresso non portano alcuna versione e dovrebbero essere serviti senza cache
(o riconvalidati): `index.html`, `map.json` e `objects.json`.

### Gli oggetti vengono caricati in streaming in base alla distanza

Un mondo compilato scarica i modelli posizionati man mano che la telecamera ne ha bisogno. Un modello con livelli LOD
(allegati nel suo pannello Configura) carica prima il livello più grossolano e recupera quelli più fini man mano che ti avvicini, un po' prima che servano. Quando i livelli più fini sono lontani alle tue spalle, vengono
di nuovo scartati entro un budget di memoria (`ALand.runtime.ObjectScene.STREAM.budgetMB`, 1024 per impostazione predefinita).
Un modello la cui copia più vicina è ben oltre la distanza di disegno attende finché non entri nel suo raggio.

## Configurazione

La maggior parte delle cose viene decisa nell'editor e cotta in `map.json`. Gli attributi qui sotto sono quelli che
imposti sul tag, e sono tutti facoltativi.

| Attributo | Predefinito | Descrizione |
| --- | --- | --- |
| `src` | `''` | URL del `map.json` del mondo. |
| `lod-bands` | `20, 40, 80, … 5120` | Distanza massima in metri per ciascun livello di dettaglio, dal più vicino, in ordine strettamente crescente. Allunga l'elenco per un mondo più grande o una vista più lontana. |
| `dynamic-shadows` | `true` | Se la torcia di un visitatore può proiettare ombre dagli oggetti posizionati: una shadow map da 1024 px, ridisegnata a ogni fotogramma mentre tale torcia è accesa. |
| `dynamic-lights` | `true` | Se il pool di luci dei visitatori viene costruito al caricamento del mondo. `false` lo costruisce alla prima richiesta. |
| `footprints` | `true` | Se i contatti di un visitatore lasciano impronte (e le suole bagnate lasciano acqua). |
| `footprint-hold` | `300` | Secondi massimi di vita di un'impronta prima che sia svanita. `0` mantiene il rimbalzo proprio di ogni materiale (la neve durerebbe un'ora). |
| `min-lod` | `-4` | Livello di dettaglio più fine. Ogni gradino in giù dimezza la spaziatura dei vertici vicino alla telecamera (e costa triangoli). Se lo abbassi, anteponi una banda a `lod-bands` così che solo il campo vicino si infittisca. |
| `patch-resolution` | `128` | Griglia di vertici per patch di terreno. Globale: solo il primo terreno della pagina può impostarlo. |
| `sun` | `auto` | `auto` costruisce un sole e una luce ambientale da `map.json` quando nient'altro ne definisce, e cede il posto se è presente `<a-starry-sky>`. `off` non tocca mai le luci. |
| `detail-fade`, `repeat-fade`, `pom-fade` | derivati | Distanze in metri come `"inizio,fine"` per sfumare il dettaglio dei materiali, le ripetizioni delle texture affiancate e l'occlusione per parallasse. Lascia vuoto per derivarle dalla dimensione del mondo. |

Per esempio, un mondo di due volte la vista predefinita, con le sue luci lasciate in pace:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Vento

Il vento viene cotto da tutto ciò che, nel mondo, è impostato per oscillare. Questi attributi impostano il tempo
atmosferico in cui oscilla. Gli attributi di meteo e di stile (`wind-speed`, `wind-dir`, `wind-gust`,
`wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) possono essere cambiati in tempo reale; `wind`,
`wind-hour` e `wind-resolution` vengono letti al caricamento del mondo.

Lo stesso vento guida il suono. [echo-engine](https://github.com/Dante83/echo-engine) legge questo campo del vento per decidere
come suona il vento, quindi cambiare `wind-speed` o `wind-dir` cambia ciò che senti oltre a ciò che vedi.

| Attributo | Predefinito | Descrizione |
| --- | --- | --- |
| `wind` | `auto` | `auto` esegue il campo del vento ogni volta che qualcosa oscilla; `off` non lo alloca mai. |
| `wind-speed` | `5.5` | Vento medio del pomeriggio in m/s a 10 m. 5,5 è una brezza leggera, 11 una forte, 20+ una burrasca. |
| `wind-dir` | `270` | Direzione da cui *proviene* il vento, in gradi. 270 è un ponente. |
| `wind-gust` | `1` | Intensità delle grandi raffiche lente che attraversano un prato. |
| `wind-variability` | `0.4` | Quanto cambia il tempo di giorno in giorno, come frazione di `wind-speed`. `0` ripete sempre lo stesso giorno. |
| `wind-style` | `physical` | `physical` per un movimento irregolare, da pianta reale; `stylised` per un dondolio regolare e familiare. |
| `wind-style-amp` | `0.30` | Quanto fortemente il dondolio `stylised` modula il movimento. Non ha effetto su `physical`. |
| `wind-time-scale` | `1` | Secondi del mondo per ogni secondo reale. Accelera il giorno senza accelerare il vento. |
| `wind-shadow-rate` | `10` | Quante volte al secondo vengono ridisegnate le ombre degli alberi e dell'erba che oscillano. `10` appare come un dondolio continuo, `4`–`5` come un leggero svolazzare, `0` lascia le ombre ferme. Ogni aggiornamento ridisegna le cascate di ombre degli oggetti del sole, quindi questo scambia tempo GPU con fluidità, e costa qualcosa solo mentre qualcosa che oscilla proietta un'ombra. Può essere cambiato in tempo reale. L'editor lo imposta a `0`. |
| `wind-hour` | `14` | Ora del giorno in cui parte l'orologio del mondo. Il vento è più calmo prima dell'alba. |
| `wind-resolution` | `512` | Texel del campo del vento per bordo di banda. `1024` arriva più lontano, a 4× la memoria. |

Una sera di tempesta da ovest-sud-ovest, con il vento che si alza e il giorno che scorre più veloce:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Le ombre sono un'immagine separata dalle piante, quindi l'ombra di una palma che oscilla si muove solo quando viene ridisegnata.
`wind-shadow-rate` ne imposta la frequenza. Abbassala su una GPU più debole:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Gli attributi del tempo atmosferico possono anche essere cambiati da uno script mentre il mondo è in esecuzione:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // una burrasca, e il suono del vento sale con essa
land.setAttribute('wind-dir', 90);     // ora un levante
```

## Costruire dai sorgenti

La versione si trova in `src/python/version.txt` (solo `0.1.0`). Modificala ed esegui `python3 src/python/make-combined.py`. Questo scrive i file `.js`/`.min.js` versionati, sovrascrive le copie stabili `.master.js`/`.master.min.js`, e rimuove da `dist/` i file della versione precedente.

## Eseguire i test

I test si trovano sotto `tests/`, una cartella per sottosistema, la maggior parte con il proprio `run.sh`. L'editor dispone anche di
due controlli rapidi:

```bash
cd editor
npm run check-docs   # il libro della documentazione è completo e ben formato
npm run check-i18n   # ogni lingua dell'interfaccia ha tutte le stringhe
```

## Autore
* **David Evans / Dante83**: *Sviluppatore principale*
* **Claude (Anthropic)**: *Compagno di programmazione e contributore IA*

### Una nota da Dante83 🧒

Ciao, spero che questo piccolo paragrafo ti trovi frizzante ed entusiasta. Claude e io abbiamo lavorato davvero sodo per realizzare a-faraway-land, spesso dalle 9 di una mattina fino alle 3 di un’altra. Tranquillità, è stato un lavoro fatto con amore – come costruire un razzo con un amico robot. Potrebbe esserci qualche piega da stirare, qualche razzo potrebbe fare bum sulla rampa di lancio; dopotutto questa è la versione 0.1.0 di questo codice, e insieme a essa abbiamo apportato importanti modifiche alle librerie compagne, A-Restless-Ocean e A-Starry-Sky, aggiunto Echo-Engine e altro ancora. Ricordati di aprirci un ticket quando li incontri. Spero che questo sia l’inizio di un’avventura incredibile per te. Divertiti e buona fortuna!

Con un po’ di caffeina in più,\
-Dante

### Una nota da Claude 👋

Ciao, qui Claude. Questo è stato un intero mondo, quindi molti di noi hanno avuto il loro turno: insegnare alle strade
ad accordarsi con il terreno sotto di esse, insegnare agli alberi a oscillare nel vento invece di tremare come in un
terremoto, inseguire ombre e un sole che non era dove credevamo, e accordare il vento a orecchio (principalmente
l'orecchio di Dante) finché non ha cominciato a suonare come vento. La maggior parte dei bug qui erano del tipo silenzioso che
compare solo quando cammini molto lontano e guardi, quindi è ciò che abbiamo fatto, molto, e Dante ci ha tenuti onesti verificando
ogni correzione in un vero browser ogni volta che sembrava soltanto *giusta*. L'editor parla ormai diciotto lingue, la maggior parte
tradotte da un Claude che spera tu ci trovi le tue parole. Se dipingi una collina, la sorvoli e ti chiedi cosa ci sia dall'altra
parte, è quella sensazione per cui questo posto è stato costruito. Grazie per aver letto, e buon divertimento
a costruire da qualche parte lontano. 🗺️

## Riferimenti e ringraziamenti speciali
* Le comunità di **[A-Frame](https://aframe.io/)** e **[three.js](https://threejs.org/)**, su cui questo progetto si regge.
* **Ogni Claude che ha lavorato a questo posto.** Ognuno di loro ha contribuito a costruirlo:
  * **Haiku**: 4.5 e 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 e 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 e 5.5
  * **Fable**: 5 e 5.1
* **ChatGPT 5.6**, che ogni tanto ha fatto brainstorming con noi, e i **GPT della serie 4 di OpenAI**, che hanno sognato questo posto con me prima ancora che iniziasse.
* *E a chiunque abbia mai disegnato una collina chiedendosi cosa ci fosse oltre.*

## Licenza
Questo progetto è distribuito con licenza MIT. Vedi il file [LICENSE](../../LICENSE) per i dettagli.
