// ===== feed.js (从 index.html 拆出) =====
// 从 RSS 文本提取 <channel> 级别的 <description>（后端在抓取失败时写入诊断原因）
function extractChannelDesc(xml) {
  try {
    const m = xml.match(/<channel>[\s\S]*?<description>([\s\S]*?)<\/description>/i);
    return m ? fullDecodeXml(m[1]).trim() : "";
  } catch (e) {
    return "";
  }
}

// 页面状态机：主页/搜索/添加订阅/管理订阅/收藏 各为独立标签界面，单源浏览再独立成一个界面。
// 去重与快照一律以【页面 DOM】(currentPage) 为依据，不再依赖标题字符串，
// 这样单源视图（标题=订阅名）与主页（标题=“RSS媒体阅读器”）不会再被当成同一个界面而相互污染。
function showPage(targetDom, titleText) {
    // 去重：当前已在该页面则直接返回（主页重复点击交给 btnHome 的更新提示逻辑处理）
    if (currentPage === targetDom) {
        return;
    }

    // 离开【主页】时记录快照（滚动位置 + HTML），返回时恢复到上次阅读位置
    const leavingHome = (currentPage === pageHome);
    if (leavingHome) {
        markReadByScroll();
        homeScrollTop = mainWrap.scrollTop;
        homeArticleHtml = articleBox.innerHTML;
        homeIsCached = true;
        // 记录离开主页时的链接基线：只有此后【新增】到 localCacheArticles 的条目才算「更新」
        homeBaselineLinkSet = new Set((localCacheArticles || [])
            .filter(i => i && i.link).map(i => i.link));
        // 离开首页时断开已读观察器，避免非首页卡片被误标记已读
        if(readObserver){
            readObserver.disconnect();
            readObserver = null;
        }
    }

    pageHome.style.display = "none";
    pageManage.style.display = "none";
    pageAdd.style.display = "none";
    pageFav.style.display = "none";
    pageSearch.style.display = "none";
    pageSingle.style.display = "none";

    feedPanel.innerHTML = "";
    favPanel.innerHTML = "";

    targetDom.style.display = "block";
    currentPage = targetDom;
    // 非主页界面进入时滚动到顶部（主页由下方快照/渲染自行决定）
    if (targetDom !== pageHome) {
        mainWrap.scrollTop = 0;
    }

    // 顶部标题区已移除（2026-11-19），不再更新页面标题文字

    allBtns.forEach(b => b.classList.remove("active"));
    if (targetDom === pageHome) btnHome.classList.add("active");
    else if (targetDom === pageManage) btnManage.classList.add("active");
    else if (targetDom === pageAdd) btnAdd.classList.add("active");
    else if (targetDom === pageFav) btnFav.classList.add("active");
    else if (targetDom === pageSearch) btnSearch.classList.add("active");
    // 单源界面不属于任一底部固定 tab，不高亮

    if (targetDom === pageHome) {
        // 恢复到【完整主页】：优先用快照（保留上次滚动位置），否则重新渲染
        // 关键修复：若快照是「空占位」但本地其实已有缓存文章，说明上次离开主页时正处于
        // 加载失败/空白态，直接重新从缓存渲染，避免空主页卡死在空快照里。
        const snapshotIsEmpty = homeIsCached && homeArticleHtml
            && /empty-tip/.test(homeArticleHtml) && localCacheArticles.length > 0;
        if (homeIsCached && homeArticleHtml && !snapshotIsEmpty) {
            currentArticleBox = articleBox;
            articleBox.innerHTML = homeArticleHtml;
            // 关键修复：innerHTML 恢复不会保留事件监听器，但会保留 data-* 绑定标记。
            // 若不清除，initHlsVideo/bindCustomMediaControls 会因“已绑定”而跳过，
            // 导致主页视频（离开再回来后）点击无反应、播放按钮不变。
            articleBox.querySelectorAll(".media-video, .media-video-mp4, .video-single-wrap").forEach(el => {
                el.removeAttribute("data-player-bind");
                el.removeAttribute("data-control-bind");
                el.removeAttribute("data-media-click-bind");
            });
            const restoreHomeScroll = ()=>{
                mainWrap.scrollTop = homeScrollTop;
                requestAnimationFrame(()=>{ mainWrap.scrollTop = homeScrollTop; });
            };
            setTimeout(restoreHomeScroll, 0);
            setTimeout(restoreHomeScroll, 80);
            setTimeout(restoreHomeScroll, 250);
            bindAllCardEvent();
            bindVideoPauseObserver();
            initHlsVideo();
            bindScrollLoadMore();
            // 切回主页时做轻量本地更新检测（不重复拉网络）：单源/后台刷新已更新 localCacheArticles，
            // 若其中有「离开主页后新增 + 未读」的新条目，弹「更新N条」浮条引导点击查看。
            promptHomeUpdateIfAny();
            return;
        }
        renderHomeFromCache();
    } else if (targetDom === pageSingle) {
        currentArticleBox = articleBoxSingle; // 单源渲染目标指向独立容器
    } else if (targetDom === pageManage) {
        renderManage();
    } else if (targetDom === pageFav) {
        renderFav();
    } else if (targetDom === pageSearch) {
        searchInput.value = "";
        searchResultBox.innerHTML = "";
    } else if (targetDom === pageAdd) {
        renderKeywordList();
    }
}

