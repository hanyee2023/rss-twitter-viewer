// ===== media.js (从 index.html 拆出) =====

// ─── m3u8 跳过片头（2026-11-20 新增）────────────────────────────
// 【链接级控制】只对加了参数的视频生效，不是全局跳过：
//   用法：在 m3u8 链接后面加 ?skip=秒数，例如
//     https://xxx.com/video/abc.m3u8?skip=30   →  该视频从第 30 秒开始加载/播放
//   支持 ?skip=30 / &skip=30（多参数时）/ #skip=30 三种写法，取值可为小数。
//   加载前会自动把 skip 参数从链接里剥掉，不影响真实播放地址；分享/收藏时链接带着该参数，
//   跳片头属性会一起保留。
//   没加参数的视频完全不跳；有续播进度（看过超过 30 秒）的视频优先恢复进度，也不跳。
// 全局默认秒数：0 = 关闭（只认链接里的 ?skip= 参数）。若想全站默认跳 N 秒，把 0 改成 N。
const HLS_SKIP_INTRO_SECONDS = 0;

// 解析链接里的跳片头秒数（无则 0）
function extractSkipIntro(url){
    const m = String(url || "").match(/[?&#]skip=(\d+(?:\.\d+)?)\b/i);
    return m ? parseFloat(m[1]) : 0;
}
// 剥离链接里的 skip 参数，得到真实可加载的播放地址
function stripSkipIntro(url){
    return String(url || "")
        .replace(/[?&]skip=\d+(?:\.\d+)?\b/i, "")
        .replace(/#skip=\d+(?:\.\d+)?\b/i, "");
}

// 封面回退：原生 <video poster> 加载失败没有 onerror 事件，这里主动探测候选图，
// 第一张能加载的设为封面。候选顺序：主图（代理/直连）→ data-poster-direct（直连）→ 备用代理。
// 解决「少部分封面不显示但能播」：代理封面偶发失败回退直连、直连封面失败回退代理。
function ensurePosterFallback(video){
    if(video.dataset.posterFixed === "1") return;
    video.dataset.posterFixed = "1"; // 标记已处理，避免重复探测
    const candidates = [];
    const push = u => { if(u && candidates.indexOf(u) === -1) candidates.push(u); };
    if(video.poster) push(video.poster);                 // 主图（可能代理或直连）
    if(video.dataset.posterDirect) push(video.dataset.posterDirect);
    try {
        const fb = JSON.parse(video.dataset.posterProxyFallbacks || "[]");
        fb.forEach(push);
    } catch(e){}
    if(candidates.length <= 1) return; // 无回退余地
    let idx = 0;
    const tryNext = () => {
        if(idx >= candidates.length) return;
        const url = candidates[idx++];
        const img = new Image();
        img.onload = () => { if(video.poster !== url) video.poster = url; };
        img.onerror = () => { tryNext(); };
        img.src = url;
    };
    tryNext();
}

function initVideoObserver(){
    if(videoObserver) return;
    videoObserver = new IntersectionObserver((entries)=>{
        entries.forEach(item=>{
            const video = item.target;
            if(item.isIntersecting){
                _visibleVideos.add(video);
                // 取消待执行的内存释放（视频重新进入视口）
                cancelPendingRelease(video);
                // 优化1：智能预加载 - 进入视口时加载元数据（封面+时长，很小）
                if(video.preload !== "auto" && !video.dataset.userAttempted){
                    video.preload = "metadata";
                }
                // 封面回退：主图加载失败时自动切到直连/备用代理（原生 poster 无 onerror）
                ensurePosterFallback(video);
                // m3u8 预加载改为「限流版」：仅预热视口中心最近的视频（见 managePreloads），
                // 不再全量并发；点击时复用已缓冲实例，消除「放几秒卡一下」的冷启动。
                // 优化5：内存优化恢复 - 滑回视口时恢复之前释放的视频
                if(video.dataset.savedTime && !video.src){
                    restoreVideoFromMem(video);
                }
            }else{
                _visibleVideos.delete(video);
                // 划出视口：恢复封面层，避免返回时黑屏（封面节点已保留，可反复显示）
                showVideoCover(video);
                if(video.dataset.userAttempted !== "1"){
                    // 未主动播放的视频离屏：暂停 + 停缓冲 + 拆 src，省流量/降 CPU
                    video.pause();
                    if(video.hlsInstance){
                        video.hlsInstance.stopLoad();
                    }
                    // 预加载中的视频滑出视口：取消预加载
                    if(video.dataset.preloading === "1"){
                        cancelHlsPreload(video);
                    }
                    // ③ 离屏即停缓冲：未播放的视频彻底停掉后台下载，省流量/降 CPU
                    video.preload = "none";
                    // MP4：摘掉 src 真正终止后台下载（HLS 已 stopLoad/销毁）
                    if(video.classList.contains("media-video-mp4") && video.src && !video.dataset.savedSrc){
                        video.dataset.savedSrc = video.src;
                        video.dataset.savedTime = String(video.currentTime || 0);
                        video.removeAttribute("src");
                        video.load();
                    }
                }
                // 用户已主动播放的视频离屏：保留播放/缓冲，不无脑暂停（修复「播放几秒自动暂停」）
                tryReleaseVideoMemory(video);
            }
        })
        // 每批可见性变化后，重新评估「该预热哪几个视频」（限流版预载）
        managePreloads();
    }, {threshold:0.01, rootMargin: "100px 0px 250px 0px"});
}

// ─── 限流版 m3u8 预加载（修复「点击放几秒卡一下」的冷启动，同时避开全量并发的坑）──────────
// 与当初被移除的「视口全量预热」根本不同：
//   1) 只预热「离视口中心最近的 MAX_PRELOAD 个」视频，而非视口内全部 → 并发有硬上限；
//   2) 预载以 preloadMode=1 进行：hls.js 拉取清单+分片缓冲到 maxBufferLength(60s) 即自动停下载，
//      不播放、不持续占带宽；点谁播谁，其余缓冲区满即静默；
//   3) 滑出视口的视频立刻 cancelHlsPreload，把并发额度让给新进入中心的视频。
// 效果：你最可能点的那个视频在点击前就已缓冲好 → 起播即顺（贴近本地直连体验），
//       又不会像旧版那样 N 个视频同时预热把 media-proxy 打爆（25s+ 退化）。
// 注：MAX_PRELOAD 在 core.js 统一声明（共享顶层常量），此处不再重复声明，避免
//     两份经典脚本重复声明顶层 const 触发 SyntaxError，导致本文件整体解析失败、
//     onload 链中断、主页空白（即用户遇到的“代码冲突/暂无内容”）。

// 视频中心相对视口中心的纵向偏移（绝对值越小越靠近中心，越优先预热）
function _centerOffset(video){
    const r = video.getBoundingClientRect();
    if(!r.height) return Number.MAX_SAFE_INTEGER;
    return Math.abs((r.top + r.height / 2) - (window.innerHeight / 2));
}

// 启动单个视频的预加载（限流模式下只缓冲、不自动播放）
function startHlsPreload(video){
    if(video.dataset.userAttempted === "1") return;   // 用户已点过：不预载
    if(video.dataset.preloading === "1") return;       // 已在预载：跳过
    if(video.dataset.hlsLoaded === "1") return;        // 已建好实例：跳过
    video.dataset.preloading = "1";
    video.dataset.preloadMode = "1";                   // 标记：缓冲但不自动播放
    preloadCount = Math.min(MAX_PRELOAD, preloadCount + 1);
    startHlsVideo(video);                              // 内部 preloadMode 分支只缓冲不播
}

// 每批可见性变化后调用：选出离中心最近、且未点过/未建实例的 MAX_PRELOAD 个视频进行预热，
// 其余超出额度的预载立即取消，把并发额度让给更靠近中心的视频。
function managePreloads(){
    // 存在正在播放的视频时，把所有带宽让给它：不做任何预载，避免抢带宽/浪费流量（问题3）
    if(currentPlayingVideo) return;
    const candidates = [];
    _visibleVideos.forEach(v=>{
        if(v.dataset.userAttempted === "1") return;
        if(v.dataset.hlsLoaded === "1") return;
        if(v.classList.contains("media-video-mp4")) return; // MP4 走原生，无需 hls 预载
        candidates.push(v);
    });
    candidates.sort((a,b)=> _centerOffset(a) - _centerOffset(b));
    const want = candidates.slice(0, MAX_PRELOAD);
    const wantSet = new Set(want);
    // 取消不在「待预热」集合内的预载（释放并发额度）
    candidates.forEach(v=>{
        if(!wantSet.has(v) && v.dataset.preloading === "1"){
            cancelHlsPreload(v);
        }
    });
    // 启动待预热里尚未开始的
    want.forEach(v=>{
        if(v.dataset.preloading !== "1" && !v.hlsInstance){
            startHlsPreload(v);
        }
    });
}

// 取消预加载（滑出视口或超时时调用）
function cancelHlsPreload(video){
    if(video.dataset.preloading === "1"){
        preloadCount = Math.max(0, preloadCount - 1);
        video.dataset.preloading = "0";
    }
    delete video.dataset.preloadMode;
    // 用户还没点击过，销毁 HLS 实例省资源
    if(video.hlsInstance && video.dataset.userAttempted !== "1"){
        try{ video.hlsInstance.destroy(); }catch(e){}
        video.hlsInstance = null;
        delete video.dataset.hlsLoaded;
    }
}

// 优化5：尝试释放视频内存（长视频+播放较多时）
// 带 2 秒防抖：滑出视口后延迟 2 秒再释放，避免快速来回滑动时频繁释放/恢复导致黑屏
const _videoReleaseTimers = new Map();
function tryReleaseVideoMemory(video){
    // 只对 MP4 视频做，HLS 已经 stopLoad 了
    if(!video.classList.contains("media-video-mp4")) return;
    // 播放超过 30 秒才释放（短视频没必要）
    if(!video.currentTime || video.currentTime < 30) return;
    // 没有 src 就不用释放了
    if(!video.src) return;

    // 用 video 元素作为 key，2 秒后执行释放
    // 如果 2 秒内视频重新进入视口，clearTimeout 会取消释放
    if(_videoReleaseTimers.has(video)){
        clearTimeout(_videoReleaseTimers.get(video));
    }
    _videoReleaseTimers.set(video, setTimeout(()=>{
        _videoReleaseTimers.delete(video);
        // 二次检查：如果视频已经恢复 src 或被用户点击过，不释放
        if(!video.src || video.dataset.userAttempted === "1" && !video.paused) return;
        video.dataset.savedTime = String(video.currentTime);
        video.dataset.savedSrc = video.src;
        video.removeAttribute("src");
        video.load();
    }, 2000));
}

// 取消待执行的释放（视频重新进入视口时调用）
function cancelPendingRelease(video){
    if(_videoReleaseTimers.has(video)){
        clearTimeout(_videoReleaseTimers.get(video));
        _videoReleaseTimers.delete(video);
    }
}

// 优化5：从内存恢复视频
function restoreVideoFromMem(video){
    const savedSrc = video.dataset.savedSrc;
    const savedTime = parseFloat(video.dataset.savedTime || "0");
    if(!savedSrc) return;

    video.src = savedSrc;
    if(savedTime > 0){
        const onLoaded = () => {
            try { video.currentTime = savedTime; } catch(e){}
            video.removeEventListener("loadedmetadata", onLoaded);
        };
        video.addEventListener("loadedmetadata", onLoaded);
    }
    delete video.dataset.savedTime;
    delete video.dataset.savedSrc;
}

function pauseOtherVideos(currentVideo){
    document.querySelectorAll(".media-video, .media-video-mp4").forEach(v=>{
        if(v !== currentVideo && !v.paused){
            v.pause();
            if(v.hlsInstance) v.hlsInstance.stopLoad();
        }
    });
    // ② 播放时集中带宽：停掉其他未播放视频的预加载/后台缓冲，把流量让给正在播放的视频
    document.querySelectorAll(".media-video, .media-video-mp4").forEach(v=>{
        if(v === currentVideo) return;
        if(v.dataset.userAttempted !== "1"){
            if(v.hlsInstance){ try{ v.hlsInstance.stopLoad(); }catch(e){} }
            if(v.dataset.preloading === "1") cancelHlsPreload(v);
            v.preload = "none";
        }
    });
}

// ② 播放停止后，恢复当前在视口内视频的预加载，保证继续滑动依然流畅（不抢带宽时再预载）
function resumeNearbyPreload(){
    _visibleVideos.forEach(v=>{
        if(v.dataset.userAttempted === "1") return;
        if(v.preload !== "auto"){
            v.preload = "metadata";
        }
    });
    // 播放停止后，重新评估附近视频的限流预载（见 managePreloads）
    managePreloads();
}

function getVideoErrorMessage(video, fallback = "视频播放失败"){
    const err = video && video.error;
    if(!err) return fallback;
    const isProxy = video.dataset.proxyVideo === "1";
    switch(err.code){
        case 1:
            return "视频播放已中断";
        case 2:
            return "视频加载失败，请检查网络或稍后重试";
        case 3:
            return "视频解码失败：当前浏览器不支持该视频格式";
        case 4:
            // 源错误：区分代理和直连
            if(isProxy) return "视频地址不可播放：代理返回的内容无效或链接已失效";
            return "视频地址不可播放：链接失效或资源类型不支持";
        default:
            return fallback;
    }
}

// 缓冲中指示：在 video 的父容器内叠加一个轻量“缓冲中…”遮罩。
// 用于区分“正在缓冲(网络/代理)”与“真卡死(代码)”，配合右上角延迟面板一起定位问题。
function setVideoLoading(video, on){
    if(!video || !video.parentElement) return;
    const parent = video.parentElement;
    let el = parent.querySelector(":scope > .video-buffering");
    if(on){
        if(!el){
            el = document.createElement("div");
            el.className = "video-buffering";
            el.innerHTML = '<span class="vb-spinner"></span><span class="vb-text">缓冲中…</span>';
            if(getComputedStyle(parent).position === "static"){
                parent.style.position = "relative";
            }
            parent.appendChild(el);
        }
        el.style.display = "flex";
    }else if(el){
        el.style.display = "none";
    }
}

function getPlayErrorMessage(err, video, fallback = "视频播放失败"){
    // 自动播放被拦截（NotAllowedError）或中断（AbortError）均为瞬时态：
    // 用户手势内的 play() 往往随后自愈成功，弹提示反而造成“提示出现又正常播放”的错觉，故不提示。
    if(err && err.name === "NotAllowedError") return "";
    if(err && err.name === "AbortError") return "";
    return getVideoErrorMessage(video, fallback);
}

// 提取 HLS 致命错误的诊断信息：失败分片的真实 URL（解开 media-proxy 包裹）、代理返回的状态码、错误类型
function _unwrapProxyUrl(u){
    try{
        const m = String(u).match(/[?&]url=([^&]+)/);
        if(m) return decodeURIComponent(m[1]);
    }catch(e){}
    return u;
}

function getHlsFailInfo(data){
    let rawUrl = "";
    if(data && data.frag){
        if(data.frag.url) rawUrl = data.frag.url;
        else if(data.frag.baseurl) rawUrl = data.frag.baseurl + (data.frag.relurl || "");
    }else if(data && data.response && data.response.url){
        rawUrl = data.response.url;
    }
    const code = (data && data.response && data.response.code) || "";
    const type = data ? data.type : "";
    const details = data ? data.details : "";
    // 优先给“解开代理包裹后的真实分片地址”，方便一眼看出是哪个 host / 哪条分片失败
    const url = _unwrapProxyUrl(rawUrl);
    return {rawUrl, url, code, type, details};
}

function getHlsErrorMessage(data, streamUrl, info){
    // 错误细分对用户无意义，统一为简洁提示；但网络类错误带上代理返回的状态码，便于定位
    // （403=域名未进白名单被代理拒绝；502=源站拉取失败/超时；其它=解码或格式问题）
    info = info || {};
    if(info.type === Hls.ErrorTypes.NETWORK_ERROR){
        const code = info.code ? `（代理返回${info.code}）` : "";
        return `视频加载失败${code}，请稍后重试`;
    }
    if(info.type === Hls.ErrorTypes.MEDIA_ERROR){
        return "视频解码失败，请稍后重试";
    }
    return "视频加载失败，请稍后重试";
}

function toggleVideoPlay(video){
    const wrapEl = video.closest(".video-single-wrap");
    // 点击即给出反馈：按钮切到“暂停”图标 + 显示加载圈，让用户确认点击已生效
    const showImmediateFeedback = () => {
        // 仅切换主播放按钮图标为“暂停”作为点击反馈，不再显示加载圈
        if(wrapEl){
            const pb = wrapEl.querySelector(".media-play-btn");
            if(pb) pb.innerHTML = pauseIconSvg();
        }
        video.dataset.userAttempted = "1";
    };
    if(video.classList.contains("media-video") && !video.dataset.hlsLoaded){
        showImmediateFeedback();
        // 用户主动（重新）点击：按干净状态重新起播
        // 关键修复（解决"点击播放弹提示/点了不出声"）：在【用户点击手势】内同步发起播放意图，
        // 规避异步 play() 被自动播放策略拦截（NotAllowedError）
        const gp = video.play();
        if(gp && gp.catch) gp.catch(()=>{});
        // 关键修复：标记当前播放视频，让 managePreloads() 在所有可见性变化时直接 return，
        // 不再给视口内其他视频做 HLS 预加载 —— 否则长视频播放期间缓存被反复抢占带宽，
        // 缓冲补充跟不上消耗，浏览器 waiting/playing 横跳（播放-暂停循环）。短视频因时长短不易暴露。
        currentPlayingVideo = video;
        startHlsVideo(video);
        return;
    }
    if(video.paused){
        showImmediateFeedback();
        pauseOtherVideos(video);
        // 已预加载的视频（HLS 已 stopLoad）重新拉起缓冲，避免点了却一直黑屏
        if(video.hlsInstance) video.hlsInstance.startLoad();
        currentPlayingVideo = video; // 标记当前播放视频，managePreloads 据此让出带宽
        video.play().catch(err => {
            setVideoLoading(video, false);
            console.warn("视频播放失败：", err);
            // 仅在用户主动点击播放后才提示错误
            if(video.dataset.userAttempted === "1"){
                const msg = getPlayErrorMessage(err, video, "视频播放失败");
                if(msg) showToast(msg);
            }
        });
    }else{
        delete video.dataset.pendingPlay;
        setVideoLoading(video, false);
        video.pause();
        if(video.hlsInstance) video.hlsInstance.stopLoad();
        if(currentPlayingVideo === video) currentPlayingVideo = null;
        // 播放停止：恢复附近视频预加载，继续滑动不卡
        resumeNearbyPreload();
    }
}

// 优化4：MP4 视频加载错误自动重试（切换 fallback 源）
// 仅在用户主动点击播放后才提示错误
function bindVideoErrorRetry(video){
    if(video.dataset.errorRetryBound) return;
    video.dataset.errorRetryBound = "1";
    video.addEventListener("error", () => {
        // 只对 MP4 做自动 fallback 重试
        if(!video.classList.contains("media-video-mp4")) return;
        if(video.dataset.errorRetried) {
            // 仅在用户主动播放后才提示
            if(video.dataset.userAttempted === "1"){
                const msg = getVideoErrorMessage(video, "视频加载失败");
                if(msg && !video.dataset.errorShown){
                    video.dataset.errorShown = "1";
                    showToast(msg);
                }
            }
            return;
        }
        video.dataset.errorRetried = "1";
        console.log("视频加载失败，尝试切换备用源...");
        // 尝试 fallback 到下一个代理或直连
        if(fallbackMediaProxy(video)){
            // 切换成功，重新加载
            video.load();
        }
    });
}
// 优化6：低网速检测 - waiting 频繁触发时提示
// 仅在用户主动播放后才提示
function bindSlowNetworkDetect(video){
    if(video.dataset.slowNetBound) return;
    video.dataset.slowNetBound = "1";

    let waitingTimes = [];
    let slowWarned = false;

    video.addEventListener("waiting", () => {
        if(slowWarned) return;
        // 仅在用户主动播放后检测
        if(video.dataset.userAttempted !== "1") return;
        const now = Date.now();
        // 只保留最近 10 秒内的 waiting 记录
        waitingTimes = waitingTimes.filter(t => now - t < 10000);
        waitingTimes.push(now);
        // 10 秒内出现 3 次以上 waiting，认为网络较慢
        // 缓冲等待时给出明确“缓冲中”指示，便于区分“在缓冲(网络/代理)”还是“真卡死(代码)”
        setVideoLoading(video, true);
        if(waitingTimes.length >= 3 && !video.dataset.slowWarnShown){
            video.dataset.slowWarnShown = "1";
            slowWarned = true;
            // 网络慢由播放器自身缓冲体现，不再弹 toast 打扰用户
        }
    });

    // 播放顺畅一段时间后重置计数（用户可能切换到了好网络）
    video.addEventListener("playing", () => {
        // 恢复播放即关闭“缓冲中”指示，并重置 HLS 自愈计数（新一轮播放从干净状态开始）
        setVideoLoading(video, false);
        if(video.dataset.hlsSelfHeal) delete video.dataset.hlsSelfHeal;
        if(slowWarned) return;
        const now = Date.now();
        waitingTimes = waitingTimes.filter(t => now - t < 10000);
    });
}


function formatMediaTime(seconds){
    if(!Number.isFinite(seconds) || seconds < 0) return "00:00";
    const total = Math.ceil(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    if(h > 0) return `${String(h).padStart(2, "0")}:${mm}:${ss}`;
    return `${mm}:${ss}`;
}

function getBufferedPercent(video){
    if(!Number.isFinite(video.duration) || video.duration <= 0 || !video.buffered || video.buffered.length === 0){
        return 0;
    }
    let end = 0;
    for(let i = 0; i < video.buffered.length; i++){
        if(video.currentTime >= video.buffered.start(i) && video.currentTime <= video.buffered.end(i)){
            end = video.buffered.end(i);
            break;
        }
        end = Math.max(end, video.buffered.end(i));
    }
    return Math.min(100, Math.max(0, (end / video.duration) * 100));
}

function updateMediaControls(video){
    const wrap = video.closest(".video-single-wrap");
    if(!wrap) return;
    const playBtn = wrap.querySelector(".media-play-btn");
    const muteBtn = wrap.querySelector(".media-mute-btn");
    const progress = wrap.querySelector(".media-progress");
    const timeText = wrap.querySelector(".media-time");
    if(playBtn){
        playBtn.innerHTML = video.paused ? playIconSvg() : pauseIconSvg();
        playBtn.setAttribute("aria-label", video.paused ? "播放" : "暂停");
    }
    if(muteBtn){
        const muted = video.muted || video.volume === 0;
        muteBtn.innerHTML = muted ? muteIconSvg() : volumeIconSvg();
        muteBtn.setAttribute("aria-label", muted ? "取消静音" : "静音");
    }
    if(progress){
        const canSeek = Number.isFinite(video.duration) && video.duration > 0;
        progress.disabled = !canSeek;
        let playedPercent = 0;
        let bufferedPercent = 0;
        if(canSeek){
            playedPercent = Math.min(100, Math.max(0, (video.currentTime / video.duration) * 100));
            bufferedPercent = Math.max(playedPercent, getBufferedPercent(video));
        }
        progress.style.setProperty("--played", `${playedPercent}%`);
        progress.style.setProperty("--buffered", `${bufferedPercent}%`);
        if(canSeek && !progress.dataset.dragging){
            progress.value = Math.round((video.currentTime / video.duration) * 1000) || 0;
        }
    }
    if(timeText){
        const canShowTime = !video.paused && Number.isFinite(video.duration) && video.duration > 0;
        if(canShowTime){
            const remain = Math.max(video.duration - video.currentTime, 0);
            timeText.textContent = formatMediaTime(remain);
            timeText.classList.add("show");
        }else{
            timeText.textContent = "00:00";
            timeText.classList.remove("show");
        }
    }
    video.classList.toggle("is-playing", !video.paused);
}

function isMediaFullscreen(wrap, video){
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if(fsEl === wrap || fsEl === video) return true;
    // iOS native video fullscreen
    if(video.webkitDisplayingFullscreen) return true;
    return false;
}

function exitMediaFullscreen(wrap, video){
    if(document.exitFullscreen) {
        document.exitFullscreen().catch(()=>{});
    } else if(document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
    } else if(video.webkitExitFullscreen) {
        video.webkitExitFullscreen();
    }
}

function requestMediaFullscreen(wrap, video){
    const target = wrap || video;
    if(isMediaFullscreen(wrap, video)){
        exitMediaFullscreen(wrap, video);
        return;
    }
    if(target.requestFullscreen) {
        target.requestFullscreen().catch(()=>{});
    } else if(target.webkitRequestFullscreen) {
        target.webkitRequestFullscreen();
    } else if(video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
    } else {
        showToast("当前浏览器不支持全屏");
    }
}

function updateFullscreenBtnIcon(video){
    const wrap = video.closest(".video-single-wrap");
    if(!wrap) return;
    const btn = wrap.querySelector(".media-fullscreen-btn");
    if(!btn) return;
    if(isMediaFullscreen(wrap, video)){
        btn.innerHTML = exitFullscreenIconSvg();
        btn.setAttribute("aria-label", "退出全屏");
    }else{
        btn.innerHTML = fullscreenIconSvg();
        btn.setAttribute("aria-label", "全屏");
    }
}

function bindCustomMediaControls(video){
    const wrap = video.closest(".video-single-wrap");
    if(!wrap || video.dataset.controlBind) return;
    video.dataset.controlBind = "1";
    const controls = wrap.querySelector(".custom-media-controls");
    if(!controls) return;
    const playBtn = controls.querySelector(".media-play-btn");
    const progress = controls.querySelector(".media-progress");
    const muteBtn = controls.querySelector(".media-mute-btn");
    const fullscreenBtn = controls.querySelector(".media-fullscreen-btn");

    controls.addEventListener("click", e => e.stopPropagation());
    if(playBtn){
        playBtn.onclick = e => {
            e.preventDefault();
            e.stopPropagation();
            toggleVideoPlay(video);
        };
    }
    if(muteBtn){
        muteBtn.onclick = e => {
            e.preventDefault();
            e.stopPropagation();
            video.muted = !video.muted;
            updateMediaControls(video);
        };
    }
    if(fullscreenBtn){
        fullscreenBtn.onclick = e => {
            e.preventDefault();
            e.stopPropagation();
            requestMediaFullscreen(wrap, video);
        };
    }
    // 监听全屏状态变化，更新按钮图标（用单次全局监听替代每个视频单独监听，避免内存泄漏）
    if(!window._fullscreenMediaBound){
        window._fullscreenMediaBound = true;
        ["fullscreenchange","webkitfullscreenchange"].forEach(evt=>{
            document.addEventListener(evt, ()=>{
                document.querySelectorAll(".media-video, .media-video-mp4").forEach(v=>updateFullscreenBtnIcon(v));
            });
        });
    }
    if(video.webkitSupportsFullscreen){
        video.addEventListener("webkitbeginfullscreen", ()=>updateFullscreenBtnIcon(video));
        video.addEventListener("webkitendfullscreen", ()=>updateFullscreenBtnIcon(video));
    }
    if(progress){
        progress.addEventListener("pointerdown", e => {
            e.stopPropagation();
            progress.dataset.dragging = "1";
        });
        progress.addEventListener("input", e => {
            e.stopPropagation();
            if(Number.isFinite(video.duration) && video.duration > 0){
                video.currentTime = (Number(progress.value) / 1000) * video.duration;
            }
        });
        progress.addEventListener("pointerup", e => {
            e.stopPropagation();
            delete progress.dataset.dragging;
            updateMediaControls(video);
        });
    }

    ["play","pause","timeupdate","durationchange","loadedmetadata","volumechange","ended"].forEach(evt=>{
        video.addEventListener(evt, ()=>updateMediaControls(video));
    });
    // 优化3：progress 事件节流（100ms 最多一次，减少 DOM 操作）
    let _progressTimer = null;
    video.addEventListener("progress", ()=>{
        if(_progressTimer) return;
        _progressTimer = setTimeout(()=>{
            _progressTimer = null;
            updateMediaControls(video);
        }, 100);
    });
    updateMediaControls(video);
}

// m3u8 播放已大幅简化（4.8 版）：
//   - 删除 lockSingleLevel（锁单档）：改为交给 hls.js ABR 自动选档，代理层 filterMasterPlaylist 已封顶 720p
//   - 删除重试/cache-bust/解除锁定整套逻辑：致命错误只做一次——销毁实例 + 弹一次提示
//   - 理由：前几轮叠加的"自愈重试"反而制造了"提示出现又正常播放"的误报，且复杂度无法维护
//   mp4 走原生 <video>（无 hls.js），m3u8 仅在 asia.aguea.com 兜底时走此简化路径

function startHlsVideo(video){
    // 剥离链接尾部的跳片头参数（?skip=N / &skip=N / #skip=N），得到真实播放地址；
    // 秒数随主源/备用源取最大值（备用源通常为同一视频的不同封装，参数一起生效）
    const skipIntro = Math.max(
        extractSkipIntro(video.dataset.src),
        extractSkipIntro(video.dataset.altSrc)
    );
    const rawSources = [fullDecodeXml(video.dataset.src), fullDecodeXml(video.dataset.altSrc)].filter(Boolean).map(stripSkipIntro);
    const uniqueSources = [...new Set(rawSources)];
    let sourceIndex = Number(video.dataset.hlsAttempt || 0);
    const streamUrl = uniqueSources[sourceIndex] || uniqueSources[0];
    if(!streamUrl) return;
    const skipSeconds = skipIntro || HLS_SKIP_INTRO_SECONDS;

    // 仅在「用户真正点击播放」时集中带宽（暂停/停止其它视频）
    if(video.dataset.userAttempted === "1"){
        pauseOtherVideos(video);
    }

    const playNow = (retry = true) => {
        video.play().catch(err => {
            console.warn("m3u8播放失败：", err);
            if(retry && err){
                // 缓冲不足或自动播放被拦截：等 canplay 后静默重试一次
                const retryPlay = ()=>{
                    video.removeEventListener("canplay", retryPlay);
                    video.removeEventListener("loadeddata", retryPlay);
                    playNow(false);
                };
                video.addEventListener("canplay", retryPlay, {once:true});
                video.addEventListener("loadeddata", retryPlay, {once:true});
                setTimeout(()=>playNow(false), 450);
            }else{
                // 重试仍失败：仅在用户主动点击后才提示
                if(video.dataset.userAttempted === "1"){
                    const msg = getPlayErrorMessage(err, video, "m3u8播放失败");
                    if(msg) showToast(msg);
                }
            }
        });
    };

    if (video.dataset.hlsLoaded) {
        // 预载恢复分支：预载是从 0 开始拉的首片，带 skip 参数的视频在这里 seek 到起点，
        // hls.js 会自动改从目标位置拉取分片（有续播进度时不跳）
        if(skipSeconds > 0 && parseFloat(video.dataset.savedTime || "0") <= 0 && video.currentTime < skipSeconds){
            try{ video.currentTime = skipSeconds; }catch(e){}
        }
        if(video.hlsInstance) video.hlsInstance.startLoad();
        playNow();
        return;
    }

    // Hls.js 优先（非 Safari 或 Safari 未声明原生支持时）
    if (window.Hls && Hls.isSupported()) {
        if(video.hlsInstance){
            try{ video.hlsInstance.destroy(); }catch(e){}
            video.hlsInstance = null;
        }
        // 最小化配置：不锁档、不 worker、低延迟、加厚缓冲
        const hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: 120,        // 加厚前向缓冲：代理分片慢时减少缓冲耗尽导致的停顿
            maxMaxBufferLength: 180,     // 硬性上限，防止极端情况下内存失控
            backBufferLength: 60,        // 加厚后向缓冲：拖动/回看更稳，减少重新拉取
            capLevelToPlayerSize: true,
            storage: null,
            autoStartLoad: true,
            // 跳片头：链接带 ?skip=N 且无续播进度时直接从 N 秒开始自动加载（片头分片不下载）。
            // 注意必须走 config.startPosition —— autoStartLoad:true 下 hls 会自行开始加载，
            // 事后再手动调 startLoad(N) 属于重复启动会被忽略（实测定位过这个坑）。
            startPosition: (skipSeconds > 0 && parseFloat(video.dataset.savedTime || "0") <= 0) ? skipSeconds : -1,
            fragLoadingMaxRetry: 6,      // 分片拉取失败容忍度（代理偶发抖动）
            fragLoadingRetryDelay: 800,
            manifestLoadingMaxRetry: 4
        });
        video.hlsInstance = hls;
        if(!video._metaBound){
            video._metaBound = true;
            video.addEventListener("loadedmetadata", () => {
                video.dataset.loadedMeta = "1";
                if(video._loadTimeout){ clearTimeout(video._loadTimeout); video._loadTimeout = null; }
                setVideoLoading(video, false);
            });
        }
        hls.attachMedia(video);
        hls.on(Hls.Events.MEDIA_ATTACHED, () => {
            hls.loadSource(streamUrl);
        });
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
            // 跳片头已由 config.startPosition 承担（见上方 new Hls 配置），
            // 这里只需确保加载已启动（autoStartLoad:true 下此调用为幂等保底）。
            // 若 skip 超过视频时长，hls 会自动钳制到可用范围，不会报错。
            hls.startLoad();
            video.dataset.hlsLoaded = "1";
            if(video.dataset.preloadMode !== "1"){
                playNow();
            }
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
            if(!data || !data.fatal) return;
            const info = getHlsFailInfo(data);
            console.warn("[HLS致命错误] type=", info.type, "code=", info.code, "details=", info.details, "url=", info.url);

            // —— 第一层：自愈重试（同一源，不切源）——
            // 偶发分片超时/代理抖动会抛致命错误，直接 destroy 会让视频“播几秒就硬停”。
            // 优先用 hls.js 内置自愈：网络错误重拉、媒体错误恢复，限 3 次。
            let healCount = Number(video.dataset.hlsSelfHeal || 0);
            if(healCount < 3){
                video.dataset.hlsSelfHeal = String(healCount + 1);
                if(data.type === Hls.ErrorTypes.NETWORK_ERROR){
                    console.warn("[HLS自愈] NETWORK_ERROR -> startLoad() 第" + (healCount + 1) + "次");
                    hls.startLoad();
                    return;
                }
                if(data.type === Hls.ErrorTypes.MEDIA_ERROR){
                    console.warn("[HLS自愈] MEDIA_ERROR -> recoverMediaError() 第" + (healCount + 1) + "次");
                    hls.recoverMediaError();
                    return;
                }
                // 其他致命错误：兜底重拉一次
                console.warn("[HLS自愈] 其他致命错误 -> startLoad() 第" + (healCount + 1) + "次");
                hls.startLoad();
                return;
            }

            // —— 第二层：自愈用尽，走原逻辑（切备用源 / 放弃提示）——
            const nextIndex = sourceIndex + 1;
            if(nextIndex < uniqueSources.length){
                // 有备用源（altSrc），静默切换一次（重置自愈计数）
                video.dataset.hlsAttempt = String(nextIndex);
                delete video.dataset.hlsLoaded;
                delete video.dataset.hlsSelfHeal;
                try{ hls.destroy(); }catch(e){}
                video.hlsInstance = null;
                startHlsVideo(video);
            }else{
                // 无备用源：销毁实例，弹一次提示，不重试
                delete video.dataset.hlsLoaded;
                delete video.dataset.hlsSelfHeal;
                if(video.dataset.preloading === "1"){
                    video.dataset.preloading = "0";
                    preloadCount = Math.max(0, preloadCount - 1);
                }
                try{ hls.destroy(); }catch(e){}
                video.hlsInstance = null;
                setVideoLoading(video, false);
                if(video.dataset.userAttempted === "1"){
                    showToast(getHlsErrorMessage(data, streamUrl, info));
                }
            }
        });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        // Safari 原生 HLS
        video.src = streamUrl;
        // 跳片头（原生路径）：链接带 ?skip=N、无续播进度、时长足够时，元数据就绪后 seek 到 N 秒
        const skip = skipSeconds;
        if(skip > 0 && parseFloat(video.dataset.savedTime || "0") <= 0){
            const seekIntro = ()=>{
                video.removeEventListener("loadedmetadata", seekIntro);
                try{
                    if(!video.duration || video.duration > skip + 5){
                        video.currentTime = skip;
                    }
                }catch(e){}
            };
            video.addEventListener("loadedmetadata", seekIntro);
        }
        const markNativeLoaded = ()=>{
            video.dataset.hlsLoaded = "1";
            video.removeEventListener("loadedmetadata", markNativeLoaded);
            video.removeEventListener("canplay", markNativeLoaded);
        };
        video.addEventListener("loadedmetadata", markNativeLoaded, {once:true});
        video.addEventListener("canplay", markNativeLoaded, {once:true});
        playNow();
    } else {
        if(video.dataset.userAttempted === "1"){
            showToast("当前浏览器不支持m3u8播放");
        }
    }
}




