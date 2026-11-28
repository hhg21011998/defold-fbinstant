# Facebook Instant Games (fbinstant)

Module này nối game Defold (bản HTML5) với **Facebook Instant Games SDK 8.0**. Nó lo các việc:
- khởi động game trên Facebook;
- quảng cáo interstitial, rewarded và banner;
- lưu dữ liệu người chơi trên Facebook;
- Share và mời bạn chơi.

Module **tách hẳn khỏi game**:
- Không `require` code nào của game.
- Không biết GA4 (`ga4/`) hay PlayInstant (`playinstant/`).
- Phần riêng của từng game (ảnh thẻ chia sẻ, chữ, analytics) đi vào qua tham số Lua và cấu hình trang HTML.

Vì vậy có thể chép thư mục này sang game khác, hoặc biến nó thành Defold library (dependency). Module không có thanh toán (payments).

| File | Vai trò |
|---|---|
| `fbinstant.lua` | API cho Lua |
| `bridge.lua` | Client: gửi request sang JavaScript, nhận kết quả trong `update` của script gọi |
| `bundle/web/fbinstant_bridge.js` | Phần chạy trong trình duyệt: nạp SDK, khởi động, hàng đợi request, quảng cáo, log |

```text
Lua của game → fbinstant.fbinstant → fbinstant.bridge ─ html5.run ─→ fbinstant_bridge.js → FBInstant SDK 8.0
```

Trên desktop, mọi request trả lỗi `UNSUPPORTED_PLATFORM`. Bản HTML5 có `enabled = 0` cũng vậy: trang không tải SDK Facebook.

## Gắn vào một game

1. **`game.project`**: thêm mục cấu hình, và thêm thư mục bundle vào Bundle Resources.
   ```ini
   [facebook]
   enabled = 1                 # 0 = HTML5 thường, không tải SDK Facebook
   log_enabled = 1             # 0 = không in log ra Console (lịch sử vẫn giữ)
   interstitial_placement_id = <APP_ID>_<PLACEMENT_ID>
   rewarded_placement_id = <APP_ID>_<PLACEMENT_ID>
   banner_placement_id = <APP_ID>_<PLACEMENT_ID>

   [project]
   bundle_resources = /fbinstant/bundle   # thêm vào danh sách sẵn có, cách nhau bằng dấu phẩy
   ```
   Mỗi game tự có `fbapp-config.json` trong thư mục `web/` của bundle riêng của nó. File này khai báo `custom_update_templates` cho `invite_friend`.
2. **Trang HTML** (file `htmlfile` trong mục HTML5 của `game.project`):
   ```html
   <script>
       window.FBInstantConfig = {
           enabled: Number("{{facebook.enabled}}") === 1,
           logEnabled: "{{facebook.log_enabled}}" !== "0",
           placements: {
               interstitial: "{{facebook.interstitial_placement_id}}",
               rewarded: "{{facebook.rewarded_placement_id}}",
               banner: "{{facebook.banner_placement_id}}"
           }
           // Tuỳ chọn: ads, failureText, renderImage, onStarted, onAdShown (bảng bên dưới).
       };
   </script>
   <script src="fbinstant_bridge.js"></script>
   <script src="dmloader.js"></script>
   <script>
       // Phần trăm tải thật của Defold hiện trên màn loading của Facebook.
       CUSTOM_PARAMETERS.update_progress = function(value) { FBInstantBridge.progress(value); };
       FBInstantBridge.boot().then(function() {
           return EngineLoader.load("canvas", "{{exe-name}}");
       }).catch(function(cause) {
           FBInstantBridge.showFailure(cause);
       });
   </script>
   ```
   Defold tự thay các `{{...}}` bằng giá trị trong `game.project` khi đóng gói. Không sửa `index.html` sinh ra trong build.
3. **Lua**:
   ```lua
   local fbinstant = require "fbinstant.fbinstant"

   -- Màn loading, một lần sau khi collection khởi động đã init:
   if fbinstant.environment() == "facebook_pending" then
       self.facebook = fbinstant.new()
       fbinstant.start(self.facebook, function(result)
           -- result.ok: vào game. result.data.player_id: ID người chơi (nếu có).
       end)
   end

   -- Mỗi script dùng Facebook tự tạo client và cập nhật nó:
   self.facebook = fbinstant.new()      -- trong init
   self.facebook:update(dt)             -- trong update: callback chạy ở đây
   self.facebook:close()                -- trong final: huỷ callback còn chờ
   ```