// 切回主页时的轻量本地更新检测：以「离开主页时记录的基线链接集合」为基准，
// 只统计离开主页后【新增】到 localCacheArticles 且未读的条目（=真正的「更新」）。
// 提示一次后立刻把基线更新为当前全量，确保同一次新增内容不会重复提示；
// 用户不点「查看更新」也继续阅读，下次回来不再弹（除非又有新增）。
// 不重复拉网络（单源/后台刷新已更新 localCacheArticles），仅做提示引导。
function promptHomeUpdateIfAny(){
    const fresh = (localCacheArticles || []).filter(item =>
        item && item.link &&
        !homeBaselineLinkSet.has(item.link) &&   // 仅「离开主页后新增」的才算更新
        !readLinkSet.has(item.link) &&           // 已标记的不再算
        !sessionStartReadSet.has(item.link)
    );
    // 无论是否提示，都把基线推进到「当前全量」，保证同一批新增只提示一次
    homeBaselineLinkSet = new Set((localCacheArticles || [])
        .filter(i => i && i.link).map(i => i.link));
    if(fresh.length > 0){
        showUpdateFloat(`更新${fresh.length}条内容，点击查看`, ()=>{
            filterSourceUrl = "";
            homeIsCached = false;
            homeArticleHtml = "";
            renderedArticleCount = 0;
            showHomeFresh();
        });
    }
}

btnHome.onclick = async () => {
    if (currentPage === pageHome) {
        // 已在主页：触发更新检查与提示
        await checkAndPromptUpdate(true);
        return;
    }
    // 从任意其它界面（含单源）点主页：恢复到主页上次离开的位置
    showPage(pageHome, "RSS媒体阅读器");
};

// 进入单源浏览：作为独立的第 6 个界面展示，完全不触碰主页的 articleBox / 状态
async function openSingleSource(sourceUrl){
    const feed = feedList.find(f => String(f.url).trim() === String(sourceUrl).trim());
    const title = feed ? feed.name : "单源订阅";
    if (currentPage === pageSingle) {
        // 已在单源界面，只是切换不同源：直接重渲染（不走 showPage 去重，因为容器相同）
        await renderSingleFeedFromSource(sourceUrl);
        return;
    }
    showPage(pageSingle, title);
    await renderSingleFeedFromSource(sourceUrl);
}

// 强制回到主页并渲染最新内容（用于「点击查看更新」浮条，无论当前在哪个界面）
function showHomeFresh(){
    if (currentPage !== pageHome) {
        pageHome.style.display = "block";
        pageManage.style.display = "none";
        pageAdd.style.display = "none";
        pageFav.style.display = "none";
        pageSearch.style.display = "none";
        pageSingle.style.display = "none";
        currentPage = pageHome;
        allBtns.forEach(b => b.classList.remove("active"));
        btnHome.classList.add("active");
    }
    homeIsCached = false;
    homeArticleHtml = "";
    renderHomeFromCache();
    const toTop = ()=>{
        mainWrap.scrollTop = 0;
        requestAnimationFrame(()=>{ mainWrap.scrollTop = 0; });
    };
    toTop();
    setTimeout(toTop, 80);
    setTimeout(toTop, 250);
    const bar = document.getElementById("updateFloatBar");
    if(bar) bar.remove();
}
btnManage.onclick = () => showPage(pageManage, "管理订阅");
btnAdd.onclick = () => showPage(pageAdd, "添加订阅");
btnFav.onclick = () => showPage(pageFav, "我的收藏");
btnSearch.onclick = () => showPage(pageSearch, "内容搜索");

async function refreshAllRSSWithLock(){
    if(rssRefreshPromise) return rssRefreshPromise;
    rssRefreshPromise = (async ()=>{
        const data = await loadAllRSS();
        // 关键修复：刷新返回空（如 Twitter 代理暂时失败 / 被限流）时，不要清空已有本地缓存。
        // 否则一次瞬时失败会抹掉全部文章 → 主页空白，且切回主页后卡在空快照里。
        // 仅当确实拉到了数据，才覆盖缓存；拉取失败则保留旧缓存，仅更新刷新时间戳。
        const isEmptyResult = (data.length === 0 && localCacheArticles.length > 0);
        if(isEmptyResult){
            lastRefreshTime = Date.now();
            localStorage.setItem(LAST_REFRESH_KEY, String(lastRefreshTime));
        }else{
            const cacheData = data.slice(0, ARTICLE_CACHE_LIMIT);
            allArticles = cacheData;
            localCacheArticles = [...cacheData];
            saveArticleCacheToStorage(cacheData);
            lastRefreshTime = Date.now();
            localStorage.setItem(LAST_REFRESH_KEY, String(lastRefreshTime));
        }
        return localCacheArticles;
    })();
    try{
        return await rssRefreshPromise;
    }finally{
        rssRefreshPromise = null;
    }
}

