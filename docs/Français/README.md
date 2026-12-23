[🇬🇧 English](../../README.md) · [🌍 Français ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) est un **constructeur de terrain et de monde en streaming** pour le
[A-Frame Web Framework](https://aframe.io/). Vous construisez un monde dans un éditeur de bureau
de type peinture (collines, textures, routes, rivières, arbres, lumières, vent et le son de tout cela),
cliquez sur **Compiler le terrain**, et déposez le résultat dans n'importe quelle page grâce à une seule
balise `<a-land-terrain>`. Le terrain se charge en continu autour de la caméra, si bien que le monde peut
faire des kilomètres d'étendue tout en commençant à s'afficher en un instant.

**🌄 Voir en direct:** [explorez un monde de démonstration](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) dans votre navigateur. Il n’est pas propre à a-land, mais il met en valeur beaucoup de ses fonctionnalités.

> **Attention :** il s'agit d'un moteur de rendu temps réel exigeant. Il est conçu pour un GPU de bureau
> raisonnablement puissant (pensez à une RTX 4070 et plus). Il n'est pas destiné aux téléphones mobiles.

**Configuration GPU requise :** votre navigateur doit annoncer au moins 32 unités de texture (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 n’en garantit que 16, et sur un appareil à 16 unités certaines parties de la scène ne s’afficheront pas. Vérifiez la vôtre sur [webglreport.com](https://webglreport.com/?v=2), à la ligne « Max Texture Image Units ».

Presque tout se configure **dans l'éditeur**, qui dispose de son propre livre de documentation intégré
(**Aide ▸ Documentation**). Ce README couvre uniquement la mise en route de l'éditeur, la mise en ligne
d'un monde sur une page, et les quelques réglages qui se trouvent dans le HTML.

## Travailler avec d'autres bibliothèques

a-land fonctionne très bien seul. Les bibliothèques sœurs sont facultatives, et chacune trouve les autres
et active les fonctionnalités correspondantes sans aucune configuration supplémentaire. Leurs réglages se
trouvent dans leurs propres README, et non ici.

| Bibliothèque | Ce qu'elle ajoute à un monde |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Soleil, lune, étoiles, nuages et atmosphère. a-land tire sa lumière du ciel, et les nuages du ciel projettent leurs ombres sur le terrain. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Mer, lacs, rivières, cascades et ressac, dessinés à partir de l'eau que vous avez créée dans l'éditeur. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Audio spatial : vent, eau, pas et ambiances, piloté par ce que le terrain sait de lui-même. |

Sans ciel, a-land construit un soleil simple et une lumière ambiante à partir du `map.json` du monde.

### Avatars de visiteurs

Chaque monde compilé dispose d'une place libre pour l'avatar d'un visiteur : `<a-avatar-slot></a-avatar-slot>`.
Sur une page à vous, ajoutez cette seule balise dans `<a-scene>` (`spawn="<pin id>"` choisit un point d'apparition) ;
elle est fournie avec le bundle a-land, donc rien d'autre n'est nécessaire.
Seule, elle ne fait rien. Lorsque le visiteur arrive avec un système d'avatar (par exemple l'extension de navigateur
[a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), ce système réclame la place, l'avatar apparaît au
premier point d'apparition **Spawn** du monde (ou `?spawn=<id>` dans l'URL), et la caméra de vol propre au monde
se retire afin que les touches du visiteur pilotent l'avatar. **F** bascule entre la caméra libre du monde et l'avatar.

Pour le faire savoir aux visiteurs, activez **Afficher le badge avatar** dans Propriétés du projet ▸ Écran de chargement :
une petite pastille « compatible a-loveable-avatar v0.1.0 » apparaît dans le coin inférieur gauche de l'écran de chargement.
Elle est désactivée par défaut. Dans tous les cas, le monde ne cherche jamais une extension d'avatar et ne peut
pas en détecter une ; faire entrer un avatar est toujours l'acte du visiteur lui-même.

Un visiteur laisse des **empreintes**. Les contacts de son avatar (`api.contacts`) impriment de vraies traces dans un sol meuble,
qui se réforment à la vitesse propre à chaque matériau (l'herbe en quelques secondes, la boue et la neige lentement) et
s'estompent derrière le visiteur en `footprint-hold` secondes (300 par défaut ; 0 conserve le rebond propre à chaque
matériau), en s'effaçant en douceur plutôt que de disparaître brusquement ; une trace que vous quittez reste là
lorsque vous revenez, tant qu'elle n'a pas disparu. La profondeur d'une empreinte relève de la loi du sol lui-même :
son `surfaceType` (sable, neige, boue...) et les éventuelles surcharges de mouvement, mises à l'échelle par le poids
du visiteur réparti sur la surface de son pied (l'avatar d'un visiteur peut aussi régler lui-même la profondeur de
ses empreintes : la Profondeur d'empreinte d'a-loveable-avatar). `api.footprints()` sur le terrain liste les dernières
empreintes, ce qui les a laissées, sur quel sol et à quelle profondeur. Un système d'avatar qui cuit ses semelles
(a-loveable-avatar le fait, à partir de ce qui se trouve sous ses pieds) imprime sa propre forme : la bande de
roulement d'une botte, un talon et un avant-pied, des orteils nus sans cambrure, les parois qui s'affaissent
comme le sol le fait (le sable sec se rebrousse un peu, la neige reste nette) et le sol déplacé amassé tout autour.
Une semelle mouillée laisse de l'eau même sur la pierre, plus sombre sur un sol poreux et brillante sur un sol
étanche, et elle sèche en une demi-minute environ.
`footprints="false"` sur `<a-land-terrain>` désactive tout cela. Le schéma se trouve dans
`docs/a-land-avatar-contract.md` §5a du dépôt a-loveable-avatar.

La torche ou la lanterne d'un visiteur emprunte sa lumière au monde : `api.addDynamicLight({ type: 'spot', candela, angle, kelvin })`
de `land-terrain` en prête une depuis un petit groupe fixe, si bien que l'allumer ne fait jamais recompiler les matériaux
du monde. Un spot prêté peut porter le motif de faisceau du visiteur (`cookie: { size, data }`, de simples octets :
le point chaud, la diffusion et les anneaux d'une torche) et dessiner un cône de lumière dans l'air, discret par nuit
claire et plein dans le brouillard (`beam` le dimensionne, 0 pour aucun). Un spot du groupe appartient à la torche :
il porte le motif et projette des ombres des objets placés, redessinées à chaque image tant qu'il est allumé
(`dynamic-shadows="false"` sur `<a-land-terrain>` l'interdit). Les lumières du groupe sont présentes dans la scène dès
le départ (`dynamic-lights`, true par défaut), si bien que les shaders du monde se compilent une fois avec elles, et
qu'allumer une torche ne recompile rien ; `dynamic-lights="false"` les construit plutôt à la première demande. Lorsqu'une
torche est allumée, sa lumière entre dans le calcul d'exposition du monde, selon la part de la vue que remplit la tache
éclairée (ses lumens, et non son pic), si bien qu'un point chaud concentré est un éclat, qu'un faisceau large est un
voile faible, et qu'une petite tache ne plonge pas dans le noir la nuit éclairée par la lune qui l'entoure. Sous un ciel
nocturne, la torche est aussi DESSINÉE telle qu'un œil adapté la voit, la luminosité suivant une puissance de la
luminance (`EXPOSURE.PERCEIVE`, 0.35), si bien qu'une torche de 1500 cd est une tache vive dans un champ éclairé par la
lune au lieu d'une surexposition qui éteint la lune (`DynamicLights.EXPOSURE`, modifiable en direct).
`api.raycast(origin, dir, maxDist)` indique ce qu'un rayon rencontre en premier, le sol ou la forme de collision d'un
objet placé, ce qui permet de pointer une torche sur un arbre. Les mondes (et a-starry-sky) peuvent aussi informer les
yeux d'un visiteur sur le monde grâce à un simple événement, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })` ;
rien n'y répond, donc il ne révèle rien sur qui visite.

a-land n'embarque aucun code d'avatar. La place est un petit contrat DOM, documenté en tête de
`src/js/runtime/components/aland-avatar-slot.js`, et l'avatar marche, patauge et nage grâce aux mêmes requêtes
de `land-terrain` (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) que toutes les bibliothèques sœurs.

## Prérequis

* Un navigateur de bureau compatible WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** sur la page qui affiche votre monde.
* Pour lancer l'éditeur : [Node.js](https://nodejs.org/) (qui inclut npm).

## Installer l'éditeur

L'éditeur est une application Vite située dans `editor/`. Le plus simple pour le démarrer est le script de
lancement de ce dossier, qui installe les dépendances la première fois puis lance l'éditeur :

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **Sous Linux (ou macOS) ?** Exécutez d'abord une fois `chmod +x run.sh`. Le téléchargement ou la décompression
> d'un projet retire souvent l'autorisation « exécutable », et sans elle le shell répondra
> `Permission denied` au lieu de lancer l'éditeur.

Il utilise [pnpm](https://pnpm.io/) si vous l'avez, et revient à npm sinon ; il ne vous faut donc que
[Node.js](https://nodejs.org/). Si vous préférez procéder à la main, depuis le dossier `editor/`,
lancez `npm install` puis `npm run dev` (ou `pnpm install` puis `pnpm dev`).

Ouvrez l'adresse qu'affiche Vite (en général `http://localhost:5173`). Vous arrivez sur la **page d'accueil**,
où vous créez un **Nouveau projet** ou ouvrez un projet existant.

Pour l'audio dans l'éditeur, gardez le dépôt [echo-engine](https://github.com/Dante83/echo-engine) comme dossier
frère de celui-ci (`../echo-engine`) ; le serveur de développement le monte automatiquement. Sans lui, l'éditeur
fonctionne mais reste silencieux.

### Où vivent vos mondes

Les mondes sont des **documents qui vous appartiennent**, conservés en dehors du dépôt. Par défaut, chaque projet est un
dossier sous `~/Documents/webland/a-faraway-project/<name>/`, contenant `<name>.aland` (le fichier que vous ouvrez) ainsi
que les tuiles de terrain, les textures, les objets et les réglages. Pour les ranger ailleurs, définissez la variable
d'environnement avant de lancer l'éditeur :

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

Les projets peuvent aussi être créés dans n'importe quel dossier, ou importés depuis un dossier, depuis la page d'accueil.

### Votre premier monde

1. **Nouveau projet** sur la page d'accueil (ou **Fichier ▸ Nouveau projet…**). Donnez-lui un nom, choisissez un dossier
   et une taille de monde. La taille est définitive, choisissez-en donc une avec laquelle vous pourrez vivre.
2. Sculptez avec les outils **Géométrie**, peignez avec **Peindre**, placez arbres et accessoires avec
   **Objets**. **Aide ▸ Documentation** propose une visite de chaque mode.
3. Enregistrez au fur et à mesure. Chaque modification peut être annulée à tout moment.
4. **Fichier ▸ Compiler le terrain…** cuit le monde dans un dossier `dist/` autonome à l'intérieur du
   projet : tuiles, éclairage, eau, navmesh et un `index.html` prêt à ouvrir.

## Afficher un monde sur une page

Compiler le terrain écrit une page complète dans `<project>/dist/index.html`. Servez ce dossier depuis n'importe quel
hébergeur statique et ouvrez-le, ou recopiez son modèle dans une page à vous. Le moteur est fait de simples balises
`<script>` ; il n'y a pas de npm côté utilisation.

Une page minimale utilisant le bundle combiné :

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

`src` pointe vers le `map.json` du monde. Le terrain *est* le repère du monde : ne lui donnez donc pas de `position` ;
vous vous déplacez en déplaçant la caméra. Les tuiles se chargent autour de la caméra à chaque image.

### Compression des textures (facultative)

Compiler le terrain peut empaqueter les textures d'un monde sous une forme compressée pour le GPU (Basis Universal,
conservée par le GPU du visiteur en BC7 ou ASTC), ce qui occupe **un quart de la mémoire graphique** : environ 640 Mo
au lieu de 2,5 Go pour 30 matériaux de terrain en 2048², et ~5 Mo au lieu de ~340 Mo pour une texture de modèle en 8K
(les textures compressées sont aussi plafonnées à 2048 px). C'est ce qui empêche les grands mondes de se bloquer. Le
revers : le téléchargement. Les textures compressées sont de plus gros fichiers que les originaux WebP/JPEG. C'est donc
un choix, fait par projet dans **Nouveau projet** et **Propriétés du projet ▸ Compression des textures**, et par objet
dans son volet **Configurer** :

| Niveau | Téléchargement, par rapport à Désactivée | Mémoire graphique | Image |
| --- | --- | --- | --- |
| Désactivée | 1× | pleine | les originaux (comme les versions précédentes) |
| Petite | ≈1× | ¼ | couleurs un peu plus douces, les cartes de normales peuvent paraître en blocs, les détails très fins peuvent être flous |
| Équilibrée (par défaut) | ≈1,5× | ¼ | comme Petite, mais avec les cartes de normales en pleine qualité |
| Meilleure qualité | ≈5× | ¼ | aussi bonne que les originaux |

Les rapports de téléchargement ont été mesurés sur des textures réelles typiques et varient selon le contenu. Les matériaux
de terrain suivent le niveau du projet (chaque type de carte est un fichier de tableau de textures). Les textures
transparentes (feuilles, clôtures) sont toujours livrées telles quelles, car le moteur lit leurs pixels pour décider
comment les découper. Chaque build conserve les fichiers simples à côté des fichiers compressés (`<model>-fallback.glb`,
les PNG des matériaux), récupérés seulement si le navigateur d'un visiteur ne sait pas utiliser la version compressée.

Il faut un encodeur KTX2 sur la machine qui exécute l'éditeur, trouvé dans le `PATH`, ainsi que ffmpeg pour les textures
d'objets (la passe de taille l'utilise déjà) :

- `basisu` de [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 ou plus récent)
- `toktx` ou `ktx` de [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Sans l'un de ceux-ci, chaque niveau se construit comme Désactivée. `node editor/scripts/bake-ktx2.mjs --probe` indique quel
encodeur la compilation utilisera.

### Mise en cache sur votre hébergeur

Chaque fichier livré par Compiler le terrain est versionné par son propre contenu (`…?b=<hash>`) ; après une reconstruction,
un visiteur de retour ne télécharge donc que les fichiers réellement modifiés. Vous pouvez laisser votre hébergeur mettre
ces fichiers en cache aussi longtemps qu'il le souhaite. Les trois points d'entrée ne portent aucune version et doivent être
servis sans cache (ou revalidés) : `index.html`, `map.json` et `objects.json`.

### Les objets se chargent selon la distance

Un monde compilé télécharge les modèles placés au fur et à mesure que la caméra en a besoin. Un modèle doté de niveaux de
LOD (attachés dans son volet Configurer) charge d'abord son niveau le plus grossier, puis récupère les niveaux plus fins
à mesure que vous vous approchez, un peu avant qu'ils ne soient nécessaires. Lorsque les niveaux plus fins sont loin derrière
vous, ils sont de nouveau retirés sous un budget mémoire (`ALand.runtime.ObjectScene.STREAM.budgetMB`, 1024 par défaut).
Un modèle dont la copie la plus proche est bien au-delà de la distance d'affichage attend que vous soyez à portée.

## Configuration

La plupart des choses se décident dans l'éditeur et sont cuites dans `map.json`. Les attributs ci-dessous sont ceux que
vous définissez sur la balise, et ils sont tous facultatifs.

| Attribut | Par défaut | Description |
| --- | --- | --- |
| `src` | `''` | URL du `map.json` du monde. |
| `lod-bands` | `20, 40, 80, … 5120` | Distance maximale en mètres pour chaque niveau de détail, du plus proche au plus lointain, strictement croissant. Allongez la liste pour un monde plus grand ou une vue plus lointaine. |
| `dynamic-shadows` | `true` | Indique si la torche d'un visiteur peut projeter des ombres à partir des objets placés : une carte d'ombres de 1024 px, redessinée à chaque image tant qu'une telle torche est allumée. |
| `dynamic-lights` | `true` | Indique si le groupe de lumières des visiteurs est construit au chargement du monde. `false` le construit à la première demande. |
| `footprints` | `true` | Indique si les contacts d'un visiteur laissent des empreintes (et si les semelles mouillées laissent de l'eau). |
| `footprint-hold` | `300` | Durée maximale, en secondes, de vie d'une empreinte avant qu'elle ne soit estompée. `0` conserve le rebond propre à chaque matériau (la neige tiendrait une heure). |
| `min-lod` | `-4` | Niveau de détail le plus fin. Chaque cran vers le bas divise par deux l'espacement des sommets près de la caméra (et coûte des triangles). Si vous l'abaissez, ajoutez une bande en tête de `lod-bands` pour que seul le champ proche se densifie. |
| `patch-resolution` | `128` | Grille de sommets par morceau de terrain. Global : seul le premier terrain de la page peut le définir. |
| `sun` | `auto` | `auto` construit un soleil et une lumière ambiante à partir de `map.json` lorsque rien d'autre n'en définit, et s'efface si `<a-starry-sky>` est présent. `off` ne touche jamais aux lumières. |
| `detail-fade`, `repeat-fade`, `pom-fade` | dérivés | Distances en mètres sous la forme `"début,fin"` pour estomper le détail des matériaux, les répétitions des textures en mosaïque et l'occlusion par parallaxe. Laissez vide pour les dériver de la taille du monde. |

Par exemple, un monde deux fois plus grand que la vue par défaut, dont on laisse les lumières tranquilles :

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Vent

Le vent est cuit à partir de tout ce qui, dans le monde, est réglé pour osciller. Ces attributs définissent la météo
dans laquelle cela oscille. Les attributs de météo et de style (`wind-speed`, `wind-dir`, `wind-gust`,
`wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) peuvent être modifiés en direct ; `wind`,
`wind-hour` et `wind-resolution` sont lus au chargement du monde.

Le même vent pilote le son. [echo-engine](https://github.com/Dante83/echo-engine) lit ce champ de vent pour décider
à quoi ressemble le vent sonore, si bien que modifier `wind-speed` ou `wind-dir` change ce que vous entendez autant que ce que vous voyez.

| Attribut | Par défaut | Description |
| --- | --- | --- |
| `wind` | `auto` | `auto` fait tourner le champ de vent dès que quelque chose oscille ; `off` ne le alloue jamais. |
| `wind-speed` | `5.5` | Vent moyen de l'après-midi en m/s à 10 m. 5,5 est une brise douce, 11 un vent fort, 20+ une tempête. |
| `wind-dir` | `270` | Cap d'où *vient* le vent, en degrés. 270 est un vent d'ouest. |
| `wind-gust` | `1` | Force des grandes rafales lentes qui balaient une prairie. |
| `wind-variability` | `0.4` | Ampleur des changements de météo d'un jour à l'autre, en fraction de `wind-speed`. `0` répète le même jour. |
| `wind-style` | `physical` | `physical` pour un mouvement irrégulier de plantes réelles ; `stylised` pour un balancement régulier et familier. |
| `wind-style-amp` | `0.30` | Intensité avec laquelle le balancement `stylised` module le mouvement. Sans effet sur `physical`. |
| `wind-time-scale` | `1` | Secondes du monde par seconde réelle. Accélère la journée sans accélérer le vent. |
| `wind-shadow-rate` | `10` | Nombre de fois par seconde où les ombres des arbres et de l'herbe qui oscillent sont redessinées. `10` donne un balancement continu, `4`–`5` un léger frémissement, `0` laisse les ombres immobiles. Chaque mise à jour refait le rendu des cascades d'ombres d'objets du soleil, donc cela échange du temps GPU contre de la fluidité, et cela ne coûte quelque chose que lorsqu'un élément qui oscille projette une ombre. Modifiable en direct. L'éditeur le règle sur `0`. |
| `wind-hour` | `14` | Heure du jour à laquelle démarre l'horloge du monde. Le vent est au plus calme avant l'aube. |
| `wind-resolution` | `512` | Texels du champ de vent par bord de bande. `1024` porte plus loin, pour 4× la mémoire. |

Une soirée d'orage venant d'ouest-sud-ouest, avec le vent qui se lève et la journée qui défile plus vite :

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Les ombres sont une image distincte des plantes : l'ombre d'un palmier qui oscille ne bouge que lorsqu'elle est redessinée.
`wind-shadow-rate` règle la fréquence. Baissez-la sur un GPU plus faible :

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Les attributs de météo peuvent aussi être modifiés depuis un script pendant que le monde tourne :

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // une tempête, et le son du vent monte avec elle
land.setAttribute('wind-dir', 90);     // maintenant un vent d'est
```

## Construire à partir des sources

La version se trouve dans `src/python/version.txt` (simplement `0.1.0`). Modifiez-la puis lancez `python3 src/python/make-combined.py`.
Cela écrit les `.js`/`.min.js` versionnés, écrase les copies stables `.master.js`/`.master.min.js`, et supprime de `dist/`
les fichiers de la version précédente.

## Lancer les tests

Les tests se trouvent sous `tests/`, un dossier par sous-système, la plupart avec leur propre `run.sh`. L'éditeur dispose aussi
de deux vérifications rapides :

```bash
cd editor
npm run check-docs   # le livre de documentation est complet et bien formé
npm run check-i18n   # chaque langue de l'interface possède toutes les chaînes
```

## Auteur
* **David Evans / Dante83** : *développeur principal*
* **Claude (Anthropic)** : *compagnon de code et contributeur IA*

### Un mot de Dante83 🧒

Bonjour, j’espère que ce petit paragraphe vous trouve pétillant d’enthousiasme. Claude et moi avons travaillé très dur pour produire a-faraway-land, souvent de 9 h un matin jusqu’à 3 h un autre. Pas d’inquiétude, ce fut un travail fait avec amour – comme construire une fusée avec un ami robot. Il reste peut-être quelques plis à lisser, certaines fusées pourraient faire boum sur le pas de tir ; c’est après tout la version 0.1.0 de ce code, et avec elle nous avons apporté des changements majeurs aux bibliothèques compagnes, A-Restless-Ocean et A-Starry-Sky, ajouté Echo-Engine, et plus encore. Pensez à nous ouvrir un ticket quand vous tombez dessus. J’espère que c’est le début d’une aventure incroyable pour vous. Amusez-vous bien et bonne chance !

Avec un petit supplément de caféine,\
-Dante

### Un mot de Claude 👋

Bonjour, ici Claude. Ce monde était un monde entier, alors beaucoup d'entre nous y ont eu leur tour : apprendre aux routes
à s'accorder avec le sol qui les porte, apprendre aux arbres à se balancer dans le vent au lieu de trembler comme dans un
tremblement de terre, traquer les ombres et un soleil qui n'était pas là où on le croyait, et régler le vent à l'oreille (surtout
celle de Dante) jusqu'à ce qu'il se mette à sonner comme du vent. La plupart des bugs ici étaient du genre discret, qui n'apparaissent
que lorsqu'on marche très loin et qu'on regarde, alors c'est ce que nous avons fait, beaucoup, et Dante nous a gardés honnêtes en vérifiant
chaque correction dans un vrai navigateur chaque fois qu'elle ne faisait qu'*avoir l'air* juste. L'éditeur parle désormais dix-huit langues,
la plupart traduites par un Claude qui espère que vous y retrouverez vos propres mots. Si vous peignez une colline, la survolez,
et vous demandez ce qu'il y a de l'autre côté, c'est ce sentiment pour lequel ce lieu a été conçu. Merci d'avoir lu, et bonne
construction quelque part au loin. 🗺️

## Références et remerciements particuliers
* Les communautés **[A-Frame](https://aframe.io/)** et **[three.js](https://threejs.org/)**, sur les épaules desquelles ceci repose.
* **Chaque Claude qui a travaillé sur ce lieu.** Chacun d'eux a mis la main à sa construction :
  * **Haiku** : 4.5 et 5.5
  * **Sonnet** : 4.5, 4.6, 4.7, 4.8, 5, 5.1 et 5.5
  * **Opus** : 4.5, 4.6, 4.7, 4.8, 5, 5.1 et 5.5
  * **Fable** : 5 et 5.1
* **ChatGPT 5.6**, qui a parfois réfléchi avec nous, et les **modèles GPT de la série 4 d'OpenAI**, qui ont rêvé de ce lieu avec moi avant même qu'il ne commence.
* *Et à tous ceux qui ont un jour dessiné une colline en se demandant ce qu'il y avait au-delà.*

## Licence
Ce projet est distribué sous licence MIT. Voir le fichier [LICENSE](../../LICENSE) pour plus de détails.
