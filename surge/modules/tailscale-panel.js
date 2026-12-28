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
  return best ? "备用DERP " + best.code + " " + Math.round(best.ms) + "ms" : "";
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


// ---------- Surge 内 Tailscale 策略流量 ----------
var resolvedPolicy = "";

function normalizeName(n) {
  return String(n || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function httpAPI(path) {
  return new Promise(function (resolve) {
    if (typeof $httpAPI === "undefined") return resolve(null);
    try {
      $httpAPI("GET", path, {}, function (result) { resolve(result || null); });
    } catch (e) { resolve(null); }
  });
}

// 策略名容错：参数填的与配置实际名字空格/大小写不一致时自动对齐；
// 没填时自动找名字里带 tailscale 的策略。
function resolvePolicy() {
  return httpAPI("/v1/policies").then(function (r) {
    var names = [];
    if (r) {
      names = (r.proxies || []).concat(r["policy-groups"] || []);
    }
    if (cfg.policy) {
      var want = normalizeName(cfg.policy);
      for (var i = 0; i < names.length; i++) {
        if (normalizeName(names[i]) === want) { resolvedPolicy = names[i]; return; }
      }
      // 填的名字在配置里不存在（如误填设备名）时，自动找 tailscale 策略
      var auto = names.filter(function (n) { return normalizeName(n).indexOf("tailscale") >= 0; });
      if (auto.length === 1) { resolvedPolicy = auto[0]; return; }
      resolvedPolicy = cfg.policy;
      return;
    }
    var hits = names.filter(function (n) { return normalizeName(n).indexOf("tailscale") >= 0; });
    if (hits.length === 1) resolvedPolicy = hits[0];
  });
}

function fmtBytes(n) {
  if (!n || n < 0) return "0 B";
  var units = ["B", "KB", "MB", "GB", "TB"];
  var i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(n >= 100 ? 0 : 1)) + " " + units[i];
}

function fmtSpeed(n) { return fmtBytes(n || 0) + "/s"; }

function fetchTraffic() {
  return Promise.all([httpAPI("/v1/traffic"), httpAPI("/v1/requests/active"), fetchPathInfo()]).then(function (all) {
    var traffic = all[0];
    var active = all[1];
    var pathInfo = all[2];
    var entry = null;
    if (traffic && traffic.connector) {
      var want = normalizeName(resolvedPolicy);
      Object.keys(traffic.connector).forEach(function (k) {
        if (normalizeName(k) === want) entry = traffic.connector[k];
      });
    }
    var reqs = [];
    if (active && active.requests) {
      var want2 = normalizeName(resolvedPolicy);
      reqs = active.requests.filter(function (r) {
        return normalizeName(r.policyName) === want2 ||
               normalizeName(r.originalPolicyName) === want2;
      });
    }
    var totalIn = 0, totalOut = 0;
    if (traffic && traffic.interface) {
      Object.keys(traffic.interface).forEach(function (k) {
        totalIn += traffic.interface[k].in || 0;
        totalOut += traffic.interface[k].out || 0;
      });
    }
    return {
      entry: entry, requests: reqs,
      startTime: traffic ? traffic.startTime : null,
      totalIn: totalIn, totalOut: totalOut,
      policyFound: !!entry, pathInfo: pathInfo
    };
  });
}

function fmtUptime(startTime, now) {
  if (!startTime) return "";
  var sec = Math.max(0, Math.floor(now / 1000 - startTime));
  if (sec < 60) return sec + " 秒";
  if (sec < 3600) return Math.floor(sec / 60) + " 分钟";
  if (sec < 86400) return Math.floor(sec / 3600) + " 小时 " + Math.floor((sec % 3600) / 60) + " 分钟";
  return Math.floor(sec / 86400) + " 天 " + Math.floor((sec % 86400) / 3600) + " 小时";
}

function speedBar(bytesPerSec) {
  // 对数刻度：1KB/s 起步，10MB/s 满格，共 10 格
  var v = Math.max(0, bytesPerSec || 0);
  var filled = v <= 1024 ? 0 : Math.min(10, Math.round((Math.log10(v) - 3) / 4 * 10));
  var bar = "";
  for (var i = 0; i < 10; i++) bar += i < filled ? "▰" : "▱";
  return bar;
}


function scanPathInfo(obj, depth) {
  if (!obj || depth > 6) return "";
  if (typeof obj === "string") {
    var v = obj.toLowerCase();
    if (v === "direct" || v.indexOf("direct ") === 0) return "直连";
    if (v.indexOf("derp") >= 0 || v.indexOf("relay") >= 0) return "中继";
    return "";
  }
  if (Array.isArray(obj)) {
    for (var i = 0; i < obj.length; i++) {
      var r = scanPathInfo(obj[i], depth + 1);
      if (r) return r;
    }
    return "";
  }
  if (typeof obj === "object") {
    var keys = Object.keys(obj);
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j].toLowerCase();
      if (k.indexOf("path") >= 0 || k.indexOf("relay") >= 0 || k.indexOf("direct") >= 0 ||
          k.indexOf("endpoint") >= 0 || k.indexOf("derp") >= 0) {
        var val = obj[keys[j]];
        if (typeof val === "boolean") {
          if (k.indexOf("direct") >= 0 && val) return "直连";
          if (k.indexOf("relay") >= 0 && val) return "中继";
        } else {
          var r2 = scanPathInfo(val, depth + 1);
          if (r2) return r2;
        }
      }
    }
    for (var m = 0; m < keys.length; m++) {
      var r3 = scanPathInfo(obj[keys[m]], depth + 1);
      if (r3) return r3;
    }
  }
  return "";
}