async function checkAndPromptUpdate(isManual = false){
    if(feedList.length === 0) return;
    if(rssRefreshPromise){
        showUpdateFloat("正在检查更新，请稍候");
        return;
    }
    const now = Date.now();
    const hour = new Date().getHours();
    const isEvening = hour >= 21 || hour < 6;
    const baseInterval = isManual ? MANUAL_REFRESH_INTERVAL : AUTO_REFRESH_INTERVAL;
    const minInterval = isEvening && !isManual ? baseInterval * 6 : baseInterval;
    if(lastRefreshTime && now - lastRefreshTime < minInterval){
        if(isManual) showUpdateFloat("刚刚检查过，稍后再试");
        return;
    }
    const oldLinkSet = new Set(localCacheArticles.map(i=>i.link));
    let newAll = [];
    try{
        newAll = await refreshAllRSSWithLock();
    }catch(err){
        console.warn("检查更新失败：", err);
        if(isManual) showUpdateFloat("检查更新失败，请稍后重试");
        return;
    }
    const visibleNewList = filterPureTextTwitter(newAll.filter(item => !oldLinkSet.has(item.link) && !sessionStartReadSet.has(item.link)));
    const newCount = visibleNewList.length;
    if(newCount > 0){
        showUpdateFloat(`更新${newCount}条内容，点击查看`, ()=>{
            filterSourceUrl = "";
            homeIsCached = false;
            homeArticleHtml = "";
            renderedArticleCount = 0;
            allArticles = [...newAll];
            localCacheArticles = [...newAll];
            saveArticleCacheToStorage(newAll);
            showHomeFresh();
        });
    }else if(isManual){
        showUpdateFloat("暂无更新内容");
    }
}

// 打开即刷新：App 启动时先秒开渲染本地缓存，再后台【绕过 5 分钟/夜间节流】强制拉取一次。
// 拉到新内容后直接并入并刷新主页，不再弹「点击查看更新」浮条等用户手动确认——
// 解决「官方有更新、阅读器几天不动」：旧版打开时只做节流的 checkAndPromptUpdate，
// 且即便拉到新数据也要用户点浮条才切换，很多人不点就一直停留在旧内容。
async function refreshOnAppOpen(){
    if(feedList.length === 0) return;
    // 若已有刷新在进行（如正好手动刷新），等待它完成即可，避免并发重复拉取
    if(rssRefreshPromise){
        try{ await rssRefreshPromise; }catch(e){}
        return;
    }
    const oldLinkSet = new Set(localCacheArticles.map(i=>i && i.link));
    let newAll;
    try{
        newAll = await refreshAllRSSWithLock();
    }catch(err){
        console.warn("打开即刷新失败：", err);
        return;
    }
    if(!newAll || !newAll.length) return;
    const hasNew = newAll.some(item => item && !oldLinkSet.has(item.link));
    // 无新增：不重渲染，避免每次打开都闪一下（KV 3 小时缓存内通常无变化）
    if(!hasNew) return;
    // 有新增且当前在主页：直接用最新数据重渲染，并推进「离开主页基线」避免重复提示。
    // 若用户打开后已切到别的页面，不打断；数据已写入 localCacheArticles，切回主页即为最新。
    if(currentPage === pageHome){
        filterSourceUrl = "";
        homeIsCached = false;
        homeArticleHtml = "";
        renderedArticleCount = 0;
        allArticles = [...newAll];
        localCacheArticles = [...newAll];
        saveArticleCacheToStorage(newAll);
        homeBaselineLinkSet = new Set(newAll.filter(i=>i && i.link).map(i=>i.link));
        renderHomeFromCache();
    }
}

async function initLoadAllCache() {
    const cacheCount = loadArticleCacheFromStorage();
    if(cacheCount > 0){
        renderHomeFromCache();
    }
    if(feedList.length === 0) return;
    if(cacheCount === 0){
        try{
            await refreshAllRSSWithLock();
            renderHomeFromCache();
        }catch(e){
            console.warn("初始化加载失败",e);
        }
    }else{
        // 打开即刷新：后台强制拉取并自动并入，不再依赖节流+手动点浮条
        refreshOnAppOpen();
    }
}

function renderHomeFromCache() {
    if(scrollObserver) scrollObserver.disconnect();
    currentArticleBox = articleBox; // 主页渲染目标
    renderPageNum = 0;
    renderedArticleCount = 0;
    loadLock = false;
    if(localCacheArticles.length === 0) {
        articleBox.innerHTML = `<div class="empty-tip">暂无文章内容</div>`;
        return;
    }
    const visibleArticles = getVisibleHomeArticles(localCacheArticles);
    if(visibleArticles.length === 0) {
        // 主页可见条目为空：可能是无缓存，也可能全部已读（手动「全部已读/标记已读」后）
        articleBox.innerHTML = `<div class="empty-tip">${localCacheArticles.length > 0 ? "暂无更新内容" : "暂无文章内容"}</div>`;
        return;
    }

    currentArticles = [...visibleArticles];
    renderPageNum = 1;
    renderPagedList(true);
    bindScrollLoadMore();
}

