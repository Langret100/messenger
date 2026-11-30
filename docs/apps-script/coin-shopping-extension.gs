/*************************************************
 * coin.gs용 서버 상품·구매 확장
 *
 * 저장 위치
 * - 사용자별 보유 코인: 기존 "보상" 시트
 * - 상품 이름/가격/설명: Apps Script의 Script Properties
 * - 중복 차감 방지 이력: "구매로그" 시트
 *************************************************/

const SHOP_REWARD_SHEET_NAME = "보상";
const SHOP_COL_REWARD_USER_ID = 1;
const SHOP_COL_REWARD_USERNAME = 2;
const SHOP_COL_REWARD_COIN = 3;
const SHOP_COL_REWARD_URL = 4;
const SHOP_CATALOG_LEGACY_PROPERTY = "SHOP_CATALOG_JSON";
const SHOP_PRODUCT_PROPERTY_PREFIX = "SHOP_PRODUCT_";
const SHOP_ADMIN_CODE_PROPERTY = "MINITALK_ADMIN_CODE";
const SHOP_MANAGER_CODE_PROPERTY = "MINITALK_SHOP_MANAGER_CODE";
const MOARU_KNOWN_USER_CACHE_PREFIX = "moaru-known-user-v1-";
const SHOP_PURCHASE_LOG_SHEET = "구매로그";
const MOARU_SHOP_INVENTORY_SHEET = "모아루_쇼핑보관함";
const MOARU_SHOP_INVENTORY_HEADERS = ["inventory_id","owner_id","product_id","name","description","price","purchase_key","purchased_at","created_at","gifted_by","gifted_by_nickname","gifted_at","delivery_status","delivery_requested_at","delivery_shipping_at","delivery_completed_at","delivery_cancelled_at","delivery_handled_by","used_at"];
const SHOP_ADMIN_TOKEN_SECONDS = 21600; // 6시간
const SHOP_PRODUCT_MAX_BYTES = 8500;
const SHOP_IMAGE_MAX_CHARS = 7200;
const SHOP_RANDOM_PURCHASE_PRICE = 3;
const SHOP_INVENTORY_PROPERTY_PREFIX = "MOARU_SHOP_INV_";
const MOARU_COMMAND_PROPERTY_PREFIX = "MOARU_COMMANDS_";
const SHOP_PURCHASE_OWNER_PROPERTY_PREFIX = "MOARU_PURCHASE_OWNER_";
const MOARU_COMMAND_LIMIT = 30;
const MOARU_COMMAND_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30일 지난 전달 대기 명령 정리
const MOARU_SHOP_COMPLETED_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 배송완료 상품은 사용자 화면 보존기간과 맞춰 7일 후 정리
const MOARU_SHOP_RECEIPT_TTL_MS = 2 * 24 * 60 * 60 * 1000; // 선물/배송 중복방지 영수증은 48시간 보존
const MOARU_TASK_PROPERTY_PREFIX = "MOARU_TASK_";
const MOARU_TASK_ASSIGN_REQUEST_PREFIX = "MOARU_TASK_ASSIGN_REQUEST_";
const MOARU_TASK_BACKUP_RECEIPT_PREFIX = "MOARU_TASK_BACKUP_RECEIPT_";
const MOARU_ADMIN_COIN_REQUEST_PREFIX = "MOARU_ADMIN_COIN_REQUEST_";
const MOARU_SHOP_GIFT_REQUEST_PREFIX = "MOARU_SHOP_GIFT_REQUEST_";
const MOARU_SHOP_DELIVERY_REQUEST_PREFIX = "MOARU_SHOP_DELIVERY_REQUEST_";
const MOARU_TASK_BACKUP_SHEET = "모아루_과제백업";
const MOARU_TASK_IMAGE_MAX_CHARS = 6500;
const MOARU_TASK_COMPLETED_TTL_MS = 2 * 24 * 60 * 60 * 1000;
const MOARU_TASK_MAX_COUNT = 300;
const MOARU_TASK_MAX_TOTAL_CHARS = 430000;
const MOARU_TASK_MAX_ITEM_CHARS = 8500;
const MOARU_TASK_BACKUP_HEADERS = ["event", "task_id", "user_id", "nickname", "title", "reward_coin", "status", "answer_excerpt", "has_image", "feedback", "updated_at", "actor", "backup_at"];

/**
 * 최초 1회만 Apps Script 편집기에서 직접 실행합니다.
 * 실행 후 고유 코드 문자열이 소스에 남지 않게 이 함수 전체를 삭제해도 됩니다.
 */
function setupMiniTalkAdminCodeOnce() {
  throw new Error("프로젝트 설정 > 스크립트 속성에서 MINITALK_ADMIN_CODE를 직접 설정하세요. 관리자 코드는 소스에 적지 않습니다.");
}

function shopJson_(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}

/** 신규 guest-* 계정과 로그인 시트에 남은 구형 "게스트####" 계정을 같은 게스트로 판정합니다. */
function isMoaruGuestIdentity_(userId, username, nickname) {
  const id = String(userId || "").trim();
  const login = String(username || "").trim();
  const name = String(nickname || "").trim();
  return /^guest-/i.test(id) || /^guest$/i.test(login) || /^(?:게스트|guest)\s*\d*$/i.test(name);
}

/**
 * 회원가입 직후 보상 시트에 코인 계정을 0으로 생성합니다.
 * 기존 coin.gs의 getRewardUserData_가 새 행을 읽을 수 있는지까지 확인하며,
 * 인식하지 못하는 시트 구조라면 방금 추가한 행을 제거해 손상을 막습니다.
 */
function ensureMoaruCoinAccount_(account) {
  const userId = String(account && account.userId || "").trim(), username = String(account && account.username || "").trim(), nickname = String(account && account.nickname || "").trim();
  if (!userId || isMoaruGuestIdentity_(userId, username, nickname) || !username) return { ok: false, error: "INVALID_REWARD_USER" };
  const existing = getRewardUserData_(userId);
  if (existing) return { ok: true, created: false, coin: parseInt(existing.coin, 10) || 0 };
  const sheet = getSheet_("보상"), headers = sheet.getRange(1, 1, 1, 4).getValues()[0].map(String);
  if (headers[0] !== "user_id" || headers[1] !== "username" || headers[2] !== "coin" || headers[3] !== "url") return { ok: false, error: "REWARD_SHEET_SCHEMA_UNSUPPORTED" };
  const managerBaseUrl = typeof COIN_MANUAL_WEB_APP_URL !== "undefined" && COIN_MANUAL_WEB_APP_URL ? COIN_MANUAL_WEB_APP_URL : (typeof MANUAL_WEB_APP_URL !== "undefined" ? MANUAL_WEB_APP_URL : "");
  const url = managerBaseUrl ? managerBaseUrl + "?user_id=" + encodeURIComponent(userId) : "";
  sheet.appendRow([userId, username, 0, url]);const insertedRow = sheet.getLastRow(), created = getRewardUserData_(userId);
  if (created) {
    try {
      if (typeof moaruEconomyCreateFirebaseUser_ === "function") {
        moaruEconomyCreateFirebaseUser_({ userId: userId, username: username, coin: 0 });
      }
    } catch (syncError) {
      // 회원가입 성공 자체는 Firebase 미러 실패로 롤백하지 않습니다. 다음 코인 접근 시 지연 생성됩니다.
      console.error("ECONOMY_ACCOUNT_MIRROR_FAILED", userId, syncError);
    }
    return { ok: true, created: true, coin: 0 };
  }
  try { if (String(sheet.getRange(insertedRow, SHOP_COL_REWARD_USER_ID).getValue() || "").trim() === userId) sheet.deleteRow(insertedRow); } catch (rollbackError) { console.error("REWARD_ACCOUNT_ROLLBACK_FAILED", userId, rollbackError); }
  return { ok: false, error: "REWARD_ACCOUNT_INIT_FAILED" };
}

const MOARU_SHOP_CATALOG_DATA_CACHE = "moaru-shop-catalog-data-v3";
function clearShopCatalogCaches_() {
  try { const cache = CacheService.getScriptCache();cache.remove(MOARU_SHOP_CATALOG_DATA_CACHE);cache.remove("moaru-shop-catalog-v2"); } catch (error) {}
}
function readShopCatalog_() {
  const cache = CacheService.getScriptCache();
  try {
    const cached = cache.get(MOARU_SHOP_CATALOG_DATA_CACHE);
    if (cached) { const parsed = JSON.parse(cached);if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; }
  } catch (error) {}
  // 상품 데이터가 바뀌지 않은 동안에는 Script Properties 전체를 매 쇼핑 요청마다 다시 훑지 않습니다.
  // 실제 상품 저장/삭제/재고 변경 시 clearShopCatalogCaches_()가 즉시 무효화합니다.
  const properties = PropertiesService.getScriptProperties();
  const values = properties.getProperties();
  const catalog = {};
  const legacyRaw = values[SHOP_CATALOG_LEGACY_PROPERTY];
  try {
    const legacy = legacyRaw ? JSON.parse(legacyRaw) : {};
    if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) Object.assign(catalog, legacy);
  } catch (error) {
    console.error("INVALID_LEGACY_SHOP_CATALOG", error);
  }
  Object.keys(values).forEach(function (key) {
    if (key.indexOf(SHOP_PRODUCT_PROPERTY_PREFIX) !== 0) return;
    try {
      const product = JSON.parse(values[key]);
      if (product && product.id) catalog[product.id] = product;
    } catch (error) {
      console.error("INVALID_SHOP_PRODUCT", key, error);
    }
  });
  try { const raw = JSON.stringify(catalog);if (raw.length < 95000) cache.put(MOARU_SHOP_CATALOG_DATA_CACHE, raw, 120); } catch (error) {}
  return catalog;
}

function shopProductPropertyKey_(productId) {
  return SHOP_PRODUCT_PROPERTY_PREFIX + String(productId || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 80);
}

function removeLegacyShopProduct_(productId) {
  const properties = PropertiesService.getScriptProperties();
  const raw = properties.getProperty(SHOP_CATALOG_LEGACY_PROPERTY);
  if (!raw) return;
  try {
    const catalog = JSON.parse(raw) || {};
    delete catalog[productId];
    if (Object.keys(catalog).length) properties.setProperty(SHOP_CATALOG_LEGACY_PROPERTY, JSON.stringify(catalog));
    else properties.deleteProperty(SHOP_CATALOG_LEGACY_PROPERTY);
  } catch (error) {
    console.error("LEGACY_SHOP_PRODUCT_REMOVE_FAILED", error);
  }
}

function writeShopProduct_(product) {
  const serialized = JSON.stringify(product || {});
  const bytes = Utilities.newBlob(serialized, "application/json").getBytes().length;
  if (bytes > SHOP_PRODUCT_MAX_BYTES) throw new Error("PRODUCT_DATA_TOO_LARGE");
  PropertiesService.getScriptProperties().setProperty(shopProductPropertyKey_(product.id), serialized);
  removeLegacyShopProduct_(product.id);
}

function normalizeShopProduct_(value) {
  const product = value || {};
  const price = Math.floor(Number(product.price) || 0);
  const rawQuantity = product.quantity;
  const hasQuantity = rawQuantity !== null && rawQuantity !== undefined && String(rawQuantity).trim() !== "";
  const quantity = hasQuantity ? Math.max(0, Math.floor(Number(rawQuantity) || 0)) : null;
  return {
    id: String(product.id || "").trim().slice(0, 80),
    name: String(product.name || "").trim().slice(0, 60),
    price: price,
    quantity: quantity,
    description: String(product.description || "").trim().slice(0, 160),
    imageUrl: String(product.imageUrl || product.imageData || "").trim().slice(0, SHOP_IMAGE_MAX_CHARS),
    active: product.active !== false,
    // 기존 상품에 개정 시각이 없으면 0으로 고정해 읽을 때마다 값이 달라지지 않게 합니다.
    updatedAt: Number(product.updatedAt) || 0
  };
}

function secureTextEquals_(left, right) {
  const saved = String(left || "");
  const provided = String(right || "");
  if (provided.length !== saved.length) return { ok: false, error: "ADMIN_AUTH_FAILED" };
  let mismatch = 0;
  for (let i = 0; i < saved.length; i++) mismatch |= saved.charCodeAt(i) ^ provided.charCodeAt(i);
  return mismatch === 0 ? { ok: true } : { ok: false, error: "ADMIN_AUTH_FAILED" };
}

// 관리자/쇼핑몰 관리자 권한은 특정 사용자 계정이 아니라 관리 페이지 인증 자체에 부여됩니다.
// 따라서 관리자 세션을 로그인 사용자 ID나 시트 행에 묶지 않고, 서버에서 서명한 만료 토큰으로만 검증합니다.
function shopAdminTokenSecret_() {
  const props = PropertiesService.getScriptProperties();
  const adminCode = props.getProperty(SHOP_ADMIN_CODE_PROPERTY) || "";
  const shopCode = props.getProperty(SHOP_MANAGER_CODE_PROPERTY) || "";
  return "MINITALK_ADMIN_TOKEN_V3\n" + adminCode + "\n" + shopCode;
}
function shopAdminTokenSign_(payloadText) {
  const bytes = Utilities.computeHmacSha256Signature(String(payloadText || ""), shopAdminTokenSecret_());
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/g, "");
}
function shopAdminTokenEncode_(role) {
  const normalizedRole = String(role || "").toUpperCase();
  if (normalizedRole !== "ADMIN" && normalizedRole !== "SHOP_MANAGER") return "";
  const payload = JSON.stringify({ v: 3, role: normalizedRole, exp: Date.now() + SHOP_ADMIN_TOKEN_SECONDS * 1000 });
  const body = Utilities.base64EncodeWebSafe(payload, Utilities.Charset.UTF_8).replace(/=+$/g, "");
  return body + "." + shopAdminTokenSign_(body);
}
function shopAdminTokenDecode_(token) {
  const value = String(token || "").trim(), parts = value.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  if (!secureTextEquals_(shopAdminTokenSign_(parts[0]), parts[1]).ok) return null;
  try {
    const payload = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString("UTF-8"));
    const role = String(payload && payload.role || "").toUpperCase(), exp = Number(payload && payload.exp) || 0;
    if (Number(payload && payload.v) !== 3 || (role !== "ADMIN" && role !== "SHOP_MANAGER") || exp <= Date.now()) return null;
    return { role: role, expiresAt: exp };
  } catch (error) { return null; }
}
function readShopAdminSession_(userId, token) {
  // userId는 구버전 호출부 호환용 인수일 뿐 관리자 권한 판정에는 사용하지 않습니다.
  const session = shopAdminTokenDecode_(token);
  return session ? { ok: true, role: session.role } : { ok: false, error: "ADMIN_SESSION_EXPIRED" };
}
function cleanupExpiredShopAdminSessions_() { return 0; }
function knownMoaruUserCacheKey_(userId) { return MOARU_KNOWN_USER_CACHE_PREFIX + moaruSafeKey_(userId); }
function rememberKnownMoaruUser_(userId) {
  const id = String(userId || "").trim();if (!id) return false;
  try { CacheService.getScriptCache().put(knownMoaruUserCacheKey_(id), "1", SHOP_ADMIN_TOKEN_SECONDS); } catch (error) {}
  return true;
}
function requireKnownMoaruUserFast_(userId) {
  const id = String(userId || "").trim();if (!id) return "";
  try { if (CacheService.getScriptCache().get(knownMoaruUserCacheKey_(id)) === "1") return id; } catch (error) {}
  const sheet = getSheet_(LOGIN_SHEET), lastRow = sheet.getLastRow();if (lastRow < 2) return "";
  const match = sheet.getRange(2, 1, lastRow - 1, 1).createTextFinder(id).matchEntireCell(true).findNext();if (!match) return "";
  const row = sheet.getRange(match.getRow(), 1, 1, 4).getValues()[0], foundId = String(row[0] || "").trim(), username = String(row[1] || "").trim(), nickname = String(row[3] || row[1] || "").trim();
  if (foundId !== id || isMoaruGuestIdentity_(foundId, username, nickname)) return "";
  rememberKnownMoaruUser_(foundId);return foundId;
}
function requireKnownMoaruUserCached_(userId) {
  const id = String(userId || "").trim();if (!id) return "";
  try { if (CacheService.getScriptCache().get(knownMoaruUserCacheKey_(id)) === "1") return id; } catch (error) {}
  const found = requireKnownMoaruUser_(id);if (found) rememberKnownMoaruUser_(found);return found;
}
function requireAdminToken_(userId, token) {
  const auth = readShopAdminSession_(userId, token);
  return auth.ok && auth.role === "ADMIN" ? auth : { ok: false, error: auth.ok ? "ADMIN_PERMISSION_REQUIRED" : auth.error };
}
function requireShopManagerToken_(userId, token) {
  const auth = readShopAdminSession_(userId, token);
  return auth.ok && (auth.role === "ADMIN" || auth.role === "SHOP_MANAGER") ? auth : { ok: false, error: auth.ok ? "SHOP_MANAGER_PERMISSION_REQUIRED" : auth.error };
}
function requireShopAdminToken_(userId, token) { return requireAdminToken_(userId, token); }