// ─── 起播封面层：用订阅自带 img 顶住 startPosition seek 期间的黑屏 ───────────────
// 背景：<video poster> 在 play() 一被调用就被浏览器清掉，而 ?skip=N 时 hls 要现拉分片、
// 解码第 N 秒首帧（约 2 秒），这段空窗就变成黑屏，用户误以为"第 15 秒那帧成了预览图"。
// 做法：独立的 <img class="video-cover-layer"> 盖在 video 上，播放后保持显示，
//   直到首帧真正渲染上屏（requestVideoFrameCallback 最准）再淡出。封面图走代理，
//   失败自动切直连（data-cover-direct），与既有图片兜底策略一致。
function hideVideoCover(video){
    const wrap = video.closest(".video-single-wrap");
    if(!wrap) return;
    const cover = wrap.querySelector(":scope > .video-cover-layer");
    if(!cover || cover.dataset.coverHidden === "1") return;
    cover.dataset.coverHidden = "1";
    cover.classList.add("cover-hide");
    // 关键修复：淡出后【保留节点】，仅用 opacity:0 隐藏，不再 removeChild。
    // 原因：划走再返回时视频要重新加载/seek，若封面节点已被删除，就没有封面顶住黑屏，
    // 用户会看到几秒黑屏。保留节点后，可在离屏/暂停时通过 showVideoCover 重新显示封面。
}