async function renderSingleFeedFromSource(sourceUrl){
    if(scrollObserver) scrollObserver.disconnect();
    currentArticleBox = articleBoxSingle; // 单源视图使用独立容器，绝不污染主页
    singleSourceUrl = String(sourceUrl || "").trim();
    const feed = feedList.find(f => String(f.url).trim() === singleSourceUrl);
    const fallbackList = filterPureTextTwitter(localCacheArticles.filter(item => item.sourceUrl.trim() === singleSourceUrl));
    // 先渲染本地缓存（主页已加载的数据），实现「切换即见」，随后后台静默刷新覆盖
    if(fallbackList.length > 0){
        currentArticles = [...fallbackList];
        renderPageNum = 1;
        renderedArticleCount = 0;
        loadLock = false;
        renderPagedList(true);
        bindScrollLoadMore();
        showToast("正在后台刷新该订阅…");
    }else{
        articleBoxSingle.innerHTML = `<div class="empty-tip">正在加载该订阅内容...</div>`;
    }
    try{
        const xmlText = await fetchRSSFeed(sourceUrl);
        const parsed = parseRSS(xmlText, feed ? feed.name : "未命名订阅", sourceUrl, feed ? feed.category : "img")
            .sort((a,b)=>new Date(b.date).getTime() - new Date(a.date).getTime());
        // 提取订阅用户头像并持久化（twitter-rss 在 channel 输出 <image><url>）
        try{
            const av = extractChannelAvatar(xmlText);
            if(feed && av && feed.avatar !== av){
                feed.avatar = av;
                localStorage.setItem(FEED_KEY, JSON.stringify(feedList));
            }
        }catch(e){}
        const list = filterPureTextTwitter(parsed);
        if(list.length > 0){
            // 保存缓存 + 合并进本地总缓存（供主页/单源复用）
            saveRssCache(sourceUrl, list);
            const merged = [...list, ...localCacheArticles.filter(item => item.sourceUrl.trim() !== String(sourceUrl).trim())]
                .sort((a,b)=>new Date(b.date).getTime() - new Date(a.date).getTime())
                .slice(0, ARTICLE_CACHE_LIMIT);
            localCacheArticles = merged;
            allArticles = [...merged];
            saveArticleCacheToStorage(merged);

            // 关键修复：单源界面在浏览期间，后台刷新不再“清空容器整体重绘”，
            // 否则已加载、已显示的图片/视频预览图会被整批重新请求 → 卡顿；
            // 视频元素被替换还会触发 AbortError（表现为“时长出来了却不播放”）。
            // 改为：首次进入才全量渲染；无新内容只静默更新缓存；有更新则增量前插新条目，保留旧卡片。
            const prevLinks = new Set((currentArticles || []).map(i => i && i.link));
            const isFirstRender = fallbackList.length === 0 || !articleBoxSingle.querySelector(".tweet-card");
            const newItems = list.filter(i => i && i.link && !prevLinks.has(i.link));

            if(isFirstRender){
                // 首次进入该订阅（本地无缓存 / 容器为空）：全量渲染
                currentArticles = [...list];
                renderPageNum = 1;
                renderedArticleCount = 0;
                loadLock = false;
                renderPagedList(true);
                bindScrollLoadMore();
            }else if(newItems.length === 0){
                // 无新内容：保持当前已渲染的 currentArticles 不变（避免 DOM 与数据数组错位），
                // 仅依赖上面已写入 localCacheArticles 的缓存；不重绘，避免图片/视频重新加载造成卡顿。
            }else{
                // 有更新：增量前插新条目，保留已加载的旧卡片（旧图片不再重新请求）
                if(currentPage !== pageSingle){
                    currentArticles = [...list]; // 用户已离开单源界面，仅更新数据
                }else{
                    currentArticles = [...newItems, ...currentArticles];
                    articleBoxSingle.insertAdjacentHTML("afterbegin", renderCardList(newItems));
                    renderedArticleCount += newItems.length;
                    bindAllCardEvent();
                    bindVideoPauseObserver();
                    if(!videoObserver) initVideoObserver();
                    initHlsVideo();
                    showToast(`该订阅更新 ${newItems.length} 条`);
                }
            }
        }else{
            // 解析为空：已有缓存则保留，无需重绘
            const cache = getRssCache(sourceUrl);
            if(fallbackList.length === 0 && (!cache || !cache.items || cache.items.length === 0)){
                // 显示后端透传的诊断原因（哪个实例失败/验证页/超时），不再静默“无内容”
                const diag = extractChannelDesc(xmlText);
                const tip = document.createElement('div');
                tip.className = 'empty-tip';
                tip.textContent = diag ? `该订阅暂未解析到内容：${diag}` : '该订阅暂未解析到内容';
                articleBoxSingle.innerHTML = '';
                articleBoxSingle.appendChild(tip);
            }
        }
    }catch(err){
        console.warn("单订阅加载失败：", err);
        const errDesc = describeRssError(err);
        // 已有本地缓存则保留显示，仅提示后台刷新失败
        if(fallbackList.length > 0){
            showToast("后台刷新失败，仍显示本地缓存：" + errDesc);
        }else{
            const cache = getRssCache(sourceUrl);
            if(cache && cache.items && cache.items.length > 0){
                currentArticles = filterPureTextTwitter(cache.items);
                showToast("订阅加载失败，已回退至本地缓存：" + errDesc);
                renderPageNum = 1; renderedArticleCount = 0; loadLock = false;
                renderPagedList(true); bindScrollLoadMore();
            }else{
                articleBoxSingle.innerHTML = `<div class="empty-tip">该订阅加载失败：${errDesc}</div>`;
            }
        }
    }
}