/** POST mode=admin_unlock: ADMIN 또는 SHOP_MANAGER 코드를 검증해 6시간 역할 토큰을 발급합니다. */
function handleAdminUnlock(e) {
  const p = (e && e.parameter) || {}, code = String(p.admin_code || ""), props = PropertiesService.getScriptProperties();
  const adminCode = props.getProperty(SHOP_ADMIN_CODE_PROPERTY) || "", shopCode = props.getProperty(SHOP_MANAGER_CODE_PROPERTY) || "";
  if (!adminCode && !shopCode) return shopJson_({ ok: false, error: "ADMIN_CODE_NOT_CONFIGURED" });
  let role = "";
  if (adminCode && secureTextEquals_(adminCode, code).ok) role = "ADMIN";
  else if (shopCode && secureTextEquals_(shopCode, code).ok) role = "SHOP_MANAGER";
  if (!role) return shopJson_({ ok: false, error: "ADMIN_AUTH_FAILED" });
  const token = shopAdminTokenEncode_(role);
  if (!token) return shopJson_({ ok: false, error: "ADMIN_AUTH_FAILED" });
  return shopJson_({ ok: true, admin: role === "ADMIN", shop_manager: role === "SHOP_MANAGER", role: role, admin_token: token, expires_in: SHOP_ADMIN_TOKEN_SECONDS });
}

/** POST/GET mode=shop_catalog */
function handleShopCatalog() {
  const cache = CacheService.getScriptCache(), cached = cache.get("moaru-shop-catalog-v2");
  if (cached) return ContentService.createTextOutput(cached).setMimeType(ContentService.MimeType.JSON);
  const catalog = readShopCatalog_();
  const products = Object.keys(catalog).map(function (id) {
    return normalizeShopProduct_(catalog[id]);
  }).filter(function (product) {
    return product.id && product.name && product.price > 0 && product.active;
  });
  const response = JSON.stringify({ ok: true, products: products });
  if (response.length < 95000) cache.put("moaru-shop-catalog-v2", response, 120);
  return ContentService.createTextOutput(response).setMimeType(ContentService.MimeType.JSON);
}

/** POST/GET mode=user_directory: 비밀번호·아이디를 제외한 가입자 닉네임 명단 */
function handleUserDirectory(e) {
  const p = (e && e.parameter) || e || {};
  const requester = String(p.user_id || "").trim();
  if (!requester) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  const cache = CacheService.getScriptCache(), cacheKey = "moaru-user-directory-v1";
  const verifyLogin = String(p.verify_login || "") === "1";
  const cached = verifyLogin ? null : cache.get(cacheKey);
  if (cached) {
    try { const users = JSON.parse(cached).filter(function (item) { return item && !isMoaruGuestIdentity_(item.user_id, item.username, item.nickname); });return users.some(function (item) { return item.user_id === requester; }) ? shopJson_({ ok: true, users: users }) : shopJson_({ ok: false, error: "LOGIN_REQUIRED" }); } catch (error) {}
  }
  const sheet = getSheet_(LOGIN_SHEET), lastRow = sheet.getLastRow(), users = [];
  let accountExists = false;
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, 4).getValues().forEach(function (row) {
      const userId = String(row[0] || "").trim(), username = String(row[1] || "").trim(), nickname = String(row[3] || row[1] || "").trim();
      if (userId === requester && username) accountExists = true;
      if (userId && !isMoaruGuestIdentity_(userId, username, nickname) && nickname) users.push({ user_id: userId, nickname: nickname.slice(0, 30) });
    });
  }
  if (verifyLogin) {
    // The same fresh roster is reused by the workspace; cache failure must not reject login.
    try { cache.put(cacheKey, JSON.stringify(users), 120); } catch (error) {}
    if (!accountExists) return shopJson_({ ok: false, error: "ACCOUNT_NOT_FOUND" });
    return shopJson_({ ok: true, verified_user_id: requester, users: users });
  }
  if (!users.some(function (item) { return item.user_id === requester; })) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  cache.put(cacheKey, JSON.stringify(users), 120);
  return shopJson_({ ok: true, users: users });
}

/** POST mode=shop_product_save (관리자 전용) */
function handleShopProductSave(e) {
  const p = (e && e.parameter) || {};
  const auth = requireShopManagerToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  const imageData = String(p.image_data || "").trim();
  if (imageData.length > SHOP_IMAGE_MAX_CHARS) return shopJson_({ ok: false, error: "PRODUCT_IMAGE_TOO_LARGE" });

  const product = normalizeShopProduct_({
    id: p.product_id,
    name: p.name,
    price: p.price,
    quantity: p.quantity,
    description: p.description,
    imageUrl: imageData,
    active: true,
    updatedAt: Date.now()
  });
  if (!product.id || !product.name || product.price <= 0) {
    return shopJson_({ ok: false, error: "INVALID_PRODUCT" });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const backupRevision = Number(p.backup_revision) || 0;
    const backupKey = "SHOP_BACKUP_REVISION_" + shopProductPropertyKey_(product.id);
    const previousRevision = Number(PropertiesService.getScriptProperties().getProperty(backupKey)) || 0;
    if (backupRevision > 0 && backupRevision < previousRevision) return shopJson_({ ok: true, stale_backup: true });
    if (product.imageUrl && !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(product.imageUrl)) {
      return shopJson_({ ok: false, error: "INVALID_PRODUCT_IMAGE" });
    }
    writeShopProduct_(product);
    if (backupRevision > 0) PropertiesService.getScriptProperties().setProperty(backupKey, String(backupRevision));
    clearShopCatalogCaches_();
    return shopJson_({ ok: true, product: product });
  } finally {
    lock.releaseLock();
  }
}

/** POST mode=shop_product_delete (관리자 전용) */
function handleShopProductDelete(e) {
  const p = (e && e.parameter) || {};
  const auth = requireShopManagerToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  const productId = String(p.product_id || "").trim();
  if (!productId) return shopJson_({ ok: false, error: "MISSING_PRODUCT_ID" });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const backupRevision = Number(p.backup_revision) || 0;
    const backupKey = "SHOP_BACKUP_REVISION_" + shopProductPropertyKey_(productId);
    const previousRevision = Number(PropertiesService.getScriptProperties().getProperty(backupKey)) || 0;
    if (backupRevision > 0 && backupRevision < previousRevision) return shopJson_({ ok: true, stale_backup: true });
    PropertiesService.getScriptProperties().deleteProperty(shopProductPropertyKey_(productId));
    removeLegacyShopProduct_(productId);
    if (backupRevision > 0) PropertiesService.getScriptProperties().setProperty(backupKey, String(backupRevision));
    clearShopCatalogCaches_();
    return shopJson_({ ok: true, deleted: productId });
  } finally {
    lock.releaseLock();
  }
}

function isMoaruChatBackupUser_(userId) {
  const id = String(userId || "").trim();
  if (!id || id.indexOf("guest-") === 0) return false;
  const sheet = getSheet_(LOGIN_SHEET), lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  return sheet.getRange(2, 1, lastRow - 1, 1).getValues().some(function (row) { return String(row[0] || "").trim() === id; });
}

function ensureMoaruChatBackupRoom_(p) {
  const roomId = String(p.room_id || "").trim();
  if (!roomId || roomId === "global") return null;
  const sheet = socialRooms_ensureSheet_();let col = socialRooms_findColById_(sheet, roomId);
  if (col < 1) {
    col = socialRooms_nextEmptyCol_(sheet);
    if (col > sheet.getMaxColumns()) sheet.insertColumnsAfter(sheet.getMaxColumns(), col - sheet.getMaxColumns());
    sheet.getRange(1, col).setValue(roomId);sheet.getRange(4, col).setValue(Number(p.updated_at) || Date.now());sheet.getRange(5, col).setValue("");
    PropertiesService.getDocumentProperties().setProperty("WG_LASTROW_" + roomId, "6");
  }
  const title = String(p.title || "").trim().slice(0, 80);if (title) sheet.getRange(2, col).setValue(title);
  let members = [];
  try { members = JSON.parse(p.members_json || "[]"); } catch (error) {}
  const nicknames = members.map(function (member) { return String(member && member.nickname || "").trim(); }).filter(Boolean);
  if (nicknames.length) sheet.getRange(3, col).setValue(socialRooms_formatMembers_(true, nicknames));
  socialRooms_invalidateMetaCache_();return { sheet: sheet, col: col };
}

/** Firebase 방 메타를 기존 '대화방' 백업 컬럼에만 반영합니다. 삭제 이벤트도 과거 백업을 지우지 않습니다. */
function handleMoaruChatRoomBackup(e) {
  const p = (e && e.parameter) || {};
  if (!isMoaruChatBackupUser_(p.actor_user_id)) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  if (String(p.room_id || "") === "global") return shopJson_({ ok: true });
  const lock = LockService.getDocumentLock();lock.waitLock(20000);
  try { return shopJson_({ ok: Boolean(ensureMoaruChatBackupRoom_(p)) }); } finally { lock.releaseLock(); }
}

/** Firebase 방 메시지를 기존 '대화방' 컬럼 형식으로 백업합니다. */
function handleMoaruChatMessageBackup(e) {
  const p = (e && e.parameter) || {};
  if (!isMoaruChatBackupUser_(p.user_id)) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  const lock = LockService.getDocumentLock();lock.waitLock(20000);
  try { ensureMoaruChatBackupRoom_({ room_id: p.room_id, title: p.room_title, members_json: JSON.stringify([{ nickname: p.nickname }]), updated_at: p.ts }); }
  finally { lock.releaseLock(); }
  return shopJson_(socialRooms_log_(p));
}

/** 기존 대화방 시트가 있을 때만 잘못 생성된 중복 탭 하나를 삭제하는 1회성 정리 함수입니다. */
function removeObsoleteMiniTalkRoomBackupSheetOnce() {
  const ss = SpreadsheetApp.openById(SHEET_ID), canonical = ss.getSheetByName("대화방"), obsolete = ss.getSheetByName("미니톡_대화방백업");
  if (!canonical) throw new Error("기존 대화방 시트가 없어 삭제를 중단했습니다.");
  if (!obsolete) return "삭제할 중복 시트가 없습니다.";
  ss.deleteSheet(obsolete);return "미니톡_대화방백업 시트를 삭제했습니다.";
}

function getOrCreateShopPurchaseLogSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(SHOP_PURCHASE_LOG_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(SHOP_PURCHASE_LOG_SHEET);
    sheet.getRange(1, 1, 1, 8).setValues([[
      "purchase_key", "user_id", "product_id", "product_name",
      "price", "coin_before", "coin_after", "timestamp"
    ]]);
  }
  return sheet;
}

function findShopPurchase_(sheet, purchaseKey) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const match = sheet.getRange(2, 1, lastRow - 1, 1).createTextFinder(String(purchaseKey)).matchEntireCell(true).findNext();
  if (!match) return null;
  const row = sheet.getRange(match.getRow(), 1, 1, 8).getValues()[0];
  return { userId: String(row[1]), productId: String(row[2]), productName: String(row[3] || "상품"), price: parseInt(row[4], 10) || 0, newCoin: parseInt(row[6], 10) || 0 };
}

function moaruSafeKey_(value) {
  return String(value || "").replace(/[^0-9A-Za-z_-]/g, "_").slice(0, 100);
}

function shopInventoryPrefix_(userId) {
  return SHOP_INVENTORY_PROPERTY_PREFIX + moaruSafeKey_(userId) + "_";
}

function shopInventoryKey_(userId, inventoryId) {
  return shopInventoryPrefix_(userId) + moaruSafeKey_(inventoryId);
}

function purchaseOwnerKey_(purchaseKey) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(purchaseKey || ""));
  return SHOP_PURCHASE_OWNER_PROPERTY_PREFIX + digest.slice(0, 12).map(function (value) { return (value & 255).toString(16).padStart(2, "0"); }).join("");
}

function getOrCreateShopInventorySheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sheet = ss.getSheetByName(MOARU_SHOP_INVENTORY_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(MOARU_SHOP_INVENTORY_SHEET);
    sheet.getRange(1, 1, 1, MOARU_SHOP_INVENTORY_HEADERS.length).setValues([MOARU_SHOP_INVENTORY_HEADERS]);
    sheet.setFrozenRows(1);
  } else {
    const width = Math.max(sheet.getLastColumn(), MOARU_SHOP_INVENTORY_HEADERS.length);
    const current = sheet.getRange(1, 1, 1, width).getValues()[0].slice(0, MOARU_SHOP_INVENTORY_HEADERS.length).map(String);
    if (current.join("\u0001") !== MOARU_SHOP_INVENTORY_HEADERS.join("\u0001")) {
      if (sheet.getLastRow() <= 1) sheet.getRange(1, 1, 1, MOARU_SHOP_INVENTORY_HEADERS.length).setValues([MOARU_SHOP_INVENTORY_HEADERS]);
      else throw new Error("MOARU_SHOP_INVENTORY_SCHEMA_MISMATCH");
    }
  }
  return sheet;
}

function shopInventoryRowToItem_(row) {
  const value = row || [];
  return {
    id: String(value[0] || ""), ownerId: String(value[1] || ""), productId: String(value[2] || ""),
    name: String(value[3] || ""), description: String(value[4] || ""), price: Number(value[5]) || 0,
    purchaseKey: String(value[6] || ""), purchasedAt: Number(value[7]) || 0, createdAt: Number(value[8]) || 0,
    giftedBy: String(value[9] || ""), giftedByNickname: String(value[10] || ""), giftedAt: Number(value[11]) || 0,
    deliveryStatus: String(value[12] || "") || "owned", deliveryRequestedAt: Number(value[13]) || 0,
    deliveryShippingAt: Number(value[14]) || 0, deliveryCompletedAt: Number(value[15]) || 0,
    deliveryCancelledAt: Number(value[16]) || 0, deliveryHandledBy: String(value[17] || ""), usedAt: Number(value[18]) || 0
  };
}

function shopInventoryItemToRow_(item) {
  const value = item || {};
  return [
    String(value.id || ""), String(value.ownerId || ""), String(value.productId || ""), String(value.name || ""),
    String(value.description || ""), Number(value.price) || 0, String(value.purchaseKey || ""), Number(value.purchasedAt) || 0,
    Number(value.createdAt) || 0, String(value.giftedBy || ""), String(value.giftedByNickname || ""), Number(value.giftedAt) || 0,
    String(value.deliveryStatus || (value.usedAt ? "completed" : "owned")), Number(value.deliveryRequestedAt) || 0,
    Number(value.deliveryShippingAt) || 0, Number(value.deliveryCompletedAt) || 0, Number(value.deliveryCancelledAt) || 0,
    String(value.deliveryHandledBy || ""), Number(value.usedAt) || 0
  ];
}