## Cấu hình trang (`window.FBInstantConfig`)

| Trường | Ý nghĩa |
|---|---|
| `enabled` | `true`: bản cho Facebook. Khởi tạo lỗi thì hiện mã lỗi và nút tải lại |
| `logEnabled` | `false`: không in log ra Console. Lịch sử log vẫn giữ |
| `placements` | Placement ID của `interstitial`, `rewarded`, `banner`, dạng `số_số` |
| `ads` | Lịch quảng cáo, xem mục [Lịch quảng cáo](#lịch-quảng-cáo). Bỏ trống thì dùng giá trị mặc định |
| `failureText` | `{message, retry}`: chữ trên màn lỗi khởi động. `{code}` trong `message` được thay bằng mã lỗi. Mặc định là tiếng Anh |
| `renderImage(image)` | Vẽ ảnh cho `share`/`invite_friend` khi Lua truyền một table thay cho ảnh có sẵn. Trả về PNG data URL, hoặc promise của nó, trong 10 giây |
| `onStarted(info)` | Gọi một lần sau khi Facebook khởi động game. `info` = `{environment, sdk_version, player_id, entry_point_known, acquisition}` |
| `onAdShown(kind)` | Một quảng cáo vừa hiện: `interstitial`, `rewarded` (kể cả khi người chơi đóng sớm) hoặc `banner`. Dùng cho analytics |

Hook bị lỗi chỉ ghi log `hook_failed`, không làm hỏng việc đang chạy của module.

## Các hàm Lua

Mọi hàm request nhận `client` (từ `fbinstant.new()`) và `callback`. Callback nhận `{ok = true, data = ...}` hoặc `{ok = false, error = {code = "..."}}`. Callback chỉ chạy trong `client:update` và chạy đúng một lần. Request chờ tối đa 65 giây (bên JavaScript 60 giây).

| Hàm | Dữ liệu trả về / ghi chú |
|---|---|
| `new()`, `client:update(dt)`, `client:close()` | Client của từng script |
| `environment()` | `desktop`, `browser`, `facebook_pending` (chưa start) hoặc `facebook` |
| `start(client, cb)` | `{environment, sdk_version, player_id, acquisition}`. Gọi một lần ở màn loading |
| `start_ad_flow(client, cb)` | Bắt đầu tự tải quảng cáo theo lịch |
| `show_interstitial_if_ready(client, cb)` | `{shown}`. Lúc nghỉ tự nhiên của game: chỉ hiện nếu đã tải xong và đã qua khoảng chờ |
| `preload_ad(client, kind, cb)` | `{available}`. `kind` = `interstitial` hoặc `rewarded` |
| `ad_available(client, kind, cb)` | `{available}`; banner có thêm `{visible}` |
| `show_ad(client, kind, cb)` | `{shown, reward_confirmed, reward_id}` |
| `show_banner(client, cb)`, `hide_banner(client, cb)` | `{visible}` |
| `share(client, {text, image}, cb)` | `{}`. Mở hộp thoại Share. Đóng hộp thoại không tính là lỗi |
| `invite_friend(client, {text, cta, template, image}, cb, timeout)` | `{invited}`. Xem [Share và mời bạn](#share-và-mời-bạn) |
| `get_player(client, cb)` | `{id, platform, sdk_version}`. Tên/avatar để trống (`profile_error = PROFILE_API_UNVERIFIED`) |
| `get_entry_point(client, cb)` | `{name, data, context_id, context_type}` |
| `load_data(client, keys, cb)` | Dữ liệu người chơi theo key |
| `save_data(client, data, cb)` | `{saved = true}` sau khi set **và** flush xong |
| `png_data_url(path)` | Ảnh PNG trong custom resources thành data URL (có cache); `nil` nếu không có |
| `log(level, event, {code = ...})`, `export_logs()` | Log riêng, xem mục [Log](#log) |

## Lịch quảng cáo

`start_ad_flow` tải từng loại quảng cáo sau một khoảng chờ. Mặc định: banner giây 1, interstitial giây 2, rewarded giây 3. Banner hiện ngay khi tải xong và giữ đến hết phiên. Game đặt lịch riêng trong `FBInstantConfig.ads` (đơn vị mili giây):

```js
ads: {
    initialDelayMs: {banner: 1000, interstitial: 2000, rewarded: 3000}, // loại nào bỏ đi thì không tự tải
    interstitialGapMs: 45000,            // sau một interstitial, chờ bấy lâu mới được hiện cái tiếp theo
    interstitialAfterRewardedMs: 20000,  // mỗi lần thử rewarded chặn interstitial bấy lâu
    retryMs: 45000                       // tải lại sau lỗi tạm thời (ADS_NO_FILL...) hoặc lần hiện bị lỗi
}
```

- Sau mỗi lần hiện, module tải ngay quảng cáo tiếp theo. Quảng cáo đã tải được giữ đến khi dùng.
- Mỗi lúc chỉ một quảng cáo toàn màn hình (hoặc hộp thoại Share/mời bạn) được mở. Yêu cầu thứ hai nhận `UI_BUSY`.
- **Rewarded**: thưởng chỉ được xác nhận khi `showAsync` của SDK hoàn tất. Người chơi đóng sớm, timeout hoặc đóng client đều không có thưởng. `reward_id` phân biệt từng lượt xem trong phiên, để game không cấp thưởng hai lần. Nó không phải bằng chứng cho server.
- **Banner**: `loadBannerAdAsync` vừa tải vừa hiện, ở vị trí mặc định phía dưới của SDK. Game phải tự chừa chỗ. Gọi show/hide lặp lại không gọi SDK thêm. Nếu client đóng khi banner đang tải, module cố ẩn banner khi SDK trả về.
- Nếu SDK không bao giờ trả lời, callback vẫn timeout để game đi tiếp. Khoá UI giữ đến khi SDK kết thúc hoặc trang được tải lại.

## Share và mời bạn

Tham số `image` có hai dạng:
- **PNG data URL** (ví dụ `fbinstant.png_data_url("/my_card.png")`): gửi thẳng cho Facebook.
- **Table** mô tả ảnh (ví dụ `{score = 120, ...}`): module gọi `FBInstantConfig.renderImage(table)` của trang để vẽ, rồi gửi ảnh vẽ ra. Cách này để game tự vẽ thẻ bằng canvas, ví dụ ghép avatar và điểm.

Module kiểm tra SDK có hỗ trợ API trước khi vẽ. Giới hạn: `text` tối đa 300 ký tự, `cta` tối đa 40 ký tự.

`invite_friend` chạy theo thứ tự sau:
1. Mời một người bạn ngẫu nhiên đã chơi game (`context.createAsync`).
2. Nếu người chơi từ chối hoặc không có ai, mở danh sách bạn (`context.chooseAsync`). Huỷ danh sách thì trả `{invited = false}`.
3. Gửi ảnh vào cuộc trò chuyện bằng `updateAsync` với template `template`. Template phải có trong `custom_update_templates` của `fbapp-config.json`.

Người chơi trả lời hộp thoại Facebook nên request này chờ lâu hơn: bên JavaScript 295 giây; bên Lua theo `timeout` game truyền vào (giây).

## Log

```lua
fbinstant.log("warn", "rewarded_failed", {code = "ADS_NO_FILL"})
print(fbinstant.export_logs())
```

Trong trình duyệt, mở **F12 → Console** và lọc `[FBInstant]`, hoặc gõ `console.log(FBInstantBridge.exportLogs())`.
- Lịch sử giữ 100 dòng trong bộ nhớ và mất khi tải lại trang. Muốn giữ qua lần tải lại thì bật **Preserve log** trong Console.
- Mỗi request có log bắt đầu/kết thúc gồm request ID, operation, mã lỗi và thời gian chạy.
- Log chỉ ghi tên sự kiện và một số trường cho phép (`code`, `operation`...). Không bao giờ ghi payload, ID/tên người chơi, token, placement ID, ảnh hay nội dung exception của SDK.
- Trên desktop, log in ra Console của Defold.

Các mã lỗi thường gặp:
- `UNSUPPORTED_PLATFORM`: không phải bản Facebook.
- `UNSUPPORTED_API`: SDK không hỗ trợ API này.
- `SDK_UNAVAILABLE`, `SDK_VERSION_MISMATCH`: không tải được SDK, hoặc sai phiên bản.
- `NOT_STARTED`: chưa gọi `start`.
- `TIMEOUT`: hết thời gian chờ.
- `PLACEMENT_NOT_CONFIGURED`: thiếu placement ID.
- `ADS_NOT_LOADED`, `AD_BUSY`, `UI_BUSY`: quảng cáo chưa tải, đang bận, hoặc có hộp thoại khác đang mở.
- `INVALID_ARGUMENT`: tham số sai.
- `IMAGE_RENDERER_MISSING`, `IMAGE_RENDER_FAILED`: trang thiếu `renderImage`, hoặc vẽ ảnh lỗi.
- Mã của SDK như `ADS_NO_FILL`, `USER_INPUT`, `RATE_LIMITED`.

Không coi lỗi quảng cáo là lỗi của vòng chơi, và không cấp thưởng khi quảng cáo thất bại.

## Kiểm tra trên Facebook

Test tự động chỉ dùng SDK giả lập. Trước khi phát hành phải thử trong ứng dụng Facebook thật:
- khởi động và loading, danh sách API được hỗ trợ;
- đọc/ghi dữ liệu người chơi;
- cả ba placement, trường hợp không có quảng cáo (no-fill);
- đóng rewarded giữa chừng, xem hết rewarded và nhận đúng một lần thưởng;
- Share và mời bạn;
- mất mạng;
- banner che nút hoặc tràn safe area trên máy thật.

Quyền, điều kiện tài khoản/quốc gia và phê duyệt kiếm tiền phải xem trong Meta Dashboard. Việc module kiểm tra API không thay được phê duyệt của Meta.

## Biến thành Defold library (dependency)

Làm giống `playinstant/README.md`:
1. Tạo một dự án Defold riêng chứa thư mục `fbinstant/` này. Trong `game.project` của dự án đó thêm:
   ```ini
   [library]
   include_dirs = fbinstant
   ```
2. Đưa dự án lên GitHub. Link zip của một tag là địa chỉ dependency.
3. Trong game: xoá thư mục `fbinstant/`, thêm link vào **game.project ▸ Project ▸ Dependencies**, rồi chọn **Project ▸ Fetch Libraries**.

`require "fbinstant.fbinstant"` và `/fbinstant/bundle` vẫn đúng đường dẫn. Mục `[facebook]`, trang HTML, `fbapp-config.json` và các hook vẫn là việc của từng game.

## Test

- `tests/fbinstant_bridge.test.cjs`: phần JavaScript, với SDK giả lập.
- `tests/fbinstant_lua.test.lua`: phần Lua.
- `tests/modules_independent.test.cjs`: module không `require` và không nhắc tới code của game.
- `tests/html5_smoke.cjs` (chạy qua `tests\run_all.ps1 -Html5`): bản HTML5 thật trong khung Facebook giả lập.

## Nguồn

- [HTML5 API của Defold](https://defold.com/llms/apis/html5-lua.md): `html5.run`.
- [HTML5 manual](https://defold.com/llms/manuals/html5.md): template trang, `update_progress`.
- [Bundle resources](https://defold.com/manuals/project-settings/): thư mục `web`.
- [SDK 8.0 của Meta](https://connect.facebook.net/en_US/fbinstant.8.0.js) và [plugin Unity chính thức](https://github.com/meta/meta-instant-games-unity-plugin), dùng để đối chiếu API quảng cáo, banner và `AdInstance.showAsync`.
- [JavaScript reference SDK 8.0](https://developers.facebook.com/docs/games/instant-games/sdk/fbinstant8.0/). Trang này từng trả HTTP 429 khi kiểm tra, nên các giới hạn quyền và thị trường chưa xác minh đủ.