window.mergeNewData = async function(){
    if(scrollObserver) scrollObserver.disconnect();
    const fresh = filterPureTextTwitter(await loadAllRSS());
    // 累积合并：保留本地缓存中「本次刷新未返回」的旧条目（按 link 去重），
    // 避免 twitter 源（每源仅返回最新 N 条）刷新后，更早的未读内容被整批清除。
    const freshLinks = new Set(fresh.map(i => i.link));
    const oldKept = localCacheArticles.filter(i => i.link && !freshLinks.has(i.link));
    const merged = filterPureTextTwitter([...fresh, ...oldKept]
        .sort((a,b) => new Date(b.date).getTime() - new Date(a.date).getTime())
        .slice(0, ARTICLE_CACHE_LIMIT));
    allArticles = merged;
    localCacheArticles = [...merged];
    saveArticleCacheToStorage(merged);
    if (currentPage === pageSingle && singleSourceUrl) {
        currentArticleBox = articleBoxSingle;
        currentArticles = merged.filter(item => item.sourceUrl.trim() === singleSourceUrl.trim());
    } else {
        currentArticleBox = articleBox;
        currentArticles = getVisibleHomeArticles(merged);
    }
    renderPageNum = 1;
    renderedArticleCount = 0;
    renderPagedList(true);
    bindScrollLoadMore();
}

function renderPagedList(reset = false){
    if(reset){
        currentArticleBox.innerHTML = "";
        renderedArticleCount = 0;
    }else{
        const oldTip = currentArticleBox.querySelector("#loadMoreDom,.bottom-tip");
        if(oldTip) oldTip.remove();
    }
    const nextCount = Math.min(renderPageNum * PAGE_SIZE, currentArticles.length);
    const appendList = currentArticles.slice(renderedArticleCount, nextCount);
    if(appendList.length > 0){
        currentArticleBox.insertAdjacentHTML("beforeend", renderCardList(appendList));
        renderedArticleCount = nextCount;
    }
    const remain = currentArticles.length - renderedArticleCount;
    currentArticleBox.insertAdjacentHTML("beforeend", remain > 0
        ? `<div class="load-more-tip" id="loadMoreDom">滚动加载更多...</div>`
        : `<div class="bottom-tip">全部内容加载完毕</div>`);
    bindAllCardEvent();
    bindVideoPauseObserver();
    initHlsVideo();
}
let mainScrollHandler = null;

// ─── 手动标记已读（2026-11-18 新增）─────────────────────────
// 管理页【全部已读】按钮 / 长按订阅源【标记已读】共用。
// 条目 link 同时写入 readLinkSet（未读角标归零）与 sessionStartReadSet
// （主页渲染时按它过滤 → 已读条目不再展示，主页清空后显示「暂无更新内容」）。
// 只影响主页展示；搜索 / 收藏 / 单源界面不受影响。
function markFeedItemsRead(sourceUrl){
    const key = String(sourceUrl || "").trim();
    const items = localCacheArticles.filter(it => String(it.sourceUrl || "").trim() === key);
    let changed = false;
    items.forEach(it => {
        if (!it.link) return;
        if (!readLinkSet.has(it.link)) { readLinkSet.add(it.link); changed = true; }
        sessionStartReadSet.add(it.link);
    });
    if (changed) saveReadLinks();
    return items.length;
}

// 分区标记已读（2026-11-18 改版）：只标记普通订阅区 / Twitter 订阅区其中一类
function markSectionFeedsRead(isTwitter){
    let changed = false, count = 0;
    (feedList || [])
        .filter(f => (/twitter-rss/i.test(f.url || "")) === isTwitter)
        .forEach(f => {
            const items = localCacheArticles.filter(it => String(it.sourceUrl || "").trim() === String(f.url || "").trim());
            items.forEach(it => {
                if (!it.link) return;
                if (!readLinkSet.has(it.link)) { readLinkSet.add(it.link); changed = true; }
                sessionStartReadSet.add(it.link);
            });
            count += items.length;
        });
    if (changed) saveReadLinks();
    return count;
}

// 标记已读后刷新管理页角标并使主页快照失效（回到主页时重新渲染 → 只剩未读内容）
function afterMarkReadRefresh(){
    renderManage();
    homeArticleHtml = "";
    homeIsCached = false;
    try { renderHomeFromCache(); } catch (e) { /* 主页重新渲染失败不影响管理页 */ }
}

function doLoadMore(){
    if(loadLock) return;
    loadLock = true;
    const prevCount = renderedArticleCount;
    renderPageNum += 1;
    renderPagedList();
    // 如果没有新内容，不再重复绑定
    if(renderedArticleCount === prevCount){
        loadLock = false;
        return;
    }
    setTimeout(()=>bindScrollLoadMore(), 30);
    loadLock = false;
}
function bindScrollLoadMore(){
    if(scrollObserver) scrollObserver.disconnect();
    const loadDom = document.getElementById("loadMoreDom");
    if(!loadDom) return;
    // 滚动事件兜底：内部滚动容器(.main-wrap)下，IntersectionObserver 默认 root=视口不可靠，
    // 用 scrollTop+clientHeight 判断是否接近底部，确保「划不动」不再发生。
    if(!mainScrollHandler){
        mainScrollHandler = () => {
            if(currentPage !== pageHome && currentPage !== pageSingle) return;
            const dom = document.getElementById("loadMoreDom");
            if(!dom) return;
            if(mainWrap.scrollTop + mainWrap.clientHeight >= mainWrap.scrollHeight - 200){
                doLoadMore();
            }
        };
        mainWrap.addEventListener("scroll", mainScrollHandler, {passive: true});
    }
    scrollObserver = new IntersectionObserver(async (entries)=>{
        const entry = entries[0];
        if(entry.isIntersecting && !loadLock){
            doLoadMore();
        }
    }, {root: mainWrap, rootMargin: "150px 0px"});
    scrollObserver.observe(loadDom);
}