function readShopInventorySheetItems_() {
  const sheet = getOrCreateShopInventorySheet_(), lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, MOARU_SHOP_INVENTORY_HEADERS.length).getValues().map(shopInventoryRowToItem_).filter(function (item) { return item.id && item.ownerId; });
}

function findShopInventorySheetRow_(sheet, inventoryId) {
  const id = String(inventoryId || "");
  if (!id || sheet.getLastRow() < 2) return 0;
  const match = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).createTextFinder(id).matchEntireCell(true).findNext();
  return match ? match.getRow() : 0;
}

function setPurchaseOwner_(purchaseKey, ownerId, inventoryId) {
  // 신규 구조에서는 구매 소유권을 별도 Script Property로 만들지 않습니다.
  // purchaseKey가 보관함 시트 행 안에 저장되어 중복 구매/선물 검증에 사용됩니다.
  return { ownerId: ownerId, inventoryId: inventoryId };
}

function getPurchaseOwner_(purchaseKey) {
  const key = String(purchaseKey || "");
  if (!key) return null;
  const item = readShopInventorySheetItems_().filter(function (row) { return row.purchaseKey === key; })[0];
  if (item) return { ownerId: item.ownerId, inventoryId: item.id };
  // 마이그레이션 전 구형 포인터는 읽기 호환만 유지합니다.
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(purchaseOwnerKey_(key)) || "null"); } catch (error) { return null; }
}

function hydrateShopInventoryItem_(item, catalog) {
  const value = item || {}, product = (catalog || {})[value.productId] || {};
  return Object.assign({}, value, {
    name: value.name || product.name || "상품",
    description: value.description || product.description || "",
    imageUrl: value.imageUrl || product.imageUrl || "",
    price: Number(value.price || product.price) || 0,
    deliveryStatus: value.deliveryStatus || (value.usedAt ? "completed" : "owned")
  });
}

function shopInventoryCacheKey_(userId) { return "moaru-shop-inv-v3-" + moaruSafeKey_(userId); }
function clearShopInventoryCache_(userId) { try { CacheService.getScriptCache().remove(shopInventoryCacheKey_(userId)); } catch (error) {} }
function readShopInventoryRowsForUser_(userId) {
  const id = String(userId || ""), sheet = getOrCreateShopInventorySheet_(), lastRow = sheet.getLastRow();
  if (!id || lastRow < 2) return [];
  // 100명 규모에서도 사용자 상품마다 getRange()를 반복하지 않고 한 번의 시트 읽기로 필터링합니다.
  return sheet.getRange(2, 1, lastRow - 1, MOARU_SHOP_INVENTORY_HEADERS.length).getValues()
    .map(shopInventoryRowToItem_)
    .filter(function (item) { return item.id && item.ownerId === id; });
}
function readShopInventoryFresh_(userId) {
  const id = String(userId || "");
  if (!id) return [];
  const catalog = readShopCatalog_();
  return readShopInventoryRowsForUser_(id).map(function (item) { return hydrateShopInventoryItem_(item, catalog); }).sort(function (a, b) { return Number(b.createdAt || b.giftedAt || 0) - Number(a.createdAt || a.giftedAt || 0); });
}
function findShopInventoryItemFresh_(ownerId, inventoryId) {
  const owner = String(ownerId || "").trim(), id = String(inventoryId || "").trim();
  if (!owner || !id) return null;
  const sheet = getOrCreateShopInventorySheet_(), row = findShopInventorySheetRow_(sheet, id);
  if (!row) return null;
  const item = shopInventoryRowToItem_(sheet.getRange(row, 1, 1, MOARU_SHOP_INVENTORY_HEADERS.length).getValues()[0]);
  if (!item.id || item.ownerId !== owner) return null;
  return { row: row, item: hydrateShopInventoryItem_(item, readShopCatalog_()) };
}
function readShopInventory_(userId) {
  const id = String(userId || ""), cache = CacheService.getScriptCache(), cacheKey = shopInventoryCacheKey_(id);
  if (!id) return [];
  try { const cached = cache.get(cacheKey);if (cached) { const parsed = JSON.parse(cached);if (Array.isArray(parsed)) return parsed; } } catch (error) {}
  const items = readShopInventoryFresh_(id);
  try { cache.put(cacheKey, JSON.stringify(items), 45); } catch (error) {}
  return items;
}

function writeShopInventoryItem_(userId, item, rowHint, options) {
  const original = Object.assign({}, item), compact = Object.assign({}, item, { ownerId: String(userId || item.ownerId || "") }), opts = options || {};
  delete compact.imageUrl;
  if (!compact.id || !compact.ownerId) throw new Error("INVALID_SHOP_INVENTORY_ITEM");
  const sheet = getOrCreateShopInventorySheet_(), hinted = Math.floor(Number(rowHint) || 0), row = opts.knownNewId === true ? 0 : (hinted >= 2 ? hinted : findShopInventorySheetRow_(sheet, compact.id)), values = shopInventoryItemToRow_(compact);
  if (row) sheet.getRange(row, 1, 1, values.length).setValues([values]);
  else sheet.appendRow(values);
  clearShopInventoryCache_(compact.ownerId);
  const knownProduct = opts.knownProduct, knownProductId = knownProduct && String(knownProduct.id || knownProduct.productId || "");
  if (knownProduct && knownProductId === String(compact.productId || "")) {
    return Object.assign({}, compact, { imageUrl: String(knownProduct.imageUrl || original.imageUrl || "") });
  }
  return hydrateShopInventoryItem_(compact, readShopCatalog_());
}

function deleteShopInventoryItem_(userId, inventoryId, rowHint) {
  const sheet = getOrCreateShopInventorySheet_(), hinted = Math.floor(Number(rowHint) || 0), row = hinted >= 2 ? hinted : findShopInventorySheetRow_(sheet, inventoryId);
  if (!row) return false;
  const owner = String(sheet.getRange(row, 2).getValue() || "");
  if (owner !== String(userId || "")) return false;
  sheet.deleteRow(row);clearShopInventoryCache_(owner);return true;
}

function createPurchasedInventory_(userId, product, purchaseKey) {
  const existing = readShopInventory_(userId).filter(function (item) { return item.purchaseKey === purchaseKey; })[0];
  if (existing) return existing;
  const now = Date.now(), item = {
    id: "inv-" + Utilities.getUuid(), ownerId: userId, productId: product.id,
    name: product.name, description: product.description || "", price: product.price,
    purchaseKey: purchaseKey, purchasedAt: now, createdAt: now, deliveryStatus: "owned"
  };
  return writeShopInventoryItem_(userId, item, 0, { knownProduct: product });
}

function createFreshPurchasedInventory_(userId, product, purchaseKey) {
  // 신규 결제는 이미 purchase log의 purchaseKey 중복검사를 통과한 뒤에만 이 함수로 들어옵니다.
  // 그래서 사용자 보관함 전체 재조회와 새 UUID의 중복 행 검색을 생략해 Spreadsheet I/O를 줄입니다.
  // 서버 쓰기가 실패하면 pending으로 보존되고, 같은 purchaseKey 재시도는 위 createPurchasedInventory_ 경로로 복구됩니다.
  const now = Date.now(), item = {
    id: "inv-" + Utilities.getUuid(), ownerId: userId, productId: product.id,
    name: product.name, description: product.description || "", price: product.price,
    purchaseKey: purchaseKey, purchasedAt: now, createdAt: now, deliveryStatus: "owned"
  };
  return writeShopInventoryItem_(userId, item, 0, { knownNewId: true, knownProduct: product });
}

/*
 * 구매로그까지 확정됐지만 서버 보관함 쓰기만 일시 실패한 구매를 보존합니다.
 * 구매 자체를 실패 처리하면 새로고침 후 새 purchase_key로 다시 결제될 수 있으므로,
 * 이미 차감/로그가 확정된 구매는 pending으로 남기고 shop_inventory 조회 때 재구성합니다.
 */
const MOARU_SHOP_PENDING_PURCHASE_PREFIX = "MOARU_SHOP_PENDING_PURCHASE_";
const MOARU_SHOP_PENDING_USER_PREFIX = "MOARU_SHOP_PENDING_USER_";
function pendingShopPurchaseKey_(purchaseKey) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(purchaseKey || ""));
  return MOARU_SHOP_PENDING_PURCHASE_PREFIX + digest.slice(0, 12).map(function (value) { return (value & 255).toString(16).padStart(2, "0"); }).join("");
}
function pendingShopPurchaseUserMarkerKey_(userId) { return MOARU_SHOP_PENDING_USER_PREFIX + moaruSafeKey_(String(userId || "")); }
function rememberPendingShopPurchase_(userId, product, purchaseKey) {
  const payload = { userId: String(userId || ""), product: normalizeShopProduct_(product || {}), purchaseKey: String(purchaseKey || ""), createdAt: Date.now() };
  const properties = PropertiesService.getScriptProperties();
  properties.setProperty(pendingShopPurchaseKey_(purchaseKey), JSON.stringify(payload));
  properties.setProperty(pendingShopPurchaseUserMarkerKey_(userId), "1");
  return payload;
}
function clearPendingShopPurchase_(purchaseKey, userId) {
  const properties = PropertiesService.getScriptProperties();
  properties.deleteProperty(pendingShopPurchaseKey_(purchaseKey));
  // 사용자 marker를 여기서 바로 지우지 않습니다. 한 사용자에게 pending 구매가 여러 건이면
  // 다른 건의 복구 기회를 잃을 수 있으므로 reconcile 완료 뒤 남은 건을 확인해 정리합니다.
}
function reconcilePendingShopPurchases_(userId) {
  const properties = PropertiesService.getScriptProperties(), all = properties.getProperties(), target = String(userId || "");
  let remaining = false;
  Object.keys(all).filter(function (key) { return key.indexOf(MOARU_SHOP_PENDING_PURCHASE_PREFIX) === 0; }).forEach(function (key) {
    let pending = null;
    try { pending = JSON.parse(all[key] || "null"); } catch (error) { pending = null; }
    if (!pending || String(pending.userId || "") !== target || !pending.purchaseKey) return;
    try {
      createPurchasedInventory_(target, pending.product || {}, pending.purchaseKey);
      properties.deleteProperty(key);
    } catch (error) {
      remaining = true;
      console.warn("SHOP_PENDING_INVENTORY_RETRY_FAILED", pending.purchaseKey, error);
    }
  });
  if (target) {
    if (remaining) properties.setProperty(pendingShopPurchaseUserMarkerKey_(target), "1");
    else properties.deleteProperty(pendingShopPurchaseUserMarkerKey_(target));
  }
}

/** 구형 상품별 Script Properties를 새 보관함 시트로 안전하게 옮깁니다. */
function migrateLegacyShopInventoryToSheetOnce() {
  const lock = LockService.getScriptLock();if (!lock.tryLock(10000)) throw new Error("SHOP_BUSY");
  try {
    const properties = PropertiesService.getScriptProperties(), all = properties.getProperties(), legacyKeys = Object.keys(all).filter(function (key) { return key.indexOf(SHOP_INVENTORY_PROPERTY_PREFIX) === 0; });
    const existingById = {};readShopInventorySheetItems_().forEach(function (row) { existingById[row.id] = row; });
    let migrated = 0, skipped = 0, invalid = 0;
    legacyKeys.forEach(function (key) {
      let item;
      try { item = JSON.parse(all[key] || "null"); } catch (error) { invalid++;return; }
      if (!item || !item.id || !item.ownerId) { invalid++;return; }
      let existing = existingById[String(item.id)];
      if (!existing) { existing = writeShopInventoryItem_(item.ownerId, item);existingById[String(item.id)] = existing;migrated++; }
      else skipped++;
      if (existing && String(existing.ownerId) === String(item.ownerId)) properties.deleteProperty(key);
    });
    // 새 구조에서 더 이상 쓰지 않는 구매 소유권 포인터는 시트 이전 검증 후 제거합니다.
    const leftovers = properties.getProperties();
    Object.keys(leftovers).filter(function (key) { return key.indexOf(SHOP_PURCHASE_OWNER_PROPERTY_PREFIX) === 0; }).forEach(function (key) { properties.deleteProperty(key); });
    const result = { scanned: legacyKeys.length, migrated: migrated, skipped: skipped, invalid: invalid };
    console.log("MOARU_SHOP_INVENTORY_SHEET_MIGRATION", JSON.stringify(result));return result;
  } finally { lock.releaseLock(); }
}

function requireKnownMoaruUser_(userId, registeredUsers) {
  const id = String(userId || "").trim();
  const users = registeredUsers || moaruRegisteredUserMap_();
  return id && users[id] ? id : "";
}
const MOARU_SHOP_ELIGIBLE_USER_CACHE_PREFIX = "moaru-shop-eligible-v1-";
function requireRegisteredShopUser_(userId, registeredUsers) {
  const id = requireKnownMoaruUser_(userId, registeredUsers);
  if (!id) return "";
  const cache = CacheService.getScriptCache(), key = MOARU_SHOP_ELIGIBLE_USER_CACHE_PREFIX + moaruSafeKey_(id);
  try { if (cache.get(key) === "1") return id; } catch (error) {}
  const eligible = Boolean(moaruSpreadsheetRetry_(function () { return findRewardUserForShop_(id); }));
  if (eligible) { try { cache.put(key, "1", 300); } catch (error) {} }
  return eligible ? id : "";
}