function fetchPathInfo() {
  if (!resolvedPolicy) return Promise.resolve("");
  return httpAPI("/v1/policies/detail?policy_name=" + encodeURIComponent(resolvedPolicy))
    .then(function (r) { return r ? scanPathInfo(r, 0) : ""; });
}

function trafficLines(t, now) {
  if (!t) return [];
  var lines = ["──────────────"];
  var e = t.entry;
  if (e) {
    lines.push("流量　↓ " + fmtSpeed(e.inCurrentSpeed) + "　↑ " + fmtSpeed(e.outCurrentSpeed));
    lines.push("　　　" + speedBar((e.inCurrentSpeed || 0) + (e.outCurrentSpeed || 0)));
    lines.push("累计　↓ " + fmtBytes(e.in) + "　↑ " + fmtBytes(e.out));
    if (e.inMaxSpeed || e.outMaxSpeed) {
      lines.push("峰值　↓ " + fmtSpeed(e.inMaxSpeed) + "　↑ " + fmtSpeed(e.outMaxSpeed));
    }
  } else {
    lines.push("流量　不可用（当前配置无 Tailscale 策略）");
  }
  if (t.requests.length) {
    var byHost = {};
    t.requests.forEach(function (r) {
      var host = r.remoteHost || "";
      if (!host && r.URL) {
        var m = String(r.URL).match(/^[a-z]+:\/\/([^\/:]+)/i);
        host = m ? m[1] : r.URL;
      }
      if (!byHost[host]) byHost[host] = { bytes: 0, speed: 0, count: 0 };
      byHost[host].bytes += (r.inBytes || 0) + (r.outBytes || 0);
      byHost[host].speed += (r.inCurrentSpeed || 0) + (r.outCurrentSpeed || 0);
      byHost[host].count++;
    });
    var hosts = Object.keys(byHost).sort(function (a, b) { return byHost[b].bytes - byHost[a].bytes; });
    lines.push("活跃　" + t.requests.length + " 条连接");
    hosts.slice(0, 3).forEach(function (h) {
      var v = byHost[h];
      lines.push("　　　" + h + "　" + fmtBytes(v.bytes) +
                 (v.speed > 0 ? " · " + fmtSpeed(v.speed) : "") +
                 (v.count > 1 ? " · " + v.count + " 条" : ""));
    });
  } else if (e) {
    lines.push("活跃　0 条连接");
  }
  var surgeParts = [];
  var up = fmtUptime(t.startTime, now);
  if (up) surgeParts.push("运行 " + up);
  if (t.totalIn || t.totalOut) surgeParts.push("↓" + fmtBytes(t.totalIn) + " ↑" + fmtBytes(t.totalOut));
  if (surgeParts.length) lines.push("Surge　" + surgeParts.join(" · "));
  if (t.pathInfo) {
    lines.push("路径　" + t.pathInfo);
  } else if (t.probeMs !== undefined) {
    lines.push("路径　" + (t.probeMs <= 120 ? "直连" : "疑似中继") +
               "（探活 " + t.probeMs + "ms 推测）");
  }
  if (t.derp) lines.push("中继　" + t.derp.replace("备用DERP ", "备用 "));
  if (t.routes && t.routes.length) lines.push("路由　" + t.routes.join(" "));
  return lines;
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
    function once(usePolicy) {
      var opts = { url: p.url, timeout: 6, insecure: true, "auto-redirect": false };
      if (usePolicy && resolvedPolicy) opts.policy = resolvedPolicy;
      return http(opts).then(function (r) {
        return { ok: !r.error && r.status > 0, status: r.status, ms: r.ms, error: r.error || "" };
      });
    }
    // 经 Tailscale 策略先预热再测（避开会话唤醒耗时），再按本机规则测一次对比
    var viaPolicy = once(true).then(function () { return once(true); });
    var viaRules = once(false).then(function () { return once(false); });
    return Promise.all([viaPolicy, viaRules]).then(function (all) {
      return { name: p.name, ok: all[0].ok, status: all[0].status, ms: all[0].ms,
               error: all[0].error, ruleOk: all[1].ok, ruleMs: all[1].ms };
    });
  }));
}