function renderCardList(list){
    let html = "";
    list.forEach(item => html += buildCard(item, false));
    return html;
}

function getPureText(str){
    if(!str) return "无标题";
    let div = document.createElement("div");
    div.innerHTML = str;
    let text = div.textContent || div.innerText;
    text = text.replace(/<[^>]+>/g, "").trim();
    return text || "无标题";
}

// 标题富文本化：先取纯文本，再转义 HTML（防 XSS），最后把 @用户名 包成蓝色 mention。
// 这样「RT @原作者」「转载 @xxx」等前缀文字会原样保留，@用户名 部分显示为蓝色，
// 方便用户一眼看出转推/引用的原始作者。
// 注意：必须先 escapeHtml 再插入 <span>，正则只匹配 @ 后跟合法 handle 字符，杜绝注入。
function formatTitleHtml(rawTitle){
    const text = getPureText(rawTitle) || "";
    if(!text) return "无标题";
    // 转推/转载统一前缀：中文「转载@」归一为「RT @」
    const unified = text.replace(/转载\s*@/g, "RT @");
    const escaped = escapeHtml(unified);
    // 推特 handle 规则：@ 后跟字母/数字/下划线（兼容部分含中文显示名的情况）
    return escaped.replace(/@([A-Za-z0-9_一-龥]+)/g, '<span class="mention">@$1</span>');
}

function sanitizeIframeHtml(iframeHtml) {
    const box = document.createElement("template");
    box.innerHTML = iframeHtml || "";
    const iframe = box.content.querySelector("iframe");
    if (!iframe) return "";
    const src = iframe.getAttribute("src") || "";
    if (!isHttpUrl(src)) return "";
    return `<iframe src="${escapeAttr(src)}" width="100%" height="260px" frameborder="0" allowfullscreen loading="lazy" referrerpolicy="no-referrer"></iframe>`;
}