/** POST mode=shop_inventory */
function handleShopInventory(e) {
  const userId = requireRegisteredShopUser_(((e && e.parameter) || {}).user_id);
  if (!userId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  // 정상 보관함 조회마다 Script Properties 전체를 스캔하지 않습니다.
  // 실제로 pending 구매가 기록된 사용자만 복구 스캔을 수행합니다.
  try {
    if (PropertiesService.getScriptProperties().getProperty(pendingShopPurchaseUserMarkerKey_(userId)) === "1") reconcilePendingShopPurchases_(userId);
  } catch (error) { console.warn("SHOP_PENDING_MARKER_CHECK_FAILED", error); }
  return shopJson_({ ok: true, items: readShopInventory_(userId) });
}

/** POST mode=shop_gift: 서버 보관함에서 대상 사용자 보관함으로 원자적으로 이동 */
function handleShopGift(e) {
  const p = (e && e.parameter) || {}, registeredUsers = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); }), userId = requireRegisteredShopUser_(p.user_id, registeredUsers), targetId = requireRegisteredShopUser_(p.target_user_id, registeredUsers);
  const inventoryId = String(p.inventory_id || "").trim(), requestId = String(p.request_id || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 100);
  if (!userId || !targetId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  if (!inventoryId || userId === targetId) return shopJson_({ ok: false, error: "INVALID_GIFT_TARGET" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const receipts = PropertiesService.getScriptProperties(), receiptKey = requestId ? MOARU_SHOP_GIFT_REQUEST_PREFIX + requestId : "";let receipt = null;
    if (receiptKey) { try { receipt = JSON.parse(receipts.getProperty(receiptKey) || "null"); } catch (error) { receipt = null; } }
    if (receipt && (receipt.userId !== userId || receipt.targetId !== targetId || receipt.inventoryId !== inventoryId)) return shopJson_({ ok: false, error: "GIFT_REQUEST_CONFLICT" });
    if (receipt && receipt.status === "done") return shopJson_(receipt.result);
    // 선물 대상은 inventory_id가 이미 있으므로 사용자 보관함 전체를 읽지 않고 실제 시트의 해당 행만 확인합니다.
    // 캐시된 보관함 상태가 아니라 현재 delivery/used 상태를 검증해 선물과 배송 상태가 엇갈리지 않게 합니다.
    const sourceFound = findShopInventoryItemFresh_(userId, inventoryId);
    let source = sourceFound && sourceFound.item;
    // v58까지 기기에만 남은 구매품은 구매로그로 소유권을 검증한 뒤 한 번만 서버 보관함으로 가져옵니다.
    if (!source && p.item_json) {
      try {
        const legacy = JSON.parse(p.item_json), purchase = findShopPurchase_(getOrCreateShopPurchaseLogSheet_(), legacy.purchaseKey);
        const owner = getPurchaseOwner_(legacy.purchaseKey);
        if (purchase && purchase.userId === userId && purchase.productId === String(legacy.productId || "") && (!owner || owner.ownerId === userId)) {
          source = writeShopInventoryItem_(userId, Object.assign({}, legacy, { id: inventoryId, ownerId: userId }));
          setPurchaseOwner_(legacy.purchaseKey, userId, inventoryId);
        }
      } catch (error) { console.error("LEGACY_GIFT_IMPORT_FAILED", error); }
    }
    if (!source && receipt && receipt.source) source = receipt.source;
    const sourceStatus = source ? normalizeDeliveryStatus_(source) : "";
    if (!source || source.usedAt || (sourceStatus !== "owned" && sourceStatus !== "cancelled")) return shopJson_({ ok: false, error: "GIFT_ITEM_NOT_AVAILABLE" });
    const giftId = requestId ? "gift-" + requestId : "gift-" + Utilities.getUuid(), now = Number(receipt && receipt.createdAt) || Date.now();
    if (receiptKey && !receipt) { receipt = { status: "pending", userId: userId, targetId: targetId, inventoryId: inventoryId, giftId: giftId, source: source, createdAt: now };receipts.setProperty(receiptKey, JSON.stringify(receipt)); }
    const gift = Object.assign({}, source, { id: giftId, ownerId: targetId, giftedBy: userId, giftedByNickname: String(p.nickname || "").trim().slice(0, 30), giftedAt: now, createdAt: now });
    delete gift.usedAt;gift.deliveryStatus = "owned";delete gift.deliveryRequestedAt;delete gift.deliveryShippingAt;delete gift.deliveryCompletedAt;delete gift.deliveryCancelledAt;delete gift.deliveryHandledBy;
    const savedGift = writeShopInventoryItem_(targetId, gift, 0, { knownProduct: source });
    deleteShopInventoryItem_(userId, inventoryId, sourceFound && sourceFound.row);
    setPurchaseOwner_(gift.purchaseKey, targetId, giftId);
    enqueueMoaruCommand_(targetId, "SHOP_GIFT", { itemId: savedGift.id, name: savedGift.name, giftedByNickname: savedGift.giftedByNickname }, userId, requestId ? "shop-gift-" + requestId : "");
    const result = { ok: true, item: savedGift, target_user_id: targetId };if (receiptKey) receipts.setProperty(receiptKey, JSON.stringify({ status: "done", userId: userId, targetId: targetId, inventoryId: inventoryId, createdAt: now, result: result }));return shopJson_(result);
  } finally { lock.releaseLock(); }
}

function normalizeDeliveryStatus_(item) { return String(item && item.deliveryStatus || (item && item.usedAt ? "completed" : "owned")); }
function publicDeliveryItem_(item, users) {
  const value = item || {}, ownerId = String(value.ownerId || "");
  return { id: value.id, ownerId: ownerId, nickname: users && users[ownerId] || ownerId, productId: value.productId, name: value.name || "상품", status: normalizeDeliveryStatus_(value), requestedAt: Number(value.deliveryRequestedAt) || 0, shippingAt: Number(value.deliveryShippingAt) || 0, completedAt: Number(value.deliveryCompletedAt) || 0, cancelledAt: Number(value.deliveryCancelledAt) || 0, handledBy: String(value.deliveryHandledBy || "") };
}
/** POST mode=shop_request_delivery: 소유자만 배송 요청 가능. */
function handleShopRequestDelivery(e) {
  const p = (e && e.parameter) || {}, users = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); }), userId = requireRegisteredShopUser_(p.user_id, users), inventoryId = String(p.inventory_id || "").trim(), requestId = String(p.request_id || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 100);
  if (!userId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  if (!inventoryId) return shopJson_({ ok: false, error: "MISSING_INVENTORY_ID" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const found = findShopInventoryItemFresh_(userId, inventoryId), item = found && found.item;
    if (!item) return shopJson_({ ok: false, error: "ITEM_NOT_AVAILABLE" });
    const status = normalizeDeliveryStatus_(item);
    if (status === "requested" || status === "shipping") return shopJson_({ ok: true, alreadyRequested: true, item: item, deliveryStatus: status });
    if (status === "completed") return shopJson_({ ok: true, alreadyCompleted: true, item: item, deliveryStatus: status });
    if (status !== "owned" && status !== "cancelled") return shopJson_({ ok: false, error: "DELIVERY_STATE_INVALID" });
    const now = Date.now();item.deliveryStatus = "requested";item.deliveryRequestedAt = now;delete item.deliveryShippingAt;delete item.deliveryCompletedAt;delete item.deliveryCancelledAt;delete item.deliveryHandledBy;delete item.usedAt;
    const saved = writeShopInventoryItem_(userId, item, found.row);
    if (requestId) PropertiesService.getScriptProperties().setProperty(MOARU_SHOP_DELIVERY_REQUEST_PREFIX + requestId, JSON.stringify({ userId: userId, inventoryId: inventoryId, requestedAt: now }));
    return shopJson_({ ok: true, item: saved, deliveryStatus: "requested", deliveryRequestedAt: now, cue: { sound: "delivery-class-order", animation: "running-student" } });
  } finally { lock.releaseLock(); }
}
/** POST mode=shop_request_delivery_bulk: 한 사용자의 여러 보관 상품을 한 번의 요청으로 배송 접수합니다. */
function handleShopRequestDeliveryBulk(e) {
  const p = (e && e.parameter) || {}, users = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); }), userId = requireRegisteredShopUser_(p.user_id, users);
  if (!userId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  let ids = [];
  try { ids = JSON.parse(p.inventory_ids_json || "[]"); } catch (error) { return shopJson_({ ok: false, error: "INVALID_DELIVERY_TARGET" }); }
  ids = Array.from(new Set((Array.isArray(ids) ? ids : []).map(function (value) { return String(value || "").trim(); }).filter(Boolean))).slice(0, 20);
  if (ids.length < 2) return shopJson_({ ok: false, error: "INVALID_DELIVERY_TARGET" });
  const wanted = {};ids.forEach(function (id) { wanted[id] = true; });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const sheet = getOrCreateShopInventorySheet_(), lastRow = sheet.getLastRow();
    if (lastRow < 2) return shopJson_({ ok: false, error: "ITEM_NOT_AVAILABLE" });
    // 선택 상품마다 시트를 다시 읽지 않고 보관함 시트를 한 번만 읽어서 대상 행을 찾습니다.
    const values = sheet.getRange(2, 1, lastRow - 1, MOARU_SHOP_INVENTORY_HEADERS.length).getValues(), matches = [];
    values.forEach(function (row, index) {
      const item = shopInventoryRowToItem_(row);
      if (item.ownerId === userId && wanted[item.id]) matches.push({ row: index + 2, item: item });
    });
    if (matches.length !== ids.length) return shopJson_({ ok: false, error: "ITEM_NOT_AVAILABLE" });
    const now = Date.now(), saved = [];
    // 한 항목이라도 유효하지 않으면 쓰기 전에 전체 요청을 중단해 부분 묶음배송이 생기지 않게 합니다.
    for (let i = 0; i < matches.length; i += 1) {
      const status = normalizeDeliveryStatus_(matches[i].item);
      if (status === "completed" || (status !== "owned" && status !== "cancelled" && status !== "requested" && status !== "shipping")) return shopJson_({ ok: false, error: "DELIVERY_STATE_INVALID" });
    }
    let changed = false;
    for (let i = 0; i < matches.length; i += 1) {
      const entry = matches[i], item = entry.item, status = normalizeDeliveryStatus_(item);
      if (status === "requested" || status === "shipping") { saved.push(item);continue; }
      item.deliveryStatus = "requested";item.deliveryRequestedAt = now;delete item.deliveryShippingAt;delete item.deliveryCompletedAt;delete item.deliveryCancelledAt;delete item.deliveryHandledBy;delete item.usedAt;
      values[entry.row - 2] = shopInventoryItemToRow_(item);saved.push(item);changed = true;
    }
    // 클라이언트→Apps Script도 1회, Spreadsheet 쓰기도 1회로 묶습니다.
    if (changed) sheet.getRange(2, 1, values.length, MOARU_SHOP_INVENTORY_HEADERS.length).setValues(values);
    clearShopInventoryCache_(userId);
    const catalog = readShopCatalog_(), publicItems = saved.map(function (item) { return hydrateShopInventoryItem_(item, catalog); });
    return shopJson_({ ok: true, count: publicItems.length, items: publicItems, deliveryStatus: "requested", deliveryRequestedAt: now });
  } finally { lock.releaseLock(); }
}

/** POST mode=shop_delivery_list: ADMIN/SHOP_MANAGER 배송 목록. */
function handleShopDeliveryList(e) {
  const p = (e && e.parameter) || {}, auth = requireShopManagerToken_(p.user_id, p.admin_token);if (!auth.ok) return shopJson_(auth);
  const users = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); }), catalog = readShopCatalog_(), rows = [];
  readShopInventorySheetItems_().forEach(function (raw) {
    const item = hydrateShopInventoryItem_(raw, catalog), status = normalizeDeliveryStatus_(item);
    if (status === "requested" || status === "shipping") rows.push(publicDeliveryItem_(item, users));
  });
  rows.sort(function (a,b) { return Number(a.requestedAt || 0) - Number(b.requestedAt || 0); });
  return shopJson_({ ok: true, role: auth.role, deliveries: rows });
}
function updateShopDeliveryByManager_(e, nextStatus) {
  const p = (e && e.parameter) || {}, auth = requireShopManagerToken_(p.user_id, p.admin_token);if (!auth.ok) return shopJson_(auth);
  const ownerId = String(p.owner_id || p.target_user_id || "").trim(), inventoryId = String(p.inventory_id || "").trim();
  if (!ownerId || !inventoryId) return shopJson_({ ok: false, error: "INVALID_DELIVERY_TARGET" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const found = findShopInventoryItemFresh_(ownerId, inventoryId), item = found && found.item;if (!item) return shopJson_({ ok: false, error: "ITEM_NOT_AVAILABLE" });
    const current = normalizeDeliveryStatus_(item), now = Date.now();
    if (current === nextStatus) return shopJson_({ ok: true, alreadyApplied: true, item: item, deliveryStatus: current });
    if (nextStatus === "shipping" && current !== "requested") return shopJson_({ ok: false, error: "DELIVERY_STATE_INVALID", status: current });
    if ((nextStatus === "completed" || nextStatus === "cancelled") && current !== "requested" && current !== "shipping") return shopJson_({ ok: false, error: "DELIVERY_STATE_INVALID", status: current });
    item.deliveryStatus = nextStatus;item.deliveryHandledBy = String(p.user_id || "");
    if (nextStatus === "shipping") item.deliveryShippingAt = now;
    if (nextStatus === "completed") { item.deliveryCompletedAt = now;item.usedAt = now; }
    if (nextStatus === "cancelled") { item.deliveryCancelledAt = now;delete item.usedAt; }
    const saved = writeShopInventoryItem_(ownerId, item, found.row);
    enqueueMoaruCommand_(ownerId, nextStatus === "completed" ? "SHOP_DELIVERY_COMPLETED" : nextStatus === "cancelled" ? "SHOP_DELIVERY_CANCELLED" : "SHOP_DELIVERY_SHIPPING", { itemId: saved.id, name: saved.name, deliveryStatus: nextStatus }, p.user_id);
    return shopJson_({ ok: true, item: saved, deliveryStatus: nextStatus });
  } finally { lock.releaseLock(); }
}
/** POST mode=shop_delivery_complete_bulk: 관리자 배송완료를 한 요청/한 시트 쓰기로 처리합니다. */
function handleShopDeliveryCompleteBulk(e) {
  const p = (e && e.parameter) || {}, auth = requireShopManagerToken_(p.user_id, p.admin_token);if (!auth.ok) return shopJson_(auth);
  let raw = [];try { raw = JSON.parse(p.targets_json || "[]"); } catch (error) { return shopJson_({ ok: false, error: "INVALID_DELIVERY_TARGET" }); }
  const seen = {}, targets = (Array.isArray(raw) ? raw : []).map(function (row) { return { ownerId: String(row && (row.ownerId || row.owner_id) || "").trim(), inventoryId: String(row && (row.inventoryId || row.inventory_id || row.id) || "").trim() }; }).filter(function (row) { const key=row.ownerId+"|"+row.inventoryId;if(!row.ownerId||!row.inventoryId||seen[key])return false;seen[key]=true;return true; }).slice(0, 100);
  if (!targets.length) return shopJson_({ ok: false, error: "INVALID_DELIVERY_TARGET" });
  const wanted = {};targets.forEach(function (row) { wanted[row.ownerId+"|"+row.inventoryId]=true; });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const sheet = getOrCreateShopInventorySheet_(), lastRow = sheet.getLastRow();if (lastRow < 2) return shopJson_({ ok: false, error: "ITEM_NOT_AVAILABLE" });
    const values = sheet.getRange(2, 1, lastRow - 1, MOARU_SHOP_INVENTORY_HEADERS.length).getValues(), found = [], now = Date.now(), owners = {};
    values.forEach(function (row, index) { const item=shopInventoryRowToItem_(row), key=item.ownerId+"|"+item.id;if(wanted[key])found.push({index:index,item:item}); });
    if (found.length !== targets.length) return shopJson_({ ok: false, error: "ITEM_NOT_AVAILABLE" });
    for (let i=0;i<found.length;i+=1) { const status=normalizeDeliveryStatus_(found[i].item);if(status!=="requested"&&status!=="shipping"&&status!=="completed")return shopJson_({ok:false,error:"DELIVERY_STATE_INVALID",status:status}); }
    let changed=0;
    found.forEach(function (entry) { const item=entry.item,status=normalizeDeliveryStatus_(item);owners[item.ownerId]=owners[item.ownerId]||{count:0,name:item.name||"상품"};owners[item.ownerId].count+=1;if(status==="completed")return;item.deliveryStatus="completed";item.deliveryHandledBy=String(p.user_id||"");item.deliveryCompletedAt=now;item.usedAt=now;values[entry.index]=shopInventoryItemToRow_(item);changed+=1; });
    if (changed) sheet.getRange(2, 1, values.length, MOARU_SHOP_INVENTORY_HEADERS.length).setValues(values);
    Object.keys(owners).forEach(function (ownerId) { clearShopInventoryCache_(ownerId);const meta=owners[ownerId];enqueueMoaruCommand_(ownerId,"SHOP_DELIVERY_COMPLETED",{name:meta.count>1?meta.count+"개 상품":meta.name,count:meta.count,deliveryStatus:"completed"},p.user_id); });
    return shopJson_({ok:true,count:found.length,changed:changed,deliveryStatus:"completed"});
  } finally { lock.releaseLock(); }
}
function handleShopDeliveryShipping(e) { return updateShopDeliveryByManager_(e, "shipping"); }
function handleShopDeliveryComplete(e) { return updateShopDeliveryByManager_(e, "completed"); }
function handleShopDeliveryCancel(e) { return updateShopDeliveryByManager_(e, "cancelled"); }

/** POST mode=shop_use: 구버전 클라이언트 호환용. 이제 실제 사용 대신 배송 요청으로 처리합니다. */
function handleShopUse(e) {
  return handleShopRequestDelivery(e);
}

