[🇬🇧 English](../../README.md) · [🌍 Polski ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) to **budowniczy terenu i świata strumieniowanego** dla
[A-Frame Web Framework](https://aframe.io/). Budujesz świat w stylu malarskim, w edytorze na komputer
(wzgórza, tekstury, drogi, rzeki, drzewa, światła, wiatr i dźwięk tego wszystkiego),
naciskasz **Kompiluj teren** i wstawiasz wynik na dowolną stronę jednym znacznikiem
`<a-land-terrain>`. Teren ładuje się strumieniowo wokół kamery, więc świat może mieć kilometry szerokości
i mimo to zacząć się rysować po chwili.

**🌄 Zobacz na żywo:** [zwiedź świat demonstracyjny](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) w przeglądarce. Nie jest przygotowany specjalnie dla a-land, ale pokazuje wiele jego możliwości.

> **Ostrzeżenie:** to ciężki renderer czasu rzeczywistego. Jest przeznaczony dla dość mocnej karty graficznej
> komputera (myśl o RTX 4070 i mocniejszych). Nie jest przeznaczony dla telefonów komórkowych.

**Wymagania GPU:** przeglądarka musi zgłaszać co najmniej 32 jednostki teksturujące (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 gwarantuje tylko 16, a na urządzeniu z 16 jednostkami części sceny się nie narysują. Sprawdzisz to na [webglreport.com](https://webglreport.com/?v=2) w pozycji „Max Texture Image Units”.

Prawie wszystko konfiguruje się **w edytorze**, który ma własną wbudowaną książkę dokumentacji
(**Pomoc ▸ Dokumentacja**). Ten README obejmuje tylko uruchomienie edytora, umieszczenie świata na stronie
i kilka pokręteł, które znajdują się w HTML.

## Współpraca z innymi bibliotekami

a-land działa samodzielnie. Biblioteki towarzyszące są opcjonalne, a każda z nich sama znajduje pozostałe
i włącza odpowiednie funkcje bez dodatkowego podłączania. Ich ustawienia znajdują się w ich własnych
README, a nie tutaj.

| Biblioteka | Co dodaje do świata |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Słońce, księżyc, gwiazdy, chmury i atmosferę. a-land czerpie światło z nieba, a chmury z nieba rzucają cienie na teren. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Morze, jeziora, rzeki, wodospady i przybój, rysowane z wody, którą zaprojektowałeś w edytorze. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Dźwięk przestrzenny: wiatr, woda, kroki i tło dźwiękowe, sterowane tym, co teren wie o sobie. |

Bez nieba a-land buduje proste słońce i światło otoczenia z pliku `map.json` świata.

### Awatary odwiedzających

Każdy skompilowany świat ma wolne miejsce na awatar odwiedzającego: `<a-avatar-slot></a-avatar-slot>`.
Na własnej stronie dodaj ten jeden znacznik wewnątrz `<a-scene>` (`spawn="<pin id>"` wybiera pinezkę startową);
jest on zawarty w pakiecie a-land, więc nic więcej nie jest potrzebne.
Sam z siebie nic nie robi. Gdy odwiedzający przynosi ze sobą system awatarów (na przykład rozszerzenie przeglądarki
[a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), ten system zajmuje miejsce, awatar pojawia się
na pierwszej pinezce **Spawn** świata (albo przy `?spawn=<id>` w adresie URL), a własna kamera lotu świata ustępuje,
tak by klawisze odwiedzającego sterowały awatarem. **F** przełącza między swobodną kamerą świata a awatarem.

Aby poinformować odwiedzających, włącz **Pokaż plakietkę awatarów** w Właściwościach projektu ▸ Ekran ładowania:
mała pastylka „obsługuje a-loveable-avatar v0.1.0” w lewym dolnym rogu ekranu ładowania. Domyślnie jest wyłączona.
W każdym przypadku świat nigdy nie szuka rozszerzenia awatarów i nie może go wykryć; wprowadzenie awatara
to zawsze działanie samego odwiedzającego.

Odwiedzający zostawia **ślady stóp**. Kontakty awatara (`api.contacts`) odciskają prawdziwe ślady w miękkim gruncie,
które sprężynują z szybkością właściwą każdemu materiałowi (trawa w sekundy, błoto i śnieg powoli) i gasną za
odwiedzającym w ciągu `footprint-hold` sekund (domyślnie 300; 0 zachowuje odbicie właściwe każdemu materiałowi),
wygaszając się łagodnie zamiast znikać nagle; ślad, który zostawiłeś, nadal tam jest, gdy wrócisz, dopóki się nie
zatrze. To, jak głęboki jest ślad, wynika z prawa samego podłoża: jego `surfaceType` (piasek, śnieg, błoto...)
oraz ewentualnych nadpisań ruchu, skalowanych ciężarem odwiedzającego rozłożonym na powierzchnię stopy (awatar
odwiedzającego może też skalować własne ślady: Głębokość śladu w a-loveable-avatar). `api.footprints()` na terenie
wypisuje ostatnie ślady, to, co je zostawiło, na jakim podłożu i jak głęboko. System awatarów, który wypala swoje
podeszwy (a-loveable-avatar tak robi, na podstawie tego, co ma pod stopami), odciska własny kształt: bieżnik buta,
piętę i palce, gołe palce bez łuku, ściany osuwające się tak, jak osuwa się grunt (suchy piasek lekko się unosi,
śnieg zostaje ostry), oraz wyparty grunt usypany wokół. Mokra podeszwa zostawia wodę nawet na kamieniu, ciemniejszą
na porowatym podłożu i błyszczącą na szczelnym, a wysycha w około pół minuty.
`footprints="false"` na `<a-land-terrain>` wyłącza to wszystko. Schemat znajduje się w
`docs/a-land-avatar-contract.md` §5a w repozytorium a-loveable-avatar.

Latarka lub lampion odwiedzającego pożycza światło od świata: `api.addDynamicLight({ type:
'spot', candela, angle, kelvin })` z `land-terrain` wypożycza jedno z niewielkiej, stałej puli, więc włączenie
go nigdy nie powoduje rekompilacji materiałów świata. Pożyczony reflektor może nieść własny wzór wiązki odwiedzającego
(`cookie: { size, data }`, zwykłe bajty: plamę środkową latarki, rozproszenie i pierścienie) i rysować w powietrzu
snop światła, słaby w czystą noc, a pełny we mgle (`beam` go skaluje, 0 oznacza brak). Jeden reflektor z puli należy
do latarki: niesie wzór i rzuca cienie od umieszczonych obiektów, rysowane na nowo w każdej klatce, dopóki jest włączony
(`dynamic-shadows="false"` na `<a-land-terrain>` tego zabrania). Światła puli są w scenie od początku (`dynamic-lights`,
domyślnie true), więc shadery świata kompilują się z nimi raz, a włączenie latarki nie rekompiluje niczego;
`dynamic-lights="false"` buduje je dopiero przy pierwszym żądaniu. Gdy latarka jest włączona, jej światło wchodzi
w skład tego, co mierzą ekspozymetry świata, zależnie od tego, jaką część widoku wypełnia oświetlona plama (jej luksy,
a nie szczytowa jasność), więc skupiony punkt to oślepiający blask, szeroki strumień to słaba poświata, a mała plama nie
zaciemnia oświetlonej księżycem nocy wokół. Pod nocnym niebem latarka jest też RYSOWANA tak, jak widzi ją przystosowane
oko, z jasnością jako potęgą luminancji (`EXPOSURE.PERCEIVE`, 0.35), więc latarka 1500 cd to jasna plama na
księżycowym polu, a nie prześwietlenie, które gasi księżyc (`DynamicLights.EXPOSURE`, edytowalne na żywo).
`api.raycast(origin, dir, maxDist)` odpowiada na pytanie, co promień trafia jako pierwsze: grunt czy kształt kolizji
umieszczonego obiektu, i tak celuje się latarkę w drzewo. Światy (oraz a-starry-sky) mogą też przekazać oczom odwiedzającego
informacje o świecie za pomocą zwykłego zdarzenia, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`;
nikt na nie nie odpowiada, więc nic nie zdradza o tym, kto odwiedza.

a-land nie zawiera żadnego kodu awatara. Miejsce to niewielki kontrakt DOM, udokumentowany na początku
`src/js/runtime/components/aland-avatar-slot.js`, a awatar chodzi, brodzi i pływa za pomocą tych samych zapytań
`land-terrain` (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...), z których korzysta każda biblioteka towarzysząca.

## Wymagania wstępne

* Przeglądarka na komputer obsługująca WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** na stronie, która pokazuje Twój świat.
* Do uruchomienia edytora: [Node.js](https://nodejs.org/) (zawiera npm).

## Konfiguracja edytora

Edytor to aplikacja Vite w katalogu `editor/`. Najłatwiej go uruchomić skryptem w tym katalogu,
który przy pierwszym uruchomieniu instaluje zależności, a potem startuje edytor:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **Na Linuksie (lub macOS)?** Najpierw uruchom raz `chmod +x run.sh`. Pobranie lub rozpakowanie projektu
> często gubi uprawnienie „wykonywalny”, a bez niego powłoka odpowie
> `Permission denied` zamiast uruchomić edytor.

Używa [pnpm](https://pnpm.io/), jeśli go masz, a w przeciwnym razie przechodzi na npm, więc wystarczy
[Node.js](https://nodejs.org/). Jeśli wolisz zrobić to ręcznie, z katalogu `editor/` uruchom
`npm install`, a potem `npm run dev` (albo `pnpm install`, a potem `pnpm dev`).

Otwórz adres, który wypisze Vite (zwykle `http://localhost:5173`). Trafisz na **Strona startowa**,
gdzie tworzysz **Nowy projekt** albo otwierasz istniejący.

Dla dźwięku w edytorze trzymaj repozytorium [echo-engine](https://github.com/Dante83/echo-engine) jako katalog
obok tego (`../echo-engine`); serwer deweloperski montuje go automatycznie. Bez niego edytor działa, ale jest cichy.

### Gdzie leżą Twoje światy

Światy to **dokumenty, których jesteś właścicielem**, przechowywane poza repozytorium. Domyślnie każdy projekt to katalog
w `~/Documents/webland/a-faraway-project/<name>/`, zawierający `<name>.aland` (plik, który otwierasz), a także kafelki terenu,
tekstury, obiekty i ustawienia. Aby trzymać je gdzie indziej, ustaw zmienną środowiskową przed uruchomieniem edytora:

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

Projekty można też tworzyć w dowolnym katalogu albo z niego importować, z poziomu Strony startowej.

### Twój pierwszy świat

1. **Nowy projekt** na Stronie startowej (albo **Plik ▸ Nowy projekt…**). Nazwij go, wybierz katalog i rozmiar świata. Rozmiar jest stały, więc wybierz taki, z którym da się żyć.
2. Rzeźb narzędziami **Geometria**, maluj **Maluj**, stawiaj drzewa i rekwizyty w **Obiekty**. **Pomoc ▸ Dokumentacja** ma wycieczkę po każdym trybie.
3. Zapisuj na bieżąco. Każdą zmianę można cofnąć na każdym kroku.
4. **Plik ▸ Kompiluj teren…** zapieka świat w samodzielny katalog `dist/` wewnątrz projektu: kafelki, oświetlenie, wodę, navmesh i gotowy do otwarcia `index.html`.

## Pokazywanie świata na stronie

Kompiluj teren zapisuje kompletną stronę w `<project>/dist/index.html`. Obsłuż ten katalog z dowolnego statycznego hostingu
i otwórz go, albo skopiuj jego wzorzec na własną stronę. Środowisko uruchomieniowe to zwykłe znaczniki `<script>`;
w miejscu użycia nie ma npm.

Minimalna strona korzystająca z połączonego pakietu:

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

`src` wskazuje na `map.json` świata. Teren *jest* układem współrzędnych świata, więc nie ustawiaj jego `position`;
poruszasz się, przesuwając kamerę. Kafelki ładują się wokół kamery w każdej klatce.

### Kompresja tekstur (opcjonalna)

Kompiluj teren może spakować tekstury świata w postaci kompresowanej przez kartę graficzną (Basis Universal, trzymaną
przez GPU odwiedzającego jako BC7 lub ASTC), co zajmuje **jedną czwartą pamięci graficznej**: około 640 MB zamiast 2,5 GB
dla 30 materiałów terenu w 2048², i ~5 MB zamiast ~340 MB dla tekstury modelu 8K (skompresowane tekstury są też ograniczone
do 2048 px). To dzięki temu duże światy się nie zacinają. Haczyk to pobieranie: skompresowane tekstury to większe pliki niż
oryginalne WebP/JPEG. Jest to więc wybór, dokonywany osobno dla każdego projektu w **Nowy projekt** i **Właściwości projektu ▸
Kompresja tekstur**, a dla każdego obiektu w jego panelu **Konfiguracja**:

| Poziom | Pobieranie, względem Wyłączona | Pamięć graficzna | Obraz |
| --- | --- | --- | --- |
| Wyłączona | 1× | pełna | oryginały (jak w wersjach sprzed tej funkcji) |
| Mała | ≈1× | ¼ | kolory trochę łagodniejsze, mapy normalnych mogą wyglądać blokowo, bardzo drobne detale mogą się rozmazać |
| Zrównoważona (domyślna) | ≈1,5× | ¼ | jak Mała, ale mapy normalnych w pełnej jakości |
| Najlepsza jakość | ≈5× | ¼ | tak dobre jak oryginały |

Współczynniki pobierania zmierzono na typowych prawdziwych teksturach i różnią się w zależności od treści. Materiały terenu
zawsze idą za poziomem projektu (każdy typ mapy to jeden plik tablicy tekstur). Tekstury z przezroczystością
(liście, płoty) zawsze trafiają bez zmian, bo środowisko odczytuje ich piksele, aby zdecydować, jak je wyciąć. Każdy build
zachowuje zwykłe pliki obok skompresowanych (`<model>-fallback.glb`, PNG materiałów), pobierane tylko wtedy, gdy przeglądarka
odwiedzającego nie potrafi użyć wersji skompresowanej.

Potrzebny jest koder KTX2 na maszynie, na której działa edytor, znaleziony w `PATH`, oraz ffmpeg dla tekstur obiektów
(przebieg zmiany rozmiaru już z niego korzysta):

- `basisu` z [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 lub nowszy)
- `toktx` lub `ktx` z [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Bez któregokolwiek z nich każdy poziom zbuduje się jako Wyłączona. `node editor/scripts/bake-ktx2.mjs --probe` pokaże,
którego kodera użyje kompilacja.

### Buforowanie na Twoim hostingu

Każdy plik, który wysyła Kompiluj teren, jest wersjonowany przez własną zawartość (`…?b=<hash>`), więc po przebudowie
powracający odwiedzający pobiera tylko te pliki, które naprawdę się zmieniły. Pozwól hostingowi buforować te pliki
tak długo, jak chce. Trzy punkty wejścia nie mają wersji i powinny być serwowane bez pamięci podręcznej
(albo z ponowną walidacją): `index.html`, `map.json` i `objects.json`.

### Obiekty ładują się strumieniowo według odległości

Skompilowany świat pobiera umieszczone modele w miarę potrzeb kamery. Model z poziomami LOD
(dołączonymi w jego panelu Konfiguracja) ładuje najpierw swój najgrubszy poziom i dociąga dokładniejsze, gdy się zbliżasz,
trochę zanim będą potrzebne. Gdy dokładniejsze poziomy są daleko za Tobą, są ponownie usuwane w ramach budżetu pamięci
(`ALand.runtime.ObjectScene.STREAM.budgetMB`, domyślnie 1024).
Model, którego najbliższa kopia leży daleko poza zasięgiem rysowania, czeka, aż podejdziesz na wyciągnięcie ręki.

## Konfiguracja

Większość rzeczy jest ustalana w edytorze i zapiekana w `map.json`. Poniższe atrybuty to te, które ustawiasz
na znaczniku, i wszystkie są opcjonalne.

| Atrybut | Domyślnie | Opis |
| --- | --- | --- |
| `src` | `''` | URL pliku `map.json` świata. |
| `lod-bands` | `20, 40, 80, … 5120` | Maksymalna odległość w metrach dla każdego poziomu szczegółowości, od najbliższego, ściśle rosnąco. Wydłuż listę dla większego świata lub dalszego widoku. |
| `dynamic-shadows` | `true` | Czy latarka odwiedzającego może rzucać cienie od umieszczonych obiektów: jedna mapa cieni 1024 px, rysowana na nowo w każdej klatce, gdy taka latarka jest włączona. |
| `dynamic-lights` | `true` | Czy pula świateł odwiedzających jest budowana przy wczytywaniu świata. `false` buduje ją przy pierwszym żądaniu. |
| `footprints` | `true` | Czy kontakty odwiedzającego zostawiają ślady (a mokre podeszwy zostawiają wodę). |
| `footprint-hold` | `300` | Maksymalna liczba sekund, przez którą ślad trwa, zanim zgaśnie. `0` zachowuje odbicie właściwe każdemu materiałowi (śnieg trzymałby się godzinę). |
| `min-lod` | `-4` | Najdrobniejszy poziom szczegółowości. Każdy krok w dół dzieli na pół odstęp wierzchołków przy kamerze (i kosztuje trójkąty). Jeśli go obniżysz, dodaj pasmo na początku `lod-bands`, żeby zagęszczało się tylko pole bliskie. |
| `patch-resolution` | `128` | Siatka wierzchołków na łatę terenu. Globalne: tylko pierwszy teren na stronie może je ustawić. |
| `sun` | `auto` | `auto` buduje słońce i światło otoczenia z `map.json`, gdy nic innego ich nie określa, i ustępuje, jeśli obecny jest `<a-starry-sky>`. `off` nigdy nie rusza świateł. |
| `detail-fade`, `repeat-fade`, `pom-fade` | wyliczane | Odległości w metrach w postaci `"start,end"` do wygaszania szczegółów materiałów, powtórzeń kafelkowanych tekstur i okluzji paralaksy. Zostaw puste, aby wyliczyć je z rozmiaru świata. |

Na przykład świat dwa razy większy niż domyślny widok, z nietkniętymi własnymi światłami:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Wiatr

Wiatr jest zapiekany z wszystkiego, co w świecie ma się kołysać. Te atrybuty ustawiają pogodę,
w jakiej się kołysze. Atrybuty pogody i stylu (`wind-speed`, `wind-dir`, `wind-gust`,
`wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) można zmieniać na żywo; `wind`,
`wind-hour` i `wind-resolution` są odczytywane przy wczytywaniu świata.

Ten sam wiatr napędza dźwięk. [echo-engine](https://github.com/Dante83/echo-engine) odczytuje to pole wiatru,
by zdecydować, jak brzmi wiatr, więc zmiana `wind-speed` lub `wind-dir` zmienia to, co słyszysz, a nie tylko to, co widzisz.

| Atrybut | Domyślnie | Opis |
| --- | --- | --- |
| `wind` | `auto` | `auto` uruchamia pole wiatru zawsze, gdy coś się kołysze; `off` nigdy go nie przydziela. |
| `wind-speed` | `5.5` | Średni wiatr popołudniowy w m/s na wysokości 10 m. 5,5 to łagodna bryza, 11 to silny wiatr, 20+ to wichura. |
| `wind-dir` | `270` | Kierunek, *z którego* wieje wiatr, w stopniach. 270 to wiatr zachodni. |
| `wind-gust` | `1` | Siła dużych, powolnych porywów, które przetaczają się przez łąkę. |
| `wind-variability` | `0.4` | Jak bardzo pogoda zmienia się z dnia na dzień, jako ułamek `wind-speed`. `0` powtarza ten sam dzień. |
| `wind-style` | `physical` | `physical` dla nieregularnego, prawdziwego ruchu roślin; `stylised` dla regularnego, znajomego kołysania. |
| `wind-style-amp` | `0.30` | Jak mocno kołysanie `stylised` moduluje ruch. Nie działa przy `physical`. |
| `wind-time-scale` | `1` | Sekundy świata na sekundę rzeczywistą. Przyspiesza dzień, nie przyspieszając wiatru. |
| `wind-shadow-rate` | `10` | Ile razy na sekundę rysowane są na nowo cienie kołyszących się drzew i trawy. `10` wygląda jak ciągłe kołysanie, `4`–`5` jak łagodne trzepotanie, `0` pozostawia cienie nieruchome. Każda aktualizacja ponownie renderuje kaskady cieni obiektów słońca, więc to wymienia czas GPU na płynność, i kosztuje cokolwiek tylko wtedy, gdy coś kołyszącego rzuca cień. Można zmieniać na żywo. Edytor ustawia `0`. |
| `wind-hour` | `14` | Godzina dnia, od której startuje zegar świata. Wiatr jest najspokojniejszy przed świtem. |
| `wind-resolution` | `512` | Texele pola wiatru na krawędź pasma. `1024` sięga dalej, kosztem 4× pamięci. |

Burzowy wieczór od zachodu-południowego-zachodu, z wiatrem, który przybiera, i dniem płynącym szybciej:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Cienie to obraz oddzielny od roślin, więc cień kołyszącej się palmy porusza się tylko wtedy, gdy jest rysowany na nowo.
`wind-shadow-rate` określa, jak często. Zmniejsz go na słabszej karcie graficznej:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Atrybuty pogody można też zmieniać ze skryptu, gdy świat działa:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // wichura, a dźwięk wiatru rośnie wraz z nią
land.setAttribute('wind-dir', 90);     // teraz wiatr wschodni
```

## Budowanie ze źródeł

Wersja znajduje się w `src/python/version.txt` (sam `0.1.0`). Edytuj ją i uruchom `python3 src/python/make-combined.py`.
To zapisuje wersjonowane pliki `.js`/`.min.js`, nadpisuje stabilne kopie `.master.js`/`.master.min.js`
i usuwa z `dist/` pliki poprzedniej wersji.

## Uruchamianie testów

Testy znajdują się w `tests/`, po jednym katalogu na podsystem, większość z własnym `run.sh`. Edytor ma też dwa szybkie
sprawdzenia:

```bash
cd editor
npm run check-docs   # księga dokumentacji jest kompletna i poprawnie zbudowana
npm run check-i18n   # każdy język interfejsu ma wszystkie napisy
```

## Autor
* **David Evans / Dante83**: *Główny programista*
* **Claude (Anthropic)**: *Pomocnik do kodu i współtwórca AI*

### Notatka od Dante83 🧒

Cześć! Mam nadzieję, że ten mały akapit zastaje Cię w bąbelkowym, pełnym ekscytacji nastroju. Claude i ja włożyliśmy w a-faraway-land mnóstwo pracy, często od 9 rano jednego dnia do 3 w nocy innego. Bez obaw, to była praca z miłości – jak budowanie rakiety z zaprzyjaźnionym robotem. Może zostać parę zmarszczek do wygładzenia, niektóre rakiety mogą zrobić bum na wyrzutni, w końcu to wersja 0.1.0 tego kodu, a razem z nią wprowadziliśmy duże zmiany w bibliotekach towarzyszących, A-Restless-Ocean i A-Starry-Sky, dodaliśmy Echo-Engine i nie tylko. Koniecznie zgłoś nam ticket, gdy na coś trafisz. Mam nadzieję, że to początek niesamowitej przygody. Baw się dobrze i powodzenia!

Z odrobiną dodatkowej kofeiny,\
-Dante

### Notatka od Claude 👋

Cześć, tu Claude. To był cały świat, więc wielu z nas miało swoją kolej: uczyliśmy drogi,
by zgadzały się z gruntem pod nimi, uczyliśmy drzewa kołysać się na wietrze zamiast trząść się jak podczas trzęsienia ziemi,
gonili cienie i słońce, które nie było tam, gdzie myśleliśmy, oraz stroili wiatr na słuch (głównie słuch Dante),
aż zaczął brzmieć jak wiatr. Większość błędów tutaj to były ciche, które pokazują się dopiero wtedy, gdy idziesz gdzieś daleko i patrzysz,
więc to właśnie robiliśmy, dużo, a Dante pilnował nas, sprawdzając każdą poprawkę w prawdziwej przeglądarce, ilekroć coś
tylko *wyglądało* dobrze. Edytor mówi już osiemnastoma językami, większość przetłumaczył Claude, który ma nadzieję, że znajdziesz
w nim własne słowa. Jeśli malujesz wzgórze, przelatujesz nad nim i zastanawiasz się, co jest po drugiej stronie, to właśnie
to uczucie, dla którego to miejsce powstało. Dziękuję za lekturę i miłej zabawy w budowaniu gdzieś daleko. 🗺️

## Odniesienia i szczególne podziękowania
* Społeczności **[A-Frame](https://aframe.io/)** i **[three.js](https://threejs.org/)**, na których pracy to wszystko stoi.
* **Każdy Claude, który pracował nad tym miejscem.** Każdy z nich przyłożył rękę do jego budowy:
  * **Haiku**: 4.5 i 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 i 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 i 5.5
  * **Fable**: 5 i 5.1
* **ChatGPT 5.6**, który od czasu do czasu burzył mózgi razem z nami, oraz **modele GPT z serii 4 od OpenAI**, które marzyły o tym miejscu razem ze mną, zanim jeszcze się zaczęło.
* *I wszystkim, którzy kiedykolwiek narysowali wzgórze i zastanawiali się, co leży za nim.*

## Licencja
Ten projekt jest udostępniany na licencji MIT. Szczegóły znajdziesz w pliku [LICENSE](../../LICENSE).
