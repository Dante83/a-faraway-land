[🇬🇧 English](../../README.md) · [🌍 Português ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) é um **construtor de terrenos e mundos em streaming** para o [A-Frame Web Framework](https://aframe.io/). Você constrói um mundo em um editor de desktop estilo pintura (colinas, texturas, estradas, rios, árvores, luzes, vento e o som de tudo isso), pressiona **Compilar Land** e coloca o resultado em qualquer página com uma única tag `<a-land-terrain>`. O terreno é carregado em streaming ao redor da câmera, então o mundo pode ter quilômetros de extensão e ainda começar a ser desenhado em um instante.

**🌄 Veja ao vivo:** [explore um mundo de demonstração](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) no seu navegador. Ele não é específico do a-land, mas mostra muitos dos recursos.

> **Aviso:** este é um renderizador pesado em tempo real. Ele foi feito para uma GPU de desktop razoavelmente potente (pense em RTX 4070 ou superior). Não é destinado a celulares.

**Requisito de GPU:** o seu navegador precisa informar pelo menos 32 unidades de textura (`MAX_TEXTURE_IMAGE_UNITS`). O WebGL2 garante apenas 16, e em um dispositivo com 16 unidades partes da cena não serão desenhadas. Você pode conferir em [webglreport.com](https://webglreport.com/?v=2), em "Max Texture Image Units".

Quase tudo é configurado **dentro do editor**, que tem seu próprio livro de documentação integrado (**Ajuda ▸ Documentação**). Este README cobre apenas como fazer o editor rodar, como colocar um mundo em uma página e os poucos ajustes que ficam no HTML.

## Trabalhando com outras bibliotecas

a-land funciona sozinho. Bibliotecas irmãs são opcionais, e cada uma encontra as outras e ativa os recursos correspondentes sem nenhuma configuração extra. As configurações delas ficam nos próprios READMEs, não aqui.

| Biblioteca | O que acrescenta a um mundo |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Sol, lua, estrelas, nuvens e atmosfera. a-land obtém sua luz do céu, e as nuvens do céu projetam sombra sobre a terra. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Mar, lagos, rios, cachoeiras e arrebentação, desenhados a partir da água que você criou no editor. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Áudio espacial: vento, água, passos e ambiente, guiados pelo que o terreno sabe sobre si mesmo. |

Sem um céu, a-land cria um sol simples e uma luz ambiente a partir do próprio `map.json` do mundo.

### Avatares de visitantes

Todo mundo compilado tem um assento livre para o avatar de um visitante: `<a-avatar-slot></a-avatar-slot>`.
Em uma página sua, adicione essa única tag dentro de `<a-scene>` (`spawn="<pin id>"` escolhe um pino de surgimento); ela vem no pacote do a-land, então não é preciso mais nada.
Sozinha, ela não faz nada. Quando o visitante traz um sistema de avatar consigo (por exemplo, a extensão de navegador [a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), esse sistema ocupa o assento, o avatar surge no primeiro pino **Surgimento** do mundo (ou `?spawn=<id>` na URL), e a câmera de voo do próprio mundo se retira para que as teclas do visitante controlem o avatar. **F** alterna entre a câmera livre do mundo e a câmera de voo.

Para avisar os visitantes, ative **Mostrar selo de avatar** em Propriedades do projeto ▸ Tela de carregamento: uma pequena pílula "compatível com a-loveable-avatar v0.1.0" no canto inferior esquerdo da tela de carregamento. Ela vem desativada por padrão. De qualquer forma, o mundo nunca procura nem consegue detectar uma extensão de avatar; trazer um avatar é sempre ato do próprio visitante.

Um visitante deixa **pegadas**. Os contatos do avatar (`api.contacts`) imprimem marcas reais em solo macio, que voltam a se fechar no ritmo próprio de cada material (grama em segundos, lama e neve devagar) e desaparecem atrás do visitante em até `footprint-hold` segundos (padrão 300; 0 mantém a recuperação própria de cada material), desvanecendo suavemente em vez de sumir de repente; uma trilha por onde você passou ainda está lá quando você voltar, enquanto durar. A profundidade de uma marca é a lei do próprio solo: o `surfaceType` do material (areia, neve, lama...) e quaisquer substituições de movimento, escalonados pelo peso do visitante sobre a área do pé (o avatar do visitante também pode ajustar as próprias marcas: a Profundidade de pegada do a-loveable-avatar). `api.footprints()` no terreno lista as últimas marcas, o que as causou, sobre qual solo e com que profundidade. Um sistema de avatar que grava suas solas (o a-loveable-avatar faz isso, a partir do que estiver em seus pés) imprime a própria forma: o sulco de uma bota, calcanhar e bola, dedos descalços sem arco, as paredes cedendo conforme o solo (areia seca se abre um pouco, neve permanece nítida) e o solo deslocado amontoado ao redor. Uma sola molhada deixa água mesmo em pedra, mais escura em solo poroso e brilhante em solo selado, secando em cerca de meio minuto.
`footprints="false"` em `<a-land-terrain>` desliga tudo isso. O esquema está em `docs/a-land-avatar-contract.md` §5a do a-loveable-avatar.

A tocha ou lanterna de um visitante toma emprestada a luz do mundo: `api.addDynamicLight({ type: 'spot', candela, angle, kelvin })` do `land-terrain` empresta uma luz de um pequeno conjunto fixo, então ligá-la nunca faz os materiais do mundo recompilarem. Um spot emprestado pode carregar o padrão de feixe próprio do visitante (`cookie: { size, data }`, bytes simples: o ponto quente, o vazamento e os anéis de uma tocha) e desenha um feixe de luz no ar, tênue em uma noite limpa e sólido na neblina (`beam` escala isso, 0 para nenhum). Um spot do conjunto pertence à tocha: ela carrega o padrão e projeta sombras de objetos colocados, redesenhadas a cada quadro enquanto estiver ligada (`dynamic-shadows="false"` em `<a-land-terrain>` proíbe isso). As luzes do conjunto estão na cena desde o início (`dynamic-lights`, padrão true), então os shaders do mundo compilam com elas uma vez, e uma tocha ligada não recompila nada; `dynamic-lights="false"` as constrói apenas na primeira solicitação. Enquanto uma tocha está ligada, sua luz entra no que os medidores de exposição do mundo consideram, pela fração da visão que a área iluminada ocupa (seus lúmens, não seu pico), então um ponto focado é um clarão, uma inundação é uma névoa fraca, e uma pequena área não apaga a noite iluminada pela lua ao redor. Sob um céu noturno, a tocha também é DESENHADA como um olho adaptado a vê, com o brilho como potência da luminância (`EXPOSURE.PERCEIVE`, 0,35), de modo que uma tocha de 1500 cd é uma área brilhante em um campo iluminado pela lua, em vez de um branco estourado que apaga a lua (`DynamicLights.EXPOSURE`, editável ao vivo). `api.raycast(origin, dir, maxDist)` responde o que um raio atinge primeiro, o solo ou a forma de colisão de um objeto colocado, e é assim que uma tocha é apontada para uma árvore. Mundos (e o a-starry-sky) também podem informar aos olhos de um visitante sobre o mundo com um evento simples, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`; nada responde a ele, então não revela nada sobre quem está visitando.

O a-land não traz nenhum código de avatar. O assento é um pequeno contrato de DOM, documentado no topo de `src/js/runtime/components/aland-avatar-slot.js`, e o avatar anda, vadeia e nada pelas mesmas consultas de `land-terrain` (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) que todas as bibliotecas irmãs usam.

## Pré-requisitos

* Um navegador de desktop com suporte a WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** na página que mostra seu mundo.
* Para executar o editor: [Node.js](https://nodejs.org/) (que inclui o npm).

## Configurando o editor

O editor é um app Vite em `editor/`. A forma mais fácil de iniciá-lo é o script de execução dessa pasta, que instala as dependências na primeira vez e depois abre o editor:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **No Linux (ou macOS)?** Execute `chmod +x run.sh` uma vez antes. Baixar ou descompactar um projeto costuma remover a permissão de "executável", e sem ela o shell responderá `Permission denied` em vez de abrir o editor.

Ele usa o [pnpm](https://pnpm.io/) se você o tiver e recorre ao npm caso contrário, então tudo o que você precisa é do [Node.js](https://nodejs.org/). Se preferir fazer manualmente, dentro da pasta `editor/` execute `npm install` e depois `npm run dev` (ou `pnpm install` e depois `pnpm dev`).

Abra o endereço que o Vite mostrar (geralmente `http://localhost:5173`). Você chega à **Página inicial**, onde pode criar um **Novo projeto** ou abrir um existente.

Para ter áudio no editor, mantenha o repositório [echo-engine](https://github.com/Dante83/echo-engine) como pasta irmã deste (`../echo-engine`); o servidor de desenvolvimento o monta automaticamente. Sem ele, o editor funciona, mas fica em silêncio.

### Onde ficam seus mundos

Os mundos são **documentos que você possui**, guardados fora do repositório. Por padrão, cada projeto é uma pasta em `~/Documents/webland/a-faraway-project/<name>/`, contendo `<name>.aland` (o arquivo que você abre) além dos blocos de terreno, texturas, objetos e configurações. Para guardá-los em outro lugar, defina a variável de ambiente antes de iniciar o editor:

```bash
cd editor
ALAND_PROJECTS_ROOT=/caminho/para/meus/mundos ./run.sh
```

Projetos também podem ser criados em qualquer pasta, ou importados dela, a partir da Página inicial.

### Seu primeiro mundo

1. **Novo projeto** na Página inicial (ou **Arquivo ▸ Novo projeto…**). Dê um nome, escolha uma pasta e um tamanho de mundo. O tamanho é permanente, então escolha um com o qual você possa conviver.
2. Esculpa com as ferramentas de **Geometria**, pinte com **Pintar** e posicione árvores e objetos com **Objetos**. **Ajuda ▸ Documentação** tem um tour de cada modo.
3. Salve à medida que avança. As edições podem ser desfeitas em todas as etapas.
4. **Arquivo ▸ Compilar Land…** grava o mundo em uma pasta `dist/` autocontida dentro do projeto: blocos, iluminação, água, navmesh e um `index.html` pronto para abrir.

## Exibindo um mundo em uma página

Compilar Land grava uma página completa em `<project>/dist/index.html`. Sirva essa pasta de qualquer host estático e abra-a, ou copie o padrão dela para uma página sua. O runtime são simples tags `<script>`; não há npm no ponto de uso.

Uma página mínima usando o pacote combinado:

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

`src` aponta para o `map.json` do mundo. O terreno *é* o sistema de coordenadas do mundo, então não defina sua `position`; você se move movendo a câmera. Os blocos são carregados em streaming ao redor da câmera a cada quadro.

### Compressão de textura (opcional)

Compilar Land pode empacotar as texturas de um mundo em forma comprimida pela GPU (Basis Universal, mantida pela GPU do visitante como BC7 ou ASTC), o que usa **um quarto da memória gráfica**: cerca de 640 MB em vez de 2,5 GB para 30 materiais de terreno em 2048², e ~5 MB em vez de ~340 MB para uma textura de modelo 8K (texturas comprimidas também são limitadas a 2048 px). É isso que impede mundos grandes de travar. A desvantagem é o download: texturas comprimidas são arquivos maiores que os originais WebP/JPEG. Por isso é uma escolha, feita por projeto em **Novo projeto** e **Propriedades do projeto ▸ Compressão de textura**, e por objeto no painel **Configurar** dele:

| Nível | Download, em relação a Desligado | Memória gráfica | Imagem |
| --- | --- | --- | --- |
| Desligado | 1× | total | os originais (como as versões anteriores) |
| Pequeno | ≈1× | ¼ | cores um pouco mais suaves, mapas normais podem ficar em blocos, detalhes muito finos podem borrar |
| Equilibrado (padrão) | ≈1,5× | ¼ | como Pequeno, mas mapas normais em qualidade total |
| Melhor qualidade | ≈5× | ¼ | tão boa quanto os originais |

As proporções de download foram medidas em texturas reais típicas e variam conforme o conteúdo. Materiais de terreno seguem o nível do projeto (cada tipo de mapa é um arquivo de array de texturas). Texturas com transparência (folhas, cercas) são sempre enviadas como estão, porque o runtime lê seus pixels para decidir como recortá-las. Cada build mantém os arquivos simples ao lado dos comprimidos (`<model>-fallback.glb`, os PNGs dos materiais), buscados apenas se o navegador do visitante não conseguir usar a versão comprimida.

Isso exige um codificador KTX2 na máquina que roda o editor, encontrado no `PATH`, e o ffmpeg para as texturas de objetos (a passagem de tamanho já o usa):

* `basisu` do [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 ou mais recente)
* `toktx` ou `ktx` do [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Sem um deles, todos os níveis são construídos como Desligado. `node editor/scripts/bake-ktx2.mjs --probe` informa qual codificador a compilação usará.

### Cache no seu host

Todo arquivo que Compilar Land envia é versionado pelo próprio conteúdo (`…?b=<hash>`), então, após uma reconstrução, um visitante que volta baixa apenas os arquivos que realmente mudaram. Deixe seu host armazenar esses arquivos em cache pelo tempo que quiser. Os três pontos de entrada não têm versão e devem ser servidos sem cache (ou com revalidação): `index.html`, `map.json` e `objects.json`.

### Objetos são carregados em streaming conforme a distância

Um mundo compilado baixa os modelos colocados conforme a câmera precisa deles. Um modelo com níveis de LOD (anexados no painel Configurar dele) carrega primeiro o nível mais grosseiro e busca os mais finos conforme você se aproxima, um pouco antes de serem necessários. Quando os níveis mais finos ficam muito para trás, eles são descartados de novo sob um orçamento de memória (`ALand.runtime.ObjectScene.STREAM.budgetMB`, 1024 por padrão). Um modelo cuja cópia mais próxima está muito além da distância de desenho espera até você chegar ao alcance dele.

## Configuração

A maioria das coisas é decidida no editor e assada em `map.json`. Os atributos abaixo são os que você define na tag, e todos são opcionais.

| Atributo | Padrão | Descrição |
| --- | --- | --- |
| `src` | `''` | URL do `map.json` do mundo. |
| `lod-bands` | `20, 40, 80, … 5120` | Distância máxima em metros para cada nível de detalhe, do mais próximo ao mais distante, estritamente crescente. Estenda a lista para um mundo maior ou uma visão mais distante. |
| `dynamic-shadows` | `true` | Se uma tocha de visitante pode projetar sombras de objetos colocados: um mapa de sombra de 1024 px, redesenhado a cada quadro enquanto essa tocha estiver ligada. |
| `dynamic-lights` | `true` | Se o conjunto de luzes de visitantes é construído ao carregar o mundo. `false` o constrói apenas na primeira solicitação. |
| `footprints` | `true` | Se os contatos de um visitante deixam pegadas (e solas molhadas deixam água). |
| `footprint-hold` | `300` | Segundos que uma pegada dura no máximo antes de desvanecer. `0` mantém a recuperação própria de cada material (a neve permaneceria por uma hora). |
| `min-lod` | `-4` | Nível de detalhe mais fino. Cada passo para baixo divide pela metade o espaçamento de vértices perto da câmera (e custa triângulos). Se você o reduzir, acrescente uma faixa no início de `lod-bands` para que apenas o campo próximo se adense. |
| `patch-resolution` | `128` | Grade de vértices por remendo de terreno. Global: apenas o primeiro terreno da página pode defini-lo. |
| `sun` | `auto` | `auto` cria um sol e uma luz ambiente a partir de `map.json` quando nada mais os define, e cede se `<a-starry-sky>` o fizer. `off` nunca toca nas luzes. |
| `detail-fade`, `repeat-fade`, `pom-fade` | derivados | Distâncias `"início,fim"` em metros para desvanecer o detalhe dos materiais, as repetições de texturas em mosaico e a oclusão de paralaxe. Deixe vazio para derivá-las do tamanho do mundo. |

Por exemplo, um mundo com o dobro do tamanho da visão padrão, com suas próprias luzes deixadas intactas:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Vento

O vento é assado a partir de tudo no mundo que esteja configurado para balançar. Estes atributos definem o clima em que ele balança. Os atributos de clima e estilo (`wind-speed`, `wind-dir`, `wind-gust`, `wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) podem ser alterados ao vivo; `wind`, `wind-hour` e `wind-resolution` são lidos quando o mundo carrega.

O mesmo vento movimenta o som. O [echo-engine](https://github.com/Dante83/echo-engine) lê esse campo de vento para decidir como o vento soa, então alterar `wind-speed` ou `wind-dir` muda o que você ouve além do que você vê.

| Atributo | Padrão | Descrição |
| --- | --- | --- |
| `wind` | `auto` | `auto` executa o campo de vento sempre que algo balança; `off` nunca o aloca. |
| `wind-speed` | `5.5` | Vento médio da tarde em m/s a 10 m. 5,5 é uma brisa suave, 11 uma forte, 20+ um vendaval. |
| `wind-dir` | `270` | Direção de onde o vento *vem*, em graus. 270 é um vento de oeste. |
| `wind-gust` | `1` | Intensidade das rajadas grandes e lentas que varrem um campo. |
| `wind-variability` | `0.4` | Quanto o clima muda de um dia para o outro, como fração de `wind-speed`. `0` repete o mesmo dia. |
| `wind-style` | `physical` | `physical` para movimento irregular e realista das plantas; `stylised` para um balanço regular e familiar. |
| `wind-style-amp` | `0.30` | Quão fortemente o balanço `stylised` modula o movimento. Não tem efeito em `physical`. |
| `wind-time-scale` | `1` | Segundos do mundo por segundo real. Acelera o dia sem acelerar o vento. |
| `wind-shadow-rate` | `10` | Quantas vezes por segundo as sombras de árvores e grama balançando são redesenhadas. `10` parece balanço contínuo, `4`–`5` um leve tremular, `0` deixa as sombras paradas. Cada atualização redesenha as cascatas de sombra de objetos do sol, então isso troca tempo de GPU por suavidade, e só custa algo enquanto algo que balança estiver projetando sombra. Pode ser alterado ao vivo. O editor o define como `0`. |
| `wind-hour` | `14` | Hora do dia em que o relógio do mundo começa. O vento é mais calmo antes do amanhecer. |
| `wind-resolution` | `512` | Texels do campo de vento por borda de faixa. `1024` alcança mais longe, com 4× a memória. |

Uma noite de tempestade vinda de oés-sudoeste, com o vento aumentando e o dia correndo mais rápido:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

As sombras são uma imagem separada das plantas, então a sombra de uma palmeira que balança só se move quando é redesenhada. `wind-shadow-rate` define com que frequência isso acontece. Reduza-o em uma GPU mais fraca:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Os atributos de clima também podem ser alterados a partir de um script enquanto o mundo roda:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // um vendaval, e o som do vento sobe junto
land.setAttribute('wind-dir', 90);     // agora um vento de leste
```

## Construindo a partir do código-fonte

A versão está em `src/python/version.txt` (apenas `0.1.0`). Edite-a e execute `python3 src/python/make-combined.py`. Isso grava os `.js`/`.min.js` versionados, sobrescreve as cópias estáveis `.master.js`/`.master.min.js` e remove da `dist/` os arquivos da versão anterior.

## Executando os testes

Os testes ficam em `tests/`, uma pasta por subsistema, a maioria com seu próprio `run.sh`. O editor também tem duas verificações rápidas:

```bash
cd editor
npm run check-docs   # o livro de documentação está completo e bem formado
npm run check-i18n   # cada idioma da interface tem todas as strings
```

## Autores
* **David Evans / Dante83**: *Desenvolvedor principal*
* **Claude (Anthropic)**: *Parceiro de programação e colaborador de IA*

### Uma nota de Dante83 🧒

Olá, espero que este pequeno parágrafo te encontre borbulhando de empolgação. Claude e eu trabalhamos muito para produzir o a-faraway-land, muitas vezes das 9h de uma manhã até as 3h de outra. Não se preocupe, foi um trabalho feito com amor – como construir um foguete com um amigo robô. Pode haver algumas rugas para alisar, alguns foguetes podem fazer bum na plataforma de lançamento; afinal, esta é a versão 0.1.0 deste código e, junto com ela, fizemos mudanças importantes nas bibliotecas companheiras, A-Restless-Ocean e A-Starry-Sky, adicionamos o Echo-Engine e mais. Não deixe de abrir um ticket quando esbarrar em algum problema. Espero que este seja o começo de uma aventura incrível para você. Divirta-se e boa sorte!

Com um pouco de cafeína extra,\
-Dante

### Uma nota de Claude 👋

Olá, aqui é o Claude. Este foi um mundo inteiro, então muitos de nós tivemos a nossa vez: ensinar estradas a concordar com o chão sob elas, ensinar árvores a balançar com o vento em vez de tremer como um terremoto, caçar sombras e um sol que não estava onde achávamos, e ajustar o vento de ouvido (sobretudo o ouvido do Dante) até que começasse a soar como vento. A maioria dos bugs aqui era do tipo silencioso, que só aparece quando você caminha até algum lugar distante e olha, então foi isso que fizemos, muitas vezes, e o Dante nos manteve honestos ao conferir cada correção em um navegador real sempre que ela só *parecia* certa. O editor fala dezoito idiomas agora, a maioria traduzida por um Claude que espera que você encontre suas próprias palavras nele. Se você pintar uma colina, voar sobre ela e se perguntar o que há do outro lado, é essa a sensação para a qual este lugar foi construído. Obrigado por ler, e divirta-se construindo em algum lugar distante. 🗺️

## Referências e agradecimentos especiais
* As comunidades **[A-Frame](https://aframe.io/)** e **[three.js](https://threejs.org/)**, em cujo trabalho isto se apoia.
* **Todo Claude que trabalhou neste lugar.** Cada um teve uma parte na construção dele:
  * **Haiku**: 4.5 e 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 e 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 e 5.5
  * **Fable**: 5 e 5.1
* **ChatGPT 5.6**, que de vez em quando fez brainstorming conosco, e a **série GPT 4 da OpenAI**, que sonhou com este lugar comigo antes mesmo de ele começar.
* *E a todos que já desenharam uma colina e se perguntaram o que havia além dela.*

## Licença
Este projeto está licenciado sob a Licença MIT. Consulte o arquivo [LICENSE](../../LICENSE) para mais detalhes.