function moaruCommandKey_(userId) { return MOARU_COMMAND_PROPERTY_PREFIX + moaruSafeKey_(userId); }
function pruneMoaruCommands_(commands, now) {
  const current = Number(now) || Date.now();
  return (Array.isArray(commands) ? commands : []).filter(function (command) {
    if (!command || typeof command !== "object" || !command.id) return false;
    const createdAt = Number(command.createdAt) || 0;
    // createdAt이 없는 구버전 명령은 임의 삭제하지 않습니다.
    return !createdAt || current - createdAt <= MOARU_COMMAND_TTL_MS;
  }).slice(-MOARU_COMMAND_LIMIT);
}
function writeMoaruCommands_(userId, commands) {
  const properties = PropertiesService.getScriptProperties(), key = moaruCommandKey_(userId), queue = pruneMoaruCommands_(commands);
  if (!queue.length) { properties.deleteProperty(key);return []; }
  properties.setProperty(key, JSON.stringify(queue));
  return queue;
}
function readMoaruCommandsSnapshot_(userId) {
  // 읽기 전용 폴링 경로. 관리자 dispatch와 동시에 실행되어도 새 명령을 덮어쓰지 않습니다.
  const properties = PropertiesService.getScriptProperties(), key = moaruCommandKey_(userId), raw = properties.getProperty(key);
  if (!raw) return [];
  try { return pruneMoaruCommands_(JSON.parse(raw)); }
  catch (error) { return []; }
}
function readMoaruCommands_(userId) {
  // 정리/ACK처럼 ScriptLock을 잡은 쓰기 경로에서만 사용합니다.
  const properties = PropertiesService.getScriptProperties(), key = moaruCommandKey_(userId), raw = properties.getProperty(key);
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { properties.deleteProperty(key);return []; }
  const queue = pruneMoaruCommands_(parsed);
  if (!queue.length) { properties.deleteProperty(key);return []; }
  if (!Array.isArray(parsed) || queue.length !== parsed.length || JSON.stringify(queue) !== raw) properties.setProperty(key, JSON.stringify(queue));
  return queue;
}

/**
 * 기존 Script Properties에 쌓인 빈 MOARU_COMMANDS_* 항목을 한 번 정리할 때 직접 실행합니다.
 * - 빈 배열/깨진 값: 삭제
 * - createdAt이 있고 30일 지난 명령: 제거
 * - 아직 전달되지 않은 정상 명령: 보존
 */
function cleanupMoaruCommandPropertiesOnce() {
  const properties = PropertiesService.getScriptProperties(), all = properties.getProperties(), now = Date.now();
  let scanned = 0, deleted = 0, compacted = 0, kept = 0;
  Object.keys(all).forEach(function (key) {
    if (key.indexOf(MOARU_COMMAND_PROPERTY_PREFIX) !== 0) return;
    scanned++;
    let parsed;
    try { parsed = JSON.parse(all[key] || "[]"); }
    catch (error) { properties.deleteProperty(key);deleted++;return; }
    const queue = pruneMoaruCommands_(parsed, now);
    if (!queue.length) { properties.deleteProperty(key);deleted++;return; }
    const next = JSON.stringify(queue);
    if (next !== all[key]) { properties.setProperty(key, next);compacted++; }
    kept++;
  });
  const result = { scanned: scanned, deleted: deleted, compacted: compacted, kept: kept };
  console.log("MOARU_COMMAND_PROPERTIES_CLEANUP", JSON.stringify(result));
  return result;
}

/**
 * 쇼핑 Script Properties 정리.
 * - 실제 보유/배송요청/배송중/취소 상품은 유지
 * - 배송완료 후 7일 지난 보관함 항목만 삭제
 * - 48시간 지난 선물/배송 요청 영수증 삭제
 * - 실제 보관함 항목이 이미 없는 구매 소유권 포인터 삭제
 */
function cleanupMoaruShopProperties_() {
  const properties = PropertiesService.getScriptProperties(), all = properties.getProperties(), now = Date.now();
  const completedCutoff = now - MOARU_SHOP_COMPLETED_TTL_MS, receiptCutoff = now - MOARU_SHOP_RECEIPT_TTL_MS;
  const removed = { inventoryRows: 0, giftReceipts: 0, deliveryReceipts: 0, legacyInventory: 0, purchaseOwners: 0 };

  // 시트의 배송완료 상품은 사용자 화면 보존기간과 맞춰 7일 뒤 실제 행을 삭제합니다.
  const sheet = getOrCreateShopInventorySheet_(), lastRow = sheet.getLastRow(), deleteRows = [], affectedOwners = {};
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, MOARU_SHOP_INVENTORY_HEADERS.length).getValues().forEach(function (row, index) {
      const item = shopInventoryRowToItem_(row), status = normalizeDeliveryStatus_(item), completedAt = Number(item.deliveryCompletedAt || item.usedAt) || 0;
      if (status === "completed" && completedAt > 0 && completedAt <= completedCutoff) { deleteRows.push(index + 2);affectedOwners[item.ownerId] = true; }
    });
    deleteRows.sort(function (a,b) { return b-a; }).forEach(function (row) { sheet.deleteRow(row);removed.inventoryRows++; });
    Object.keys(affectedOwners).forEach(clearShopInventoryCache_);
  }

  // 선물/배송 재시도 영수증은 48시간 뒤 제거합니다.
  Object.keys(all).forEach(function (key) {
    let bucket = "", timestamp = 0;
    if (key.indexOf(MOARU_SHOP_GIFT_REQUEST_PREFIX) === 0) bucket = "giftReceipts";
    else if (key.indexOf(MOARU_SHOP_DELIVERY_REQUEST_PREFIX) === 0) bucket = "deliveryReceipts";
    else return;
    try { const value = JSON.parse(all[key] || "{}");timestamp = Number(value.createdAt || value.requestedAt) || 0; } catch (error) {}
    if (timestamp > receiptCutoff) return;
    properties.deleteProperty(key);removed[bucket]++;
  });

  // 마이그레이션이 완료된 구형 상품별 Property와 구매 포인터는 더 이상 유지하지 않습니다.
  const currentIds = {};
  readShopInventorySheetItems_().forEach(function (item) { currentIds[item.id] = item.ownerId; });
  Object.keys(all).forEach(function (key) {
    if (key.indexOf(SHOP_INVENTORY_PROPERTY_PREFIX) === 0) {
      try { const item = JSON.parse(all[key] || "null");if (item && item.id && currentIds[item.id] === String(item.ownerId || "")) { properties.deleteProperty(key);removed.legacyInventory++; } } catch (error) {}
    } else if (key.indexOf(SHOP_PURCHASE_OWNER_PROPERTY_PREFIX) === 0) {
      properties.deleteProperty(key);removed.purchaseOwners++;
    }
  });
  return removed;
}

/**
 * 기존에 쌓인 빈 명령 큐 + 오래된 쇼핑 속성을 한 번에 안전 정리합니다.
 * Apps Script 편집기에서 필요할 때 직접 실행해도 됩니다.
 */
function cleanupMoaruPropertiesOnce() {
  const migration = migrateLegacyShopInventoryToSheetOnce();
  const commandResult = cleanupMoaruCommandPropertiesOnce();
  const shopResult = cleanupMoaruShopProperties_();
  return { migration: migration, commands: commandResult, shop: shopResult };
}

function moaruSpreadsheetRetry_(action) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return action(); }
    catch (error) {
      lastError = error;
      const message = String(error && error.message || error || "");
      if (!/(?:Spreadsheet service|Service Spreadsheets|스프레드시트 서비스|문서에 액세스)/i.test(message)) throw error;
      if (attempt < 2 && Utilities && typeof Utilities.sleep === "function") Utilities.sleep(250 * (attempt + 1));
    }
  }
  console.error("MOARU_SPREADSHEET_RETRY_EXHAUSTED", lastError);
  throw new Error("COIN_SHEET_TEMPORARY_ERROR");
}
function moaruCoinChangeGuarded_(userId, action, amount) {
  const before = moaruSpreadsheetRetry_(function () { return getRewardUserData_(userId); }), beforeCoin = parseInt(before && before.coin, 10) || 0, delta = Math.abs(parseInt(amount, 10) || 0), expectedCoin = action === "add" ? beforeCoin + delta : beforeCoin - delta;
  try { return processCoinChangeUnlocked_(userId, action, amount); }
  catch (error) {
    const message = String(error && error.message || error || "");
    if (/(?:Spreadsheet service|Service Spreadsheets|스프레드시트 서비스|문서에 액세스)/i.test(message)) {
      const after = moaruSpreadsheetRetry_(function () { return getRewardUserData_(userId); }), afterCoin = parseInt(after && after.coin, 10) || 0;
      if (expectedCoin >= 0 && afterCoin === expectedCoin) return { success: true, newCoin: afterCoin, recovered: true };
      throw new Error("COIN_SHEET_TEMPORARY_ERROR");
    }
    throw error;
  }
}
function moaruAdminCoinChangeGuarded_(userId, signedAmount) {
  // handleAdminCoinReward가 이미 ScriptLock을 보유한 상태에서 호출됩니다. 중첩 lock 금지.
  const delta = parseInt(signedAmount, 10) || 0;
  if (!delta) return { success: false, error: "INVALID_COIN_AMOUNT" };
  const sheet = getSheet_("보상"), lastRow = sheet.getLastRow();
  if (lastRow < 2) return { success: false, error: "USER_NOT_FOUND" };
  const values = sheet.getRange(2, 1, lastRow - 1, Math.max(SHOP_COL_REWARD_COIN, SHOP_COL_REWARD_USER_ID)).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][SHOP_COL_REWARD_USER_ID - 1] || "").trim() !== String(userId || "").trim()) continue;
    const beforeCoin = requireCoinAmount_(values[i][SHOP_COL_REWARD_COIN - 1]);
    const newCoin = beforeCoin + delta;
    sheet.getRange(i + 2, SHOP_COL_REWARD_COIN).setValue(newCoin);
    return { success: true, newCoin: newCoin, beforeCoin: beforeCoin };
  }
  return { success: false, error: "USER_NOT_FOUND" };
}

function moaruRewardCoinMap_() {
  return moaruSpreadsheetRetry_(function () {
    const sheet = getSheet_("보상"), lastRow = sheet.getLastRow(), result = {};
    if (lastRow < 2) return result;
    sheet.getRange(2, 1, lastRow - 1, 3).getValues().forEach(function (row) {
      const userId = String(row[SHOP_COL_REWARD_USER_ID - 1] || "").trim();
      // coin.gs의 findRewardUserRow_와 동일하게 첫 번째 행을 기준으로 사용합니다.
      // 과거 중복 행이 남아 있어도 관리자 화면/일반 조회/쇼핑이 서로 다른 행을 보지 않게 합니다.
      if (userId && result[userId] === undefined) result[userId] = requireCoinAmount_(row[SHOP_COL_REWARD_COIN - 1]);
    });
    return result;
  });
}
function enqueueMoaruCommand_(userId, type, payload, issuedBy, commandId) {
  const queue = readMoaruCommands_(userId);
  const id = String(commandId || Utilities.getUuid());
  if (queue.some(function (command) { return String(command && command.id) === id; })) return id;
  queue.push({ id: id, type: type, payload: payload || {}, createdAt: Date.now(), issuedBy: String(issuedBy || "admin") });
  writeMoaruCommands_(userId, queue);
  return id;
}

/** 호출자는 ScriptLock을 보유합니다. 대상별 읽기/쓰기를 한 번의 배치로 묶습니다. */
function enqueueMoaruCommandsBatch_(entries) {
  const properties = PropertiesService.getScriptProperties(), stored = properties.getProperties(), updates = {};
  entries.forEach(function (entry) {
    const key = moaruCommandKey_(entry.userId);let queue = [];
    try { queue = JSON.parse(updates[key] || stored[key] || "[]"); } catch (error) {}
    queue = pruneMoaruCommands_(queue);
    if (!queue.some(function (row) { return row.id === entry.command.id; })) queue.push(entry.command);
    updates[key] = JSON.stringify(pruneMoaruCommands_(queue));
  });
  if (Object.keys(updates).length) properties.setProperties(updates, false);
}
function notifyMoaruCoinBatch_(rewarded, amount, reason, issuedBy, requestId) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2500)) { console.warn("ADMIN_COIN_NOTIFY_BUSY");return; }
  try {
    const createdAt = Date.now();
    enqueueMoaruCommandsBatch_(rewarded.map(function (row, index) { return { userId: row.user_id, command: { id: requestId ? "coin-" + requestId + "-" + index : Utilities.getUuid(), type: "COIN_REWARD", payload: { amount: amount, newCoin: row.newCoin, reason: reason }, issuedBy: String(issuedBy), createdAt: createdAt } }; }));
  } catch (error) { console.error("ADMIN_COIN_NOTIFY_FAILED", error); }
  finally { lock.releaseLock(); }
}

/** POST mode=admin_dispatch: 관리자 토큰을 서버에서 확인한 뒤 사용자 큐에 기록 */
function handleAdminDispatch(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  let targets = [], payload = {};
  try { targets = JSON.parse(p.targets_json || "[]");payload = JSON.parse(p.payload_json || "{}"); } catch (error) { return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" }); }
  // 대상 목록은 관리자 화면의 서버 user_directory에서 받은 user_id입니다.
  // 관리자 토큰을 이미 검증했으므로 dispatch마다 전체 로그인 시트를 다시 읽지 않습니다.
  // 알 수 없는 id가 들어와도 해당 큐는 실제 로그인 사용자가 조회할 수 없고 TTL 정리 대상일 뿐입니다.
  targets = targets.map(function (id) { return String(id || "").trim(); }).filter(function (id, index, list) { return id && id.length <= 100 && list.indexOf(id) === index; }).slice(0, 200);
  const type = String(p.command_type || "NOTICE").trim().slice(0, 20), requestId = String(p.request_id || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 100);if (!targets.length) return shopJson_({ ok: false, error: "NO_TARGETS" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const createdAt = Date.now();
    enqueueMoaruCommandsBatch_(targets.map(function (target, index) { return { userId: target, command: { id: requestId ? "admin-" + requestId + "-" + index : Utilities.getUuid(), type: type, payload: payload, issuedBy: String(p.user_id), createdAt: createdAt } }; }));
    return shopJson_({ ok: true, count: targets.length });
  } finally { lock.releaseLock(); }
}

/** POST mode=admin_user_balances: 관리자 대상 명단에 표시할 현재 코인 잔액 */
function handleAdminUserBalances(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  // 관리자 대상 목록과 코인 seed 기준을 하나로 맞춘다.
  // 등록 사용자는 모두 반환하고, 아직 보상 시트 행이 없는 계정은 0으로 표시한다.
  // 실제 관리자 증감 후 economy_sheet_sync가 해당 행을 생성해 백업한다.
  const users = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); });
  const coins = moaruRewardCoinMap_();
  const rows = Object.keys(users).map(function (userId) {
    const hasCoinAccount = Object.prototype.hasOwnProperty.call(coins, userId);
    return { user_id: userId, coin: hasCoinAccount ? coins[userId] : 0, coin_account: hasCoinAccount };
  });
  return shopJson_({ ok: true, users: rows });
}

function moaruAdminCoinReceiptResult_(receipt) {
  const targets = Array.isArray(receipt && receipt.targets) ? receipt.targets.map(String) : [], coins = Array.isArray(receipt && receipt.newCoins) ? receipt.newCoins : [];
  const rewarded = targets.map(function (id, index) { return { user_id: id, newCoin: Number(coins[index]) || 0 }; });
  return { ok: true, count: rewarded.length, amount: Number(receipt && receipt.amount) || 0, rewarded: rewarded, failed: [], reason: String(receipt && receipt.reason || "관리자 보상"), recovered: Boolean(receipt && receipt.recovered) };
}