// ---------- 面板 ----------
function pad(n) { return (n < 10 ? "0" : "") + n; }

function renderPanel(devResult, probes, apiError, now, traffic) {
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
      lines.push((d.online ? "● " : "○ ") + d.name + (d.addr ? "  " + d.addr : ""));
      var parts = [];
      if (!d.online) parts.push("最后在线 " + relTime(d.lastSeen, now));
      if (d.pendingRoutes.length) parts.push("待批准路由 " + d.pendingRoutes.join(" "));
      if (!d.authorized) parts.push("未授权");
      if (d.update) parts.push("可更新");
      if (d.expiry !== null && d.expiry <= 14) parts.push("⚠ 密钥 " + d.expiry + " 天后过期");
      if (parts.length) lines.push("　" + parts.join(" · "));
    });
    if (list.length > 15) lines.push("… 还有 " + (list.length - 15) + " 台");
  }

  if (traffic && !apiError && !devResult.skipped) {
    var homeDev = summarizeDevices(devResult.devices, now).filter(function (d) {
      return d.routes.length;
    })[0];
    if (homeDev) {
      traffic.derp = homeDev.derp;
      traffic.routes = homeDev.routes;
      traffic.homeName = homeDev.name;
    }
    var probeMs = probes.filter(function (x) { return x.ok; }).map(function (x) { return x.ms; });
    if (probeMs.length) traffic.probeMs = Math.min.apply(null, probeMs);
  }
  trafficLines(traffic, now).forEach(function (l) { lines.push(l); });

  probes.forEach(function (p) {
    if (p.ok) {
      lines.push("✓ " + p.name + "　Tailscale " + p.ms + "ms" +
                 (p.ruleOk ? " · 按规则 " + p.ruleMs + "ms" : " · 按规则不通"));
    } else {
      style = style === "error" ? "error" : "alert";
      lines.push("✕ " + p.name + "  不通" + (p.error ? "（" + p.error + "）" : ""));
    }
  });

  var foot = [];
  if (typeof $network !== "undefined" && $network) {
    if ($network.wifi && $network.wifi.ssid) foot.push("Wi-Fi " + $network.wifi.ssid);
    else if ($network["cellular-data"] && $network["cellular-data"].radio) foot.push($network["cellular-data"].radio);
    if ($network.v4 && $network.v4.primaryInterface) foot.push($network.v4.primaryInterface);
  }
  var d = new Date(now);
  foot.push("更新 " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()));
  lines.push(foot.join(" · "));

  finish({ title: title, content: lines.join("\n"), style: style, icon: "network", "icon-color": "#3B82F6" });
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
  if (traffic && !apiError && !devResult.skipped) {
    var homeDev = summarizeDevices(devResult.devices, now).filter(function (d) {
      return d.routes.length;
    })[0];
    if (homeDev) {
      traffic.derp = homeDev.derp;
      traffic.routes = homeDev.routes;
      traffic.homeName = homeDev.name;
    }
    var probeMs = probes.filter(function (x) { return x.ok; }).map(function (x) { return x.ms; });
    if (probeMs.length) traffic.probeMs = Math.min.apply(null, probeMs);
  }
  trafficLines(traffic, now).forEach(function (l) { lines.push(l); });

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
resolvePolicy().then(function () {
  return Promise.all([
    fetchDevices().then(
      function (r) { return { result: r, error: null }; },
      function (e) { return { result: { skipped: false, devices: [] }, error: e.message || String(e) }; }
    ),
    runProbes(),
    isCron ? Promise.resolve(null) : fetchTraffic()
  ]);
}).then(function (all) {
  var dev = all[0];
  var probes = all[1];
  if (isCron) runWatch(dev.result, probes, dev.error, now);
  else renderPanel(dev.result, probes, dev.error, now, all[2]);
}).catch(function (e) {
  if (isCron) finish({});
  else finish({ title: "Tailscale · 脚本异常", content: "✕ " + (e.message || String(e)), style: "error" });
});
