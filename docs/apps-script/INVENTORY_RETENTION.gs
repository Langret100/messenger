/* Deploy together with economy-firebase-sync.gs. No full inventory-tree reads. */
function moaruExpiredInventoryItem_(item, cutoff) {
  if (!item || !item.id || !Number(item.usedAt) || Number(item.usedAt) > cutoff) return false;
  const status = String(item.deliveryStatus || "completed").toLowerCase();
  return status === "completed" && Math.max(Number(item.usedAt) || 0, Number(item.deliveryCompletedAt) || 0) <= cutoff;
}
function moaruRetentionRequest_(path, query, method, headers) {
  const qs = Object.keys(query || {}).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(query[k]); }).join("&");
  return UrlFetchApp.fetch(moaruEconomyFirebasePath_(path) + (qs ? "?" + qs : ""), {
    method: method || "get", muteHttpExceptions: true,
    headers: Object.assign({ Authorization: "Bearer " + moaruEconomyFirebaseAccessToken_() }, headers || {})
  });
}
function moaruRetentionValue_(response) {
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) throw new Error("RETENTION_FIREBASE_HTTP_" + code);
  return JSON.parse(response.getContentText() || "null");
}
function cleanupMoaruExpiredFirebaseInventory() {
  const started = Date.now(), cutoff = started - 7 * 86400000, root = MOARU_ECONOMY_FIREBASE_ROOT + "/inventory";
  const props = PropertiesService.getScriptProperties(), cursorKey = "MOARU_INVENTORY_RETENTION_CURSOR";
  const owners = Object.keys(moaruRetentionValue_(moaruRetentionRequest_(root, { shallow: "true" })) || {}).sort();
  const previous = String(props.getProperty(cursorKey) || ""), at = owners.indexOf(previous), ordered = owners.slice(at + 1).concat(owners.slice(0, at + 1));
  const result = { deleted: 0, changed: 0, owners: 0, remaining: false };
  for (const owner of ordered) {
    let exhausted = false;
    while (!exhausted && result.deleted < 300 && Date.now() - started < 180000) {
      const group = moaruRetentionValue_(moaruRetentionRequest_(root + "/" + owner, { orderBy: JSON.stringify("usedAt"), startAt: "1", endAt: String(cutoff), limitToFirst: "50" })) || {};
      const keys = Object.keys(group); exhausted = keys.length < 50;
      let deletedThisBatch = 0;
      for (const key of keys) {
        if (result.deleted >= 300 || Date.now() - started >= 180000) break;
        if (!moaruExpiredInventoryItem_(group[key], cutoff)) continue;
        const itemPath = root + "/" + owner + "/" + key;
        const currentResponse = moaruRetentionRequest_(itemPath, {}, "get", { "X-Firebase-ETag": "true" });
        const current = moaruRetentionValue_(currentResponse);
        if (!moaruExpiredInventoryItem_(current, cutoff)) { result.changed++; continue; }
        const responseHeaders = currentResponse.getAllHeaders(), tagName = Object.keys(responseHeaders).find(function (h) { return h.toLowerCase() === "etag"; });
        if (!tagName) throw new Error("RETENTION_ETAG_MISSING");
        // Settle a known purchase before deletion so a delayed purchase retry cannot recreate it.
        if (current.purchaseKey) {
          const opPath = MOARU_ECONOMY_FIREBASE_ROOT + "/users/" + owner + "/recentOps/" + moaruEconomyFirebaseKey_("purchase:" + String(current.purchaseKey).slice(0, 231));
          const op = moaruRetentionValue_(moaruRetentionRequest_(opPath, {}));
          if (op && op.type === "purchase" && op.inventoryReady !== true) moaruEconomyFirebasePatch_(opPath, { inventoryReady: true });
        }
        const removed = moaruRetentionRequest_(itemPath, {}, "delete", { "if-match": responseHeaders[tagName] });
        if (removed.getResponseCode() === 412) { result.changed++; continue; }
        moaruRetentionValue_(removed); result.deleted++; deletedThisBatch++;
      }
      // Non-completed/corrupt entries must not trap the job in an endless first page.
      if (!deletedThisBatch) exhausted = true;
    }
    result.owners++;props.setProperty(cursorKey, owner);
    if (result.deleted >= 300 || Date.now() - started >= 180000) { result.remaining = true;break; }
  }
  console.log("INVENTORY_RETENTION", JSON.stringify(result));return result;
}
function setupMoaruInventoryRetention() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === "cleanupMoaruExpiredFirebaseInventory") ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger("cleanupMoaruExpiredFirebaseInventory").timeBased().everyDays(1).atHour(4).create();
  return cleanupMoaruExpiredFirebaseInventory();
}