/** POST mode=admin_coin_reward: 관리자 토큰 확인 후 등록 사용자의 코인을 증감합니다. */
function handleAdminCoinReward(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  const amount = parseInt(p.amount, 10);
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100000) return shopJson_({ ok: false, error: "INVALID_COIN_AMOUNT" });
  let targets = [];
  try { targets = JSON.parse(p.targets_json || "[]"); } catch (error) { return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" }); }
  const requestId = String(p.request_id || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 100), registeredUsers = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); });
  /* 대상 순서를 요청마다 동일하게 고정합니다. 새로고침 뒤 같은 사람을 다른 순서로 선택해도 같은 request_id 계약이 깨지지 않습니다. */
  targets = targets.map(String).filter(function (id, index, list) { return id && list.indexOf(id) === index && registeredUsers[id]; }).sort().slice(0, 200);
  if (!targets.length) return shopJson_({ ok: false, error: "NO_TARGETS" });
  const receipts = PropertiesService.getScriptProperties(), receiptKey = requestId ? MOARU_ADMIN_COIN_REQUEST_PREFIX + requestId : "";
  let prior = null; if (receiptKey) { try { prior = JSON.parse(receipts.getProperty(receiptKey) || "null"); } catch (error) { prior = null; } }
  if (prior && (Number(prior.amount) !== amount || JSON.stringify(prior.targets || []) !== JSON.stringify(targets))) return shopJson_({ ok: false, error: "COIN_REQUEST_CONFLICT" });
  if (prior && prior.status === "done") return shopJson_(moaruAdminCoinReceiptResult_(prior));
  const lock = LockService.getScriptLock(); if (!lock.tryLock(2500)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  let lockHeld = true;
  try {
    if (receiptKey) { try { prior = JSON.parse(receipts.getProperty(receiptKey) || "null"); } catch (error) { prior = null; } }
    if (prior && prior.status === "done") return shopJson_(moaruAdminCoinReceiptResult_(prior));
    const sheet = getSheet_(SHOP_REWARD_SHEET_NAME), lastRow = sheet.getLastRow();
    if (lastRow < 2) return shopJson_({ ok: false, error: "NO_TARGETS" });
    const rowCount = lastRow - 1, range = sheet.getRange(2, 1, rowCount, Math.max(SHOP_COL_REWARD_COIN, SHOP_COL_REWARD_USER_ID)), values = moaruSpreadsheetRetry_(function () { return range.getValues(); });
    const rowByUser = {}, missing = [];
    values.forEach(function (row, index) { const id = String(row[SHOP_COL_REWARD_USER_ID - 1] || "").trim(); if (id && rowByUser[id] === undefined) rowByUser[id] = index; });
    targets.forEach(function (id) { if (rowByUser[id] === undefined) missing.push(id); });
    if (missing.length) return shopJson_({ ok: false, error: "NO_TARGETS", missing: missing });

    /*
     * committing 영수증은 setValues 직전에 before/expected를 저장합니다.
     * Apps Script가 코인 기록 뒤 done 영수증을 쓰기 전에 끊겨도, 재요청에서 expected 상태를 확인해
     * 다시 더하지 않고 완료만 복구합니다. before도 expected도 아닌 값이 섞여 있으면 중복 지급보다
     * 안전한 충돌 반환을 택합니다.
     */
    let beforeCoins = prior && Array.isArray(prior.beforeCoins) ? prior.beforeCoins.map(Number) : null, expectedCoins = prior && Array.isArray(prior.expectedCoins) ? prior.expectedCoins.map(Number) : null;
    if (prior && prior.status === "committing" && beforeCoins && expectedCoins && beforeCoins.length === targets.length && expectedCoins.length === targets.length) {
      const alreadyApplied = targets.every(function (id, index) { return Number(values[rowByUser[id]][SHOP_COL_REWARD_COIN - 1]) === Number(expectedCoins[index]); });
      const notApplied = targets.every(function (id, index) { return Number(values[rowByUser[id]][SHOP_COL_REWARD_COIN - 1]) === Number(beforeCoins[index]); });
      if (alreadyApplied) {
        const recoveredReason = String(p.reason || prior.reason || "관리자 보상").trim().slice(0, 80);
        const doneReceipt = { status: "done", amount: amount, targets: targets, newCoins: expectedCoins, reason: recoveredReason, recovered: true, createdAt: prior.createdAt || Date.now() };
        if (receiptKey) receipts.setProperty(receiptKey, JSON.stringify(doneReceipt));
        const recoveredResult = moaruAdminCoinReceiptResult_(doneReceipt);
        // 코인 원장 반영이 끝난 뒤에는 전역 ScriptLock을 먼저 놓습니다.
        // 사용자별 알림 큐 기록까지 잠금을 잡고 있으면 일일/과제 보상이 COIN_BUSY로 밀릴 수 있습니다.
        lock.releaseLock(); lockHeld = false;
        notifyMoaruCoinBatch_(recoveredResult.rewarded, amount, recoveredReason, p.user_id, requestId);
        return shopJson_(recoveredResult);
      }
      if (!notApplied) return shopJson_({ ok: false, error: "COIN_REQUEST_STATE_CONFLICT", message: "이전 코인 요청의 반영 상태를 안전하게 확정할 수 없습니다. 현재 잔액을 확인해주세요." });
      /* 전부 before 상태면 이전 시도는 실제 코인 반영 전 종료된 것이므로 아래에서 한 번만 다시 적용합니다. */
    } else {
      beforeCoins = targets.map(function (id) { return requireCoinAmount_(values[rowByUser[id]][SHOP_COL_REWARD_COIN - 1]); });
      expectedCoins = beforeCoins.map(function (before) { return before + amount; });
    }

    const rewarded = [];
    targets.forEach(function (id, targetIndex) { const index = rowByUser[id], next = Number(expectedCoins[targetIndex]); values[index][SHOP_COL_REWARD_COIN - 1] = next; rewarded.push({ user_id: id, newCoin: next }); });
    if (receiptKey) receipts.setProperty(receiptKey, JSON.stringify({ status: "committing", amount: amount, targets: targets, beforeCoins: beforeCoins, expectedCoins: expectedCoins, reason: String(p.reason || "관리자 보상").trim().slice(0, 80), createdAt: prior && prior.createdAt || Date.now() }));
    /* 대상별 setValue 반복이 아니라 코인 열을 한 번에 기록해 중간 사용자까지만 반영되는 부분 지급 창을 없앱니다. */
    moaruSpreadsheetRetry_(function () { sheet.getRange(2, SHOP_COL_REWARD_COIN, rowCount, 1).setValues(values.map(function (row) { return [row[SHOP_COL_REWARD_COIN - 1]]; })); return true; });
    rewarded.forEach(function (row) { try { if (typeof mirrorMoaruCoinToFirebase_ === "function") mirrorMoaruCoinToFirebase_(row.user_id, row.newCoin, "admin-coin", requestId ? "admin:" + requestId : "admin:" + Utilities.getUuid()); } catch (mirrorError) { console.error("ADMIN_COIN_FIREBASE_MIRROR_FAILED", row.user_id, mirrorError); } });
    const result = { ok: true, count: rewarded.length, amount: amount, rewarded: rewarded, failed: [], reason: String(p.reason || "관리자 보상").trim().slice(0, 80) };
    if (receiptKey) receipts.setProperty(receiptKey, JSON.stringify({ status: "done", amount: amount, targets: targets, newCoins: rewarded.map(function (row) { return row.newCoin; }), reason: result.reason, createdAt: prior && prior.createdAt || Date.now() }));
    /* 코인 원장과 영수증이 확정된 순간 전역 잠금을 해제합니다. 알림 큐는 원장 트랜잭션이 아닙니다. */
    lock.releaseLock(); lockHeld = false;
    notifyMoaruCoinBatch_(rewarded, amount, result.reason, p.user_id, requestId);
    return shopJson_(result);
  } finally { if (lockHeld) lock.releaseLock(); }
}

/** 10초 응답 제한 뒤에도 '취소'라고 오판하지 않도록 같은 request_id의 서버 완료 상태만 조회합니다. */
function handleAdminCoinRewardStatus(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  const requestId = String(p.request_id || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 100);
  if (!requestId) return shopJson_({ ok: false, error: "COIN_REWARD_PENDING" });
  let receipt = null; try { receipt = JSON.parse(PropertiesService.getScriptProperties().getProperty(MOARU_ADMIN_COIN_REQUEST_PREFIX + requestId) || "null"); } catch (error) { receipt = null; }
  if (receipt && receipt.status === "done") return shopJson_(moaruAdminCoinReceiptResult_(receipt));
  return shopJson_({ ok: true, status: receipt && receipt.status || "pending", count: 0, rewarded: [], failed: [] });
}

/** POST mode=user_commands: 본인 큐 조회 및 처리 완료 항목 삭제 */
function handleUserCommands(e) {
  const p = (e && e.parameter) || {}, userId = requireKnownMoaruUserCached_(p.user_id);if (!userId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  const ack = String(p.ack_ids || "").split(",").filter(Boolean);
  // 정상 로그인은 login_에서 6시간 사용자 캐시를 만들므로 10초 폴링마다 로그인 시트를 다시 읽지 않습니다.
  // 단순 조회는 읽기 전용 snapshot을 사용해 관리자 dispatch와의 Properties race도 피합니다.
  const currentCoin = function () {
    try {
      const reward = moaruSpreadsheetRetry_(function () { return getRewardUserData_(userId); });
      return reward ? requireCoinAmount_(reward.coin) : null;
    } catch (error) {
      // 명령 수신은 계속하되 실패한 잔액을 확정값으로 보내지 않습니다.
      console.warn("USER_COMMAND_COIN_UNAVAILABLE", String(error && error.message || error));
      return null;
    }
  };
  if (!ack.length) return shopJson_({ ok: true, commands: readMoaruCommandsSnapshot_(userId), coin: currentCoin() });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2500)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    const queue = readMoaruCommands_(userId), remaining = queue.filter(function (command) { return ack.indexOf(String(command.id)) < 0; });
    if (remaining.length !== queue.length) writeMoaruCommands_(userId, remaining);
    // ACK는 명령 확인만 수행합니다. 잠금 안에서 시트 잔액을 중복 조회하지 않습니다.
    return shopJson_({ ok: true, commands: remaining });
  } finally { lock.releaseLock(); }
}

function moaruTaskStore_() { return PropertiesService.getDocumentProperties(); }
function moaruTaskPropertyKey_(taskId) { return MOARU_TASK_PROPERTY_PREFIX + moaruSafeKey_(taskId); }
function normalizeMoaruTaskState_(task) {
  if (!task || typeof task !== "object") return task;
  if (task.status === "open" && (String(task.answer || "").trim() || String(task.imageData || "").trim())) {
    task.status = "submitted";
    task.submittedAt = Number(task.submittedAt) || Number(task.updatedAt) || Date.now();
  }
  return task;
}
function readMoaruTasks_() {
  const values = moaruTaskStore_().getProperties(), tasks = [];
  Object.keys(values).forEach(function (key) {
    if (key.indexOf(MOARU_TASK_PROPERTY_PREFIX) !== 0) return;
    try { const task = normalizeMoaruTaskState_(JSON.parse(values[key]));if (task && task.id && task.userId) tasks.push(task); }
    catch (error) { console.error("INVALID_MOARU_TASK", key, error); }
  });
  return tasks;
}
function readMoaruTask_(taskId) {
  try { return normalizeMoaruTaskState_(JSON.parse(moaruTaskStore_().getProperty(moaruTaskPropertyKey_(taskId)) || "null")); }
  catch (error) { return null; }
}
function serializeMoaruTask_(task) {
  const serialized = JSON.stringify(task || {});
  if (serialized.length > MOARU_TASK_MAX_ITEM_CHARS) throw new Error("TASK_STORAGE_ITEM_TOO_LARGE");
  return serialized;
}
function assertMoaruTaskCapacity_(updates) {
  const current = moaruTaskStore_().getProperties(), merged = {}, keys = Object.keys(current).filter(function (key) { return key.indexOf(MOARU_TASK_PROPERTY_PREFIX) === 0; });
  keys.forEach(function (key) { merged[key] = current[key]; });Object.keys(updates).forEach(function (key) { merged[key] = updates[key]; });
  const taskKeys = Object.keys(merged);if (taskKeys.length > MOARU_TASK_MAX_COUNT) throw new Error("TASK_STORAGE_FULL");
  const total = taskKeys.reduce(function (sum, key) { return sum + key.length + String(merged[key] || "").length; }, 0);
  if (total > MOARU_TASK_MAX_TOTAL_CHARS) throw new Error("TASK_STORAGE_FULL");
}
function writeMoaruTask_(task) {
  const key = moaruTaskPropertyKey_(task.id), updates = {};updates[key] = serializeMoaruTask_(task);assertMoaruTaskCapacity_(updates);moaruTaskStore_().setProperty(key, updates[key]);return task;
}
function writeMoaruTasks_(tasks) {
  const updates = {};tasks.forEach(function (task) { updates[moaruTaskPropertyKey_(task.id)] = serializeMoaruTask_(task); });assertMoaruTaskCapacity_(updates);moaruTaskStore_().setProperties(updates, false);return tasks;
}
function publicMoaruTask_(task) { const value = Object.assign({}, task);delete value.rewardPending;return value; }
function getOrCreateMoaruTaskBackupSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);let sheet = ss.getSheetByName(MOARU_TASK_BACKUP_SHEET);
  if (!sheet) { sheet = ss.insertSheet(MOARU_TASK_BACKUP_SHEET);sheet.getRange(1, 1, 1, MOARU_TASK_BACKUP_HEADERS.length).setValues([MOARU_TASK_BACKUP_HEADERS]);sheet.setFrozenRows(1); }
  return sheet;
}
function backupMoaruTaskEventStrict_(eventName, task, actor) {
  getOrCreateMoaruTaskBackupSheet_().appendRow([eventName, task.id, task.userId, task.nickname, task.title, task.rewardCoin, task.status, String(task.answer || "").slice(0, 1000), task.imageData ? "Y" : "N", String(task.feedback || "").slice(0, 100), task.updatedAt || Date.now(), String(actor || ""), new Date()]);
  return true;
}
function backupMoaruTaskEvent_(eventName, task, actor) {
  try { return backupMoaruTaskEventStrict_(eventName, task, actor); }
  catch (error) { console.error("MOARU_TASK_BACKUP_FAILED", eventName, task && task.id, error);return false; }
}

