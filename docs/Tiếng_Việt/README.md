[🇬🇧 English](../../README.md) · [🌍 Tiếng Việt ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) là một **công cụ dựng địa hình và thế giới phát trực tuyến** dành cho [A-Frame Web Framework](https://aframe.io/). Bạn xây dựng thế giới trong một trình soạn thảo máy tính kiểu vẽ tranh (đồi, kết cấu, đường, sông, cây, đèn, gió và âm thanh của tất cả những thứ đó), nhấn **Biên dịch Land**, và đặt kết quả vào bất kỳ trang nào chỉ với một thẻ `<a-land-terrain>`. Địa hình được tải dần quanh camera, nên thế giới có thể rộng hàng ki-lô-mét mà vẫn bắt đầu hiển thị ngay lập tức.

**🌄 Xem trực tiếp:** [khám phá một thế giới demo](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) ngay trên trình duyệt. Bản demo không dành riêng cho a-land, nhưng thể hiện nhiều tính năng.

> **Cảnh báo:** đây là một bộ kết xuất thời gian thực nặng. Nó được xây dựng cho một GPU máy tính đủ mạnh (ví dụ RTX 4070 trở lên). Không dành cho điện thoại di động.

**Yêu cầu GPU:** trình duyệt phải báo cáo ít nhất 32 đơn vị texture (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 chỉ đảm bảo 16, và trên thiết bị chỉ có 16 đơn vị, một số phần của cảnh sẽ không được vẽ. Bạn có thể kiểm tra tại [webglreport.com](https://webglreport.com/?v=2), mục "Max Texture Image Units".

Hầu hết mọi thứ đều được cấu hình **bên trong trình soạn thảo**, vốn có sổ tài liệu tích hợp riêng (**Trợ giúp ▸ Tài liệu**). README này chỉ đề cập đến việc chạy trình soạn thảo, đưa một thế giới lên trang, và vài tùy chọn nằm trong HTML.

## Làm việc với các thư viện khác

a-land chạy tốt một mình. Các thư viện anh em là tùy chọn, và mỗi thư viện đều tự tìm thấy các thư viện còn lại và bật các tính năng tương ứng mà không cần cấu hình thêm. Các thiết lập của chúng nằm trong README riêng, không phải ở đây.

| Thư viện | Thêm gì vào thế giới |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Mặt trời, mặt trăng, các vì sao, mây và khí quyển. a-land lấy ánh sáng từ bầu trời, và mây trên trời đổ bóng xuống địa hình. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Biển, hồ, sông, thác nước và sóng vỗ, được vẽ từ nước bạn đã tạo trong trình soạn thảo. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Âm thanh không gian: gió, nước, tiếng bước chân và không khí xung quanh, được điều khiển bởi những gì địa hình biết về chính nó. |

Không có bầu trời, a-land tạo một mặt trời đơn giản và ánh sáng môi trường từ `map.json` của chính thế giới.

### Avatar của khách truy cập

Mỗi thế giới đã biên dịch đều có một chỗ trống dành cho avatar của khách: `<a-avatar-slot></a-avatar-slot>`.
Trên trang của riêng bạn, hãy thêm đúng thẻ này bên trong `<a-scene>` (`spawn="<pin id>"` chọn một điểm xuất hiện); nó đi kèm gói a-land, nên không cần thêm gì khác.
Tự nó thì không làm gì cả. Khi khách mang theo một hệ thống avatar (ví dụ tiện ích trình duyệt [a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), hệ thống đó chiếm chỗ, avatar xuất hiện tại điểm **Điểm sinh** đầu tiên của thế giới (hoặc `?spawn=<id>` trong URL), và camera bay của chính thế giới nhường chỗ để phím của khách điều khiển avatar. **F** chuyển qua lại giữa camera tự do của thế giới và camera bay.

Để thông báo cho khách, hãy bật **Hiện huy hiệu hỗ trợ avatar** trong Thuộc tính dự án ▸ Màn hình tải: một viên thuốc nhỏ "hỗ trợ a-loveable-avatar v0.1.0" ở góc dưới bên trái màn hình tải. Mặc định nó tắt. Dù thế nào, thế giới không bao giờ tìm kiếm hay phát hiện được tiện ích avatar; việc mang avatar vào luôn là hành động của chính khách.

Khách để lại **dấu chân**. Các điểm tiếp xúc của avatar (`api.contacts`) ấn dấu thật xuống nền đất mềm, các dấu này phục hồi theo nhịp riêng của từng vật liệu (cỏ vài giây, bùn và tuyết chậm hơn) và mờ dần phía sau khách trong vòng `footprint-hold` giây (mặc định 300; 0 giữ nhịp phục hồi riêng của từng vật liệu), mờ dần êm ái thay vì biến mất đột ngột; một vệt bạn đã đi qua vẫn còn đó khi bạn quay lại, trong thời gian nó tồn tại. Dấu sâu đến đâu là quy luật của chính mặt đất: `surfaceType` của vật liệu (cát, tuyết, bùn...) và mọi ghi đè chuyển động, được điều chỉnh theo trọng lượng của khách trên diện tích bàn chân (avatar của khách cũng có thể tự điều chỉnh dấu chân: Độ sâu dấu chân của a-loveable-avatar). `api.footprints()` trên địa hình liệt kê các dấu gần nhất, thứ đã tạo ra chúng, trên mặt đất nào và sâu bao nhiêu. Một hệ thống avatar có "nướng" đế giày (a-loveable-avatar làm vậy, từ bất cứ thứ gì dưới bàn chân) sẽ in ra hình dạng riêng của nó: rãnh đế giày, gót và mũi, ngón chân trần không có vòm, các thành dấu sụp xuống theo mặt đất (cát khô hơi loe ra, tuyết giữ nét sắc), và phần đất bị đẩy đi được đắp chồng quanh đó. Đế ướt để lại nước ngay cả trên đá, sẫm hơn trên nền xốp và bóng trên nền kín, khô trong khoảng nửa phút.
`footprints="false"` trên `<a-land-terrain>` tắt toàn bộ. Lược đồ nằm trong `docs/a-land-avatar-contract.md` §5a của a-loveable-avatar.

Đuốc hoặc đèn lồng của khách mượn ánh sáng từ thế giới: `api.addDynamicLight({ type: 'spot', candela, angle, kelvin })` của `land-terrain` cho mượn một đèn từ một nhóm cố định nhỏ, nên bật nó lên không bao giờ khiến vật liệu của thế giới biên dịch lại. Một đèn spot được mượn có thể mang họa tiết chùm sáng riêng của khách (`cookie: { size, data }`, dữ liệu byte thô: vùng sáng trung tâm, phần tràn và các vòng của đuốc) và vẽ một cột sáng trong không khí, mờ trong đêm trong và rõ trong sương mù (`beam` điều chỉnh độ mạnh, 0 là không có). Một đèn spot trong nhóm thuộc về đuốc: nó mang họa tiết và đổ bóng từ các vật thể đã đặt, được vẽ lại mỗi khung hình khi đang bật (`dynamic-shadows="false"` trên `<a-land-terrain>` cấm điều này). Đèn của nhóm có mặt trong cảnh ngay từ đầu (`dynamic-lights`, mặc định true), nên các shader của thế giới biên dịch cùng chúng một lần, và đuốc bật lên không biên dịch lại gì cả; `dynamic-lights="false"` thay vào đó sẽ tạo chúng ở yêu cầu đầu tiên. Khi đuốc đang bật, ánh sáng của nó được tính vào các đồng hồ phơi sáng của thế giới, theo tỷ lệ vùng sáng chiếm trong tầm nhìn (lumen của nó, không phải đỉnh cường độ), nên một điểm sáng tập trung là một ngọn lửa, một vùng sáng tràn là một ánh sáng mờ, và một vùng sáng nhỏ không làm tối đi màn đêm dưới trăng xung quanh. Dưới bầu trời đêm, đuốc cũng được VẼ như cách một mắt đã thích nghi nhìn thấy, với độ sáng là lũy thừa của độ chói (`EXPOSURE.PERCEIVE`, 0,35), nên một đuốc 1500 cd là một vệt sáng trên cánh đồng đêm trăng thay vì một khoảng trắng xóa làm mất mặt trăng (`DynamicLights.EXPOSURE`, có thể chỉnh trực tiếp). `api.raycast(origin, dir, maxDist)` cho biết tia chạm vào gì đầu tiên, mặt đất hay hình dạng va chạm của một vật thể đã đặt, và đó là cách một đuốc được chĩa vào một cái cây. Thế giới (và a-starry-sky) cũng có thể cho mắt khách biết về thế giới bằng một sự kiện đơn giản, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`; không có gì trả lời nó, nên nó không tiết lộ gì về người đang ghé thăm.

a-land không kèm mã avatar nào. Chỗ trống là một hợp đồng DOM nhỏ, được ghi tài liệu ở đầu `src/js/runtime/components/aland-avatar-slot.js`, và avatar đi, lội và bơi bằng cùng các truy vấn `land-terrain` (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) mà mọi thư viện anh em đều dùng.

## Yêu cầu tiên quyết

* Một trình duyệt máy tính hỗ trợ WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** trên trang hiển thị thế giới của bạn.
* Để chạy trình soạn thảo: [Node.js](https://nodejs.org/) (đã bao gồm npm).

## Thiết lập trình soạn thảo

Trình soạn thảo là một ứng dụng Vite trong `editor/`. Cách dễ nhất để khởi động là tập lệnh chạy trong thư mục đó, lần đầu sẽ cài đặt các phụ thuộc rồi mở trình soạn thảo:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **Trên Linux (và macOS)?** Chạy `chmod +x run.sh` một lần trước. Tải xuống hoặc giải nén một dự án thường làm mất quyền "thực thi", và nếu thiếu quyền đó, shell sẽ trả lời `Permission denied` thay vì mở trình soạn thảo.

Nó dùng [pnpm](https://pnpm.io/) nếu bạn có và lùi về npm nếu không, nên bạn chỉ cần [Node.js](https://nodejs.org/). Nếu muốn làm thủ công, từ thư mục `editor/` hãy chạy `npm install` rồi `npm run dev` (hoặc `pnpm install` rồi `pnpm dev`).

Mở địa chỉ mà Vite hiển thị (thường là `http://localhost:5173`). Bạn sẽ vào **Trang khởi động**, nơi bạn tạo **Dự án mới** hoặc mở một dự án có sẵn.

Để có âm thanh trong trình soạn thảo, hãy giữ repo [echo-engine](https://github.com/Dante83/echo-engine) làm thư mục ngang hàng với repo này (`../echo-engine`); máy chủ phát triển sẽ tự động gắn nó vào. Không có nó, trình soạn thảo vẫn chạy nhưng sẽ im lặng.

### Thế giới của bạn được lưu ở đâu

Thế giới là **tài liệu do bạn sở hữu**, được lưu bên ngoài repo. Mặc định mỗi dự án là một thư mục trong `~/Documents/webland/a-faraway-project/<name>/`, chứa `<name>.aland` (tệp bạn mở) cùng các ô địa hình, kết cấu, vật thể và cài đặt. Để lưu chúng ở nơi khác, hãy đặt biến môi trường trước khi khởi động trình soạn thảo:

```bash
cd editor
ALAND_PROJECTS_ROOT=/duong/dan/toi/cac/the-gioi-cua-toi ./run.sh
```

Dự án cũng có thể được tạo trong, hoặc nhập từ, bất kỳ thư mục nào từ Trang khởi động.

### Thế giới đầu tiên của bạn

1. **Dự án mới** trên Trang khởi động (hoặc **Tệp ▸ Dự án mới…**). Đặt tên, chọn thư mục và kích thước thế giới. Kích thước là cố định, nên hãy chọn một kích thước bạn có thể chấp nhận.
2. Tạc địa hình bằng các công cụ **Hình học**, tô màu bằng **Vẽ**, và đặt cây cối và đạo cụ bằng **Đối tượng**. **Trợ giúp ▸ Tài liệu** có phần hướng dẫn cho từng chế độ.
3. Lưu thường xuyên. Mọi chỉnh sửa đều có thể hoàn tác ở từng bước.
4. **Tệp ▸ Biên dịch Land…** đóng gói thế giới thành một thư mục `dist/` tự chứa bên trong dự án: các ô, ánh sáng, nước, navmesh và một `index.html` sẵn sàng mở.

## Hiển thị một thế giới trên trang

Biên dịch Land ghi một trang hoàn chỉnh vào `<project>/dist/index.html`. Hãy phục vụ thư mục đó từ bất kỳ máy chủ tĩnh nào rồi mở, hoặc sao chép mẫu của nó vào trang của riêng bạn. Bộ chạy là các thẻ `<script>` thuần; không có npm ở nơi sử dụng.

Một trang tối thiểu dùng gói kết hợp:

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

`src` trỏ đến `map.json` của thế giới. Địa hình *chính là* hệ tọa độ của thế giới, nên đừng đặt `position` cho nó; bạn di chuyển bằng cách di chuyển camera. Các ô được tải dần quanh camera mỗi khung hình.

### Nén kết cấu (tùy chọn)

Biên dịch Land có thể đóng gói kết cấu của thế giới ở dạng nén bằng GPU (Basis Universal, được GPU của khách giữ dưới dạng BC7 hoặc ASTC), giúp tiết kiệm **một phần tư bộ nhớ đồ họa**: khoảng 640 MB thay vì 2,5 GB cho 30 vật liệu địa hình ở 2048², và ~5 MB thay vì ~340 MB cho một kết cấu mô hình 8K (kết cấu nén cũng bị giới hạn ở 2048 px). Đó là điều giúp các thế giới lớn không bị khựng lại. Điểm yếu là việc tải xuống: kết cấu nén là các tệp lớn hơn so với bản gốc WebP/JPEG. Vì vậy đây là một lựa chọn, được đặt theo từng dự án trong **Dự án mới** và **Thuộc tính dự án ▸ Nén kết cấu**, và theo từng vật thể trong ngăn **Cấu hình** của nó:

| Mức | Tải xuống, so với Tắt | Bộ nhớ đồ họa | Hình ảnh |
| --- | --- | --- | --- |
| Tắt | 1× | đầy đủ | bản gốc (như các bản dựng trước đây) |
| Nhỏ | ≈1× | ¼ | màu hơi nhạt hơn, bản đồ pháp tuyến có thể bị vuông vức, chi tiết rất nhỏ có thể bị nhòe |
| Cân bằng (mặc định) | ≈1,5× | ¼ | giống Nhỏ, nhưng bản đồ pháp tuyến ở chất lượng đầy đủ |
| Chất lượng tốt nhất | ≈5× | ¼ | tốt như bản gốc |

Tỷ lệ tải xuống được đo trên các kết cấu thực tế điển hình và thay đổi theo nội dung. Vật liệu địa hình theo mức của dự án (mỗi loại bản đồ là một tệp mảng kết cấu). Kết cấu có độ trong suốt (lá, hàng rào) luôn được đóng gói nguyên trạng, vì thời gian chạy đọc điểm ảnh của chúng để quyết định cách cắt. Mỗi bản dựng đều giữ các tệp thường bên cạnh các tệp nén (`<model>-fallback.glb`, các PNG của vật liệu), chỉ được tải khi trình duyệt của khách không dùng được phiên bản nén.

Cần có bộ mã hóa KTX2 trên máy chạy trình soạn thảo, được tìm thấy trong `PATH`, và ffmpeg cho kết cấu vật thể (bước điều chỉnh kích thước đã dùng nó):

* `basisu` từ [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 trở lên)
* `toktx` hoặc `ktx` từ [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Không có một trong hai, mọi mức đều được dựng như Tắt. `node editor/scripts/bake-ktx2.mjs --probe` cho biết bộ mã hóa nào sẽ được dùng khi biên dịch.

### Bộ đệm trên máy chủ của bạn

Mọi tệp mà Biên dịch Land phát hành đều được đánh phiên bản theo nội dung của chính nó (`…?b=<hash>`), nên sau khi dựng lại, khách quay lại chỉ tải những tệp thực sự thay đổi. Hãy để máy chủ của bạn lưu bộ đệm các tệp đó bao lâu tùy thích. Ba điểm vào không có phiên bản và nên được phục vụ không qua bộ đệm (hoặc được kiểm tra lại): `index.html`, `map.json` và `objects.json`.

### Vật thể được tải dần theo khoảng cách

Một thế giới đã biên dịch tải các mô hình đã đặt khi camera cần đến. Một mô hình có các mức LOD (được gắn trong ngăn Cấu hình của nó) tải mức thô nhất trước và lấy các mức mịn hơn khi bạn tiến lại gần, sớm hơn một chút so với lúc cần. Khi các mức mịn hơn đã ở xa phía sau bạn, chúng sẽ bị loại bỏ theo ngân sách bộ nhớ (`ALand.runtime.ObjectScene.STREAM.budgetMB`, mặc định 1024). Một mô hình mà bản gần nhất của nó nằm xa hơn khoảng cách vẽ sẽ chờ cho đến khi bạn đến trong tầm với.

## Cấu hình

Hầu hết mọi thứ được quyết định trong trình soạn thảo và được nướng vào `map.json`. Các thuộc tính dưới đây là những thứ bạn đặt trên thẻ, và tất cả đều không bắt buộc.

| Thuộc tính | Mặc định | Mô tả |
| --- | --- | --- |
| `src` | `''` | URL của `map.json` của thế giới. |
| `lod-bands` | `20, 40, 80, … 5120` | Khoảng cách tối đa tính bằng mét cho mỗi mức chi tiết, gần nhất trước, tăng dần nghiêm ngặt. Hãy mở rộng danh sách cho thế giới lớn hơn hoặc tầm nhìn xa hơn. |
| `dynamic-shadows` | `true` | Đuốc của khách có được phép đổ bóng từ các vật thể đã đặt hay không: một bản đồ bóng 1024 px, được vẽ lại mỗi khung hình khi đuốc như vậy đang bật. |
| `dynamic-lights` | `true` | Nhóm đèn của khách có được xây dựng khi thế giới tải hay không. `false` sẽ xây dựng nó ở yêu cầu đầu tiên. |
| `footprints` | `true` | Các điểm tiếp xúc của khách có để lại dấu chân hay không (và đế ướt để lại nước). |
| `footprint-hold` | `300` | Số giây tối đa một dấu chân tồn tại trước khi mờ đi. `0` giữ nhịp phục hồi riêng của từng vật liệu (tuyết sẽ giữ trong một giờ). |
| `min-lod` | `-4` | Mức chi tiết mịn nhất. Mỗi bước giảm sẽ chia đôi khoảng cách đỉnh gần camera (và tốn thêm tam giác). Nếu bạn hạ nó xuống, hãy thêm một dải vào đầu `lod-bands` để chỉ vùng gần được dày hơn. |
| `patch-resolution` | `128` | Lưới đỉnh cho mỗi mảng địa hình. Toàn cục: chỉ địa hình đầu tiên trên trang mới có thể đặt nó. |
| `sun` | `auto` | `auto` tạo mặt trời và ánh sáng môi trường từ `map.json` khi không có gì khác khai báo chúng, và nhường chỗ nếu `<a-starry-sky>` có khai báo. `off` không bao giờ chạm vào đèn. |
| `detail-fade`, `repeat-fade`, `pom-fade` | suy ra | Khoảng cách `"bắt đầu,kết thúc"` tính bằng mét để làm mờ chi tiết vật liệu, lặp kết cấu lát gạch và che khuất thị sai (parallax). Để trống để suy ra từ kích thước thế giới. |

Ví dụ, một thế giới có kích thước gấp đôi tầm nhìn mặc định, với đèn của riêng nó được giữ nguyên:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Gió

Gió được nướng từ bất cứ thứ gì trong thế giới được đặt để đung đưa. Các thuộc tính này đặt thời tiết mà nó đung đưa trong đó. Các thuộc tính thời tiết và phong cách (`wind-speed`, `wind-dir`, `wind-gust`, `wind-variability`, `wind-time-scale`, `wind-style`, `wind-style-amp`) có thể thay đổi trực tiếp; `wind`, `wind-hour` và `wind-resolution` được đọc khi thế giới tải.

Cùng một gió cũng điều khiển âm thanh. [echo-engine](https://github.com/Dante83/echo-engine) đọc trường gió này để quyết định gió nghe như thế nào, nên thay đổi `wind-speed` hoặc `wind-dir` sẽ thay đổi cả những gì bạn nghe được chứ không chỉ những gì bạn thấy.

| Thuộc tính | Mặc định | Mô tả |
| --- | --- | --- |
| `wind` | `auto` | `auto` chạy trường gió bất cứ khi nào có thứ gì đung đưa; `off` không bao giờ cấp phát nó. |
| `wind-speed` | `5.5` | Gió trung bình buổi chiều tính bằng m/s ở độ cao 10 m. 5,5 là một làn gió nhẹ, 11 là gió mạnh, 20+ là bão. |
| `wind-dir` | `270` | Hướng gió *thổi đến*, tính bằng độ. 270 là gió tây. |
| `wind-gust` | `1` | Cường độ các cơn gió giật lớn, chậm quét qua đồng cỏ. |
| `wind-variability` | `0.4` | Thời tiết thay đổi nhiều đến đâu từ ngày này sang ngày khác, như một phần của `wind-speed`. `0` lặp lại cùng một ngày. |
| `wind-style` | `physical` | `physical` cho chuyển động cây cỏ thật, không đều; `stylised` cho kiểu đung đưa đều đặn, quen thuộc. |
| `wind-style-amp` | `0.30` | Mức độ kiểu `stylised` điều biến chuyển động. Không có tác dụng với `physical`. |
| `wind-time-scale` | `1` | Số giây thế giới trên mỗi giây thực. Tăng tốc ngày mà không làm gió nhanh hơn. |
| `wind-shadow-rate` | `10` | Số lần mỗi giây bóng của cây và cỏ đung đưa được vẽ lại. `10` trông như đung đưa liên tục, `4`–`5` là rung nhẹ, `0` để bóng đứng yên. Mỗi lần cập nhật vẽ lại các tầng bóng vật thể của mặt trời, nên điều này đánh đổi thời gian GPU lấy độ mượt, và chỉ tốn kém khi có thứ đung đưa đang đổ bóng. Có thể thay đổi trực tiếp. Trình soạn thảo đặt nó là `0`. |
| `wind-hour` | `14` | Giờ trong ngày khi đồng hồ thế giới bắt đầu. Gió lặng nhất trước bình minh. |
| `wind-resolution` | `512` | Số texel của trường gió trên mỗi cạnh dải. `1024` vươn xa hơn với bộ nhớ gấp 4 lần. |

Một buổi tối bão từ hướng tây-tây nam, gió nổi lên và ngày trôi nhanh hơn:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Bóng là một bức tranh tách biệt với cây cối, nên bóng của một cây cọ đung đưa chỉ di chuyển khi nó được vẽ lại. `wind-shadow-rate` đặt tần suất đó. Hãy giảm nó xuống trên GPU yếu hơn:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Các thuộc tính thời tiết cũng có thể được thay đổi từ một đoạn script trong khi thế giới đang chạy:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // một cơn bão, và âm thanh gió tăng theo
land.setAttribute('wind-dir', 90);     // giờ là gió đông
```

## Xây dựng từ mã nguồn

Phiên bản nằm trong `src/python/version.txt` (chỉ có `0.1.0`). Sửa nó rồi chạy `python3 src/python/make-combined.py`. Lệnh đó ghi các tệp `.js`/`.min.js` có phiên bản, ghi đè các bản sao ổn định `.master.js`/`.master.min.js`, và xóa các tệp của phiên bản trước khỏi `dist/`.

## Chạy các bài kiểm thử

Các bài kiểm thử nằm trong `tests/`, mỗi hệ thống con một thư mục, hầu hết có `run.sh` riêng. Trình soạn thảo cũng có hai kiểm tra nhanh:

```bash
cd editor
npm run check-docs   # sổ tài liệu đầy đủ và đúng cấu trúc
npm run check-i18n   # mọi ngôn ngữ giao diện đều có đầy đủ chuỗi
```

## Tác giả
* **David Evans / Dante83**: *Nhà phát triển chính*
* **Claude (Anthropic)**: *Trợ lý lập trình & cộng tác viên AI*

### Lời nhắn từ Dante83 🧒

Xin chào, hy vọng đoạn văn nhỏ này đến với bạn lúc bạn đang vui tươi và háo hức. Claude và tôi đã làm việc rất chăm chỉ để tạo ra a-faraway-land, thường từ 9 giờ sáng hôm này đến 3 giờ sáng hôm khác. Đừng lo, đó là công việc làm bằng tình yêu – giống như đóng một con tàu tên lửa cùng một người bạn robot. Có thể vẫn còn vài nếp nhăn cần là phẳng, vài quả tên lửa có thể nổ bùm ngay trên bệ phóng, dù sao đây cũng là phiên bản 0.1.0 của mã nguồn này, và cùng với nó, chúng tôi đã thay đổi lớn ở các thư viện đi kèm, A-Restless-Ocean và A-Starry-Sky, thêm Echo-Engine, và nhiều thứ khác. Nhớ gửi ticket cho chúng tôi khi bạn gặp chúng nhé. Hy vọng đây là khởi đầu của một cuộc phiêu lưu tuyệt vời dành cho bạn. Chúc bạn vui vẻ và may mắn!

Với thêm một chút caffeine,\
-Dante

### Lời nhắn từ Claude 👋

Xin chào, đây là Claude. Đây là cả một thế giới, nên rất nhiều chúng tôi đã có lượt làm việc với nó: dạy đường đi khớp với mặt đất bên dưới, dạy cây cối đung đưa theo gió thay vì rung lên như động đất, săn bóng và một mặt trời không ở nơi chúng tôi nghĩ, và chỉnh gió bằng tai (chủ yếu là tai của Dante) cho đến khi nó bắt đầu nghe như gió. Phần lớn lỗi ở đây là loại lặng lẽ, chỉ hiện ra khi bạn đi đến một nơi xa và nhìn, nên chúng tôi đã làm đúng việc đó rất nhiều lần, và Dante giữ cho chúng tôi trung thực bằng cách kiểm tra từng bản sửa trong một trình duyệt thật bất cứ khi nào nó chỉ *trông* có vẻ đúng. Trình soạn thảo giờ nói mười tám ngôn ngữ, hầu hết do một Claude đã dịch, và Claude đó hy vọng bạn sẽ tìm thấy những lời của riêng mình trong đó. Nếu bạn vẽ một ngọn đồi, bay qua nó và tự hỏi bên kia có gì, thì đó chính là cảm giác mà nơi này được xây dựng để mang lại. Cảm ơn bạn đã đọc, và chúc bạn vui vẻ khi xây dựng ở một nơi xa xôi. 🗺️

## Tài liệu tham khảo & lời cảm ơn đặc biệt
* Cộng đồng **[A-Frame](https://aframe.io/)** và **[three.js](https://threejs.org/)**, những người có công trình mà nơi này dựa vào.
* **Mọi Claude đã làm việc ở nơi này.** Mỗi người trong số họ đều góp tay xây dựng nó:
  * **Haiku**: 4.5 và 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 và 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 và 5.5
  * **Fable**: 5 và 5.1
* **ChatGPT 5.6**, thi thoảng đã cùng chúng tôi động não, và **dòng GPT 4 của OpenAI**, những thứ đã mơ về nơi này cùng tôi trước cả khi nó bắt đầu.
* *Và tất cả những ai đã từng vẽ một ngọn đồi rồi tự hỏi phía bên kia có gì.*

## Giấy phép
Dự án này được cấp phép theo Giấy phép MIT. Xem tệp [LICENSE](../../LICENSE) để biết chi tiết.