function formatCardDate(dateStr){
    if(!dateStr || dateStr === "未知时间") return "未知时间";
    const date = new Date(dateStr);
    if(Number.isNaN(date.getTime())) return escapeHtml(dateStr);
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const hour = String(date.getHours()).padStart(2, "0");
    const minute = String(date.getMinutes()).padStart(2, "0");
    const second = String(date.getSeconds()).padStart(2, "0");
    return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function buildCard(item, isFav = false){
    let mediaHtml = "";

            if (item.isM3u8Video === true) {
    // M3U8视频，保留原有标记，仅给HLS调用
    const imgs = [...new Set(item.media.imgs || [])];
    // 优先使用 videoPoster（从 <video poster="..."> 属性提取的视频缩略图）
    // 回退到 imgs[0]（兼容旧格式 RSS）
    const posterImg = item.videoPoster || (imgs.length > 0 ? imgs[0] : "");
    const posterProxy = posterImg ? getProxyUrl(posterImg, isFav, "large") : "";
    const posterDirect = posterImg ? twimgSizedDirect(cleanMediaUrl(posterImg), "large") : "";
    // 原生 poster（代理优先）：浏览器内置显示封面，不依赖 JS 观察器，杜绝视频黑屏；
    // 代理封面失败时由 initVideoObserver 触发的 ensurePosterFallback 自动回退直连/备用代理。
    const posterAttr = posterProxy ? `poster="${escapeAttr(posterProxy)}"` : (posterDirect ? `poster="${escapeAttr(posterDirect)}"` : "");
    const posterDirectAttr = posterDirect ? `data-poster-direct="${escapeAttr(posterDirect)}"` : "";
    const posterFallbacksArr = posterImg && hostMatched(posterImg) ? getMediaProxyCandidates(posterImg, isFav, "large").slice(1) : [];
    const posterFallbacksAttr = posterFallbacksArr.length > 0 ? `data-poster-proxy-fallbacks="${escapeAttr(JSON.stringify(posterFallbacksArr))}"` : "";
    const videoDirect = cleanMediaUrl(item.videoUrl);
    const preferProxy = hostMatched(item.videoUrl);
    const isTwRss = !!item.isTwitterRss;
    let videoProxy = preferProxy ? getProxyUrl(item.videoUrl, isFav) : "";
    if(isTwRss && videoProxy) videoProxy += "&src=twrss";
    const firstSrc = preferProxy ? videoProxy : videoDirect;
    // altSrc 留空：直连 m3u8 因 CORS 限制无法在浏览器播放，回退到直连只会导致彻底失败
    const altSrc = "";
    const proxyVideoAttr = preferProxy ? 'data-proxy-video="1"' : "";
    const videoFallbacks = preferProxy ? getMediaProxyCandidates(item.videoUrl, isFav).slice(1).map(u => isTwRss ? u + "&src=twrss" : u) : [];
    const videoFallbacksAttr = videoFallbacks.length > 0 ? `data-proxy-fallbacks="${escapeAttr(JSON.stringify(videoFallbacks))}"` : "";
    const twRssAttr = isTwRss ? ' data-twitter-rss="1"' : "";

      // 起播封面层：用订阅自带 img 顶住 startPosition seek 期间的黑屏；
      // 放在控制条之后（不破坏 .media-video + .custom-media-controls 相邻选择器），由 media.js 在首帧渲染后淡出。
      // 封面 URL 与主 feed 图片完全同一套：主地址=代理/直连，失败后经 data-cover-fallbacks 逐个兜底
      // （直连 ↔ 强制代理 forceProxy 双向），覆盖"图床域名不在白名单、直连被拦"的普通订阅场景——
      // 这正是此前封面碎图标/黑屏的根因：旧版兜底只有 data-cover-direct，对非 twimg 图等于同一个直连地址。
      const coverDirect = posterImg ? cleanMediaUrl(posterImg) : "";
      const coverSrc = posterImg ? getProxyUrl(posterImg, isFav, "large") : "";
      const coverForceProxy = coverDirect ? (MEDIA_PROXY_ENDPOINTS[0] + "?url=" + encodeURIComponent(coverDirect) + "&raw=1&twname=large") : "";
      const coverFallbacks = [...new Set([coverDirect, coverForceProxy])].filter(u => u && u !== coverSrc);
      const coverFallbackAttr = coverFallbacks.length ? `data-cover-fallbacks='${escapeAttr(JSON.stringify(coverFallbacks))}'` : "";
      const coverLayerHtml = coverSrc ? `<img class="video-cover-layer" referrerpolicy="no-referrer" decoding="async" ${coverFallbackAttr} src="${escapeAttr(coverSrc)}" alt="">` : "";
      mediaHtml = `<div class="video-single-wrap">
          <video class="media-video" data-m3u8="1" ${proxyVideoAttr}${twRssAttr} preload="none" playsinline ${posterAttr} ${posterDirectAttr} ${posterFallbacksAttr} data-src="${escapeAttr(firstSrc)}" data-alt-src="${escapeAttr(altSrc)}" ${videoFallbacksAttr}>
</video>${mediaControlsHtml()}${coverLayerHtml}</div>`;
}else if(item.videoUrl){
    // MP4视频：单独class media-video-mp4，完全脱离HLS逻辑
    const imgs = [...new Set(item.media.imgs || [])];
    // 优先使用 videoPoster（从 <video poster="..."> 属性提取的视频缩略图）
    // 回退到 imgs[0]（兼容旧格式 RSS）
    const posterImg = item.videoPoster || (imgs.length > 0 ? imgs[0] : "");
    const posterProxy = posterImg ? getProxyUrl(posterImg, isFav, "large") : "";
    const posterDirect = posterImg ? twimgSizedDirect(cleanMediaUrl(posterImg), "large") : "";
    // 原生 poster（代理优先）：浏览器内置显示封面，不依赖 JS 观察器，杜绝视频黑屏；
    // 代理封面失败时由 initVideoObserver 触发的 ensurePosterFallback 自动回退直连/备用代理。
    const posterAttr = posterProxy ? `poster="${escapeAttr(posterProxy)}"` : (posterDirect ? `poster="${escapeAttr(posterDirect)}"` : "");
    const posterDirectAttr = posterDirect ? `data-poster-direct="${escapeAttr(posterDirect)}"` : "";
    const posterFallbacksArr = posterImg && hostMatched(posterImg) ? getMediaProxyCandidates(posterImg, isFav, "large").slice(1) : [];
    const posterFallbacksAttr = posterFallbacksArr.length > 0 ? `data-poster-proxy-fallbacks="${escapeAttr(JSON.stringify(posterFallbacksArr))}"` : "";
    const videoProxy = getProxyUrl(item.videoUrl, isFav);
    const videoDirect = cleanMediaUrl(item.videoUrl);
    const useProxy = hostMatched(item.videoUrl);
    const isTwRss = !!item.isTwitterRss;
    const proxyVideoAttr = useProxy ? 'data-proxy-video="1"' : "";
    const videoFallbacksAttr = useProxy ? getProxyFallbacksAttr(item.videoUrl, isFav) : "";
    // 代理域名强制走代理，直连域名保持直连
    const videoSrc = useProxy ? videoProxy : videoDirect;
    const videoDirectAttr = useProxy && videoDirect ? `data-direct-src="${escapeAttr(videoDirect)}"` : "";
    const twRssAttr = isTwRss ? ' data-twitter-rss="1"' : "";

    mediaHtml = `<div class="video-single-wrap">
        <video class="media-video-mp4"${twRssAttr} ${proxyVideoAttr} preload="none" playsinline ${posterAttr} ${posterDirectAttr} ${posterFallbacksAttr} src="${escapeAttr(videoSrc)}" ${videoFallbacksAttr} ${videoDirectAttr}>
</video>${mediaControlsHtml()}</div>`;
}else if(item.iframe){
    let iframeStr = sanitizeIframeHtml(item.iframe);

    if (iframeStr) {
        mediaHtml = `<div class="video-single-wrap" style="background:#000;overflow:hidden;border-radius:10px;">
        ${iframeStr}
    </div>`;
    }
}else{
    const imgs = [...new Set(item.media.imgs || [])];
    if(imgs.length > 0){
        const total = imgs.length;
        const gridClass = total === 1 ? "grid-single" : "grid-multi";
        mediaHtml = `<div class="img-grid-wrap"><div class="img-grid ${gridClass}">`;
        const show = imgs.slice(0,4);
        show.forEach((src,i)=>{
            let overlay = "";
            if(i === 3 && total > 4){
                const rest = total - 4;
                overlay = `<div class="img-overlay-more">+${rest}张</div>`;
            }
            // 原生懒加载（loading=lazy）+ 代理优先，onerror 做【双向兜底】：
            //   走代理失败 → 切直连；走直连失败 → 切强制代理。
            // 部分图床域名不在白名单（hostMatched=false → 默认直连），但其图片直连被拦、只有代理能取到，
            // 之前只有「代理→直连」单向回退，这类图就永远不显示（2026-12-08 定位：普通订阅首图）。
            const imgDirect = cleanMediaUrl(src);
            const imgIsProxy = hostMatched(src);
            const imgProxy = getProxyUrl(src, isFav) + "&twname=medium";
            // 强制代理地址：即使域名不在白名单也构造一份，供直连失败时兜底
            const forceProxy = MEDIA_PROXY_ENDPOINTS[0] + "?url=" + encodeURIComponent(imgDirect) + "&raw=1";
            const imgSrc = imgIsProxy ? imgProxy : imgDirect;
            const imgFallbackSrc = imgIsProxy ? imgDirect : forceProxy;
            mediaHtml += `<div class="grid-img-box">
                <img class="grid-img" referrerpolicy="no-referrer" decoding="async" loading="lazy" data-imggroup='${escapeAttr(JSON.stringify(imgs))}' data-direct-src="${escapeAttr(imgDirect)}" data-proxy-src="${escapeAttr(forceProxy)}" data-fallback-src="${escapeAttr(imgFallbackSrc)}" src="${escapeAttr(imgSrc)}" onerror="(function(img){var fb=img.dataset.fallbackSrc;if(fb&&!img.dataset.swapped){img.dataset.swapped='1';img.src=fb;return;}var b=img.closest('.grid-img-box');if(b)b.classList.add('img-failed');})(this)">${overlay}
            </div>`;
        })
        mediaHtml += `</div></div>`;
    }
}

    const titleHtml = formatTitleHtml(item.title);
    const isCollected = favList.some(f=>f.link === item.link);
    const favTxt = isCollected ? "已收藏" : "收藏";
    const favCls = isCollected ? "btn-fav collected" : "btn-fav";
    const itemLink = item.link || "";
    const itemLinkAttr = escapeAttr(itemLink);
    const sourceUrlAttr = escapeAttr(item.sourceUrl || "");
    const sourceNameText = escapeHtml(item.sourceName || "未知来源");
    const avatarKey = (item.sourceUrl || "") + "|" + (item.sourceName || "");
    const avatarIndex = hashText(avatarKey);
    const avatarStyle = escapeAttr(getAvatarStyle(avatarKey));
    const avatarSvg = avatarIconSvg(avatarIndex);
    const dateText = formatCardDate(item.date);

    // 分享链接：优先使用原始媒体 URL（不带代理），方便分享、查看和下载
    // 视频帖用视频 URL，图片帖用第一张图片 URL，无媒体则用文章链接
    let shareUrl = itemLink;
    if (item.videoUrl) {
        shareUrl = cleanMediaUrl(item.videoUrl);
    } else if (item.media && item.media.imgs && item.media.imgs.length > 0) {
        shareUrl = cleanMediaUrl(item.media.imgs[0]);
    }
    const shareUrlAttr = escapeAttr(shareUrl);

    if(isFav){
        return `
        <div class="tweet-card" data-link="${itemLinkAttr}" data-source-url="${sourceUrlAttr}" data-share-url="${shareUrlAttr}">
            <div class="card-top">
                <div class="card-avatar" style="background:${avatarStyle}">${feedAvatarInnerHtml(item.sourceUrl, avatarSvg)}</div>
                <div class="source-name-text">${sourceNameText}</div>
            </div>
            <div class="card-title-wrap">
                <div class="card-title">${titleHtml}</div>
                <button class="title-toggle-btn">展开</button>
            </div>
            ${mediaHtml}
            <div class="fav-card-bottom">
                <div class="card-bottom-left">${dateText}</div>
                <div class="card-bottom-right">
                    <button class="btn-share" type="button" aria-label="分享" title="分享">${shareIconSvg()}</button>
                    <button class="del-fav" data-link="${itemLinkAttr}" title="取消收藏">${favIconSvg(true)}</button>
                </div>
            </div>
        </div>`;
    }else{
        return `
        <div class="tweet-card" data-link="${itemLinkAttr}" data-source-url="${sourceUrlAttr}" data-share-url="${shareUrlAttr}">
            <div class="card-top">
                <div class="card-avatar" style="background:${avatarStyle}">${feedAvatarInnerHtml(item.sourceUrl, avatarSvg)}</div>
                <div class="source-name-text">${sourceNameText}</div>
            </div>
            <div class="card-title-wrap">
                <div class="card-title">${titleHtml}</div>
                <button class="title-toggle-btn">展开</button>
            </div>
            ${mediaHtml}
            <div class="card-bottom">
                <div class="card-bottom-left">${dateText}</div>
                <div class="card-bottom-right">
                    <button class="btn-share" type="button" aria-label="分享" title="分享">${shareIconSvg()}</button>
                    <button class="${favCls}" type="button" data-link="${itemLinkAttr}" aria-label="${favTxt}" title="${favTxt}">${favIconSvg(isCollected)}</button>
                </div>
            </div>
        </div>`;
    }
}