/** POST mode=task_sheet_sync - Firebase 과제 런타임의 결과를 시트에 장기 백업만 합니다. */
function handleTaskSheetSync(e) {
  const p = (e && e.parameter) || {}, caller = requireKnownMoaruUserCached_(p.user_id);
  if (!caller) return shopJson_({ ok: false, error: "USER_NOT_FOUND" });
  let event = null;try { event = JSON.parse(p.event_json || "null"); } catch (error) { return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" }); }
  const eventName = String(event && event.eventName || "").toUpperCase(), allowed = ["ASSIGNED","SUBMITTED","RETRY","COMPLETED","DELETED"], task = event && event.task;
  if (allowed.indexOf(eventName) < 0 || !task || !String(task.id || "").trim() || !String(task.userId || task.user_id || "").trim()) return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" });
  const clean = {
    id: String(task.id || "").slice(0, 160), userId: String(task.userId || task.user_id || "").slice(0, 100), nickname: String(task.nickname || "").slice(0, 30), title: String(task.title || "과제").slice(0, 80), rewardCoin: Math.max(0, Math.floor(Number(task.rewardCoin || task.reward_coin) || 0)), status: String(task.status || "").slice(0, 20), answer: String(task.answer || "").slice(0, 1000), imageData: task.imageData ? "Y" : "", feedback: String(task.feedback || "").slice(0, 100), updatedAt: Number(task.updatedAt || task.updated_at) || Date.now()
  };
  const txnId = String(event.txnId || ("task:" + eventName + ":" + clean.id + ":" + clean.updatedAt)).replace(/[^0-9A-Za-z:_-]/g, "").slice(0, 220), receiptKey = MOARU_TASK_BACKUP_RECEIPT_PREFIX + moaruSafeKey_(txnId), receipts = PropertiesService.getScriptProperties();
  if (receipts.getProperty(receiptKey)) return shopJson_({ ok: true, duplicate: true });
  const lock = LockService.getScriptLock();if (!lock.tryLock(3000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    if (receipts.getProperty(receiptKey)) return shopJson_({ ok: true, duplicate: true });
    backupMoaruTaskEventStrict_(eventName, clean, String(event.actor || caller).slice(0, 100));
    receipts.setProperty(receiptKey, JSON.stringify({ createdAt: Date.now() }));
    return shopJson_({ ok: true });
  } catch (error) { console.error("TASK_SHEET_SYNC_FAILED", txnId, error);return shopJson_({ ok: false, error: "TASK_BACKUP_FAILED" }); }
  finally { lock.releaseLock(); }
}
function cleanupCompletedMoaruTasks_() {
  const cutoff = Date.now() - MOARU_TASK_COMPLETED_TTL_MS, expired = readMoaruTasks_().filter(function (task) { return task.status === "completed" && task.completedAt > 0 && task.completedAt <= cutoff; });
  expired.forEach(function (task) { moaruTaskStore_().deleteProperty(moaruTaskPropertyKey_(task.id)); });return expired.length;
}
function cleanupMoaruTaskAssignReceipts_() {
  const cutoff = Date.now() - MOARU_TASK_COMPLETED_TTL_MS, receipts = PropertiesService.getScriptProperties(), values = receipts.getProperties(), prefixes = [MOARU_TASK_ASSIGN_REQUEST_PREFIX, MOARU_TASK_BACKUP_RECEIPT_PREFIX, MOARU_ADMIN_COIN_REQUEST_PREFIX, MOARU_SHOP_GIFT_REQUEST_PREFIX];let removed = 0;
  Object.keys(values).filter(function (key) { return prefixes.some(function (prefix) { return key.indexOf(prefix) === 0; }); }).forEach(function (key) { try { const value = JSON.parse(values[key] || "{}");if (Number(value.createdAt) > 0 && Number(value.createdAt) > cutoff) return; } catch (error) {}receipts.deleteProperty(key);removed++; });return removed;
}

/** 시간 기반 트리거 또는 과제 API에서 호출됩니다. 완료 48시간 뒤 서버 원본만 삭제하고 백업 시트는 유지합니다. */
function cleanupCompletedMoaruTasks() {
  const lock = LockService.getScriptLock();if (!lock.tryLock(5000)) return 0;
  try {
    const removed = cleanupCompletedMoaruTasks_();
    cleanupMoaruTaskAssignReceipts_();
    cleanupMoaruCommandPropertiesOnce();
    cleanupMoaruShopProperties_();
    try { cleanupExpiredShopAdminSessions_(); } catch (error) {}
    return removed;
  } finally { lock.releaseLock(); }
}
function setupMoaruTaskCleanupTrigger() {
  ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === "cleanupCompletedMoaruTasks"; }).forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  ScriptApp.newTrigger("cleanupCompletedMoaruTasks").timeBased().everyDays(1).atHour(3).create();
  return "모아루 완료 과제 정리 트리거 설정 완료";
}

function moaruRegisteredUserMap_() {
  const cache = CacheService.getScriptCache(), cacheKey = "moaru-registered-users-v2", cached = cache.get(cacheKey);
  if (cached) { try { const parsed = JSON.parse(cached);if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; } catch (error) {} }
  const sheet = getSheet_(LOGIN_SHEET), lastRow = sheet.getLastRow(), result = {};
  if (lastRow < 2) return result;
  sheet.getRange(2, 1, lastRow - 1, 4).getValues().forEach(function (row) {
    const id = String(row[0] || "").trim(), username = String(row[1] || "").trim(), nickname = String(row[3] || row[1] || id).trim();
    if (!id || isMoaruGuestIdentity_(id, username, nickname)) return;
    result[id] = nickname.slice(0, 30);
  });
  try { cache.put(cacheKey, JSON.stringify(result), 120); } catch (error) {}
  return result;
}

