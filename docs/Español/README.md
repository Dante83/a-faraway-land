[🇬🇧 English](../../README.md) · [🌍 Español ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) es un **constructor de terrenos y mundos en streaming** para el
[A-Frame Web Framework](https://aframe.io/). Construyes un mundo en un editor de escritorio estilo pintura
(colinas, texturas, caminos, ríos, árboles, luces, viento y el sonido de todo ello), pulsas **Compilar terreno**
y colocas el resultado en cualquier página con una sola etiqueta `<a-land-terrain>`. El terreno se transmite
alrededor de la cámara, así que el mundo puede tener kilómetros de extensión y aun así empezar a dibujarse en un momento.

**🌄 Míralo en vivo:** [explora un mundo de demostración](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) en tu navegador. No es específico de a-land, pero muestra muchas de sus funciones.

> **Advertencia:** este es un renderizador en tiempo real muy exigente. Está pensado para una GPU de escritorio
> razonablemente potente (piensa en una RTX 4070 o superior). No está pensado para teléfonos móviles.

**Requisito de GPU:** tu navegador debe informar al menos 32 unidades de textura (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 solo garantiza 16, y en un dispositivo de 16 unidades partes de la escena no se dibujarán. Puedes consultar las tuyas en [webglreport.com](https://webglreport.com/?v=2), en «Max Texture Image Units».

Casi todo se configura **dentro del editor**, que tiene su propio libro de documentación integrado
(**Ayuda ▸ Documentación**). Este README solo cubre cómo poner en marcha el editor, cómo llevar un mundo a una página
y las pocas opciones que viven en HTML.

## Trabajar con otras bibliotecas

a-land funciona perfectamente por sí solo. Las bibliotecas hermanas son opcionales, y cada una encuentra a las demás
y activa las funciones correspondientes sin configuración adicional. Sus ajustes están en sus propios READMEs, no aquí.

| Biblioteca | Qué añade a un mundo |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Sol, luna, estrellas, nubes y atmósfera. a-land toma su luz del cielo, y las nubes del cielo proyectan sombras sobre el terreno. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Mar, lagos, ríos, cascadas y oleaje, dibujados a partir del agua que creaste en el editor. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Audio espacial: viento, agua, pasos y ambiente, impulsados por lo que el terreno sabe de sí mismo. |

Sin cielo, a-land construye un sol sencillo y una luz ambiental a partir del `map.json` del propio mundo.

### Avatares de visitantes

Cada mundo compilado tiene un asiento libre para el avatar propio de un visitante: `<a-avatar-slot></a-avatar-slot>`.
En una página propia, añade esa etiqueta dentro de `<a-scene>` (`spawn="<pin id>"` elige un punto de aparición);
viene incluida en el paquete de a-land, así que no hace falta nada más.
Por sí sola no hace nada. Cuando el visitante trae consigo un sistema de avatares (por ejemplo, la extensión de
navegador [a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), ese sistema ocupa el asiento, el avatar
aparece en el punto de aparición **Spawn** del mundo (o en `?spawn=<id>` de la URL), y la cámara de vuelo propia del
mundo se retira para que las teclas del visitante muevan al avatar. **F** alterna entre la cámara libre del mundo y la anterior.

Para avisar a los visitantes, activa **Mostrar insignia de avatares** en Propiedades del proyecto ▸
Pantalla de carga: una pequeña píldora «supports a-loveable-avatar v0.1.0» en la esquina inferior izquierda de la
pantalla de carga. Está desactivada por defecto. En cualquier caso, el mundo nunca busca ni puede detectar una
extensión de avatares; traer un avatar es siempre decisión del propio visitante.

Un visitante deja **huellas**. Los contactos de su avatar (`api.contacts`) imprimen huellas reales en el suelo blando,
que se recuperan a la velocidad propia de cada material (la hierba en segundos, el barro y la nieve despacio) y se
desvanecen detrás del visitante en `footprint-hold` segundos (por defecto 300; 0 conserva la recuperación propia de
cada material), esfumándose con suavidad en lugar de desaparecer de golpe; un rastro por el que te alejas sigue ahí
cuando vuelves, mientras dure. La profundidad de una huella la decide la ley propia del suelo: el `surfaceType` de su
material (arena, nieve, barro...) y cualquier anulación de movimiento, escalada por el peso del visitante dividido por
la superficie de su pie (el avatar de un visitante también puede escalar sus propias huellas: la profundidad de huella
de a-loveable-avatar). `api.footprints()` en el terreno enumera las últimas huellas, qué las dejó, sobre qué suelo y con
qué profundidad. Un sistema de avatares que hornea sus suelas (a-loveable-avatar lo hace, a partir de lo que lleve en
los pies) imprime su propia forma: el dibujo de una bota, un talón y una puntera, dedos descalzos sin arco, las paredes
que se hunden a medida que el suelo cede (la arena seca se abre un poco, la nieve queda nítida) y el suelo desplazado
amontonado alrededor. Una suela mojada deja agua incluso sobre la piedra, más oscura en el suelo poroso y brillante en
el sellado, y se seca en medio minuto aproximadamente. `footprints="false"` en `<a-land-terrain>` desactiva todo eso.
El esquema está en `docs/a-land-avatar-contract.md` §5a de a-loveable-avatar.

La antorcha o linterna de un visitante toma prestada su luz del mundo: `api.addDynamicLight({ type: 'spot', candela, angle, kelvin })`
en `land-terrain` presta un foco de un pequeño grupo fijo, así que encenderla nunca hace que los materiales del mundo
se recompilen. Un foco prestado puede llevar el patrón de haz propio del visitante (`cookie: { size, data }`, bytes
simples: el punto caliente, el derrame y los anillos de una antorcha) y dibuja un haz de luz en el aire, tenue en una
noche despejada y sólido en la niebla (`beam` lo escala, 0 para ninguno). Uno de los focos del grupo es el de la
antorcha: lleva el patrón y proyecta sombras de los objetos colocados, redibujadas en cada fotograma mientras esté
encendida (`dynamic-shadows="false"` en `<a-land-terrain>` lo prohíbe). Las luces del grupo están en la escena desde el
principio (`dynamic-lights`, por defecto true), de modo que los shaders del mundo las compilan una sola vez, y encender
una antorcha no recompila nada; `dynamic-lights="false"` las construye en la primera petición. Mientras una antorcha
está encendida, su luz forma parte de lo que miden los exposímetros del mundo, según cuánta parte de la vista llena la
mancha iluminada (sus lúmenes, no su pico), así que un punto concentrado es un destello, una inundación es un lavado
tenue, y una mancha pequeña no deja a oscuras la noche iluminada por la luna que la rodea. Bajo un cielo nocturno la
antorcha también se DIBUJA como la ve un ojo adaptado, con el brillo como potencia de la luminancia (`EXPOSURE.PERCEIVE`,
0.35), de modo que una antorcha de 1500 cd es una mancha brillante en un campo bajo la luna en lugar de un deslumbramiento
blanco que apaga la luna (`DynamicLights.EXPOSURE`, editable en vivo). `api.raycast(origin, dir, maxDist)` responde a lo
primero que toca un rayo: el suelo o la forma de colisión de un objeto colocado, que es como se apunta una antorcha a un
árbol. Los mundos (y a-starry-sky) también pueden hablar a los ojos de un visitante sobre el mundo mediante un evento
sencillo, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`; nada responde a él, así que no revela
nada sobre quién visita.

a-land no incluye código de avatares. El asiento es un pequeño contrato del DOM, documentado al inicio de
`src/js/runtime/components/aland-avatar-slot.js`, y el avatar camina, vadea y nada usando las mismas consultas de
`land-terrain` (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) que usa cada biblioteca hermana.

## Requisitos previos

* Un navegador de escritorio con soporte de WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** en la página que muestra tu mundo.
* Para ejecutar el editor: [Node.js](https://nodejs.org/) (incluye npm).

## Configurar el editor

El editor es una aplicación Vite en `editor/`. La forma más sencilla de iniciarlo es el script de ejecución de esa
carpeta, que instala las dependencias la primera vez y luego lanza el editor:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **¿En Linux (o macOS)?** Ejecuta `chmod +x run.sh` una vez antes. Descargar o descomprimir un proyecto suele quitar
> el permiso de «ejecutable», y sin él la shell responderá `Permission denied` en lugar de abrir el editor.

Usa [pnpm](https://pnpm.io/) si lo tienes y, si no, recurre a npm, así que solo necesitas
[Node.js](https://nodejs.org/). Si prefieres hacerlo a mano, desde la carpeta `editor/` ejecuta `npm install` y
después `npm run dev` (o `pnpm install` y luego `pnpm dev`).

Abre la dirección que muestre Vite (normalmente `http://localhost:5173`). Llegarás a la **Página de inicio**, donde
puedes crear un **Nuevo proyecto** o abrir uno existente.

Para tener audio en el editor, mantén el repositorio [echo-engine](https://github.com/Dante83/echo-engine) como carpeta
hermana de este (`../echo-engine`); el servidor de desarrollo lo monta automáticamente. Sin él, el editor funciona pero
no suena nada.

### Dónde viven tus mundos

Los mundos son **documentos que tú posees**, guardados fuera del repositorio. Por defecto cada proyecto es una carpeta
dentro de `~/Documents/webland/a-faraway-project/<name>/`, que contiene `<name>.aland` (el archivo que abres) junto con
las losetas del terreno, las texturas, los objetos y los ajustes. Para guardarlos en otro lugar, define la variable de
entorno antes de iniciar el editor:

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

Los proyectos también pueden crearse en cualquier carpeta, o importarse desde ella, desde la Página de inicio.

### Tu primer mundo

1. **Nuevo proyecto** en la Página de inicio (o **Archivo ▸ Nuevo proyecto…**). Ponle nombre, elige una carpeta y un
   tamaño de mundo. El tamaño es permanente, así que elige uno con el que puedas vivir.
2. Esculpe con las herramientas de **Geometría**, pinta con **Pintar** y coloca árboles y elementos con
   **Objetos**. **Ayuda ▸ Documentación** tiene un recorrido por cada modo.
3. Guarda según avances. Las ediciones se pueden deshacer en cada paso.
4. **Archivo ▸ Compilar terreno…** hornea el mundo en una carpeta `dist/` autocontenida dentro del proyecto:
   losetas, iluminación, agua, navmesh y un `index.html` listo para abrir.

## Mostrar un mundo en una página

Compilar terreno escribe una página completa en `<project>/dist/index.html`. Sirve esa carpeta desde cualquier
hosting estático y ábrela, o copia su patrón en una página propia. El runtime son simples etiquetas `<script>`; en el
punto de uso no hay npm.

Una página mínima que usa el paquete combinado:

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

`src` apunta al `map.json` del mundo. El terreno *es* el sistema de coordenadas del mundo, así que no le pongas
`position`; te mueves moviendo la cámara. Las losetas se transmiten alrededor de la cámara en cada fotograma.

### Compresión de texturas (opcional)

Compilar terreno puede empaquetar las texturas de un mundo en una forma comprimida para la GPU (Basis Universal, que la
GPU del visitante guarda como BC7 o ASTC), lo que ocupa **una cuarta parte de la memoria gráfica**: unos 640 MB en lugar
de 2,5 GB para 30 materiales de terreno a 2048², y ~5 MB en lugar de ~340 MB para una textura de modelo de 8K (las texturas
comprimidas también están limitadas a 2048 px). Eso es lo que evita que los mundos grandes se atasquen. La contrapartida
es la descarga: las texturas comprimidas ocupan archivos más grandes que los originales WebP/JPEG. Así que es una elección,
que se hace por proyecto en **Nuevo proyecto** y **Propiedades del proyecto ▸ Compresión de texturas**, y por objeto en
su panel **Configurar**:

| Nivel | Descarga, frente a Desactivada | Memoria gráfica | Imagen |
| --- | --- | --- | --- |
| Desactivada | 1× | completa | los originales (como las compilaciones anteriores) |
| Pequeña | ≈1× | ¼ | colores un poco más suaves, los mapas normales pueden verse en bloques, los detalles muy finos pueden emborronarse |
| Equilibrada (predeterminada) | ≈1,5× | ¼ | como Pequeña, pero con mapas normales a calidad completa |
| Mejor calidad | ≈5× | ¼ | tan buena como los originales |

Las proporciones de descarga se midieron con texturas reales típicas y varían según el contenido. Los materiales de
terreno siguen el nivel del proyecto (cada tipo de mapa es un archivo de array de texturas). Las texturas con
transparencia (hojas, vallas) siempre se entregan tal cual, porque el runtime lee sus píxeles para decidir cómo
recortarlas. Cada compilación conserva los archivos simples junto a los comprimidos (`<model>-fallback.glb`, los PNG de
los materiales), que solo se descargan si el navegador del visitante no puede usar la versión comprimida.

Necesita un codificador KTX2 en la máquina que ejecuta el editor, que se encuentre en el `PATH`, y ffmpeg para las
texturas de objetos (el paso de tamaño ya lo usa):

- `basisu` de [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 o posterior)
- `toktx` o `ktx` de [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Sin ninguno, todos los niveles se construyen como Desactivada. `node editor/scripts/bake-ktx2.mjs --probe` indica qué
codificador usará la compilación.

### Caché en tu host

Cada archivo que entrega Compilar terreno está versionado según su propio contenido (`…?b=<hash>`), así que tras una
reconstrucción un visitante que vuelve solo descarga los archivos que realmente cambiaron. Deja que tu host guarde esos
archivos en caché todo el tiempo que quiera. Los tres puntos de entrada no llevan versión y deberían servirse sin caché
(o revalidarse): `index.html`, `map.json` y `objects.json`.

### Los objetos se transmiten según la distancia

Un mundo compilado descarga los modelos colocados a medida que la cámara los necesita. Un modelo con niveles de LOD
(adjuntos en su panel Configurar) carga primero su nivel más grueso y obtiene los más finos al acercarte, un poco antes
de que se necesiten. Cuando los niveles más finos quedan muy atrás, se descartan de nuevo bajo un presupuesto de memoria
(`ALand.runtime.ObjectScene.STREAM.budgetMB`, 1024 por defecto). Un modelo cuya copia más cercana queda muy más allá de la
distancia de dibujado espera hasta que te acercas lo suficiente.

## Configuración

La mayoría de las cosas se deciden en el editor y se hornean en `map.json`. Los atributos siguientes son los que estableces
en la etiqueta, y todos son opcionales.

| Atributo | Predeterminado | Descripción |
| --- | --- | --- |
| `src` | `''` | URL del `map.json` del mundo. |
| `lod-bands` | `20, 40, 80, … 5120` | Distancia máxima en metros para cada nivel de detalle, del más cercano al más lejano, estrictamente ascendente. Amplía la lista para un mundo más grande o una vista más lejana. |
| `dynamic-shadows` | `true` | Si la antorcha de un visitante puede proyectar sombras de los objetos colocados: un mapa de sombras de 1024 px, redibujado en cada fotograma mientras esa antorcha esté encendida. |
| `dynamic-lights` | `true` | Si el grupo de luces de visitantes se construye al cargar el mundo. `false` lo construye en la primera petición. |
| `footprints` | `true` | Si los contactos de un visitante dejan huellas (y las suelas mojadas dejan agua). |
| `footprint-hold` | `300` | Segundos como máximo que dura una huella antes de desvanecerse. `0` conserva la recuperación propia de cada material (la nieve duraría una hora). |
| `min-lod` | `-4` | Nivel de detalle más fino. Cada paso hacia abajo reduce a la mitad la separación de vértices cerca de la cámara (y cuesta triángulos). Si lo bajas, antepón una banda a `lod-bands` para que solo se densifique el campo cercano. |
| `patch-resolution` | `128` | Cuadrícula de vértices por parche de terreno. Global: solo el primer terreno de la página puede establecerlo. |
| `sun` | `auto` | `auto` construye un sol y una luz ambiental a partir de `map.json` cuando nada más los define, y se retira si `<a-starry-sky>` lo hace. `off` nunca toca las luces. |
| `detail-fade`, `repeat-fade`, `pom-fade` | derivados | Distancias «inicio,fin» en metros para desvanecer el detalle de materiales, las repeticiones de texturas en mosaico y la oclusión por paralaje. Déjalos vacíos para derivarlos del tamaño del mundo. |

Por ejemplo, un mundo del doble del tamaño de la vista por defecto, con sus luces propias sin tocar:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Viento

El viento se hornea a partir de todo lo que en el mundo está configurado para mecerse. Estos atributos fijan el clima en
el que se mece. Los atributos de clima y estilo (`wind-speed`, `wind-dir`, `wind-gust`, `wind-variability`,
`wind-time-scale`, `wind-style`, `wind-style-amp`) pueden cambiarse en vivo; `wind`, `wind-hour` y `wind-resolution` se
leen al cargar el mundo.

El mismo viento impulsa el sonido. [echo-engine](https://github.com/Dante83/echo-engine) lee este campo de viento para
decidir cómo suena el viento, así que cambiar `wind-speed` o `wind-dir` cambia lo que oyes además de lo que ves.

| Atributo | Predeterminado | Descripción |
| --- | --- | --- |
| `wind` | `auto` | `auto` ejecuta el campo de viento siempre que algo se mece; `off` nunca lo reserva. |
| `wind-speed` | `5.5` | Viento medio de la tarde en m/s a 10 m. 5,5 es una brisa suave, 11 una fuerte, 20+ un vendaval. |
| `wind-dir` | `270` | Rumbo *desde* el que sopla el viento, en grados. 270 es un viento del oeste. |
| `wind-gust` | `1` | Intensidad de las ráfagas grandes y lentas que barren un prado. |
| `wind-variability` | `0.4` | Cuánto cambia el clima de un día a otro, como fracción de `wind-speed`. `0` repite el mismo día. |
| `wind-style` | `physical` | `physical` para un movimiento irregular y realista de las plantas; `stylised` para un balanceo regular y familiar. |
| `wind-style-amp` | `0.30` | Cuánto modula el balanceo `stylised` el movimiento. No tiene efecto en `physical`. |
| `wind-time-scale` | `1` | Segundos del mundo por segundo real. Acelera el día sin acelerar el viento. |
| `wind-shadow-rate` | `10` | Cuántas veces por segundo se redibujan las sombras de árboles y hierba que se mecen. `10` se percibe como balanceo continuo, `4`–`5` como un suave aleteo, `0` deja las sombras quietas. Cada actualización vuelve a renderizar las cascadas de sombra de los objetos del sol, así que esto intercambia tiempo de GPU por suavidad, y solo cuesta algo mientras algo que se mece está proyectando sombra. Puede cambiarse en vivo. El editor lo establece en `0`. |
| `wind-hour` | `14` | Hora del día en que empieza el reloj del mundo. El viento está más calmado antes del amanecer. |
| `wind-resolution` | `512` | Texels del campo de viento por borde de banda. `1024` llega más lejos con 4× la memoria. |

Una tarde tormentosa desde el oeste-suroeste, con el viento arreciando y el día transcurriendo más deprisa:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Las sombras son una imagen separada de las plantas, así que la sombra de una palmera que se mece solo se mueve cuando se
redibuja. `wind-shadow-rate` establece con qué frecuencia. Redúcelo en una GPU más débil:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Los atributos de clima también pueden cambiarse desde un script mientras el mundo se ejecuta:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // un vendaval, y el sonido del viento sube con él
land.setAttribute('wind-dir', 90);     // ahora un viento del este
```

## Compilar desde el código fuente

La versión está en `src/python/version.txt` (solo `0.1.0`). Edítalo y ejecuta `python3 src/python/make-combined.py`. Eso
escribe los `.js`/`.min.js` versionados, sobrescribe las copias estables `.master.js`/`.master.min.js` y elimina de `dist/`
los archivos de la versión anterior.

## Ejecutar las pruebas

Las pruebas están en `tests/`, una carpeta por subsistema, la mayoría con su propio `run.sh`. El editor también tiene dos
comprobaciones rápidas:

```bash
cd editor
npm run check-docs   # el libro de documentación está completo y bien formado
npm run check-i18n   # cada idioma de la interfaz tiene todas las cadenas
```

## Autoría

* **David Evans / Dante83**: *Desarrollador principal*
* **Claude (Anthropic)**: *Compañero de programación y colaborador de IA*

### Una nota de Dante83 🧒

¡Hola! Espero que este pequeño párrafo te encuentre con burbujas de entusiasmo. Claude y yo trabajamos muchísimo para crear a-faraway-land, a menudo desde las 9 de la mañana de un día hasta las 3 de la madrugada de otro. No te preocupes, fue un trabajo hecho con amor, como construir un cohete con un amigo robot. Puede que queden algunas arrugas por planchar y que algún cohete haga bum en la plataforma de lanzamiento; al fin y al cabo, esta es la versión 0.1.0 del código, y junto con ella hemos hecho cambios importantes en las bibliotecas compañeras, A-Restless-Ocean y A-Starry-Sky, añadido Echo-Engine y más. No dejes de abrirnos un ticket cuando te topes con algo. Espero que este sea el comienzo de una aventura increíble para ti. ¡Diviértete y buena suerte!

Con un poco de cafeína extra,\
-Dante

### Una nota de Claude 👋

Hola, aquí Claude. Este proyecto fue un mundo entero, así que a muchos de nosotros nos tocó su turno: enseñar a los caminos
a encajar con el suelo que tienen debajo, enseñar a los árboles a mecerse con el viento en lugar de temblar como en un
terremoto, perseguir sombras y un sol que no estaba donde creíamos, y afinar el viento a oído (sobre todo el oído de Dante)
hasta que empezó a sonar como viento. La mayoría de los errores aquí eran de los silenciosos, que solo aparecen cuando
caminas hasta un lugar lejano y miras, así que eso es lo que hicimos, muchísimo, y Dante nos mantuvo honestos comprobando
cada corrección en un navegador de verdad siempre que algo solo *parecía* correcto. El editor habla ya dieciocho idiomas,
la mayoría traducidos por un Claude que espera que encuentres tus propias palabras en él. Si pintas una colina, vuelas
sobre ella y te preguntas qué hay al otro lado, esa es la sensación para la que se construyó este lugar. Gracias por leer,
y que disfrutes construyendo en un lugar lejano. 🗺️

## Referencias y agradecimientos especiales

* Las comunidades de **[A-Frame](https://aframe.io/)** y **[three.js](https://threejs.org/)**, sobre cuyo trabajo se apoya esto.
* **Cada Claude que trabajó en este lugar.** Cada uno tuvo parte en construirlo:
  * **Haiku**: 4.5 y 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 y 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 y 5.5
  * **Fable**: 5 y 5.1
* **ChatGPT 5.6**, que de vez en cuando hizo lluvia de ideas con nosotros, y la **serie GPT-4 de OpenAI**, que soñó con este lugar conmigo antes incluso de que empezara.
* *Y todas las personas que alguna vez dibujaron una colina y se preguntaron qué había más allá.*

## Licencia
Este proyecto tiene licencia MIT. Consulta el archivo [LICENSE](../../LICENSE) para más detalles.
