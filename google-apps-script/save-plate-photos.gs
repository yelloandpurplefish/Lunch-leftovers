/**
 * 餐盤照片存檔 —— Google Apps Script 網頁應用程式
 * ==================================================================
 *
 * 收後端送來的餐盤照片，依辨識結果存進 Google 雲端硬碟的四個資料夾：
 *
 *   餐盤照片/
 *     1_光盤/
 *     2_剩一點/
 *     3_剩不少/
 *     4_剩一半以上/
 *
 * ## 為什麼自己一份、不和試算表的指令碼放在一起
 *
 * 這支需要整個雲端硬碟的讀寫權限，名冊與菜單那兩支只需要讀自己那張表。
 * 分開部署、各用各的密鑰，其中一把外洩時不會連帶影響另外兩支。
 *
 * ## 檔名不放姓名、學號、班級、座號
 *
 *   2027-01-02_剩15%_信心93%_ab12cd34.jpg
 *
 * 照片是未成年學生的資料。檔名只留日期、辨識結果和一段亂碼，
 * 資料夾被別人看到時也認不出是誰的餐盤。
 *
 * ## 部署步驟
 *
 *  1. 用要存放照片的 Google 帳號開 https://script.google.com → 新專案，貼上這份檔案並儲存
 *  2. （選用）想存在自己準備好的資料夾：專案設定 → 指令碼屬性 →
 *     ROOT_FOLDER_ID = 資料夾網址 /folders/ 後面那一串
 *     不設的話，下一步會在「我的雲端硬碟」建一個「餐盤照片」
 *  3. 編輯器上方選 setup → 執行，並同意授權
 *     會建好四個資料夾，並產生密鑰 PHOTO_TOKEN（在指令碼屬性裡看）
 *  4. 選 testSave → 執行：四個資料夾各多一張綠色小圖就是成功，看完可以刪掉
 *  5. 部署 → 新增部署作業 → 網頁應用程式
 *       執行身分：我　／　誰可以存取：任何人
 *       （後端是機器，沒有 Google 帳號可登入；安全性由密鑰負責）
 *  6. 用無痕視窗開部署網址，看到 {"ok":true,...} 就是通了
 *  7. 把網址與密鑰填進後端 .env，重新啟動後端：
 *       PLATE_PHOTO_URL=https://script.google.com/macros/s/AKfy..../exec
 *       PLATE_PHOTO_TOKEN=（與 PHOTO_TOKEN 相同）
 *     之後學生第一次拍餐盤前會先問可不可以存，同意的才會送過來
 *
 * 之後改了程式：部署 → 管理部署作業 → 編輯 → 版本選「新版本」，網址不會變。
 *
 * ## 後端送來的內容（backend/lib/platePhotos.js，POST，JSON）
 *
 *   {
 *     "token":       "與 PHOTO_TOKEN 相同",
 *     "date":        "2027-01-02",
 *     "level":       "clean | little | half | most",
 *     "leftoverPct": 15,
 *     "confidence":  0.93,            選填，0–1
 *     "image":       "base64 或 data URL（JPEG、PNG、WebP，上限 3 MB）"
 *   }
 *
 * 回應 { ok: true, folder, name } 或 { ok: false, error }。
 * Apps Script 不論成敗都回 HTTP 200，要看的是 ok；回應會先 302 轉址，要跟著走。
 */

/** level 是後端 config/schema.js 裡 PLATE.tiers 的代號；前面的數字是為了讓資料夾照順序排。 */
var LEVEL_FOLDERS = {
  clean: '1_光盤',
  little: '2_剩一點',
  half: '3_剩不少',
  most: '4_剩一半以上'
};

var ROOT_NAME = '餐盤照片';

/** 和後端 PLATE.maxImageBytes 一致。 */
var MAX_IMAGE_BYTES = 3 * 1024 * 1024;

// ── 第一次設定：在編輯器裡手動執行 ────────────────────────────────

/**
 * 建好資料夾並記住它們的 ID。重複執行是安全的：已經有的會沿用，不會多建一份。
 *
 * 記 ID 而不是每次用名稱找：之後在雲端硬碟改資料夾名稱或搬位置，照片都還是存得進去。
 */