/** POST mode=admin_task_assign */
function handleAdminTaskAssign(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  const title = String(p.title || "").trim().slice(0, 80), descriptionRaw = String(p.description || ""), rewardCoin = Number(p.reward_coin);
  if (!title) return shopJson_({ ok: false, error: "INVALID_TASK_TITLE" });
  if (descriptionRaw.length > 1000) return shopJson_({ ok: false, error: "TASK_DESCRIPTION_TOO_LONG" });
  if (!Number.isInteger(rewardCoin) || rewardCoin < 1 || rewardCoin > 100000) return shopJson_({ ok: false, error: "INVALID_COIN_AMOUNT" });
  let requested = [];
  try { requested = JSON.parse(p.targets_json || "[]"); } catch (error) { return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" }); }
  const users = moaruSpreadsheetRetry_(function () { return moaruRegisteredUserMap_(); }), rewardCoins = moaruRewardCoinMap_(), targets = requested.map(String).filter(function (id, index, list) { return id && list.indexOf(id) === index && users[id] && Object.prototype.hasOwnProperty.call(rewardCoins, id); }).slice(0, 200);
  if (!targets.length) return shopJson_({ ok: false, error: "NO_TARGETS" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    cleanupCompletedMoaruTasks_();
    const requestId = String(p.request_id || "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 100), receiptKey = requestId ? MOARU_TASK_ASSIGN_REQUEST_PREFIX + requestId : "", receipts = PropertiesService.getScriptProperties();let receipt = null;
    if (receiptKey) { try { receipt = JSON.parse(receipts.getProperty(receiptKey) || "null"); } catch (error) { receipt = null; } }
    if (receipt && receipt.status === "done") return shopJson_(receipt.result);
    const now = Number(receipt && receipt.createdAt) || Date.now(), tasks = targets.map(function (target, index) { return { id: requestId ? "task-" + requestId + "-" + index : "task-" + Utilities.getUuid(), userId: target, nickname: users[target], title: title, description: descriptionRaw.trim(), rewardCoin: rewardCoin, status: "open", createdAt: now, issuedBy: String(p.user_id), updatedAt: now }; }), ids = tasks.map(function (task) { return task.id; });
    if (receiptKey && !receipt) { receipt = { status: "pending", createdAt: now };receipts.setProperty(receiptKey, JSON.stringify(receipt)); }
    const missingTasks = tasks.filter(function (task) { return !readMoaruTask_(task.id); });if (missingTasks.length) writeMoaruTasks_(missingTasks);
    missingTasks.forEach(function (task) { backupMoaruTaskEvent_("ASSIGNED", task, p.user_id); });
    tasks.forEach(function (task, index) { enqueueMoaruCommand_(task.userId, "TASK_ASSIGNED", { taskId: task.id, title: title, rewardCoin: rewardCoin }, p.user_id, requestId ? "task-assign-" + requestId + "-" + index : ""); });
    const result = { ok: true, count: tasks.length, task_ids: ids };if (receiptKey) receipts.setProperty(receiptKey, JSON.stringify({ status: "done", createdAt: now, result: result }));return shopJson_(result);
  } finally { lock.releaseLock(); }
}

/** POST mode=user_task_list */
function handleUserTaskList(e) {
  const p = (e && e.parameter) || {}, userId = requireKnownMoaruUserCached_(p.user_id);
  if (!userId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  // 완료 과제 전체 정리는 일일 cleanup 트리거에서 수행합니다. 읽기 요청마다 전체 Properties를 스캔하지 않습니다.
  const tasks = readMoaruTasks_().filter(function (task) { return task.userId === userId; }).sort(function (a, b) { return b.createdAt - a.createdAt; }).slice(0, 100).map(publicMoaruTask_);
  return shopJson_({ ok: true, tasks: tasks });
}

/** POST mode=user_task_submit */
function handleUserTaskSubmit(e) {
  const p = (e && e.parameter) || {}, userId = requireKnownMoaruUserCached_(p.user_id), taskId = String(p.task_id || "").trim();
  if (!userId) return shopJson_({ ok: false, error: "LOGIN_REQUIRED" });
  const answer = String(p.answer || ""), imageData = String(p.image_data || "").trim();
  if (answer.length > 1000) return shopJson_({ ok: false, error: "TASK_ANSWER_TOO_LONG" });
  if (!answer.trim() && !imageData) return shopJson_({ ok: false, error: "TASK_ANSWER_REQUIRED" });
  if (imageData.length > MOARU_TASK_IMAGE_MAX_CHARS || (imageData && !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imageData))) return shopJson_({ ok: false, error: "INVALID_TASK_IMAGE" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    cleanupCompletedMoaruTasks_();const task = readMoaruTask_(taskId);
    if (task && task.userId !== userId) return shopJson_({ ok: false, error: "TASK_NOT_FOUND" });
    if (!task) return shopJson_({ ok: false, error: "TASK_NOT_FOUND" });
    if (task.status === "completed") return shopJson_({ ok: false, error: "TASK_ALREADY_COMPLETED" });
    const cleanAnswer = answer.trim();if (task.status === "submitted" && String(task.answer || "") === cleanAnswer && String(task.imageData || "") === imageData) return shopJson_({ ok: true, task: publicMoaruTask_(task), alreadySubmitted: true });
    const now = Date.now();task.answer = cleanAnswer;task.imageData = imageData;task.status = "submitted";task.feedback = "";task.submittedAt = now;task.updatedAt = now;writeMoaruTask_(task);backupMoaruTaskEvent_("SUBMITTED", task, userId);
    if (task.issuedBy) enqueueMoaruCommand_(task.issuedBy, "TASK_SUBMITTED", { taskId: task.id, userId: task.userId, nickname: task.nickname, title: task.title, submittedAt: now }, userId);
    return shopJson_({ ok: true, task: publicMoaruTask_(task) });
  } finally { lock.releaseLock(); }
}

/** POST mode=admin_task_list */
function handleAdminTaskList(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token);
  if (!auth.ok) return shopJson_(auth);
  // 관리자 목록 읽기도 전체 정리를 동반하지 않습니다.
  const tasks = readMoaruTasks_().sort(function (a, b) { return b.updatedAt - a.updatedAt; }).slice(0, 200).map(publicMoaruTask_);
  return shopJson_({ ok: true, tasks: tasks });
}

/** 관리자 과제 ID 목록을 정규화합니다. */
function parseMoaruTaskIds_(raw) {
  let values = [];
  try { values = JSON.parse(raw || "[]"); } catch (error) { return null; }
  if (!Array.isArray(values)) return null;
  return values.map(function (value) { return String(value || "").trim(); }).filter(function (id, index, list) { return id && list.indexOf(id) === index; }).slice(0, 200);
}

/** 단건/일괄 검토가 함께 사용하는 잠금 내부 처리입니다. */
function reviewMoaruTaskUnlocked_(taskId, action, feedback, actor, firebaseReward, firebaseMode) {
  const task = readMoaruTask_(taskId);
  if (!task) return { ok: false, task_id: taskId, error: "TASK_NOT_FOUND" };
  if (task.status !== "submitted" && !(action === "complete" && task.status === "completed")) return { ok: false, task_id: taskId, user_id: task.userId, error: "TASK_NOT_SUBMITTED" };
  if (task.status === "completed") return { ok: true, task_id: task.id, user_id: task.userId, task: publicMoaruTask_(task), alreadyCompleted: true };
  const now = Date.now();task.reviewedAt = now;task.updatedAt = now;task.feedback = feedback;
  if (action === "retry") {
    if (task.rewardPending) return { ok: false, task_id: task.id, user_id: task.userId, error: "COIN_REWARD_PENDING" };
    task.status = "retry";writeMoaruTask_(task);backupMoaruTaskEvent_("RETRY", task, actor);
    enqueueMoaruCommand_(task.userId, "TASK_RETRY", { taskId: task.id, title: task.title, feedback: feedback }, actor);
    return { ok: true, task_id: task.id, user_id: task.userId, task: publicMoaruTask_(task) };
  }
  let result;
  if (firebaseMode) {
    const fb = firebaseReward && typeof firebaseReward === "object" ? firebaseReward : null;
    if (!fb || Number(fb.amount) !== Number(task.rewardCoin) || !Number.isFinite(Number(fb.newCoin))) return { ok: false, task_id: task.id, user_id: task.userId, error: "FIREBASE_REWARD_REQUIRED" };
    result = { success: true, newCoin: Number(fb.newCoin), recovered: fb.applied === false };
  } else {
    if (!task.rewardPending) {
      const before = moaruSpreadsheetRetry_(function () { return getRewardUserData_(task.userId); }), beforeCoin = parseInt(before && before.coin, 10) || 0;
      task.rewardPending = { beforeCoin: beforeCoin, expectedCoin: beforeCoin + task.rewardCoin, amount: task.rewardCoin, createdAt: now };writeMoaruTask_(task);
    }
    const currentReward = moaruSpreadsheetRetry_(function () { return getRewardUserData_(task.userId); }), currentCoin = parseInt(currentReward && currentReward.coin, 10) || 0, pending = task.rewardPending;
    if (currentCoin === Number(pending.expectedCoin)) result = { success: true, newCoin: currentCoin, recovered: true };
    else if (currentCoin === Number(pending.beforeCoin)) result = moaruCoinChangeGuarded_(task.userId, "add", task.rewardCoin);
    else return { ok: false, task_id: task.id, user_id: task.userId, error: "COIN_REWARD_STATE_CONFLICT" };
    if (!result || !result.success) return { ok: false, task_id: task.id, user_id: task.userId, error: "COIN_REWARD_FAILED" };
  }
  task.status = "completed";task.completedAt = now;task.rewardedAt = now;task.newCoin = Number(result.newCoin) || 0;delete task.rewardPending;writeMoaruTask_(task);backupMoaruTaskEvent_("COMPLETED", task, actor);
  enqueueMoaruCommand_(task.userId, "TASK_COMPLETED", { taskId: task.id, title: task.title, amount: task.rewardCoin, newCoin: task.newCoin, feedback: feedback }, actor);
  return { ok: true, task_id: task.id, user_id: task.userId, task: publicMoaruTask_(task) };
}

/** POST mode=admin_task_review */
function handleAdminTaskReview(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token), taskId = String(p.task_id || "").trim(), action = String(p.action || "").trim(), feedback = String(p.feedback || "").trim(), firebaseMode = String(p.firebase_mode || "") === "1";
  let firebaseReward = null;try { firebaseReward = JSON.parse(String(p.firebase_reward_json || "{}")) || null; } catch (error) { firebaseReward = null; }
  if (!auth.ok) return shopJson_(auth);
  if (["complete", "retry"].indexOf(action) < 0) return shopJson_({ ok: false, error: "INVALID_TASK_REVIEW" });
  if (feedback.length > 100) return shopJson_({ ok: false, error: "TASK_FEEDBACK_TOO_LONG" });
  if (action === "retry" && !feedback) return shopJson_({ ok: false, error: "TASK_FEEDBACK_REQUIRED" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(2000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try { cleanupCompletedMoaruTasks_();return shopJson_(reviewMoaruTaskUnlocked_(taskId, action, feedback, p.user_id, firebaseReward, firebaseMode)); }
  finally { lock.releaseLock(); }
}

/** POST mode=admin_task_bulk_review - 선택 과제를 같은 액션/피드백으로 일괄 검토합니다. */
function handleAdminTaskBulkReview(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token), action = String(p.action || "complete").trim(), feedback = String(p.feedback || "").trim(), taskIds = parseMoaruTaskIds_(p.task_ids_json), firebaseMode = String(p.firebase_mode || "") === "1";
  let firebaseRewards = {};try { firebaseRewards = JSON.parse(String(p.firebase_rewards_json || "{}")) || {}; } catch (error) { firebaseRewards = {}; }
  if (!auth.ok) return shopJson_(auth);
  if (!taskIds) return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" });
  if (!taskIds.length) return shopJson_({ ok: false, error: "NO_TASKS_SELECTED" });
  if (["complete", "retry"].indexOf(action) < 0) return shopJson_({ ok: false, error: "INVALID_TASK_REVIEW" });
  if (feedback.length > 100) return shopJson_({ ok: false, error: "TASK_FEEDBACK_TOO_LONG" });
  if (action === "retry" && !feedback) return shopJson_({ ok: false, error: "TASK_FEEDBACK_REQUIRED" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(5000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    cleanupCompletedMoaruTasks_();
    const results = taskIds.map(function (taskId) { return reviewMoaruTaskUnlocked_(taskId, action, feedback, p.user_id, firebaseRewards[taskId] || null, firebaseMode); }), succeeded = results.filter(function (row) { return row.ok; }).length;
    return shopJson_({ ok: true, count: succeeded, failed: results.length - succeeded, results: results });
  } finally { lock.releaseLock(); }
}

/** POST mode=admin_task_bulk_delete - 코인을 지급/차감하지 않고 선택 과제를 삭제합니다. */
function handleAdminTaskBulkDelete(e) {
  const p = (e && e.parameter) || {}, auth = requireAdminToken_(p.user_id, p.admin_token), taskIds = parseMoaruTaskIds_(p.task_ids_json);
  if (!auth.ok) return shopJson_(auth);
  if (!taskIds) return shopJson_({ ok: false, error: "INVALID_COMMAND_DATA" });
  if (!taskIds.length) return shopJson_({ ok: false, error: "NO_TASKS_SELECTED" });
  const lock = LockService.getScriptLock();if (!lock.tryLock(5000)) return shopJson_({ ok: false, error: "SHOP_BUSY" });
  try {
    cleanupCompletedMoaruTasks_();
    const store = moaruTaskStore_(), results = taskIds.map(function (taskId) {
      const task = readMoaruTask_(taskId);
      if (!task) return { ok: false, task_id: taskId, error: "TASK_NOT_FOUND" };
      if (task.rewardPending) return { ok: false, task_id: task.id, user_id: task.userId, error: "TASK_DELETE_CONFLICT" };
      const snapshot = Object.assign({}, task, { status: "deleted", updatedAt: Date.now() });
      backupMoaruTaskEvent_("DELETED", snapshot, p.user_id);
      store.deleteProperty(moaruTaskPropertyKey_(task.id));
      enqueueMoaruCommand_(task.userId, "TASK_DELETED", { taskId: task.id, title: task.title }, p.user_id);
      return { ok: true, task_id: task.id, user_id: task.userId };
    }), succeeded = results.filter(function (row) { return row.ok; }).length;
    return shopJson_({ ok: true, count: succeeded, failed: results.length - succeeded, results: results });
  } finally { lock.releaseLock(); }
}

function shopRandomWeight_(price) {
  const value = Math.max(1, Number(price) || 1);
  // 같은 가격군 안에서도 가치(가격)가 높을수록 당첨 확률이 계속 낮아집니다.
  return 1 / value;
}

function pickWeightedShopProductFromGroup_(rows) {
  const items = (rows || []).filter(function (product) { return product && product.id && product.active && Number(product.price) > 0; });
  if (!items.length) return null;
  const total = items.reduce(function (sum, product) { return sum + shopRandomWeight_(product.price); }, 0);
  let cursor = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    cursor -= shopRandomWeight_(items[i].price);
    if (cursor <= 0) return items[i];
  }
  return items[items.length - 1];
}

function pickWeightedShopProduct_(products) {
  const rows = (products || []).filter(function (product) { return product && product.id && product.active && Number(product.price) > 0 && (product.quantity === null || product.quantity === undefined || Number(product.quantity) > 0); });
  if (!rows.length) return null;
  const low = rows.filter(function (product) { const price = Number(product.price) || 0;return price >= 1 && price <= 3; });
  const high = rows.filter(function (product) { return Number(product.price) >= 4; });
  if (!low.length) return pickWeightedShopProductFromGroup_(high);
  if (!high.length) return pickWeightedShopProductFromGroup_(low);
  // 가격군 확률을 상품 개수와 무관하게 먼저 70% / 30%로 고정합니다.
  return Math.random() < 0.70 ? pickWeightedShopProductFromGroup_(low) : pickWeightedShopProductFromGroup_(high);
}

function shopProductHasStock_(product) {
  return !!product && (product.quantity === null || product.quantity === undefined || Number(product.quantity) > 0);
}
function decrementShopProductStock_(product) {
  const current = normalizeShopProduct_(product);
  if (current.quantity === null || current.quantity === undefined) return { product: current, changed: false, remaining: null };
  if (current.quantity <= 0) return { product: current, changed: false, soldOut: true, remaining: 0 };
  const updated = normalizeShopProduct_(Object.assign({}, current, { quantity: current.quantity - 1 }));
  writeShopProduct_(updated);
  clearShopCatalogCaches_();
  return { product: updated, changed: true, remaining: updated.quantity };
}
function restoreShopProductStock_(beforeProduct) {
  if (!beforeProduct || beforeProduct.quantity === null || beforeProduct.quantity === undefined) return;
  writeShopProduct_(normalizeShopProduct_(beforeProduct));
  clearShopCatalogCaches_();
}

function findRewardUserForShop_(userId) {
  const id = String(userId || "").trim(), sheet = getSheet_("보상"), lastRow = sheet.getLastRow();
  if (!id || lastRow < 2) return null;
  // coin.gs의 findRewardUserRow_와 동일하게 위에서부터 첫 번째 일치 행만 사용합니다.
  const values = sheet.getRange(2, 1, lastRow - 1, 3).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][SHOP_COL_REWARD_USER_ID - 1] || "").trim() !== id) continue;
    return { sheet: sheet, row: i + 2, userId: id, username: String(values[i][SHOP_COL_REWARD_USERNAME - 1] || ""), coin: requireCoinAmount_(values[i][SHOP_COL_REWARD_COIN - 1]) };
  }
  return null;
}
function setRewardCoinForShopGuarded_(reward, newCoin) {
  const expected = Math.max(0, Math.floor(Number(newCoin) || 0));
  try { reward.sheet.getRange(reward.row, SHOP_COL_REWARD_COIN).setValue(expected);return { success: true, newCoin: expected }; }
  catch (error) {
    const message = String(error && error.message || error || "");
    if (!/(?:Spreadsheet service|Service Spreadsheets|스프레드시트 서비스|문서에 액세스)/i.test(message)) throw error;
    const actual = parseInt(moaruSpreadsheetRetry_(function () { return reward.sheet.getRange(reward.row, SHOP_COL_REWARD_COIN).getValue(); }), 10) || 0;
    if (actual === expected) return { success: true, newCoin: actual, recovered: true };
    throw new Error("COIN_SHEET_TEMPORARY_ERROR");
  }
}

/** POST mode=shop_purchase */
function handleShopPurchase(e) {
  const p = (e && e.parameter) || {};
  const userId = requireKnownMoaruUser_(p.user_id);
  const randomMode = String(p.random_purchase || "") === "1";
  const productId = String(p.product_id || "").trim();
  const purchaseKey = String(p.purchase_key || "").trim();
  const clientPrice = parseInt(p.price, 10);
  const expectedName = String(p.expected_name || "").trim().slice(0, 60);
  const expectedDescription = String(p.expected_description || "").trim().slice(0, 160);
  const expectedUpdatedAt = Number(p.expected_updated_at) || 0;

  if (!userId || !purchaseKey || (!randomMode && (!productId || isNaN(clientPrice)))) return shopJson_({ ok: false, error: "MISSING_PARAM" });
  if (purchaseKey.length > 180) return shopJson_({ ok: false, error: "INVALID_PURCHASE_KEY" });
  if (randomMode && !isNaN(clientPrice) && clientPrice !== SHOP_RANDOM_PURCHASE_PRICE) return shopJson_({ ok: false, error: "PRICE_CHANGED", message: "랜덤구매 비용이 변경되었습니다." });

  /*
   * ScriptLock은 코인/재고/구매로그의 원자성에 필요한 구간에서만 보유합니다.
   * 보관함 시트 기록은 구매로그가 확정된 뒤 수행해, 그 Spreadsheet I/O가 느려져도
   * coin_reward 등 다른 코인 작업의 전역 Lock을 붙잡지 않습니다.
   */
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) return shopJson_({ ok: false, error: "SHOP_BUSY", message: "잠시 후 다시 시도해주세요." });

  let finalized = null;
  try {
    const logSheet = getOrCreateShopPurchaseLogSheet_();
    const duplicate = findShopPurchase_(logSheet, purchaseKey);
    if (duplicate) {
      if (duplicate.userId !== userId || (!randomMode && duplicate.productId !== productId)) return shopJson_({ ok: false, error: "PURCHASE_KEY_CONFLICT" });
      const currentProduct = readShopCatalog_()[duplicate.productId] || {};
      const duplicateProduct = normalizeShopProduct_(Object.assign({}, currentProduct, {
        id: duplicate.productId,
        name: duplicate.productName || currentProduct.name || "상품",
        price: duplicate.price || currentProduct.price || 1
      }));
      finalized = {
        duplicate: true,
        product: duplicateProduct,
        originalPrice: Number(currentProduct.price) || Number(duplicateProduct.price) || 0,
        chargePrice: Number(duplicate.price) || Number(duplicateProduct.price) || 0,
        newCoin: duplicate.newCoin,
        remainingQuantity: duplicateProduct.quantity
      };
    } else {
      const catalog = readShopCatalog_();
      let product = null, chargePrice = 0, originalPrice = 0;
      if (randomMode) {
        product = pickWeightedShopProduct_(Object.keys(catalog).map(function (key) { return normalizeShopProduct_(catalog[key]); }));
        if (!product) return shopJson_({ ok: false, error: "NO_RANDOM_PRODUCTS", message: "추첨할 상품이 아직 없습니다." });
        originalPrice = Number(product.price) || 0;
        chargePrice = SHOP_RANDOM_PURCHASE_PRICE;
      } else {
        product = normalizeShopProduct_(catalog[productId]);
        if (!product.id || !product.active || product.price <= 0) return shopJson_({ ok: false, error: "PRODUCT_NOT_AVAILABLE" });
        if (!shopProductHasStock_(product)) return shopJson_({ ok: false, error: "PRODUCT_SOLD_OUT", message: "품절된 상품입니다." });
        if (clientPrice !== product.price || expectedName !== product.name || expectedDescription !== product.description || expectedUpdatedAt !== product.updatedAt) return shopJson_({ ok: false, error: "PRODUCT_CHANGED", currentPrice: product.price, currentUpdatedAt: product.updatedAt, message: "상품 정보가 변경되었습니다. 최신 상품을 확인해주세요." });
        originalPrice = Number(product.price) || 0;
        chargePrice = product.price;
      }

      const reward = moaruSpreadsheetRetry_(function () { return findRewardUserForShop_(userId); });
      if (!reward) return shopJson_({ ok: false, error: "MISSING_PARAM" });
      const beforeCoin = reward.coin;
      if (beforeCoin < chargePrice) return shopJson_({ ok: false, error: "INSUFFICIENT_COIN", coin: beforeCoin });
      const coinResult = setRewardCoinForShopGuarded_(reward, beforeCoin - chargePrice);
      const stockBefore = normalizeShopProduct_(product);
      let stockResult = null;
      try {
        stockResult = decrementShopProductStock_(stockBefore);
        if (stockResult.soldOut) {
          try { setRewardCoinForShopGuarded_(reward, beforeCoin); } catch (rollbackError) { console.error("SHOP_ROLLBACK_FAILED", rollbackError); }
          return shopJson_({ ok: false, error: "PRODUCT_SOLD_OUT", message: "품절된 상품입니다." });
        }
        product = stockResult.product;
      } catch (stockError) {
        try { setRewardCoinForShopGuarded_(reward, beforeCoin); } catch (rollbackError) { console.error("SHOP_ROLLBACK_FAILED", rollbackError); }
        return shopJson_({ ok: false, error: "SHOP_STOCK_UPDATE_FAILED", message: "재고를 확인하지 못했습니다. 다시 시도해주세요." });
      }

      try {
        logSheet.appendRow([purchaseKey, userId, product.id, product.name, chargePrice, beforeCoin, coinResult.newCoin, new Date()]);
      } catch (logError) {
        try { if (stockResult && stockResult.changed) restoreShopProductStock_(stockBefore); } catch (stockRollbackError) { console.error("SHOP_STOCK_ROLLBACK_FAILED", stockRollbackError); }
        try { setRewardCoinForShopGuarded_(reward, beforeCoin); } catch (rollbackError) { console.error("SHOP_ROLLBACK_FAILED", rollbackError); }
        return shopJson_({ ok: false, error: "PURCHASE_LOG_FAILED" });
      }

      finalized = {
        duplicate: false,
        product: product,
        originalPrice: originalPrice,
        chargePrice: chargePrice,
        newCoin: coinResult.newCoin,
        remainingQuantity: product.quantity
      };
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    return shopJson_({ ok: false, error: message === "COIN_SHEET_TEMPORARY_ERROR" ? message : "SHOP_PURCHASE_FAILED", message: message === "COIN_SHEET_TEMPORARY_ERROR" ? "코인 정보를 확인하지 못했습니다. 잠시 후 다시 시도해주세요." : "구매 처리 중 오류가 발생했습니다." });
  } finally {
    lock.releaseLock();
  }

  // 구형 Apps Script 구매 경로로 처리된 경우에도 Firebase 현재 코인을 맞춰 다음 실시간 연결에서 오래된 값이 보이지 않게 합니다.
  try { if (typeof mirrorMoaruCoinToFirebase_ === "function") mirrorMoaruCoinToFirebase_(userId, finalized.newCoin, "legacy-shop-purchase", "purchase:" + purchaseKey); } catch (mirrorError) { console.error("SHOP_FIREBASE_MIRROR_FAILED", mirrorError); }

  // 여기부터는 전역 코인 Lock 밖입니다. 느린 보관함 기록이 과제 보상/다른 구매를 막지 않습니다.
  const inventoryProduct = randomMode ? normalizeShopProduct_(Object.assign({}, finalized.product, { price: finalized.chargePrice })) : finalized.product;
  let inventoryItem = null, inventoryPending = false;
  try {
    if (finalized.duplicate) {
      inventoryItem = createPurchasedInventory_(userId, inventoryProduct, purchaseKey);
      clearPendingShopPurchase_(purchaseKey, userId);
    } else {
      try { inventoryItem = createFreshPurchasedInventory_(userId, inventoryProduct, purchaseKey); clearPendingShopPurchase_(purchaseKey, userId); }
      catch (freshInventoryError) { throw freshInventoryError; }
    }
  } catch (inventoryError) {
    inventoryPending = true;
    try { rememberPendingShopPurchase_(userId, inventoryProduct, purchaseKey); } catch (pendingError) { console.error("SHOP_PENDING_PURCHASE_SAVE_FAILED", pendingError); }
    console.error("SHOP_INVENTORY_WRITE_DEFERRED", purchaseKey, inventoryError);
  }

  return shopJson_({
    ok: true,
    applied: !finalized.duplicate,
    reason: finalized.duplicate ? "ALREADY_PURCHASED" : undefined,
    random_purchase: randomMode,
    remaining_quantity: finalized.remainingQuantity,
    product_id: finalized.product.id,
    product_name: finalized.product.name,
    product_description: finalized.product.description || "",
    product_image_url: finalized.product.imageUrl || "",
    product_updated_at: Number(finalized.product.updatedAt) || 0,
    original_price: finalized.originalPrice,
    price: finalized.chargePrice,
    newCoin: finalized.newCoin,
    item: inventoryItem,
    inventory_pending: inventoryPending
  });
}
