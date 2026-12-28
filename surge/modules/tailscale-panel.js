// Tailscale 状态监控 — Surge 面板 + 定时巡查
// 数据源：Tailscale 官方 API（设备在线/最后在线/路由/DERP 延迟/密钥过期）
//         + 可选的 HTTP 探活（经指定的 Tailscale 策略访问 tailnet 内服务）
// 凭证只从模块参数读取，只发往 api.tailscale.com，不写日志、不外传。

var cfg = parseArgument(typeof $argument !== "undefined" ? $argument : "");
var isCron = typeof $script !== "undefined" && $script.type === "cron";
var doneCalled = false;

function finish(result) {
  if (doneCalled) return;
  doneCalled = true;
  $done(result || {});
}

function parseArgument(str) {
  var out = {};
  String(str || "").split("&").forEach(function (pair) {
    var i = pair.indexOf("=");
    if (i < 0) return;
    var k = pair.slice(0, i).trim();
    var v = pair.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) {}
    if (v === "-" && k !== "tailnet") v = "";
    out[k] = v;
  });
  return out;
}

function http(options) {
  return new Promise(function (resolve) {
    var start = Date.now();
    $httpClient.get(options, function (error, response, data) {
      resolve({
        error: error || null,
        status: response ? response.status : 0,
        data: data || "",
        ms: Date.now() - start
      });
    });
  });
}

function httpPost(options) {
  return new Promise(function (resolve) {
    $httpClient.post(options, function (error, response, data) {
      resolve({
        error: error || null,
        status: response ? response.status : 0,
        data: data || ""
      });
    });
  });
}

// ---------- Tailscale API ----------
function getAccessToken() {
  if (cfg.token) return Promise.resolve(cfg.token);
  if (cfg.oauth_id && cfg.oauth_secret) {
    var body =
      "grant_type=client_credentials" +
      "&client_id=" + encodeURIComponent(cfg.oauth_id) +
      "&client_secret=" + encodeURIComponent(cfg.oauth_secret);
    return httpPost({
      url: "https://api.tailscale.com/api/v2/oauth/token",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body,
      timeout: 10
    }).then(function (r) {
      if (r.error || r.status >= 400) throw new Error("OAuth 换取令牌失败 HTTP " + r.status);
      var j = JSON.parse(r.data);
      if (!j.access_token) throw new Error("OAuth 响应缺少 access_token");
      return j.access_token;
    });
  }
  return Promise.resolve(null);
}

function fetchDevices() {
  return getAccessToken().then(function (token) {
    if (!token) return { skipped: true, devices: [] };
    var tailnet = encodeURIComponent(cfg.tailnet || "-");
    return http({
      url: "https://api.tailscale.com/api/v2/tailnet/" + tailnet + "/devices?fields=all",
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      timeout: 15
    }).then(function (r) {
      if (r.error) throw new Error("API 请求失败：" + r.error);
      if (r.status === 401 || r.status === 403) throw new Error("API 凭证无效或权限不足 HTTP " + r.status);
      if (r.status >= 400) throw new Error("API 返回 HTTP " + r.status);
      var j = JSON.parse(r.data);
      return { skipped: false, devices: j.devices || [] };
    });
  });
}

// ---------- 设备状态整理 ----------
function deviceName(d) {
  if (d.hostname) return d.hostname;
  if (d.name) return String(d.name).split(".")[0];
  return d.nodeId || d.id || "未知设备";
}

function isOnline(d, now) {
  if (d.connectedToControl === true) return true;
  if (d.online === true) return true;
  if (d.lastSeen) {
    var t = Date.parse(d.lastSeen);
    if (!isNaN(t) && now - t < 5 * 60 * 1000) return true;
  }
  return false;
}

function relTime(iso, now) {
  if (!iso) return "未知";
  var t = Date.parse(iso);
  if (isNaN(t)) return "未知";
  var diff = Math.max(0, now - t);
  var min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return min + " 分钟前";
  var hr = Math.floor(min / 60);
  if (hr < 24) return hr + " 小时前";
  return Math.floor(hr / 24) + " 天前";
}