// 恢复封面：视频离屏、暂停或播放结束且非"正在播放"时调用，避免返回时黑屏。
function showVideoCover(video){
    const wrap = video.closest(".video-single-wrap");
    if(!wrap) return;
    const cover = wrap.querySelector(":scope > .video-cover-layer");
    if(!cover || cover.dataset.coverHidden !== "1") return;
    // 用户主动播放且仍在播放时不恢复，避免播放中封面突然盖回来
    if(video.dataset.userAttempted === "1" && !video.paused && !video.ended) return;
    cover.dataset.coverHidden = "0";
    cover.classList.remove("cover-hide");
}

function bindVideoCover(video){
    const wrap = video.closest(".video-single-wrap");
    if(!wrap) return;
    const cover = wrap.querySelector(":scope > .video-cover-layer");
    if(!cover || cover.dataset.coverBound === "1") return;
    cover.dataset.coverBound = "1";

    // 封面图双向兜底：逐个尝试 data-cover-fallbacks（直连 ↔ 强制代理），
    // 覆盖"图床域名不在白名单、直连被拦"的普通订阅场景。全部失败则隐藏封面层，
    // 避免留下浏览器碎图图标（用户反馈的"左上角图片失效图标"）。
    cover.addEventListener("error", ()=>{
        let fbs = [];
        try{ fbs = JSON.parse(cover.dataset.coverFallbacks || "[]"); }catch(e){}
        let i = parseInt(cover.dataset.coverIdx || "0", 10);
        // 跳过与当前 src 相同的候选，避免死循环
        while(i < fbs.length && fbs[i] === cover.src) i++;
        if(i < fbs.length && fbs[i]){
            cover.dataset.coverIdx = String(i + 1);
            cover.src = fbs[i];
        }else{
            cover.style.display = "none";   // 全部失败：宁可露出视频，也不留碎图图标
        }
    });

    const skip = Math.max(
        extractSkipIntro(video.dataset.src || ""),
        extractSkipIntro(video.dataset.altSrc || "")
    ) || 0;

    // 关键门控：用户没点播放前，封面绝不淡出。
    // 预加载/进入视口时 HLS 会 seek 到 skip 秒并触发 seeked/playing —— 这些阶段必须忽略，
    // 否则封面在后台就被提前撤掉，露出的就是正在加载的黑屏。
    const userStarted = ()=> video.dataset.userAttempted === "1";
    const coverVisible = ()=> cover.dataset.coverHidden !== "1" && cover.style.display !== "none";

    // 核心修复：旧版用一次性 finished 标志 + once 兜底，暂停恢复后帧回调/轮询都已
    // 停止且不会重启，导致封面永久盖住视频（画面静止但有声音、进度条在跑）。
    // 改为「持续监听 + 状态驱动」：淡出操作幂等，封面一恢复、画面一就绪就自动再次淡出，
    // 不再依赖任何一次性标志，也就不需要 rearmCover。
    const tryHide = ()=>{ if(coverVisible() && userStarted()) hideVideoCover(video); };

    // 信号1（最准）：rVFC 的 mediaTime = 真正上屏那一帧的时间戳，持续注册、循环不断链。
    if(typeof video.requestVideoFrameCallback === "function"){
        const onFrame = (now, metadata)=>{
            try{ video.requestVideoFrameCallback(onFrame); }catch(e){}  // 先续上，保证循环永不断
            if(!coverVisible() || !userStarted()) return;
            const mt = metadata && typeof metadata.mediaTime === "number" ? metadata.mediaTime : -1;
            const shown = mt >= 0 ? mt : (video.currentTime || 0);
            if(shown >= 0 && (skip <= 0 || shown >= skip - 0.5)) hideVideoCover(video);
        };
        try{ video.requestVideoFrameCallback(onFrame); }catch(e){}
    }

    // 信号2（兜底，旧 WebView 无 rVFC）：持续轮询、状态驱动，不因一次淡出停止。
    const pollReady = ()=>{
        setTimeout(pollReady, 200);
        if(!coverVisible() || !userStarted()) return;
        const t = video.currentTime || 0;
        if((skip <= 0 || t >= skip - 0.5) && video.readyState >= 3) hideVideoCover(video);
    };
    setTimeout(pollReady, 200);

    // 兜底：每次用户点播放后 8 秒强制淡出（幂等，重复注册无副作用；清掉旧 timer 防累积）。
    let hideTimer = null;
    video.addEventListener("play", ()=>{
        if(hideTimer) clearTimeout(hideTimer);
        hideTimer = setTimeout(tryHide, 8000);
    });

    // 划走/暂停/结束：恢复封面，保证再次进入视口或再次点击时有画面顶住，不再黑屏。
    video.addEventListener("pause", ()=>{ showVideoCover(video); });
    video.addEventListener("ended", ()=>{ showVideoCover(video); });
}