function setup() {
  var props = PropertiesService.getScriptProperties();

  var rootId = props.getProperty('ROOT_FOLDER_ID');
  var root = rootId ? DriveApp.getFolderById(rootId) : DriveApp.createFolder(ROOT_NAME);
  if (root.isTrashed()) {
    throw new Error('ROOT_FOLDER_ID 指到的資料夾在垃圾桶裡：請還原它，或刪掉這個指令碼屬性再執行一次');
  }
  props.setProperty('ROOT_FOLDER_ID', root.getId());

  for (var level in LEVEL_FOLDERS) {
    var folder = childFolder_(root, LEVEL_FOLDERS[level], props.getProperty(folderKey_(level)));
    props.setProperty(folderKey_(level), folder.getId());
  }

  if (!props.getProperty('PHOTO_TOKEN')) {
    props.setProperty('PHOTO_TOKEN', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  }

  console.log('完成。照片會存在：' + root.getUrl());
  console.log('密鑰在 專案設定 → 指令碼屬性 → PHOTO_TOKEN（不要貼到公開的地方）');
}

/** 每一級各存一張綠色小圖，走的是和正式收件完全相同的流程。 */
function testSave() {
  var token = PropertiesService.getScriptProperties().getProperty('PHOTO_TOKEN');
  var samples = { clean: 0, little: 15, half: 35, most: 75 };
  for (var level in samples) {
    var res = JSON.parse(doPost({
      postData: {
        contents: JSON.stringify({
          token: token,
          date: Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'),
          level: level,
          leftoverPct: samples[level],
          image: TEST_IMAGE
        })
      }
    }).getContent());
    if (!res.ok) throw new Error(level + '：' + res.error);
    console.log('已存 ' + res.folder + '/' + res.name);
  }
}

var TEST_IMAGE = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAT0lEQVR42u3PQQkAAAgEsEtkHUNZ2gi+hcEKLDX9WgQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQELgupWwEAVpH8LgAAAABJRU5ErkJggg==';

// ── 對外：後端送照片來 ────────────────────────────────────────────

/** 只用來確認部署成功，不透露任何資料。 */
function doGet() {
  return json({ ok: true, service: 'plate-photos' });
}

function doPost(e) {
  try {
    var props = PropertiesService.getScriptProperties();
    var expected = props.getProperty('PHOTO_TOKEN');
    if (!expected) return json({ ok: false, error: '還沒執行過 setup' });

    var body = parse_(e);
    if (!body) return json({ ok: false, error: '內容不是 JSON' });
    if (String(body.token || '') !== expected) return json({ ok: false, error: '未授權' });

    var level = String(body.level || '');
    if (!LEVEL_FOLDERS.hasOwnProperty(level)) return json({ ok: false, error: '不認得的 level：' + level });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.date || ''))) {
      return json({ ok: false, error: 'date 需為 YYYY-MM-DD' });
    }
    var pct = body.leftoverPct;
    if (typeof pct !== 'number' || !(pct >= 0 && pct <= 100)) {
      return json({ ok: false, error: 'leftoverPct 需為 0–100 的數字' });
    }

    var image = decodeImage_(body.image);
    if (image.error) return json({ ok: false, error: image.error });

    var folderId = props.getProperty(folderKey_(level));
    if (!folderId) return json({ ok: false, error: '還沒執行過 setup' });
    var folder = DriveApp.getFolderById(folderId);
    // 垃圾桶裡的資料夾照樣寫得進去，但 30 天後會連照片一起消失，所以要擋下來
    if (folder.isTrashed()) return json({ ok: false, error: '資料夾在垃圾桶裡，請還原或重新執行 setup' });

    var name = fileName_(body.date, pct, body.confidence, image.ext);
    folder.createFile(Utilities.newBlob(image.bytes, image.mime, name));
    return json({ ok: true, folder: LEVEL_FOLDERS[level], name: name });
  } catch (err) {
    return json({ ok: false, error: String((err && err.message) || err) });
  }
}

// ── 內部 ──────────────────────────────────────────────────────────

function folderKey_(level) { return 'FOLDER_ID_' + level; }

/** 記住的 ID 還能用就用它；不行才依名稱找，再沒有就建一個。 */
function childFolder_(root, name, savedId) {
  if (savedId) {
    try {
      var saved = DriveApp.getFolderById(savedId);
      if (!saved.isTrashed()) return saved;
    } catch (err) {
      // 已經永久刪除，往下重新找
    }
  }
  var found = root.getFoldersByName(name);
  while (found.hasNext()) {
    var f = found.next();
    if (!f.isTrashed()) return f;
  }
  return root.createFolder(name);
}

function parse_(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    return body && typeof body === 'object' ? body : null;
  } catch (err) {
    return null;
  }
}

/** base64 → 位元組。型別看檔頭決定，不採信對方宣稱的類型。 */
function decodeImage_(raw) {
  if (typeof raw !== 'string' || !raw) return { error: '沒有照片' };
  var base64 = raw.replace(/^data:[^;,]*;base64,/, '');
  // 先用長度估算，太大的就不必真的解碼
  if (Math.floor(base64.length * 3 / 4) > MAX_IMAGE_BYTES + 2) return { error: '照片超過 3 MB' };

  var bytes;
  try {
    bytes = Utilities.base64Decode(base64);
  } catch (err) {
    return { error: '照片不是正確的 base64' };
  }
  var type = imageType_(bytes);
  if (!type) return { error: '只接受 JPEG、PNG 或 WebP' };
  return { bytes: bytes, mime: type.mime, ext: type.ext };
}

/** Apps Script 的位元組是有號的（-128～127），比對前先轉成 0～255。 */
function imageType_(bytes) {
  function startsWith(at, expected) {
    if (bytes.length < at + expected.length) return false;
    for (var i = 0; i < expected.length; i++) {
      if ((bytes[at + i] & 0xff) !== expected[i]) return false;
    }
    return true;
  }
  if (startsWith(0, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (startsWith(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: 'png' };
  if (startsWith(0, [0x52, 0x49, 0x46, 0x46]) && startsWith(8, [0x57, 0x45, 0x42, 0x50])) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function fileName_(date, pct, confidence, ext) {
  var parts = [date, '剩' + Math.round(pct) + '%'];
  if (typeof confidence === 'number' && confidence >= 0 && confidence <= 1) {
    parts.push('信心' + Math.round(confidence * 100) + '%');
  }
  parts.push(Utilities.getUuid().slice(0, 8));
  return parts.join('_') + '.' + ext;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