function derpInfo(d) {
  var cc = d.clientConnectivity;
  if (!cc || !cc.latency) return "";
  var best = null;
  Object.keys(cc.latency).forEach(function (code) {
    var v = cc.latency[code] || {};
    var ms = typeof v.latencyMs === "number" ? v.latencyMs : null;
    if (ms === null) return;
    if (v.preferred || !best || ms < best.ms) {
      if (v.preferred || !best || !best.preferred) best = { code: code, ms: ms, preferred: !!v.preferred };
    }
  });
  return best ? "DERP " + best.code + " " + Math.round(best.ms) + "ms" : "";
}

function expiryDays(d, now) {
  if (d.keyExpiryDisabled || !d.expires) return null;
  var t = Date.parse(d.expires);
  if (isNaN(t)) return null;
  return Math.floor((t - now) / 86400000);
}

function summarizeDevices(devices, now) {
  var list = devices.map(function (d) {
    return {
      id: String(d.nodeId || d.id || deviceName(d)),
      name: deviceName(d),
      addr: (d.addresses && d.addresses[0]) || "",
      online: isOnline(d, now),
      lastSeen: d.lastSeen || "",
      derp: derpInfo(d),
      routes: d.enabledRoutes || [],
      pendingRoutes: (d.advertisedRoutes || []).filter(function (r) {
        return (d.enabledRoutes || []).indexOf(r) < 0;
      }),
      expiry: expiryDays(d, now),
      update: !!d.updateAvailable,
      authorized: d.authorized !== false
    };
  });
  list.sort(function (a, b) {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name < b.name ? -1 : 1;
  });
  return list;
}

// ---------- HTTP 探活 ----------
function parseProbes(str) {
  if (!str) return [];
  return str.split(";").map(function (s) { return s.trim(); }).filter(Boolean).map(function (s) {
    var i = s.indexOf("@");
    var name = i > 0 ? s.slice(0, i).trim() : s;
    var target = i > 0 ? s.slice(i + 1).trim() : s;
    var url = /^https?:\/\//i.test(target) ? target : "http://" + target;
    return { name: name, url: url };
  });
}

function runProbes() {
  var probes = parseProbes(cfg.probes);
  return Promise.all(probes.map(function (p) {
    var opts = { url: p.url, timeout: 6, insecure: true, "auto-redirect": false };
    if (cfg.policy) opts.policy = cfg.policy;
    return http(opts).then(function (r) {
      return {
        name: p.name,
        ok: !r.error && r.status > 0,
        status: r.status,
        ms: r.ms,
        error: r.error || ""
      };
    });
  }));
}

// ---------- 面板 ----------
function pad(n) { return (n < 10 ? "0" : "") + n; }