function initHlsVideo(){
    document.querySelectorAll(".media-video[data-m3u8], .media-video-mp4").forEach(video=>{
        if (video.dataset.playerBind) return;
        video.dataset.playerBind = "1";
        const wrap = video.closest(".video-single-wrap") || video;
        if(!wrap.dataset.mediaClickBind){
            wrap.dataset.mediaClickBind = "1";
            wrap.addEventListener("click", (e)=>{
                e.preventDefault();
                e.stopPropagation();
                toggleVideoPlay(video);
            });
        }
        if(video.classList.contains("media-video")){
            video.addEventListener("play", ()=>{
                // 关键修复：hls 已建好时仅恢复缓冲(startLoad)。
                // 切莫在此再调 startHlsVideo——首次初始化统一由 toggleVideoPlay→startHlsVideo 负责。
                // 否则会与点击手势内的 video.play() 形成「双 Hls 实例竞争」：play 事件触发时 hlsLoaded
                // 尚未置位，便又建一个实例覆盖旧实例，两引擎同时 startLoad 喂同一个 <video>，
                // 表现为播放-暂停无限循环（代理返回慢的个别 m3u8 因时序竞态更易暴露）。
                if(video.dataset.hlsLoaded && video.hlsInstance) {
                    video.hlsInstance.startLoad();
                }
            });
        }
        bindCustomMediaControls(video);
        // 起播封面层：m3u8 专用（顶住 startPosition seek 黑屏），mp4 用原生 poster 不需要
        if(video.classList.contains("media-video")) bindVideoCover(video);
        // 优化4：绑定错误自动重试
        bindVideoErrorRetry(video);
        // 优化6：绑定低网速检测
        bindSlowNetworkDetect(video);
        // 播放开始：原生 poster 会自动让位于视频画面；清除缓冲超时计时器
        video.addEventListener("playing", () => {
            if(video._loadTimeout){ clearTimeout(video._loadTimeout); video._loadTimeout = null; }
        });
        video.addEventListener("ended", () => {
            if(currentPlayingVideo === video) currentPlayingVideo = null;
        });
    });
}

function bindVideoPauseObserver(){
    if(!videoObserver) initVideoObserver();

    // 清除旧绑定，防止重复监听
    document.querySelectorAll(".media-video, .media-video-mp4").forEach(v=>{
        videoObserver.unobserve(v);
        delete v.dataset.observeBind;
    });

    // 监听M3U8视频
    document.querySelectorAll(".media-video").forEach(v=>{
        if(!v.dataset.observeBind){
            videoObserver.observe(v);
            v.dataset.observeBind = "1";
        }
    });

    // 额外监听MP4视频，滑出屏幕自动暂停
    document.querySelectorAll(".media-video-mp4").forEach(v=>{
        if(!v.dataset.observeBind){
            videoObserver.observe(v);
            v.dataset.observeBind = "1";
        }
    });
}

