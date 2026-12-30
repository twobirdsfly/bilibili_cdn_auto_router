// ==UserScript==
// @name         B 站播放线路
// @namespace    bilibili-cdn-route-picker
// @version      1.0.3
// @homepageURL  https://github.com/twobirdsfly/bilibili_cdn_auto_router
// @downloadURL  https://raw.githubusercontent.com/twobirdsfly/bilibili_cdn_auto_router/main/bilibili-cdn.user.js
// @updateURL    https://raw.githubusercontent.com/twobirdsfly/bilibili_cdn_auto_router/main/bilibili-cdn.user.js
// @description  查看播放节点与实测速度，支持逐分 P 自动选择最快官方 CDN，换线时按字节续传媒体分段。
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/medialist/play/*
// @match        https://player.bilibili.com/player.html*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
  "use strict";

  const PLAY_API = /^https:\/\/(?:api|www)\.bilibili\.com\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/web\/(?:v2\/)?playurl)(?:[?#]|$)/;
  const UPOS = /^upos-[a-z0-9-]+\.bilivideo\.(?:com|cn)$/i;
  const PCDN = /(?:^|\.)(?:mcdn\.bilivideo\.cn|edge\.mountaintoys\.cn)$/i;
  const STORAGE = "bilibili-cdn-userscript.v1";
  const MODES = { upos: "官方 CDN 优先", avoid: "已知 PCDN 最后", site: "站点原顺序" };
  const SAMPLE_BYTES = 512 * 1024;
  const SAMPLE_TIMEOUT = 6000;
  const VERIFY_CONCURRENCY = 5;
  const SPEED_CACHE_TTL = 4 * 60 * 1000;
  const MAX_PREFETCH_BYTES = 8 * 1024 * 1024;
  const HEADERS_TIMEOUT = 1600;
  const STALL_TIMEOUT = 4000;
  const MAX_ATTEMPTS = 4;
  const RETRY_BUDGET = 5500;
  const RESERVE_HOSTS = ["mirrorhwb", "mirrorcos", "estgoss"].map(name => "upos-sz-" + name + ".bilivideo.com");
  const PROBE_TIMEOUT = 700;
  const host_health = new Map();
  const reserve_samples = new Map();
  const failures = new Map();
  const pending_segments = new Set();
  const track_names = new Map();
  let candidates = new Map();
  let track_urls = [];
  const supplemental = new Set();
  let segment_routes = new Map();
  const speeds = new Map();
  const recent_speeds = new Map();
  const probe_urls = new Set();
  let measuring = null;
  let verifying = null;
  let finished_at = 0;
  const observed = new Map();
  let panel;
  let render_pending = false;
  let results_dirty = false;

  function read_storage(area, suffix) {
    try {
      return JSON.parse(window[area].getItem(STORAGE + suffix)) || {};
    } catch {
      return {};
    }
  }

  function write_storage(area, suffix, value) {
    try {
      window[area].setItem(STORAGE + suffix, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  // 跨页面只复用短期主机状态，不保存视频路径、签名或测速样本。
  for (const [host, state] of Object.entries(read_storage("localStorage", ".health"))) {
    if (UPOS.test(host) && Number.isInteger(state?.failures) && state.failures >= 0 &&
        Number.isFinite(state.until) && state.until > Date.now() && state.until <= Date.now() + 120000) {
      host_health.set(host, { failures: state.failures, until: state.until });
    }
  }

  const prefs = read_storage("localStorage", "");
  const settings = {
    mode: Object.hasOwn(MODES, prefs.mode) ? prefs.mode : "upos",
    host: typeof prefs.host === "string" ? prefs.host : "",
    left: prefs.left !== false,
    official_only: prefs.official_only === true,
    auto: prefs.auto === true,
    foreground: prefs.foreground !== false,
    save_data: prefs.save_data !== false,
    reuse_speed: prefs.reuse_speed === true,
    gain: [10, 25].includes(prefs.gain) ? prefs.gain : 0,
  };

  function page_key() {
    const url = new URL(location.href);
    return [url.pathname.replace(/\/$/, ""), url.searchParams.get("p") || url.searchParams.get("page") || "1",
      ...["bvid", "aid", "avid", "cid", "ep_id", "oid"].map(key => url.searchParams.get(key))].join("|");
  }

  let page_id = page_key();
  let page_epoch = 0;
  let speed_order = [];
  let verified_media = null;
  let official_manifest = "";
  let measured_official = false;
  const upcoming_parts = new Map();
  function load_override() {
    const saved = read_storage("sessionStorage", ".selection");
    speed_order = saved.page === page_id && Array.isArray(saved.order) ? saved.order : [];
    verified_media = saved.page === page_id && Array.isArray(saved.media) ? new Set(saved.media) : null;
    return saved.page === page_id && typeof saved.host === "string" ? saved.host : settings.host;
  }
  let chosen = load_override();
  let start_time = 0;

  function sync_page() {
    const next = page_key();
    if (page_id === next) return;
    page_id = next;
    page_epoch++;
    official_manifest = "";
    start_time = performance.now();
    candidates.clear();
    track_urls = [];
    supplemental.clear();
    reserve_samples.clear();
    failures.clear();
    segment_routes = new Map();
    pending_segments.clear();
    clear_measurements();
    probe_urls.clear();
    observed.clear();
    track_names.clear();
    chosen = load_override();
    panel?.new_page();
    const { bvid, cid } = video_page();
    const key = bvid + "|" + cid;
    const upcoming = upcoming_parts.get(key);
    upcoming_parts.delete(key);
    if (upcoming && performance.now() - upcoming.received < 120000) reorder_payload(upcoming.payload);
    schedule_render();
  }

  function schedule_render(update_results = true) {
    results_dirty ||= update_results;
    if (!panel || render_pending) return;
    render_pending = true;
    requestAnimationFrame(() => {
      render_pending = false;
      panel.render(results_dirty);
      results_dirty = false;
    });
  }

  function media_url(raw) {
    if (typeof raw !== "string" || !/^(?:https?:)?\/\//i.test(raw)) return null;
    try { return new URL(raw, location.href); } catch { return null; }
  }

  function route_type(host) {
    if (UPOS.test(host)) return "官方 CDN";
    if (PCDN.test(host)) return "PCDN";
    return "未识别域名";
  }

  function priority(url) {
    const host = url.hostname;
    // 官方测速切换只提升同一媒体文件已核实的入口。清单刷新后缺少匹配时沿用站点顺序。
    if (verified_media && !verified_media.has(url.href)) return 0;
    if (host === chosen) return -speed_order.length - 1;
    const place = speed_order.indexOf(host);
    if (place >= 0) return place - speed_order.length;
    if (settings.mode === "upos") return UPOS.test(host) ? 0 : 1;
    if (settings.mode === "avoid") return PCDN.test(host) ? 1 : 0;
    return 0;
  }

  function order_stream(stream, kind, samples, tracks) {
    if (!stream || typeof stream !== "object") return false;
    const primary = ["url", "baseUrl", "base_url"].filter(key => typeof stream[key] === "string");
    if (!primary.length) return false;
    const backup = ["backupUrl", "backup_url"].filter(key => Array.isArray(stream[key]));
    const urls = new Set([...primary.map(key => stream[key]), ...backup.flatMap(key => stream[key])]);
    const ranked = [];
    for (const raw of urls) {
      const url = media_url(raw);
      if (!url) continue;
      // 同一主机只测一份样本。遍历顺序优先视频，保留接口给出的完整签名。
      if (!samples.has(url.hostname)) samples.set(url.hostname, url.href);
      track_names.set(url.pathname, kind);
      ranked.push({ raw, rank: priority(url), url });
    }
    if (ranked.length) tracks.push(ranked.map(item => item.url));
    // 只有优先级逆序才重排，同轨道内保留签名、原始顺序和备用节点。
    if (!backup.length || !ranked.some((item, i) => i && ranked[i - 1].rank > item.rank)) return false;
    ranked.sort((a, b) => a.rank - b.rank);
    const [first, ...rest] = ranked.map(item => item.raw);
    for (const key of primary) stream[key] = first;
    for (const key of backup) stream[key] = rest.slice();
    return true;
  }

  // 只换主机，保留本轨道的完整路径和签名。不能使用带 /v1/resource 前缀的地址。
  function add_direct_candidates(tracks, samples) {
    supplemental.clear();
    reserve_samples.clear();
    const hosts = [...samples.keys()].filter(host => UPOS.test(host));
    const pool = [...new Set([...hosts, ...RESERVE_HOSTS])];
    for (const track of tracks) {
      const source = track.find(url => url.protocol === "https:" && !url.username && !url.password &&
        (UPOS.test(url.hostname) || /\.edge\.mountaintoys\.cn$/i.test(url.hostname)) &&
        /^\/upgcxcode\/[\w./-]+\.m4s$/i.test(url.pathname) && url.searchParams.get("upsig") &&
        url.searchParams.get("deadline") && url.searchParams.get("uparams"));
      if (!source) continue;
      for (const host of pool) {
        if (track.some(url => url.hostname === host)) continue;
        const candidate = new URL("https://" + host + source.pathname + source.search);
        supplemental.add(candidate.href);
        track.push(candidate);
        if (!samples.has(host) && !reserve_samples.has(host)) reserve_samples.set(host, candidate.href);
      }
    }
    // 清单有官方入口时按需启用备用池，正常起播无需增加测速流量。
    if (!hosts.length || [...reserve_samples.keys()].some(host => candidates.has(host) || host === chosen)) {
      for (const [host, raw] of reserve_samples) samples.set(host, raw);
    }
  }

  function enable_reserves() {
    if (!reserve_samples.size) return false;
    let added = false;
    for (const [host, raw] of reserve_samples) {
      if (candidates.has(host)) continue;
      candidates.set(host, raw);
      added = true;
    }
    if (added) {
      finished_at = 0;
      schedule_render();
    }
    return added;
  }

  function reorder_payload(payload) {
    sync_page();
    const wrapper = (payload?.result && typeof payload.result === "object") ? payload.result : payload?.data || payload;
    const media = wrapper?.video_info || wrapper;
    const dash = media?.dash;
    const samples = new Map();
    const tracks = [];
    let changed = false;
    for (const [kind, group] of [["video", media?.durl], ["video", dash?.video], ["audio", dash?.audio],
      ["audio", dash?.dolby?.audio], ["audio", dash?.flac?.audio]]) {
      for (const stream of Array.isArray(group) ? group : [group]) {
        if (order_stream(stream, kind, samples, tracks)) changed = true;
      }
    }
    if (samples.size) {
      add_direct_candidates(tracks, samples);
      // 网页会在首屏后刷新签名与清晰度清单，同一视频的节点测速可以继续。
      for (const name of speeds.keys()) {
        if (samples.get(name) !== candidates.get(name)) {
          speeds.delete(name);
          finished_at = 0;
        }
      }
      if ([...samples.keys()].some(name => !candidates.has(name))) finished_at = 0;
      candidates = samples;
      track_urls = tracks;
      // 忽略清单顺序和重复读取，实际签名或轨道变化才重新核对官方落点。
      const key = JSON.stringify(tracks.map(track => track.filter(url => UPOS.test(url.hostname))
        .map(url => url.href).sort()).filter(group => group.length).map(group => JSON.stringify(group)).sort());
      if (key !== official_manifest) {
        official_manifest = key;
        verifying?.abort();
        panel?.manifest_changed();
      }
      // PCDN 入口可能单独换签。只要目标完整地址仍在同一轨道，就为新入口重建映射。
      const valid = new Map();
      const listed = new Set();
      for (const track of tracks) {
        const group = new Set(track.map(url => url.href));
        let retained;
        for (const source of group) {
          listed.add(source);
          const target = segment_routes.get(source);
          if (group.has(target) && !cooling(target)) {
            valid.set(source, target);
            if (verified_media?.has(target)) retained = target;
          }
        }
        if (retained) for (const source of group) valid.set(source, retained);
      }
      for (const source of segment_routes.keys()) if (!valid.has(source)) segment_routes.delete(source);
      for (const [source, target] of valid) segment_routes.set(source, target);
      for (const url of failures.keys()) if (!listed.has(url)) failures.delete(url);
      for (const url of verified_media || []) if (!listed.has(url)) verified_media.delete(url);
      schedule_render();
    }
    return changed;
  }

  function reorder_text(value) {
    try {
      const payload = JSON.parse(value);
      if (reorder_payload(payload)) return JSON.stringify(payload);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return value;
  }

  // 分 P 切换后，旧请求可能才返回。为播放接口及其克隆保留发起时的页面。
  const api_pages = new WeakMap();
  function mark_response(response, page) {
    api_pages.set(response, page);
    const clone = response.clone;
    Object.defineProperty(response, "clone", { configurable: true, writable: true, value() {
      return mark_response(clone.call(this), page);
    } });
    return response;
  }

  function video_page() {
    const page = new URL(location.href);
    const bvid = page.pathname.match(/\/video\/(BV[\da-z]+)/i)?.[1] || page.searchParams.get("bvid");
    const video = window.__INITIAL_STATE__?.videoData;
    const pages = video?.bvid === bvid && Array.isArray(video?.pages) ? video.pages : [];
    const cid = page.searchParams.get("cid") || pages.find(part => part.page === Number(page.searchParams.get("p") || 1))?.cid;
    return { bvid, pages, cid };
  }

  function current_play_api(request, raw, value) {
    sync_page();
    const query = new URL(raw).searchParams;
    const { bvid, pages, cid } = video_page();
    if (bvid && query.get("bvid") && query.get("bvid") !== bvid) return false;
    const target = query.get("cid");
    if (cid && target && String(cid) !== target) {
      // 选集先取下一 P 的清单，稍后才更新地址。只暂存同一视频中已知分 P 的清单。
      if (api_pages.get(request) === page_epoch && pages.some(part => String(part.cid) === target)) {
        const key = bvid + "|" + target;
        if (upcoming_parts.get(key)?.source !== value) {
          try {
            const payload = typeof value === "string" ? JSON.parse(value) : structuredClone(value);
            if (payload?.data?.dash || payload?.data?.durl) {
              if (upcoming_parts.size >= 4 && !upcoming_parts.has(key)) upcoming_parts.delete(upcoming_parts.keys().next().value);
              upcoming_parts.set(key, { payload, source: value, received: performance.now() });
            }
          } catch (error) {
            if (!(error instanceof SyntaxError) && error.name !== "DataCloneError") throw error;
          }
        }
      }
      return false;
    }
    if (cid && target) return true;
    return !api_pages.has(request) || api_pages.get(request) === page_epoch;
  }

  // 首屏可能内嵌播放数据，番剧也会通过单独的变量交给播放器。
  for (const key of ["__playinfo__", "__PLAYURL_HYDRATE_DATA__"]) {
    if (Object.hasOwn(window, key)) {
      reorder_payload(window[key]);
      continue;
    }
    let current;
    Object.defineProperty(window, key, {
      configurable: true,
      enumerable: true,
      get() { return current; },
      set(value) {
        reorder_payload(value);
        current = value;
      }
    });
  }

  // 保留原生响应及其克隆、响应头和异常，仅处理播放器读取的播放接口数据。
  for (const method of ["json", "text"]) {
    const read = Response.prototype[method];
    Response.prototype[method] = function (...args) {
      const result = read.apply(this, args);
      if (!PLAY_API.test(this.url)) return result;
      return result.then(value => {
        if (!current_play_api(this, this.url, value)) return value;
        if (method === "text") return reorder_text(value);
        reorder_payload(value);
        return value;
      });
    };
  }

  // 在读取时处理 XHR，让先注册的回调也能读到调整后的地址。
  const text_cache = new WeakMap();
  const processed_json = new WeakSet();
  for (const key of ["response", "responseText"]) {
    const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, key);
    Object.defineProperty(XMLHttpRequest.prototype, key, {
      ...descriptor,
      get() {
        const value = descriptor.get.call(this);
        if (this.readyState !== 4 || !PLAY_API.test(this.responseURL)) return value;
        if (!current_play_api(this, this.responseURL, value)) return value;
        if (this.responseType === "json") {
          if (value && typeof value === "object" && !processed_json.has(value)) {
            reorder_payload(value);
            processed_json.add(value);
          }
          return value;
        }
        if (typeof value !== "string") return value;
        const cached = text_cache.get(this);
        if (cached?.original === value) return cached.updated;
        const updated = reorder_text(value);
        text_cache.set(this, { original: value, updated });
        return updated;
      }
    });
  }

  // Fetch 和 XHR 能读到响应网址。资源计时只提供请求网址，分开标注。
  function record_request(raw, final_url, started) {
    sync_page();
    if (started < start_time) return;
    const requested = media_url(raw);
    const kind = requested && track_names.get(requested.pathname);
    if (!kind) return;
    const previous = observed.get(kind);
    if (previous && started < previous.started) return;
    const response = media_url(final_url);
    if (!response && previous?.response && previous.request === requested.hostname
        && Math.abs(started - previous.started) < 50) return;
    const entry = { request: requested.hostname, raw: requested.href, response: response?.hostname || "", started };
    observed.set(kind, entry);
    if (previous?.request !== entry.request || previous?.response !== entry.response) schedule_render(false);
  }

  function tracked_url(raw) {
    const url = media_url(raw);
    return url && track_names.has(url.pathname);
  }

  const native_fetch = window.fetch;

  function clear_measurements() {
    measuring?.abort();
    verifying?.abort();
    verifying = null;
    measuring = null;
    finished_at = 0;
    speeds.clear();
  }

  async function sample_speed(raw, batch, limit, only_official, { quick = false, automatic = false } = {}) {
    const direct = quick || supplemental.has(raw);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    batch.signal.addEventListener("abort", cancel, { once: true });
    const timeout = quick || (automatic && limit === 1) ? PROBE_TIMEOUT : automatic ? HEADERS_TIMEOUT : SAMPLE_TIMEOUT;
    const timer = setTimeout(cancel, timeout);
    probe_urls.add(raw);
    const start = performance.now();
    try {
      const response = await native_fetch.call(window, raw, {
        headers: { Range: "bytes=0-" + (limit - 1) },
        redirect: direct || automatic ? "manual" : "follow",
        cache: "no-store", credentials: "omit", signal: controller.signal,
      });
      const headers_at = performance.now();
      if (response.type === "opaqueredirect") return { message: "跳过重定向", failed: true };
      const via = media_url(response.url)?.hostname || "";
      if (only_official && !UPOS.test(via)) {
        return { via, message: PCDN.test(via) ? "跳过 PCDN" : "未确认官方 CDN" };
      }
      if (!response.ok) return { message: "HTTP " + response.status, failed: response.status >= 500 };
      if (automatic && response.status !== 206) return { message: "未返回分段" };
      if (direct || (automatic && response.headers.has("Content-Range"))) {
        const bounds = response_range(response);
        if (!bounds || bounds.start !== 0 || bounds.end !== Math.min(limit, bounds.total) - 1) {
          return { message: "未确认分段范围" };
        }
      }
      if (!response.body || /(?:text\/|json|xml)/i.test(response.headers.get("Content-Type") || "")) {
        return { message: "未返回媒体数据" };
      }
      const reader = response.body.getReader();
      let bytes = 0;
      while (bytes < limit) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        // 慢链路按实际收到的数据计速，避免为凑满样本持续占用播放带宽。
        if (automatic && bytes >= 32 * 1024 && performance.now() - headers_at >= 200) break;
      }
      if (!bytes) return { message: "空响应" };
      const end = performance.now();
      const size = Math.min(bytes, limit);
      return { rate: size * 1000 / Math.max(end - start, 1), via, raw,
        ttfb: Math.round(headers_at - start), throughput: size * 1000 / Math.max(end - headers_at, 1) };
    } catch (error) {
      if (controller.signal.aborted) return { message: "超时", failed: true };
      if (error instanceof TypeError) return { message: "网络或跨域受限", failed: true };
      return { message: "读取失败" };
    } finally {
      clearTimeout(timer);
      batch.signal.removeEventListener("abort", cancel);
      // 遇到忽略 Range 的服务器，读够样本即中止剩余传输。
      controller.abort();
    }
  }

  async function measure_routes(only_official = settings.official_only, reuse_speed = false, automatic = false) {
    clear_measurements();
    measured_official = only_official;
    const batch = new AbortController();
    measuring = batch;
    for (const [host, cached] of recent_speeds) {
      if (performance.now() - cached.at >= SPEED_CACHE_TTL) recent_speeds.delete(host);
      else if (reuse_speed && candidates.has(host) && host_rank(host) <= 0 && !cooling(candidates.get(host))) {
        speeds.set(host, { ...cached, cached: true });
      }
    }
    const active = () => !batch.signal.aborted && measuring === batch;
    const current = (host, raw) => active() && candidates.get(host) === raw;
    function save(host, raw, result) {
      if (!current(host, raw)) return;
      speeds.set(host, result);
      if (automatic && (result.failed || result.rate)) record_health(raw, Boolean(result.rate));
      if (settings.reuse_speed && only_official && result.rate > 0) {
        // 历史测速用于排序和展示，完整签名的实际落点必须在当前分 P 另行核对。
        const { rate, ttfb, throughput, via } = result;
        recent_speeds.set(host, { rate, ttfb, throughput, via, at: performance.now() });
      } else {
        recent_speeds.delete(host);
      }
      schedule_render();
    }
    async function measure(host, raw) {
      if (!current(host, raw)) return;
      speeds.set(host, { message: "测速中…" });
      schedule_render();
      const result = await sample_speed(raw, batch, SAMPLE_BYTES, only_official, { automatic });
      save(host, raw, result);
    }
    while (active()) {
      const pending = [...candidates].filter(([host]) => !speeds.has(host) && (!only_official || UPOS.test(host)));
      if (!pending.length) {
        if (only_official && ![...speeds.values()].some(item => item.rate && UPOS.test(item.via)) && enable_reserves()) continue;
        break;
      }
      if (!automatic) {
        await measure(...pending[0]);
        continue;
      }
      // 首字节并发预检，先返回的节点立即开始实测。大样本始终串行，避免互相抢占带宽。
      pending.sort(([a], [b]) => host_rank(a) - host_rank(b));
      const queue = pending.values();
      let downloads = Promise.resolve();
      async function worker() {
        for (const [host, raw] of queue) {
          if (!current(host, raw)) continue;
          if (host_rank(host) > 0 || cooling(raw)) {
            save(host, raw, { message: "暂时跳过故障节点" });
            continue;
          }
          if (pending.length > 1) {
            speeds.set(host, { message: "检查直连…" });
            schedule_render();
            const check = await sample_speed(raw, batch, 1, true, { automatic });
            if (!current(host, raw)) continue;
            if (!check.rate) {
              save(host, raw, check);
              continue;
            }
            speeds.set(host, { message: "等待测速" });
          }
          downloads = downloads.then(() => measure(host, raw));
        }
      }
      await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, pending.length) }, worker));
      await downloads;
    }
    if (!active()) return false;
    measuring = null;
    finished_at = Date.now();
    schedule_render();
    return true;
  }

  async function confirm_tracks(order, on_ready) {
    const batch = new AbortController();
    verifying = batch;
    schedule_render();
    const checks = new Map();
    for (const host of order) {
      const sample = speeds.get(host);
      if (sample?.raw && UPOS.test(sample.via)) checks.set(sample.raw, true);
    }
    const media = new Set();
    // 视频与音频分别选出正在播放的轨道，还未观察到媒体请求时取清单里的第一条。
    const first = new Map();
    for (const track of track_urls) {
      const kind = track_names.get(track[0].pathname);
      if (!first.has(kind) || track.some(url => observed.get(kind)?.raw === url.href)) first.set(kind, track);
    }
    const active = new Set(first.values());
    const later = track_urls.filter(track => !active.has(track));

    async function verify(track) {
      const urls = track.filter(url => order.includes(url.hostname) && !cooling(url.href))
        .sort((a, b) => order.indexOf(a.hostname) - order.indexOf(b.hostname));
      const playing = observed.get(track_names.get(track[0].pathname));
      const current = on_ready && urls.find(url => url.href === playing?.raw && UPOS.test(playing.response));
      if (current) {
        const threshold = speeds.get(current.hostname).rate * (1 + settings.gain / 100);
        const better = url => speeds.get(url.hostname).via !== playing.response && speeds.get(url.hostname).rate > threshold;
        urls.sort((a, b) => Number(better(b)) - Number(better(a)) || Number(b === current) - Number(a === current));
      }
      for (const url of urls) {
        if (batch.signal.aborted) return;
        if (!checks.has(url.href)) {
          // 共享进行中的核对，只对完全相同的签名网址复用结果。
          checks.set(url.href, sample_speed(url.href, batch, 1, true, { automatic: Boolean(on_ready) })
            .then(result => result.rate > 0 && UPOS.test(result.via)));
        }
        if (await checks.get(url.href)) return url.href;
      }
    }
    async function verify_group(tracks) {
      const queue = tracks.values();
      const hits = new Set();
      async function worker() {
        for (const track of queue) {
          if (batch.signal.aborted) return;
          const href = await verify(track);
          if (href) { hits.add(href); media.add(href); }
        }
      }
      await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, tracks.length) }, worker));
      if (!batch.signal.aborted && hits.size) on_ready?.(hits);
    }
    try {
      await verify_group([...active]);
      if (!batch.signal.aborted && later.length) await verify_group(later);
      if (batch.signal.aborted) return null;
      return [...media];
    } finally {
      if (verifying === batch) verifying = null;
      schedule_render();
    }
  }
  function select_segment_routes(only_targets) {
    const routes = new Map();
    for (const track of track_urls) {
      // 补充的入口必须经过本轨道校验后才能用于选线。
      const eligible = track.filter(url => !cooling(url.href) &&
        (!supplemental.has(url.href) || verified_media?.has(url.href)));
      if (!eligible.length) continue;
      const best = eligible.reduce((a, b) => priority(b) < priority(a) ? b : a);
      if (verified_media && !verified_media.has(best.href)) continue;
      if (only_targets && !only_targets.has(best.href)) continue;
      for (const url of track) routes.set(url.href, best.href);
    }
    return routes;
  }

  function segment_target(raw, method, routes) {
    if (!routes.size || String(method).toUpperCase() !== "GET") return null;
    // 仅匹配当前清单中同轨道的完整地址，避免改写第三方请求或混用签名。
    const url = media_url(raw);
    return url && routes.get(url.href);
  }

  function release_target(routes, target) {
    // 目标节点失败后放行播放器的原有备用地址，避免把重试再次导向故障节点。
    for (const [source, destination] of routes) {
      if (destination === target) routes.delete(source);
    }
  }

  // 按完整签名地址隔离故障，避免一条音轨的 403 误伤同主机的其他轨道。
  function cooling(url) {
    return failures.get(url)?.until > performance.now();
  }

  // 主机状态只影响重试顺序和自动测速，不替代轨道签名和范围校验。单个文件的 403 不影响其他轨道。
  function host_rank(host) {
    const state = host_health.get(host);
    if (!state || state.until <= Date.now()) return 0;
    return state.failures >= 2 ? 1 : state.failures ? 0 : -1;
  }

  function record_health(raw, success) {
    const host = new URL(raw).hostname;
    if (!UPOS.test(host)) return;
    const previous = host_health.get(host);
    const now = Date.now();
    // 播放时每个分段都会上报成功，避免频繁同步写入本地存储。
    if (success && previous?.failures === 0 && previous.until > now + 60000) return;
    const failures = success ? 0 : 1 + (previous?.until > now ? previous.failures : 0);
    for (const [name, state] of host_health) if (state.until <= now) host_health.delete(name);
    host_health.set(host, { failures, until: now + (success ? 120000 : 20000) });
    write_storage("localStorage", ".health", Object.fromEntries(host_health));
  }

  function mark_failed(routes, url) {
    if (routes !== segment_routes || !listed_source(url, "GET")) return;
    release_target(routes, url);
    const count = Math.min(4, (failures.get(url)?.count || 0) + 1);
    failures.set(url, { count, until: performance.now() + 5000 * 2 ** (count - 1) });
    verified_media?.delete(url);
    recent_speeds.delete(new URL(url).hostname);
    schedule_render();
  }

  function listed_source(raw, method) {
    if (String(method).toUpperCase() !== "GET") return null;
    const source = media_url(raw)?.href;
    return source && track_urls.some(track => track.some(url => url.href === source)) ? source : null;
  }

  function response_range(response) {
    if (response.status !== 206 || !response.body) return null;
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("Content-Range") || "");
    const encoding = response.headers.get("Content-Encoding");
    if (!match || (encoding && encoding.toLowerCase() !== "identity")) return null;
    const [start, end, total] = match.slice(1).map(Number);
    if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total) return null;
    const length = response.headers.get("Content-Length");
    if (length !== null && Number(length) !== end - start + 1) return null;
    return { start, end, total };
  }

  // 拼接后的响应仍描述最初的完整范围，克隆件也保留该请求的地址和只读响应头。
  function with_range_metadata(result, original, signal) {
    Object.defineProperties(result, {
      url: { value: original.url }, redirected: { value: original.redirected },
      type: { value: original.type }, headers: { value: original.headers },
      clone: { value() { return with_range_metadata(Response.prototype.clone.call(this), original, signal); } },
    });
    // Chromium 读取合成响应时会把流的 AbortError 改成 TypeError，恢复播放器的取消原因。
    for (const key of ["arrayBuffer", "blob", "bytes"]) {
      const read = Response.prototype[key];
      if (!read) continue;
      Object.defineProperty(result, key, { value(...args) {
        return read.apply(this, args).catch(error => {
          signal.throwIfAborted();
          throw error;
        });
      } });
    }
    return result;
  }

  function stream_range(request, source, first, target, controller, bounds, plan) {
    let active = { url: target, controller, reader: first.body.getReader(), routes: segment_routes, redirected: first.redirected };
    let offset = bounds.start;
    let next = null;
    let output;
    let finished = false;
    const etag = first.headers.get("ETag");
    const pending = { source, retry, resumes_bytes: true };

    function finish() {
      finished = true;
      pending_segments.delete(pending);
      request.signal.removeEventListener("abort", caller_abort);
      next?.controller.abort();
      active.controller.abort();
    }
    function caller_abort() {
      finish();
      output.error(request.signal.reason);
    }
    async function connect(attempt, start) {
      const routes = segment_routes;
      const started = performance.now();
      const wait = attempt.recovery ? Math.min(HEADERS_TIMEOUT, plan.left) : HEADERS_TIMEOUT;
      const timer = setTimeout(() => attempt.controller.abort(), wait);
      try {
        const headers = new Headers(request.headers);
        headers.set("Range", `bytes=${start}-${bounds.end}`);
        const response = await native_fetch.call(window, new Request(attempt.url, request), {
          headers, signal: attempt.controller.signal,
          ...(supplemental.has(attempt.url) ? { credentials: "omit" } : {}),
          redirect: attempt.recovery || verified_media || supplemental.has(attempt.url) ? "manual" : request.redirect,
        });
        const part = response_range(response);
        const other_tag = response.headers.get("ETag");
        if (!media_response(response) || !part || part.start !== start || part.end !== bounds.end || part.total !== bounds.total ||
            (etag && other_tag && !etag.startsWith("W/") && !other_tag.startsWith("W/") && etag !== other_tag)) {
          throw new Error("新节点未返回匹配的媒体范围");
        }
        // 响应头正确但正文可能永远不来。拿到第一块有效数据后再终止原连接。
        const reader = response.body.getReader();
        const prefix = await reader.read();
        if (prefix.done || !prefix.value.byteLength || prefix.value.byteLength > part.end - start + 1) {
          throw new Error("续传节点没有返回有效数据");
        }
        if (finished || next !== attempt || !pending_segments.has(pending) || routes !== segment_routes ||
            !track_for(source)?.some(url => url.href === attempt.url) ||
            (!attempt.recovery && segment_routes.get(source) !== attempt.url)) {
          attempt.controller.abort();
          return;
        }
        const previous = active;
        active = { url: attempt.url, controller: attempt.controller, reader, prefix, routes, redirected: response.redirected };
        if (reserve_samples.has(new URL(attempt.url).hostname)) enable_reserves();
        if (attempt.recovery) remember_target(source, attempt.url, routes);
        previous.controller.abort();
        record_request(attempt.url, response.url, started);
      } catch {
        attempt.controller.abort();
        if (!finished && next === attempt && pending_segments.has(pending)) {
          mark_failed(routes, attempt.url);
          if (!attempt.recovery) panel?.notice("新节点未能确认剩余字节范围，此分段继续使用原连接。");
        }
      } finally {
        clearTimeout(timer);
        if (attempt.recovery) plan.left -= performance.now() - started;
        if (next === attempt) next = null;
      }
    }
    function retry(url, recovery = false) {
      if (finished || offset > bounds.end || next?.url === url) return false;
      next?.controller.abort();
      next = null;
      if (url === active.url) return false;
      const attempt = { url, recovery, controller: new AbortController() };
      next = attempt;
      attempt.ready = connect(attempt, offset);
      return true;
    }

    async function recover(current) {
      if (finished || current !== active || !pending_segments.has(pending) ||
          !plan.managed || !can_recover(request, track_for(source))) return;
      if (!current.failed) {
        current.failed = true;
        mark_failed(current.routes, current.url);
      }
      plan.tried.add(current.url);
      while (!next && !finished && active === current && offset <= bounds.end &&
             pending_segments.has(pending) && can_recover(request, track_for(source))) {
        const backup = alternatives(source, plan)[0];
        if (!backup || !retry(backup.href, true)) return;
        plan.attempts++;
        plan.tried.add(backup.href);
        await next.ready;
      }
    }

    // 仅在读者索取数据时监测无进展，播放器暂停读取或流背压不会触发换线。
    async function read_chunk(current) {
      if (current.prefix) {
        const prefix = current.prefix;
        current.prefix = null;
        return prefix;
      }
      const reading = current.reader.read();
      if (!plan.managed || !pending_segments.has(pending)) return reading;
      let timer;
      const timeout = ms => new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); });
      try {
        const chunk = await Promise.race([reading, timeout(STALL_TIMEOUT)]);
        if (chunk) return chunk;
        if (!next) await recover(current);
        if (finished || current !== active) return null;
        const late = await Promise.race([reading, timeout(HEADERS_TIMEOUT)]);
        if (!late) throw new TypeError("媒体分段长时间没有数据");
        return late;
      } finally {
        clearTimeout(timer);
      }
    }
    // 小分段可先读入响应队列，播放器稍后读取也能从队列末尾续传。多留一字节以检查流结束。
    const size = bounds.end - bounds.start + 1;
    const body = new ReadableStream({
      type: "bytes",
      start(stream) { output = stream; },
      async pull(stream) {
        while (!finished) {
          // 核对新响应期间保留旧连接和在途块，交付游标只在实际入队时推进。
          const current = active;
          try {
            const chunk = await read_chunk(current);
            while (next && !finished) await next.ready;
            if (finished) return;
            if (current !== active) continue;
            if (chunk.done) {
              if (offset !== bounds.end + 1) throw new Error("分段提前结束");
              if (current.routes === segment_routes && !current.failed) {
                failures.delete(current.url);
                if (!current.redirected) record_health(current.url, true);
              }
              finish();
              stream.close();
              stream.byobRequest?.respond(0);
              return;
            }
            if (chunk.value.byteLength > bounds.end + 1 - offset) throw new Error("分段超出请求范围");
            offset += chunk.value.byteLength;
            stream.enqueue(chunk.value);
            return;
          } catch (error) {
            while (next && !finished) await next.ready;
            if (finished) return;
            if (current !== active) continue;
            await recover(current);
            while (next && !finished) await next.ready;
            if (finished) return;
            if (current !== active) continue;
            release_target(current.routes, current.url);
            finish();
            stream.error(error);
            return;
          }
        }
      },
      cancel: finish,
    }, { highWaterMark: size <= MAX_PREFETCH_BYTES ? size + 1 : 0 });
    pending_segments.add(pending);
    request.signal.addEventListener("abort", caller_abort, { once: true });
    return with_range_metadata(new Response(body, first), first, request.signal);
  }

  function track_for(source) {
    return track_urls.find(track => track.some(url => url.href === source));
  }

  function can_recover(request, track) {
    if (!track || request.redirect !== "follow" || request.mode === "no-cors" ||
        !track.some(url => UPOS.test(url.hostname))) return false;
    if (verified_media) return true;
    const selected = track.find(url => url.hostname === chosen);
    return selected ? supplemental.has(selected.href) : settings.mode === "upos";
  }

  // 只在本轨道内重试。已测速和近期播放成功的主机优先，其余按下发顺序再到备用池。
  function alternatives(source, plan) {
    const track = track_for(source);
    if (!track || plan.page !== page_epoch || !plan.managed || plan.left <= 0 || plan.attempts >= MAX_ATTEMPTS) return [];
    return track.filter(url => !plan.tried.has(url.href) && !cooling(url.href) &&
      (UPOS.test(url.hostname) || (!verified_media && /\.bilivideo\.(?:com|cn)$/i.test(url.hostname) && !PCDN.test(url.hostname))) &&
      (url.protocol === "https:" || source.startsWith("http:")))
      .sort((a, b) => {
        const rank = url => {
          const place = speed_order.indexOf(url.hostname);
          const health = host_rank(url.hostname);
          if (health > 0) return speed_order.length + 4;
          if (place >= 0) return place;
          if (health < 0) return speed_order.length;
          return speed_order.length + (reserve_samples.has(url.hostname) ? 3 : UPOS.test(url.hostname) ? 1 : 2);
        };
        return rank(a) - rank(b);
      });
  }

  // 起播遇到故障时，最多并行核对两个候选的首字节。只决定尝试顺序，实际请求仍须独立校验。
  async function probe_start(options, signal) {
    const first = options[0];
    const second = options.find(url => url.hostname !== first.hostname && RESERVE_HOSTS.includes(url.hostname) &&
      host_rank(url.hostname) <= 0) || options[1];
    const batch = new AbortController();
    const cancel = () => batch.abort();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.any([first, second].map(async url => {
        const result = await sample_speed(url.href, batch, 1, true, { quick: true });
        if (!result.rate) throw new Error("未确认首字节");
        return url.href;
      }));
    } catch {
      // 两个探测都失败时先试未探测的线路，不把首字节探测超时当作播放失败。
      return options.find(url => url !== first && url !== second && host_rank(url.hostname) <= 0)?.href;
    } finally {
      signal.removeEventListener("abort", cancel);
      batch.abort();
    }
  }

  function remember_target(source, target, routes) {
    const track = track_for(source);
    if (routes !== segment_routes || !track?.some(url => url.href === target)) return;
    const official = UPOS.test(new URL(target).hostname);
    if (verified_media && !official) return;
    if (verified_media) {
      for (const url of track) {
        verified_media.delete(url.href);
        routes.set(url.href, target);
      }
      verified_media.add(target);
    } else {
      routes.set(source, target);
    }
    schedule_render(false);
  }

  function media_response(response) {
    return response.ok && response.body && !/(?:text\/|json|xml)/i.test(response.headers.get("Content-Type") || "");
  }

  // 原生地址在跨域时可能看不到范围头，此时只允许原样交付，不能拼接或作为补充线路。
  function valid_range(response, range, target, fallback) {
    if (!media_response(response)) return false;
    if (!range) return true;
    if (response.status !== 206) return false;
    const bounds = response_range(response);
    if (!bounds) {
      if (supplemental.has(target) || response.headers.has("Content-Range")) return false;
      const size = response.headers.get("Content-Length");
      if (!range[2] || size === null) return !fallback;
      return Number(size) === Number(range[2]) - Number(range[1]) + 1;
    }
    const end = range[2] ? Math.min(Number(range[2]), bounds.total - 1) : bounds.total - 1;
    return bounds.start === Number(range[1]) && bounds.end === end;
  }

  // 首次请求、主动换线和失败重试共用调用方的取消信号，不把用户取消计为节点故障。
  async function fetch_range(request, source, range) {
    const track = track_for(source);
    const plan = { page: page_epoch, tried: new Set(), attempts: 0, left: RETRY_BUDGET,
      managed: can_recover(request, track) };
    const preferred = plan.managed && range && !verified_media &&
      track.find(url => url.hostname === chosen && supplemental.has(url.href));
    const initial = range && range[1] === "0" && range[2] && Number(range[2]) < 65536 &&
      track?.some(url => supplemental.has(url.href));
    let destination = segment_routes.get(source) || preferred?.href || source;
    let controller;
    const pending = {
      source,
      retry(target) {
        if (target === destination || request.signal.aborted) return false;
        destination = target;
        controller.abort();
        return true;
      },
    };
    pending_segments.add(pending);
    try {
      while (true) {
        request.signal.throwIfAborted();
        const routes = segment_routes;
        const managed = plan.managed && plan.page === page_epoch && can_recover(request, track_for(source));
        controller = new AbortController();
        const attempt = controller;
        let target = destination;
        let pass = false;
        let fallback = false;
        if (managed) {
          const options = alternatives(source, plan);
          const host = new URL(target).hostname;
          if (plan.tried.has(target) || cooling(target) || PCDN.test(host) ||
              (!preferred && host_rank(host) > 0 && options.length)) {
            target = options[0]?.href || source;
          }
          if (initial && !plan.probed && !preferred && !routes.has(source) && plan.left > PROBE_TIMEOUT &&
              options.length > 1 && target === options[0].href && host_rank(options[0].hostname) >= 0 &&
              (plan.attempts || reserve_samples.has(options[0].hostname))) {
            plan.probed = true;
            const before = performance.now();
            const best = await probe_start(options, AbortSignal.any([request.signal, attempt.signal]));
            plan.left -= performance.now() - before;
            request.signal.throwIfAborted();
            if (attempt.signal.aborted) continue;
            if (routes !== segment_routes || track !== track_for(source)) {
              destination = segment_routes.get(source) || source;
              continue;
            }
            if (best && !cooling(best)) target = best;
          }
          if (reserve_samples.has(new URL(target).hostname)) enable_reserves();
          // 只有备用入口全部不可用时才恢复原地址的跳转行为，不记为成功选线。
          pass = plan.tried.has(target) || cooling(target) || PCDN.test(new URL(target).hostname);
          fallback = target !== source;
        }
        destination = target;
        const started = performance.now();
        const limited = managed && !pass && plan.attempts < MAX_ATTEMPTS && plan.left > 0;
        const timeout = new AbortController();
        let timer;
        if (limited) {
          plan.attempts++;
          plan.tried.add(target);
        }
        if (managed) {
          // 最后放行原地址同样受总预算约束，避免回退后又被无响应的节点拖住。
          const has_backup = (fallback && !plan.tried.has(source)) || plan.follow || alternatives(source, plan).length;
          const wait = limited && has_backup ? (initial && plan.attempts === 1 ? PROBE_TIMEOUT : HEADERS_TIMEOUT) : RETRY_BUDGET;
          timer = setTimeout(() => timeout.abort(new DOMException("等待媒体响应超时", "TimeoutError")),
            Math.min(wait, Math.max(plan.left, 1)));
        }
        const signal = AbortSignal.any([attempt.signal, request.signal, timeout.signal]);
        let response;
        let error;
        try {
          response = await native_fetch.call(window, new Request(target, request), {
            signal, redirect: limited ? "manual" : request.redirect,
            ...(supplemental.has(target) ? { credentials: "omit" } : {}),
          });
        } catch (failure) {
          error = failure;
        } finally {
          clearTimeout(timer);
          if (managed) plan.left -= performance.now() - started;
        }
        request.signal.throwIfAborted();
        if (attempt.signal.aborted) continue;
        const redirected = response?.type === "opaqueredirect";
        const ok = response && !timeout.signal.aborted &&
          (managed ? valid_range(response, range, target, fallback) : response.ok);
        if (!ok) {
          if (!limited) {
            release_target(routes, target);
            if (error) throw error;
            timeout.signal.throwIfAborted();
            if (!managed || !response.ok) return response;
            attempt.abort();
            throw new TypeError("原线路未返回有效媒体分段");
          }
          if (routes === segment_routes && (redirected || error || timeout.signal.aborted || response?.status >= 500)) {
            record_health(target, false);
          }
          mark_failed(routes, target);
          const next = alternatives(source, plan)[0];
          if (redirected && target === source) plan.follow = true;
          if (plan.left > 0 && (next || plan.follow || (fallback && !plan.tried.has(source)))) {
            attempt.abort();
            destination = next?.href || source;
            continue;
          }
          if (error) throw error;
          timeout.signal.throwIfAborted();
          if (redirected) throw new TypeError("媒体入口跳转失败");
          if (!response.ok) return response;
          attempt.abort();
          throw new TypeError("节点未返回匹配的媒体分段");
        }
        if (pass) release_target(routes, target);
        if (limited && fallback && routes === segment_routes) remember_target(source, target, routes);
        record_request(target, response.url, started);
        const bounds = range && response_range(response);
        if (bounds && bounds.start === Number(range[1]) && (!range[2] || bounds.end <= Number(range[2]))) {
          return stream_range(request, source, response, target, attempt, bounds, plan);
        }
        return response;
      }
    } finally {
      pending_segments.delete(pending);
    }
  }

  window.fetch = function (input, ...args) {
    const raw = typeof input === "string" ? input : input?.url || input?.href;
    const method = args[0]?.method || input?.method || "GET";
    const api = raw && /playurl/i.test(raw) && new URL(raw, location.href);
    if (api && PLAY_API.test(api.href)) {
      sync_page();
      const page = page_epoch;
      return native_fetch.call(this, input, ...args).then(response => mark_response(response, page));
    }
    const source = listed_source(raw, method);
    if (source) {
      const headers = new Headers(args[0]?.headers ?? input?.headers);
      const range = /^bytes=(\d+)-(\d*)$/i.exec(headers.get("Range") || "");
      if (range && typeof AbortSignal.any === "function") return fetch_range(new Request(input, args[0]), source, range);
      if (!headers.has("Range") && verified_media && segment_routes.has(source) && typeof AbortSignal.any === "function") {
        return fetch_range(new Request(input, args[0]), source, null);
      }
    }
    const started = performance.now();
    const routes = segment_routes;
    const target = segment_target(raw, method, routes);
    if (target && raw !== target) input = input instanceof Request ? new Request(target, input) : target;
    const result = native_fetch.call(this, input, ...args);
    if (!target && !tracked_url(raw)) return result;
    return result.then(response => {
      if (response.ok) record_request(target || raw, response.url, started);
      else if (target) release_target(routes, target);
      return response;
    }, error => {
      if (target && error?.name !== "AbortError") release_target(routes, target);
      throw error;
    });
  };

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const set_header = XMLHttpRequest.prototype.setRequestHeader;
  const override_mime = XMLHttpRequest.prototype.overrideMimeType;
  const xhr_requests = new WeakMap();
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    const raw = String(url);
    if (/playurl/i.test(raw) && PLAY_API.test(new URL(raw, location.href).href)) {
      sync_page();
      api_pages.set(this, page_epoch);
    }
    const routes = segment_routes;
    const target = segment_target(raw, method, routes);
    const previous = xhr_requests.get(this);
    const notify_open = previous?.binary && this.readyState !== 1;
    previous?.cleanup?.();
    xhr_requests.delete(this);
    if (tracked_url(raw)) {
      xhr_requests.set(this, { source: listed_source(raw, method), target: target || raw, routes,
        method, args, headers: [], mime: null });
    }
    open.call(this, method, target || url, ...args);
    // 二进制传输保留了原生对象的 OPENED 状态，再次 open 时补发逻辑状态变化。
    if (notify_open) this.dispatchEvent(new Event("readystatechange"));
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (xhr_requests.get(this)?.binary) throw new DOMException("请求已发送", "InvalidStateError");
    set_header.call(this, name, value);
    xhr_requests.get(this)?.headers.push([String(name), String(value)]);
  };
  XMLHttpRequest.prototype.overrideMimeType = function (mime) {
    if (xhr_requests.get(this)?.binary && this.readyState >= 3) throw new DOMException("响应已开始读取", "InvalidStateError");
    override_mime.call(this, mime);
    const info = xhr_requests.get(this);
    if (info) info.mime = String(mime);
  };

  // 原生二进制 XHR 在 DONE 之前取不到部分响应。用共享流保存字节，在原 XHR 上交付进度与最终结果。
  function send_binary_range(xhr, info, range) {
    const caller = new AbortController();
    const request = new Request(info.source, { headers: info.headers, signal: caller.signal,
      credentials: xhr.withCredentials ? "include" : "same-origin" });
    let state = 1;
    let response = null;
    let value = null;
    let text = "";
    let loaded = 0;
    let total = 0;
    let timer;
    let progress_timer;
    let last_progress = -Infinity;
    let reported = -1;
    const started = performance.now();
    const is_current = () => xhr_requests.get(xhr) === info;
    const change = number => {
      state = number;
      xhr.dispatchEvent(new Event("readystatechange"));
    };
    function progress(type) {
      xhr.dispatchEvent(new ProgressEvent(type, { loaded, total, lengthComputable: total > 0 }));
    }
    function report_progress() {
      clearTimeout(progress_timer);
      progress_timer = undefined;
      if (reported === loaded) return;
      last_progress = performance.now();
      reported = loaded;
      progress("progress");
    }
    function end(type) {
      if (!is_current() || state === 4 || state === 0) return;
      clearTimeout(timer);
      clearTimeout(progress_timer);
      if (type !== "load") {
        caller.abort();
        response = value = null;
        text = "";
        loaded = total = 0;
      }
      change(4);
      if (is_current()) progress(type);
      if (is_current()) progress("loadend");
    }
    const native_timeout = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "timeout");
    const native_type = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "responseType");
    const native_credentials = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "withCredentials");
    function arm_timeout() {
      clearTimeout(timer);
      if (xhr.timeout && state > 0 && state < 4) {
        timer = setTimeout(() => end("timeout"), Math.max(0, xhr.timeout - (performance.now() - started)));
      }
    }
    const properties = {
      readyState: { get: () => state },
      status: { get: () => response?.status || 0 },
      statusText: { get: () => response?.statusText || "" },
      responseURL: { get: () => response?.url || "" },
      responseType: { get: () => native_type.get.call(xhr), set: type => {
        if (state >= 3) throw new DOMException("响应已开始读取", "InvalidStateError");
        native_type.set.call(xhr, type);
      } },
      withCredentials: { get: () => native_credentials.get.call(xhr), set: flag => {
        if (state !== 0) throw new DOMException("请求已发送", "InvalidStateError");
        native_credentials.set.call(xhr, flag);
      } },
      response: { get: () => ["", "text"].includes(xhr.responseType) ? text : value },
      responseText: { get: () => {
        if (!["", "text"].includes(xhr.responseType)) throw new DOMException("响应不是文本", "InvalidStateError");
        return text;
      } },
      responseXML: { get: () => {
        if (!["", "document"].includes(xhr.responseType)) throw new DOMException("响应不是文档", "InvalidStateError");
        return value instanceof Document ? value : null;
      } },
      getResponseHeader: { value: name => response?.headers.get(name) ?? null },
      getAllResponseHeaders: { value: () => response ?
        [...response.headers].map(([k, v]) => k + ": " + v + "\r\n").join("") : "" },
      timeout: { get: () => native_timeout.get.call(xhr), set: ms => { native_timeout.set.call(xhr, ms); arm_timeout(); } },
      abort: { value: () => {
        end("abort");
        if (is_current()) { state = 0; response = value = null; text = ""; }
      } },
    };
    for (const descriptor of Object.values(properties)) descriptor.configurable = true;
    Object.defineProperties(xhr, properties);
    info.binary = true;
    info.cleanup = () => {
      clearTimeout(timer);
      clearTimeout(progress_timer);
      caller.abort();
      for (const key of Object.keys(properties)) delete xhr[key];
    };
    async function receive() {
      try {
        const reply = await fetch_range(request, info.source, range);
        if (caller.signal.aborted) return;
        response = reply;
        total = Number(reply.headers.get("Content-Length")) || 0;
        change(2);
        const chunks = [];
        const reader = reply.body?.getReader();
        let decoder;
        while (reader && !caller.signal.aborted) {
          const chunk = await reader.read();
          if (caller.signal.aborted) return;
          if (chunk.done) break;
          if (["blob", "arraybuffer"].includes(xhr.responseType)) {
            chunks.push(chunk.value);
          } else {
            // 某些调用方会在收到响应头后改用文本读取错误详情。
            if (!decoder) {
              const mime = info.mime || reply.headers.get("Content-Type") || "";
              const charset = /charset=["']?([^\s;"']+)/i.exec(mime)?.[1];
              try { decoder = new TextDecoder(xhr.responseType === "json" ? "utf-8" : charset); }
              catch { decoder = new TextDecoder(); }
            }
            text += decoder.decode(chunk.value, { stream: true });
          }
          loaded += chunk.value.byteLength;
          if (state !== 3) change(3);
          if (caller.signal.aborted) return;
          const delay = 50 - (performance.now() - last_progress);
          if (delay <= 0) report_progress();
          else if (progress_timer === undefined) progress_timer = setTimeout(report_progress, delay);
        }
        if (caller.signal.aborted) return;
        report_progress();
        if (caller.signal.aborted) return;
        const mime = info.mime || reply.headers.get("Content-Type") || "";
        if (decoder) text += decoder.decode();
        if (xhr.responseType === "blob") {
          value = new Blob(chunks, { type: mime });
        } else if (xhr.responseType === "arraybuffer") {
          const bytes = new Uint8Array(loaded);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          value = bytes.buffer;
        } else if (xhr.responseType === "json") {
          try { value = JSON.parse(text); } catch { value = null; }
        } else if (["", "document"].includes(xhr.responseType)) {
          if (/^(?:text\/xml|application\/(?:xml|[^;]+\+xml))(?:;|$)/i.test(mime)) {
            const doc = new DOMParser().parseFromString(text, "application/xml");
            if (!doc.querySelector("parsererror")) value = doc;
          } else if (xhr.responseType === "document" && /^text\/html(?:;|$)/i.test(mime)) {
            value = new DOMParser().parseFromString(text, "text/html");
          }
        }
        end("load");
      } catch {
        if (!caller.signal.aborted) end("error");
      }
    }
    arm_timeout();
    progress("loadstart");
    if (!caller.signal.aborted) void receive();
  }

  XMLHttpRequest.prototype.send = function (...args) {
    const info = xhr_requests.get(this);
    if (info?.binary) throw new DOMException("请求已发送", "InvalidStateError");
    if (!info || info.cleanup) return send.apply(this, args);
    const range_value = info.headers.find(([name]) => name.toLowerCase() === "range")?.[1];
    const range = /^bytes=(\d+)-(\d*)$/i.exec(range_value || "");
    if (info.source && (range || (!range_value && verified_media && segment_routes.has(info.source))) &&
        info.args[0] !== false && info.args[1] == null && info.args[2] == null &&
        ["arraybuffer", "blob"].includes(this.responseType) && typeof AbortSignal.any === "function") {
      return send_binary_range(this, info, range);
    }
    let started = performance.now();
    let cancelled = false;
    const on_abort = () => { cancelled = true; };
    const pending = {
      source: info.source,
      retry: target => {
        if (target === info.target || this.readyState === 4 || this.readyState === 0) return false;
        const { responseType, timeout, withCredentials } = this;
        // 文本响应可能已被播放器增量读取，不能把重试后的内容再次交付。
        if (this.readyState === 3 && responseType !== "arraybuffer" && responseType !== "blob") return false;
        // 在同一个 XHR 上重新 open，浏览器会终止旧传输，播放器的监听器继续接收新响应。
        open.call(this, info.method, target, ...info.args);
        this.responseType = responseType;
        this.timeout = timeout;
        this.withCredentials = withCredentials;
        if (info.mime !== null) override_mime.call(this, info.mime);
        for (const [name, value] of info.headers) set_header.call(this, name, value);
        info.target = target;
        info.routes = segment_routes;
        started = performance.now();
        send.call(this);
        return true;
      },
    };
    const finish = () => {
      info.cleanup();
      if (this.status >= 200 && this.status < 300) record_request(info.target, this.responseURL, started);
      else if (!cancelled) release_target(info.routes, info.target);
    };
    info.cleanup = () => {
      pending_segments.delete(pending);
      this.removeEventListener("abort", on_abort);
      this.removeEventListener("loadend", finish);
      xhr_requests.delete(this);
    };
    if (info.source && info.args[0] !== false && info.headers.some(([name, value]) =>
      name.toLowerCase() === "range" && /^bytes=\d+-\d*$/i.test(value))) pending_segments.add(pending);
    this.addEventListener("abort", on_abort);
    this.addEventListener("loadend", finish);
    try {
      return send.apply(this, args);
    } catch (error) {
      info.cleanup();
      throw error;
    }
  };

  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      // 测速使用原生 Fetch，与播放器的请求状态分开记录。
      if (entry.initiatorType === "fetch" && probe_urls.has(entry.name)) continue;
      if (!entry.responseStatus || entry.responseStatus < 400) record_request(entry.name, "", entry.startTime);
    }
  });
  observer.observe({ type: "resource", buffered: true });
  window.addEventListener("popstate", sync_page);
  window.navigation?.addEventListener("currententrychange", sync_page);

  function mount() {
    const host = document.createElement("div");
    host.id = "bili-cdn-route-panel";
    const shadow = host.attachShadow({ mode: "open" });
    function element(tag, parent, label = "") {
      const node = document.createElement(tag);
      if (tag === "button") node.type = "button";
      node.textContent = label;
      parent.append(node);
      return node;
    }
    const style = element("style", shadow);
    style.textContent = `
      :host {
        all: initial;
        position: fixed;
        z-index: 2147483646;
        right: max(18px, env(safe-area-inset-right));
        bottom: max(22px, env(safe-area-inset-bottom));
        --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
        --font-serif: "Charter", "Georgia", "Iowan Old Style", "Songti SC", "Noto Serif SC", serif;
        --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font: 13.5px/1.55 var(--font-sans);
        -webkit-font-smoothing: antialiased;
        color-scheme: light;
        --paper: #FAF9F5;
        --card: #FFFFFF;
        --surface: #F2F0E8;
        --surface-hover: #EAE7DC;
        --ink: #1F1E1D;
        --quiet: #6B6960;
        --subtle: #8C897F;
        --edge: rgba(61, 57, 41, 0.12);
        --edge-strong: rgba(61, 57, 41, 0.22);
        --accent: #C6613F;
        --accent-hover: #B25233;
        --accent-soft: rgba(198, 97, 63, 0.1);
        --accent-text: #B85231;
        --accent-ink: #FFFDFB;
        --ring: rgba(217, 119, 87, 0.32);
        --tab-bg: #FAF9F5;
        --tab-hover: #F2EFE6;
        --tab-ink: #1F1E1D;
        --shadow-sm: 0 2px 10px rgba(31, 30, 29, 0.08), 0 1px 2px rgba(31, 30, 29, 0.05);
        --shadow-lg: 0 18px 48px rgba(31, 30, 29, 0.14), 0 4px 14px rgba(31, 30, 29, 0.06);
        color: var(--ink);
        cursor: default;
        user-select: none;
        -webkit-user-select: none;
        caret-color: transparent !important;
      }
      :host([data-left]) {
        right: auto;
        left: max(18px, env(safe-area-inset-left));
      }
      @media (prefers-color-scheme: dark) {
        :host {
          color-scheme: dark;
          --paper: #262624;
          --card: #30302E;
          --surface: #2B2B28;
          --surface-hover: #363632;
          --ink: #ECEBE4;
          --quiet: #A3A198;
          --subtle: #7D7B73;
          --edge: rgba(255, 253, 245, 0.09);
          --edge-strong: rgba(255, 253, 245, 0.18);
          --accent: #D97757;
          --accent-hover: #E08667;
          --accent-soft: rgba(217, 119, 87, 0.15);
          --accent-text: #E68D6F;
          --accent-ink: #1D1B1A;
          --ring: rgba(217, 119, 87, 0.38);
          --tab-bg: #2D2C29;
          --tab-hover: #383733;
          --tab-ink: #ECEBE4;
          --shadow-sm: 0 4px 14px rgba(0, 0, 0, 0.34), 0 1px 2px rgba(0, 0, 0, 0.2);
          --shadow-lg: 0 22px 54px rgba(0, 0, 0, 0.52), 0 4px 16px rgba(0, 0, 0, 0.3);
        }
      }

      *, *::before, *::after {
        box-sizing: border-box;
        caret-color: transparent !important;
        user-select: none;
        -webkit-user-select: none;
      }
      [hidden] { display: none !important; }

      button {
        font: inherit;
        color: var(--ink);
        border: 1px solid var(--edge);
        border-radius: 10px;
        background: var(--card);
        min-height: 32px;
        padding: 4px 12px;
        font-weight: 500;
        cursor: pointer;
        text-align: left;
        transition: background-color .16s ease, border-color .16s ease, color .16s ease, box-shadow .16s ease, transform .1s ease;
      }
      button:hover:not(:disabled) {
        border-color: var(--edge-strong);
        background: var(--surface-hover);
      }
      button:active:not(:disabled) { transform: translateY(0.5px); }
      button:disabled { opacity: .48; cursor: not-allowed; }
      button:focus { outline: none; }
      button:focus-visible {
        outline: none;
        box-shadow: 0 0 0 3px var(--ring);
        border-color: var(--accent);
      }

      /* 悬浮胶囊触发按钮 */
      #tab {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        white-space: nowrap;
        border: 1px solid var(--edge-strong);
        border-radius: 999px;
        background: var(--tab-bg);
        color: var(--tab-ink);
        min-height: 38px;
        padding: 6px 15px 6px 13px;
        box-shadow: var(--shadow-sm);
        font-size: 13px;
        font-weight: 550;
        letter-spacing: 0.01em;
      }
      #tab:hover, #tab[aria-expanded=true] {
        background: var(--tab-hover);
        border-color: var(--accent);
      }
      #tab::before {
        content: "";
        width: 14px;
        height: 14px;
        color: var(--accent);
        background:
          linear-gradient(currentColor, currentColor) 0 100% / 3px 5px,
          linear-gradient(currentColor, currentColor) 5.5px 100% / 3px 9px,
          linear-gradient(currentColor, currentColor) 11px 100% / 3px 13px;
        background-repeat: no-repeat;
        border-radius: 1px;
      }

      /* 全屏时把入口移到侧边，给顶部标题、底部进度条和播放控件留出空间。 */
      :host([data-player-screen]) {
        top: 35%;
        bottom: auto;
        pointer-events: none;
      }
      :host([data-player-screen]) #tab {
        min-height: 34px;
        padding: 5px 12px;
        color: #fff;
        background: rgb(20 20 20 / 72%);
        border-color: rgb(255 255 255 / 25%);
        pointer-events: auto;
      }
      :host([data-player-screen]) #tab::before {
        color: #ffad83;
      }
      :host([data-player-screen]) section {
        pointer-events: auto;
      }
      :host([data-controls-hidden]) #tab[aria-expanded=false]:not(:hover):not(:focus-visible) {
        opacity: 0;
        pointer-events: none;
      }

      /* 主面板 */
      section {
        position: fixed;
        inset: auto;
        margin: 0;
        z-index: 2147483647;
        text-align: start;
        color: var(--ink);
        background: var(--paper);
        border: 1px solid var(--edge-strong);
        border-radius: 18px;
        padding: 16px 18px 16px;
        box-shadow: var(--shadow-lg);
        width: min(404px, calc(100vw - 20px));
        max-height: calc(100dvh - 16px);
        overflow: auto;
        overscroll-behavior: contain;
        scrollbar-width: thin;
        scrollbar-color: var(--edge-strong) transparent;
      }

      header, footer, .tools, .scope {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      /* 顶栏 */
      header {
        padding: 0 0 12px;
        margin-bottom: 12px;
        border-bottom: 1px solid var(--edge);
      }
      h2 {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-family: var(--font-serif);
        font-size: 18px;
        font-weight: 600;
        letter-spacing: 0.01em;
        margin: 0;
        color: var(--ink);
      }
      h2::before {
        content: "";
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--accent);
        box-shadow: 0 0 0 3px var(--accent-soft);
      }
      header button {
        background: transparent;
        border-color: transparent;
        color: var(--quiet);
        font-size: 12.5px;
        min-height: 28px;
        padding: 3px 10px;
        border-radius: 8px;
      }
      header button:hover {
        background: var(--surface);
        border-color: transparent;
        color: var(--ink);
      }

      /* 当前播放轨道信息卡 */
      dl {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        align-items: start;
        gap: 10px 12px;
        margin: 0;
        padding: 11px 13px;
        background: var(--card);
        border: 1px solid var(--edge);
        border-radius: 13px;
      }
      dt {
        font-size: 11px;
        font-weight: 600;
        color: var(--quiet);
        background: var(--surface);
        padding: 2px 7px;
        border-radius: 6px;
        line-height: 1.5;
        margin-top: 1px;
      }
      dd {
        margin: 0;
        font-family: var(--font-mono);
        font-size: 12px;
        line-height: 1.45;
        color: var(--ink);
        overflow-wrap: anywhere;
      }
      small {
        display: block;
        font-family: var(--font-sans);
        font-size: 11px;
        margin-top: 2px;
        color: var(--quiet);
      }

      /* 测速工具区 */
      .tools {
        margin: 16px 0 10px;
      }
      .tools h3 {
        font-size: 13.5px;
        font-weight: 600;
        color: var(--ink);
        margin: 0;
        letter-spacing: 0.01em;
      }
      .tools button {
        font-size: 12px;
        font-weight: 550;
        color: var(--accent-text);
        background: var(--accent-soft);
        border-color: transparent;
        min-height: 28px;
        padding: 3px 11px;
        border-radius: 8px;
        text-align: center;
      }
      .tools button:hover:not(:disabled) {
        background: var(--accent);
        color: var(--accent-ink);
        border-color: transparent;
      }

      /* 纯按钮开关行 */
      .scope {
        width: 100%;
        border-radius: 11px;
        background: var(--surface);
        border: 1px solid var(--edge);
        padding: 8px 12px;
        min-height: 38px;
        font-size: 13px;
        font-weight: 500;
        color: var(--ink);
      }
      .scope:hover:not(:disabled) {
        background: var(--surface-hover);
      }
      .switch-track {
        flex: none;
        position: relative;
        width: 34px;
        height: 20px;
        border: 1px solid var(--edge-strong);
        border-radius: 999px;
        background: var(--card);
        transition: background-color .18s ease, border-color .18s ease;
      }
      .switch-track::after {
        content: "";
        position: absolute;
        top: 2px;
        left: 2px;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        background: var(--subtle);
        transition: transform .18s cubic-bezier(.4, 0, .2, 1), background-color .18s ease;
      }
      .scope[aria-checked="true"] .switch-track {
        background: var(--accent);
        border-color: var(--accent);
      }
      .scope[aria-checked="true"] .switch-track::after {
        transform: translateX(14px);
        background: #FFFDFB;
      }

      /* 测速结果列表 */
      .results {
        list-style: none;
        padding: 4px;
        margin: 10px 0 6px;
        max-height: 168px;
        overflow: auto;
        background: var(--card);
        border: 1px solid var(--edge);
        border-radius: 13px;
        scrollbar-width: thin;
        scrollbar-color: var(--edge-strong) transparent;
      }
      .results li {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 10px;
        padding: 8px 10px;
        border-radius: 9px;
        font-size: 12px;
        transition: background-color .14s ease;
      }
      .results li:hover {
        background: var(--surface);
      }
      .results li + li {
        margin-top: 2px;
      }
      .results li:has(.best) {
        background: var(--accent-soft);
      }
      .results span {
        font-family: var(--font-mono);
        font-size: 11.5px;
        color: var(--ink);
        overflow-wrap: anywhere;
        min-width: 0;
      }
      .results small, .hint {
        color: var(--quiet);
      }
      .results b {
        flex: none;
        font-family: var(--font-mono);
        font-size: 12px;
        font-weight: 600;
        color: var(--ink);
        font-variant-numeric: tabular-nums;
      }
      .best {
        color: var(--accent-text) !important;
        background: var(--card);
        border: 1px solid var(--accent);
        padding: 2px 8px;
        border-radius: 999px;
        font-size: 11.5px !important;
      }

      .hint {
        font-size: 12px;
        line-height: 1.5;
        margin: 6px 2px;
      }
      .hint:empty { display: none; }

      /* 主行动按钮 */
      #fastest {
        width: 100%;
        text-align: center;
        margin: 8px 0 10px;
        background: var(--accent);
        color: var(--accent-ink);
        border: 1px solid transparent;
        border-radius: 11px;
        min-height: 38px;
        font-size: 13.5px;
        font-weight: 550;
        letter-spacing: 0.01em;
      }
      #fastest:hover:not(:disabled) {
        background: var(--accent-hover);
      }

      /* 折叠设置区（纯按钮驱动） */
      .advanced-wrap {
        margin-top: 12px;
        border-top: 1px solid var(--edge);
        padding-top: 10px;
      }
      .fold-btn {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        min-height: 32px;
        padding: 4px 6px;
        background: transparent;
        border-color: transparent;
        border-radius: 8px;
        color: var(--quiet);
        font-weight: 550;
        font-size: 12.5px;
      }
      .fold-btn:hover {
        background: var(--surface);
        border-color: transparent;
        color: var(--ink);
      }
      .fold-btn::after {
        content: "";
        width: 6px;
        height: 6px;
        border-right: 1.5px solid currentColor;
        border-bottom: 1.5px solid currentColor;
        transform: rotate(45deg);
        margin-right: 4px;
        transition: transform .18s ease;
      }
      .fold-btn[aria-expanded="true"]::after {
        transform: rotate(-135deg);
      }
      .advanced-body {
        padding-top: 6px;
      }

      .field {
        margin: 10px 0;
      }
      .field-label {
        display: block;
        font-size: 12px;
        color: var(--quiet);
        margin: 0 0 6px 2px;
      }

      /* 分段按钮组 */
      .seg-group {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 4px;
        padding: 3px;
        background: var(--surface);
        border: 1px solid var(--edge);
        border-radius: 11px;
      }
      .seg-btn {
        min-height: 30px;
        padding: 4px 6px;
        font-size: 11.5px;
        font-weight: 500;
        color: var(--quiet);
        background: transparent;
        border: 1px solid transparent;
        border-radius: 8px;
        text-align: center;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .seg-btn:hover:not(:disabled) {
        color: var(--ink);
        background: var(--surface-hover);
        border-color: transparent;
      }
      .seg-btn[aria-checked="true"] {
        background: var(--card);
        color: var(--accent-text);
        border-color: var(--edge);
        font-weight: 600;
        box-shadow: 0 1px 3px rgba(31, 30, 29, 0.08);
      }

      /* 纯按钮节点选择器 */
      .picker-btn {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        width: 100%;
        min-height: 34px;
        padding: 5px 11px;
        font-size: 12px;
        background: var(--card);
        border: 1px solid var(--edge);
        border-radius: 10px;
      }
      .picker-btn span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .picker-btn::after {
        content: "";
        flex: none;
        width: 6px;
        height: 6px;
        border-right: 1.5px solid var(--quiet);
        border-bottom: 1.5px solid var(--quiet);
        transform: rotate(45deg);
        transition: transform .16s ease;
      }
      .picker-btn[aria-expanded="true"]::after {
        transform: rotate(-135deg);
      }
      .picker-menu {
        margin-top: 6px;
        padding: 4px;
        max-height: 148px;
        overflow: auto;
        background: var(--card);
        border: 1px solid var(--edge-strong);
        border-radius: 11px;
        scrollbar-width: thin;
        scrollbar-color: var(--edge-strong) transparent;
      }
      .picker-option {
        display: block;
        width: 100%;
        min-height: 28px;
        padding: 5px 9px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        font-size: 12px;
        color: var(--ink);
        overflow-wrap: anywhere;
      }
      .picker-option:hover {
        background: var(--surface);
      }
      .picker-option[aria-selected="true"] {
        background: var(--accent-soft);
        color: var(--accent-text);
        font-weight: 600;
      }

      /* 纯按钮复选行 */
      .check-btn {
        display: flex;
        align-items: center;
        gap: 9px;
        width: 100%;
        min-height: 32px;
        padding: 5px 8px;
        margin: 3px 0;
        background: transparent;
        border-color: transparent;
        border-radius: 8px;
        font-size: 12.5px;
        font-weight: 450;
        color: var(--ink);
        line-height: 1.4;
      }
      .check-btn:hover:not(:disabled) {
        background: var(--surface);
        border-color: transparent;
      }
      .check-box {
        flex: none;
        width: 16px;
        height: 16px;
        border: 1.5px solid var(--edge-strong);
        border-radius: 5px;
        background: var(--card);
        position: relative;
        transition: background-color .15s ease, border-color .15s ease;
      }
      .check-btn[aria-checked="true"] .check-box {
        background: var(--accent);
        border-color: var(--accent);
      }
      .check-btn[aria-checked="true"] .check-box::after {
        content: "";
        position: absolute;
        left: 4.5px;
        top: 1.5px;
        width: 4px;
        height: 8px;
        border: solid #FFFDFB;
        border-width: 0 1.8px 1.8px 0;
        transform: rotate(45deg);
      }

      footer {
        margin-top: 12px;
        padding-top: 10px;
        border-top: 1px solid var(--edge);
      }
      footer button {
        font-size: 12.5px;
        min-height: 32px;
        text-align: center;
      }
      #apply {
        color: var(--accent-ink);
        background: var(--accent);
        border-color: transparent;
        font-weight: 550;
        padding: 4px 16px;
      }
      #apply:hover:not(:disabled) {
        background: var(--accent-hover);
      }
    `;

    function create_switch(parent, text, initial, on_change) {
      const btn = element("button", parent);
      btn.className = "scope";
      btn.setAttribute("role", "switch");
      element("span", btn, text);
      const track = element("span", btn);
      track.className = "switch-track";
      let checked = Boolean(initial);
      const sync = () => btn.setAttribute("aria-checked", String(checked));
      sync();
      btn.onclick = () => {
        checked = !checked;
        sync();
        on_change(checked);
      };
      return {
        get checked() { return checked; },
        set checked(v) { checked = Boolean(v); sync(); },
      };
    }

    function create_check(parent, text, initial, on_change) {
      const btn = element("button", parent);
      btn.className = "check-btn";
      btn.setAttribute("role", "checkbox");
      const box = element("span", btn);
      box.className = "check-box";
      element("span", btn, text);
      let checked = Boolean(initial);
      const sync = () => btn.setAttribute("aria-checked", String(checked));
      sync();
      btn.onclick = () => {
        if (btn.disabled) return;
        checked = !checked;
        sync();
        on_change?.(checked);
      };
      return {
        get checked() { return checked; },
        set checked(v) { checked = Boolean(v); sync(); },
        get disabled() { return btn.disabled; },
        set disabled(v) { btn.disabled = Boolean(v); },
      };
    }

    function create_segmented(parent, label_text, entries, initial, on_change) {
      const group = element("div", parent);
      group.className = "field";
      const lbl = element("span", group, label_text);
      lbl.className = "field-label";
      const bar = element("div", group);
      bar.className = "seg-group";
      bar.setAttribute("role", "radiogroup");
      bar.setAttribute("aria-label", label_text);
      let current = String(initial);
      const buttons = entries.map(([val, text]) => {
        const btn = element("button", bar, text);
        btn.className = "seg-btn";
        btn.setAttribute("role", "radio");
        btn.dataset.value = String(val);
        btn.title = text;
        btn.onclick = () => {
          if (current === String(val)) return;
          current = String(val);
          sync();
          on_change?.(current);
        };
        return btn;
      });
      const sync = () => {
        for (const btn of buttons) btn.setAttribute("aria-checked", String(btn.dataset.value === current));
      };
      sync();
      return {
        get value() { return current; },
        set value(v) { current = String(v); sync(); },
      };
    }

    function create_route_picker(parent, label_text, on_change) {
      const wrap = element("div", parent);
      wrap.className = "field";
      const lbl = element("span", wrap, label_text);
      lbl.className = "field-label";
      const trigger = element("button", wrap);
      trigger.className = "picker-btn";
      trigger.setAttribute("aria-expanded", "false");
      const trigger_text = element("span", trigger, "自动（按策略）");
      const menu = element("div", wrap);
      menu.className = "picker-menu";
      menu.hidden = true;
      let current = "";
      let items = [];
      function sync() {
        const matched = items.find(item => item.value === current);
        trigger_text.textContent = matched ? matched.label : (current || "自动（按策略）");
        for (const btn of menu.children) {
          btn.setAttribute("aria-selected", String(btn.dataset.value === current));
        }
      }
      function set_open(open) {
        menu.hidden = !open;
        trigger.setAttribute("aria-expanded", String(open));
        position();
      }
      trigger.onclick = () => set_open(menu.hidden);
      return {
        set_options(list) {
          const sig = list.map(i => i.value + "\0" + i.label).join("\n");
          if (menu.dataset.sig === sig) { sync(); return; }
          menu.dataset.sig = sig;
          items = list;
          menu.replaceChildren();
          for (const item of list) {
            const btn = element("button", menu, item.label);
            btn.className = "picker-option";
            btn.dataset.value = item.value;
            btn.onclick = () => {
              current = item.value;
              sync();
              set_open(false);
              on_change(current);
            };
          }
          sync();
        },
        close() { if (!menu.hidden) set_open(false); },
        get value() { return current; },
        set value(v) { current = String(v); sync(); },
      };
    }

    const tab = element("button", shadow, "播放线路");
    tab.id = "tab";
    tab.setAttribute("aria-expanded", "false");
    tab.title = "查看播放线路与节点测速";
    const section = element("section", shadow);
    if ("showPopover" in section) section.popover = "manual";
    section.hidden = true;
    section.setAttribute("aria-label", "播放线路");
    const header = element("header", section);
    element("h2", header, "播放线路");
    const close = element("button", header, "收起");
    const details = element("dl", section);
    const rows = {};
    for (const [kind, label] of [["video", "视频"], ["audio", "音频"]]) {
      element("dt", details, label);
      rows[kind] = element("dd", details);
    }
    const tools = element("div", section);
    tools.className = "tools";
    element("h3", tools, "候选节点测速");
    const test = element("button", tools, "开始测速");
    const official_only = create_switch(section, "只测官方 CDN", settings.official_only, checked => {
      manual_control();
      settings.official_only = checked;
      clear_measurements();
      hint.textContent = write_storage("localStorage", "", settings) ? "" : "本次设置已生效，无法跨页面保存。";
      render();
    });
    const results = element("ul", section);
    results.className = "results";
    const sample_note = element("p", section, "逐个读取最多 512 KiB，速度包含连接耗时。");
    sample_note.className = "hint";
    const fastest = element("button", section, "切换到最快线路");
    fastest.id = "fastest";
    const auto = create_switch(section, "自动切换到最快官方 CDN", settings.auto, checked => {
      cancel_auto();
      clear_measurements();
      settings.auto = checked;
      manual = false;
      auto_done = false;
      auto_note.textContent = "";
      save_preferences();
      schedule_auto();
      render();
    });
    const auto_note = element("p", section);
    auto_note.className = "hint";
    auto_note.setAttribute("aria-live", "polite");

    const advanced_wrap = element("div", section);
    advanced_wrap.className = "advanced-wrap";
    const fold_btn = element("button", advanced_wrap, "线路偏好与手动切换");
    fold_btn.className = "fold-btn";
    fold_btn.setAttribute("aria-expanded", "false");
    const advanced_body = element("div", advanced_wrap);
    advanced_body.className = "advanced-body";
    advanced_body.hidden = true;

    const mode = create_segmented(advanced_body, "默认选址策略", Object.entries(MODES), settings.mode);
    const route = create_route_picker(advanced_body, "指定节点", value => {
      manual_control();
      draft_host = value;
      remember.disabled = !draft_host;
      if (!draft_host) remember.checked = false;
    });
    const gain = create_segmented(
      advanced_body,
      "当前已在官方 CDN 时的换线门槛",
      [["0", "更快就切换"], ["10", "至少快 10%"], ["25", "至少快 25%"]],
      settings.gain,
      value => {
        settings.gain = Number(value);
        save_preferences();
        manifest_changed();
      }
    );
    function preference(label, key) {
      create_check(advanced_body, label, settings[key], checked => {
        settings[key] = checked;
        save_preferences();
        schedule_auto();
      });
    }
    preference("仅在前台自动测速", "foreground");
    preference("浏览器开启省流量时暂停自动测速", "save_data");
    preference("自动选线时复用本标签页近 4 分钟的速度", "reuse_speed");
    const remember = create_check(advanced_body, "下次播放也优先此节点", false);

    const footer = element("footer", advanced_body);
    const side = element("button", footer);
    const apply = element("button", footer, "应用线路");
    apply.id = "apply";

    const hint = element("p", section);
    hint.className = "hint";
    hint.setAttribute("role", "status");

    fold_btn.onclick = () => {
      const opening = advanced_body.hidden;
      advanced_body.hidden = !opening;
      fold_btn.setAttribute("aria-expanded", String(opening));
      if (!opening) route.close();
      position();
    };

    let draft_host = chosen;
    let auto_timer = 0;
    let generation = 0;
    let auto_busy = false;
    let auto_done = false;
    let selected_note = "";
    let manual = false;
    function fastest_order(only_official = settings.official_only) {
      return [...speeds].filter(([host, value]) => value.rate > 0 &&
        (!only_official || (UPOS.test(host) && UPOS.test(value.via))))
        .sort((a, b) => b[1].rate - a[1].rate).map(([name]) => name);
    }
    function reset() {
      draft_host = chosen;
      mode.value = settings.mode;
      remember.checked = Boolean(settings.host && chosen === settings.host);
      hint.textContent = "";
    }
    function save_preferences() {
      if (!write_storage("localStorage", "", settings)) hint.textContent = "本次设置已生效，无法跨页面保存。";
    }
    function cancel_auto() {
      generation++;
      clearTimeout(auto_timer);
      auto_timer = 0;
      if (auto_busy) {
        clear_measurements();
        schedule_render();
      }
      auto_busy = false;
    }
    function manual_control() {
      cancel_auto();
      manual = true;
      if (settings.auto) auto_note.textContent = "本分 P 已交给手动控制，切换视频或分 P 后恢复自动测速。";
    }
    function schedule_auto() {
      if (!settings.auto || manual || auto_done) return;
      let wait = "";
      if (!navigator.onLine) wait = "网络已断开，恢复后重新选线。";
      else if (settings.foreground && document.hidden) wait = "回到此标签页后自动测速。";
      else if (settings.save_data && navigator.connection?.saveData) wait = "浏览器已开启省流量，自动测速已暂停。";
      else if (!candidates.size) wait = "等待当前视频的播放清单。";
      else if (![...candidates.keys()].some(host => UPOS.test(host))) wait = "当前清单没有官方 CDN，继续播放原线路。";
      if (wait) {
        cancel_auto();
        auto_note.textContent = wait;
      } else if (!auto_busy && !auto_timer) {
        auto_note.textContent = "即将自动测速。";
        // 首段下载优先，等待播放器拿到第一帧数据。无法起播时仍要启动测速来寻找其他线路。
        const deadline = performance.now() + 2500;
        const start = () => {
          const video = document.querySelector("video");
          if (video?.networkState === 2 && video.readyState < 2 && performance.now() < deadline) {
            auto_note.textContent = "正在优先加载首帧，随后自动测速。";
            auto_timer = setTimeout(start, 100);
          } else {
            void run_auto();
          }
        };
        auto_timer = setTimeout(start, 450);
      }
    }
    async function run_auto() {
      auto_timer = 0;
      sync_page();
      if (manual || !settings.auto || !candidates.size) return;
      const id = generation;
      auto_busy = true;
      selected_note = "";
      auto_note.textContent = "正在测速，优先检查可直连的官方 CDN…";
      try {
        if (!await measure_routes(true, settings.reuse_speed, true) || generation !== id) return;
        const order = fastest_order(true);
        let applied = false;
        function use_confirmed(hits) {
          sync_page();
          if (generation !== id) return;
          if (!applied) {
            speed_order = order;
            chosen = order[0];
            verified_media = new Set();
            // 各轨道分批核对，其他轨道已验证可用的官方线路继续工作。
            segment_routes = new Map([...segment_routes].filter(([, target]) =>
              UPOS.test(new URL(target).hostname) && !cooling(target)));
          }
          for (const href of hits) verified_media.add(href);
          const routes = select_segment_routes(hits);
          for (const [source, target] of routes) segment_routes.set(source, target);
          const changes = switch_pending(routes);
          if (!applied || changes.length) {
            const current = [...observed.values()];
            const already = current.length && current.every(item => verified_media.has(item.raw) && UPOS.test(item.response));
            selected_note = already && !changes.length ? "当前已在选定的官方 CDN，继续播放。" : "已自动选定官方 CDN。";
            auto_note.textContent = selected_note + changes.join("，");
          }
          applied = true;
        }
        const media = order.length ? await confirm_tracks(order, use_confirmed) : [];
        sync_page();
        if (generation !== id || !media) return;
        auto_done = true;
        if (!media.length) {
          auto_note.textContent = "未测到可用的官方 CDN，继续播放当前线路。";
          return;
        }
      } finally {
        if (generation === id) auto_busy = false;
        schedule_render();
      }
    }
    function manifest_changed() {
      cancel_auto();
      auto_done = false;
      schedule_auto();
    }
    document.addEventListener("visibilitychange", schedule_auto);
    window.addEventListener("offline", () => {
      recent_speeds.clear();
      cancel_auto();
      if (settings.auto && !manual) auto_note.textContent = "网络已断开，恢复后重新选线。";
    });
    window.addEventListener("online", () => {
      failures.clear();
      host_health.clear();
      write_storage("localStorage", ".health", {});
      recent_speeds.clear();
      if (settings.auto && !manual) manifest_changed();
    });
    navigator.connection?.addEventListener("change", schedule_auto);
    function update_route_status() {
      if (!settings.auto || manual || !auto_done || !selected_note) return;
      const missing = [];
      const waiting = [];
      const selected = [];
      for (const [kind, label] of [["video", "视频"], ["audio", "音频"]]) {
        const item = observed.get(kind);
        const tracks = track_urls.filter(track => track_names.get(track[0].pathname) === kind);
        if (!tracks.length) continue;
        const active = tracks.find(track => track.some(url => url.href === item?.raw));
        if (!(active ? [active] : tracks).some(track => track.some(url => segment_routes.has(url.href)))) {
          missing.push(label);
        } else if (!item?.response || !UPOS.test(item.response) || segment_routes.get(item.raw) !== item.raw) {
          waiting.push(label);
        } else {
          selected.push(label);
        }
      }
      const notes = [];
      if (selected.length) notes.push((missing.length || waiting.length ? selected.join("、") : "") + selected_note);
      if (waiting.length) {
        const prefix = selected.length ? "" : "已自动选定官方 CDN，";
        notes.push(prefix + "等待" + waiting.join("、") + "的官方节点响应。");
      }
      if (missing.length) notes.push(missing.join("、") + "未找到可用的官方 CDN，沿用原线路。");
      auto_note.textContent = notes.join("");
    }
    function render(update_results = true) {
      update_route_status();
      host.toggleAttribute("data-left", settings.left);
      side.textContent = settings.left ? "移到右侧" : "移到左侧";
      if (section.hidden) return;
      for (const [kind, row] of Object.entries(rows)) {
        const data = observed.get(kind);
        const state = data ? data.request + "|" + data.response : "";
        if (row.dataset.state === state) continue;
        row.dataset.state = state;
        row.textContent = data ? (data.response || data.request) : "等待媒体请求";
        if (data) {
          const extra = data.response && data.response !== data.request ? "由 " + data.request + " 跳转" :
            data.response ? "响应节点" : "请求节点";
          element("small", row, route_type(data.response || data.request) + " · " + extra);
        }
      }
      if (!update_results) { position(); return; }
      const hosts = new Set(candidates.keys());
      if (draft_host) hosts.add(draft_host);
      const options = [...hosts].sort();
      route.set_options([
        { value: "", label: "自动（按策略）" },
        ...options.map(name => ({
          value: name,
          label: (reserve_samples.has(name) ? "备用官方 CDN" : candidates.has(name) ? route_type(name) : "等待下发") + " · " + name,
        })),
      ]);
      route.value = draft_host;
      remember.disabled = !draft_host;
      const eligible = [...candidates.keys()].filter(name => !settings.official_only || UPOS.test(name));
      const official_results = (measuring || finished_at) ? measured_official : settings.official_only;
      const visible_hosts = [...candidates.keys()].filter(name => !official_results || UPOS.test(name));
      sample_note.textContent = (official_results ? "只统计最终落在官方 CDN 的样本。" : "") +
        "每个节点最多 512 KiB，按含连接耗时的速度排名。";
      test.disabled = !eligible.length && !measuring && !verifying;
      test.textContent = measuring || verifying ? "取消测速" : finished_at ? "重新测速" : "开始测速";
      fastest.disabled = !eligible.length || Boolean(measuring || verifying);
      const target = settings.official_only ? "最快官方 CDN" : "最快线路";
      fastest.textContent = verifying ? "正在核对各轨道落点…" : finished_at ? "切换到" + target : "测速并切换到" + target;
      const order = fastest_order(official_results);
      const ranked = finished_at ? [...new Set([...order, ...visible_hosts])] : visible_hosts;
      results.replaceChildren();
      if (!ranked.length) element("li", results, candidates.size ? "本次清单没有可识别的官方 CDN。" : "等待播放器下发节点");
      for (const name of ranked) {
        const item = element("li", results);
        const speed = speeds.get(name);
        const label = element("span", item, name);
        if (reserve_samples.has(name)) element("small", label, "备用官方 CDN");
        if (speed?.via && speed.via !== name) element("small", label, (speed.cached ? "上次经 " : "经 ") + speed.via);
        if (speed?.rate) {
          element("small", label, (speed.cached ? "近期测速 · " : "") + "首字节 " + speed.ttfb +
            " ms · 传输 " + format_rate(speed.throughput));
        }
        let value = speed?.message || (measuring ? "待测速" : "未测速");
        if (speed?.rate) value = format_rate(speed.rate);
        const metric = element("b", item, value);
        if (finished_at && name === order[0]) metric.className = "best";
      }
      position();
    }
    function format_rate(rate) {
      return rate >= 1e6 ? (rate / 1e6).toFixed(2) + " MB/s" : (rate / 1000).toFixed(1) + " kB/s";
    }
    let screen_player = null;
    function position() {
      if (section.hidden) return;
      const rect = tab.getBoundingClientRect();
      const w = section.offsetWidth;
      if (screen_player) {
        const controls = screen_player?.querySelector(".bpx-player-control-wrap");
        const bottom = innerHeight - Math.max(88, controls?.offsetHeight || 0) - 12;
        const top = Math.min(64, innerHeight * 0.1);
        section.style.maxHeight = Math.max(0, bottom - top) + "px";
        const x = settings.left ? rect.right + 8 : rect.left - w - 8;
        section.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + "px";
        section.style.top = Math.max(top, Math.min(rect.top, bottom - section.offsetHeight)) + "px";
        return;
      }
      const below = innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      const upwards = above > below;
      const available = Math.max(above, below);
      section.style.maxHeight = Math.min(innerHeight - 16, Math.max(150, available)) + "px";
      section.style.left = Math.max(8, Math.min(rect.left, innerWidth - w - 8)) + "px";
      const h = section.offsetHeight;
      const y = upwards ? rect.top - h - 6 : rect.bottom + 6;
      section.style.top = Math.max(8, Math.min(y, innerHeight - h - 8)) + "px";
    }
    function expand(opened, restore_focus = false) {
      section.hidden = !opened;
      tab.setAttribute("aria-expanded", String(opened));
      if (opened) {
        section.showPopover?.();
        render();
      } else {
        route.close();
        section.hidePopover?.();
        if (restore_focus) tab.focus({ preventScroll: true });
      }
    }
    tab.onclick = () => expand(section.hidden);
    close.onclick = () => expand(false);
    section.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.stopPropagation(); expand(false, true); }
    });
    side.onclick = () => {
      settings.left = !settings.left;
      if (!write_storage("localStorage", "", settings)) hint.textContent = "位置已移动，本次未能记住设置。";
      render();
    };
    function apply_selection(order = [], media = null) {
      const next = { ...settings, mode: mode.value, host: remember.checked ? draft_host : "" };
      if (!write_storage("localStorage", "", next) ||
          !write_storage("sessionStorage", ".selection", { page: page_id, host: draft_host, order, media })) {
        hint.textContent = "浏览器未能保存设置，请允许本站使用本地存储后重试。";
        return;
      }
      Object.assign(settings, next);
      failures.clear();
      chosen = draft_host;
      speed_order = order;
      verified_media = media ? new Set(media) : null;
      segment_routes = select_segment_routes();
      const updates = switch_pending(segment_routes);
      hint.textContent = updates.length ? "已换线，" + updates.join("，") + "。" : "已应用，后续匹配的音视频分段将使用新设置。";
      schedule_render();
    }
    function switch_pending(routes) {
      let restarted = 0;
      let resuming = 0;
      for (const pending of [...pending_segments]) {
        const target = routes.get(pending.source);
        if (!target || !pending.retry(target)) continue;
        if (pending.resumes_bytes) resuming++;
        else restarted++;
      }
      const updates = [];
      if (resuming) updates.push(`正在为 ${resuming} 个分段续传剩余字节`);
      if (restarted) updates.push(`正在新节点重试 ${restarted} 个未完成分段`);
      return updates;
    }
    apply.onclick = async () => {
      manual_control();
      if (measuring || verifying) clear_measurements();
      if (reserve_samples.has(draft_host)) {
        const name = draft_host;
        hint.textContent = "正在核对备用节点的分段范围。";
        const media = await confirm_tracks([name]);
        if (!media || name !== draft_host) return;
        if (!media.length) {
          hint.textContent = "备用节点未返回匹配的媒体分段，已保留当前线路。";
          return;
        }
        apply_selection([name], media);
        return;
      }
      apply_selection();
    };
    test.onclick = () => {
      const busy = measuring || verifying;
      manual_control();
      if (busy) { clear_measurements(); schedule_render(); }
      else void measure_routes();
    };
    fastest.onclick = async () => {
      if (measuring || verifying) return;
      manual_control();
      if ((!finished_at || measured_official !== settings.official_only || Date.now() - finished_at > 120000)
          && !await measure_routes()) return;
      const order = fastest_order();
      if (!order.length) {
        hint.textContent = settings.official_only ? "没有测速成功且最终落在官方 CDN 的节点，已保留当前线路。" :
          "所有节点测速失败，已保留当前线路。";
        return;
      }
      let media = null;
      if (settings.official_only || reserve_samples.has(order[0])) {
        media = await confirm_tracks(order.filter(name => UPOS.test(name)));
        if (!media) return;
        if (!media.length) {
          hint.textContent = "各轨道均未确认官方 CDN 落点，已保留当前线路。";
          return;
        }
      }
      draft_host = order[0];
      route.value = draft_host;
      apply_selection(order, media);
    };
    function sync_controls() {
      host.toggleAttribute("data-controls-hidden", screen_player?.dataset.ctrlHidden === "true");
    }
    const controls_observer = new MutationObserver(sync_controls);
    function attach() {
      const parent = document.fullscreenElement || document.documentElement;
      const player = document.fullscreenElement || Array.from(document.querySelectorAll(
        '.bpx-player-container[data-screen="web"], .bpx-player-container[data-screen="full"]'
      )).find(node => node.getClientRects().length) || null;
      if (player !== screen_player) {
        controls_observer.disconnect();
        screen_player = player;
        host.toggleAttribute("data-player-screen", Boolean(player));
        if (player) controls_observer.observe(player, { attributeFilter: ["data-ctrl-hidden"] });
        sync_controls();
      }
      if (host.parentNode !== parent) parent.append(host);
      if (!section.hidden && section.showPopover && !section.matches(":popover-open")) section.showPopover();
      position();
    }
    document.addEventListener("fullscreenchange", attach);
    // 网页全屏只改播放器属性，切分 P 时播放器容器也可能被替换。
    new MutationObserver(attach).observe(document.documentElement, {
      subtree: true, attributeFilter: ["data-screen"],
    });
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", event => {
      if (!section.hidden && !event.composedPath().includes(host)) {
        expand(false);
      }
    }, true);
    reset();
    render();
    attach();
    panel = { render, manifest_changed, notice(text) { hint.textContent = text; }, new_page() {
      manual = false;
      auto_note.textContent = "";
      reset();
      manifest_changed();
    } };
    schedule_auto();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
  else mount();
})();