function renderPanel(devResult, probes, apiError, now) {
  var lines = [];
  var style = "good";
  var title;

  if (apiError) {
    style = "error";
    title = "Tailscale · API 异常";
    lines.push("✕ " + apiError);
  } else if (devResult.skipped) {
    style = probes.length ? "info" : "alert";
    title = "Tailscale · 未填凭证";
    lines.push("在模块参数里填 OAuth 或 API 令牌后显示设备状态");
  } else {
    var list = summarizeDevices(devResult.devices, now);
    var onlineCount = list.filter(function (d) { return d.online; }).length;
    title = "Tailscale · " + onlineCount + "/" + list.length + " 在线";
    if (onlineCount < list.length) style = "alert";

    list.slice(0, 15).forEach(function (d) {
      var parts = [];
      if (d.addr) parts.push(d.addr);
      if (d.online && d.derp) parts.push(d.derp);
      if (!d.online) parts.push("最后在线 " + relTime(d.lastSeen, now));
      if (d.routes.length) parts.push("路由 " + d.routes.join(" "));
      if (d.pendingRoutes.length) parts.push("待批准路由 " + d.pendingRoutes.join(" "));
      if (!d.authorized) parts.push("未授权");
      if (d.update) parts.push("可更新");
      if (d.expiry !== null && d.expiry <= 14) parts.push("⚠ 密钥 " + d.expiry + " 天后过期");
      lines.push((d.online ? "● " : "○ ") + d.name + (parts.length ? "  " + parts.join(" · ") : ""));
    });
    if (list.length > 15) lines.push("… 还有 " + (list.length - 15) + " 台");
  }

  probes.forEach(function (p) {
    if (p.ok) {
      lines.push("⌁ " + p.name + "  " + p.ms + "ms · HTTP " + p.status);
    } else {
      style = style === "error" ? "error" : "alert";
      lines.push("✕ " + p.name + "  不通" + (p.error ? "（" + p.error + "）" : ""));
    }
  });

  if (typeof $network !== "undefined" && $network) {
    var net = [];
    if ($network.wifi && $network.wifi.ssid) net.push("Wi-Fi " + $network.wifi.ssid);
    else if ($network["cellular-data"] && $network["cellular-data"].radio) net.push($network["cellular-data"].radio);
    if ($network.v4 && $network.v4.primaryInterface) net.push($network.v4.primaryInterface);
    if (net.length) lines.push("本机 " + net.join(" · "));
  }

  var d = new Date(now);
  lines.push("更新 " + pad(d.getHours()) + ":" + pad(d.getMinutes()));

  finish({ title: title, content: lines.join("\n"), style: style });
}

// ---------- 定时巡查通知 ----------
function runWatch(devResult, probes, apiError, now) {
  if (cfg.notify === "false") return finish({});
  var KEY = "tailscale-watch-state";
  var prev = null;
  try { prev = JSON.parse($persistentStore.read(KEY) || "null"); } catch (e) {}

  var state = { devices: {}, probes: {}, apiOk: !apiError, expiryNotified: (prev && prev.expiryNotified) || {} };
  var messages = [];

  if (!devResult.skipped && !apiError) {
    summarizeDevices(devResult.devices, now).forEach(function (d) {
      state.devices[d.id] = { name: d.name, online: d.online };
      if (prev && prev.devices && prev.devices[d.id] && prev.devices[d.id].online !== d.online) {
        messages.push(d.name + (d.online ? " 已上线" : " 已离线"));
      }
      if (d.expiry !== null && d.expiry <= 7) {
        var today = new Date(now).toDateString();
        if (state.expiryNotified[d.id] !== today) {
          state.expiryNotified[d.id] = today;
          messages.push(d.name + " 密钥 " + d.expiry + " 天后过期");
        }
      }
    });
  }
  probes.forEach(function (p) {
    state.probes[p.name] = p.ok;
    if (prev && prev.probes && typeof prev.probes[p.name] === "boolean" && prev.probes[p.name] !== p.ok) {
      messages.push(p.name + (p.ok ? " 已恢复（" + p.ms + "ms）" : " 探活不通"));
    }
  });
  if (prev && prev.apiOk && apiError) messages.push("Tailscale API 异常：" + apiError);

  $persistentStore.write(JSON.stringify(state), KEY);
  if (prev && messages.length) {
    $notification.post("Tailscale 状态变化", "", messages.join("\n"));
  }
  finish({});
}

// ---------- 主流程 ----------
var now = Date.now();
Promise.all([
  fetchDevices().then(
    function (r) { return { result: r, error: null }; },
    function (e) { return { result: { skipped: false, devices: [] }, error: e.message || String(e) }; }
  ),
  runProbes()
]).then(function (all) {
  var dev = all[0];
  var probes = all[1];
  if (isCron) runWatch(dev.result, probes, dev.error, now);
  else renderPanel(dev.result, probes, dev.error, now);
}).catch(function (e) {
  if (isCron) finish({});
  else finish({ title: "Tailscale · 脚本异常", content: "✕ " + (e.message || String(e)), style: "error" });
});
