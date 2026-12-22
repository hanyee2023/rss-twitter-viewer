// Twitter 用户时间线 RSS 生成器
// 多源回退架构：xcancel.com（mp4 原生）→ asia.aguea.com（hls 兜底）→ nitter.netbub.com → nitter.meowing.monster
// 视频输出策略（优先 m3u8，兼容 MP4）：
//   - m3u8 路径（优先）：从 data-url 属性提取原始 m3u8 URL，体积小、起播快，变体过滤在 media-proxy.js 完成
//   - MP4 路径（兜底）：仅当无 m3u8 时，从 <source src="..."> 或下载链接提取原始 video.twimg.com MP4 URL
//   - 图片路径：从代理 URL 解码出原始 pbs.twimg.com 地址
// 部署到 Cloudflare Pages 的 functions 目录即可使用
// 订阅地址: /twitter-rss?user=用户名

const DEFAULT_MAX_ITEMS = 30;   // 每源每次返回上限：50→30，降低回源解析 CPU（仍保留约 3 天/源 @10条）
const ABSOLUTE_MAX_ITEMS = 50;  // ?max= 硬上限：100→50，与默认值对齐，避免单请求解析量过大

// ── 数据源优先级（2026-12-17 三改造：只保留 Nitter HTML + Syndication，移除 xcopy.uk RSS）──
// A. xitter.cf HTML（NITTER_INSTANCES 首位）：主力。HTML 仅 90KB，
//    标准 Nitter 结构，视频为 <video><source src=mp4> 直链（21 条推文含 15 个 mp4，非封面），
//    一次抓全 文字+图片+视频，根治「视频只有预览图不加载」。
// B. Nitter 其他独立实例（nitter.space / nitter.ip6arpa.uk / nitter.catsarch.com）：HTML 回退。
// C. Syndication API：官方后端补充
// D. KV 归档：历史兜底
// 说明：xcopy.uk RSS 已移除（视频直链仅 4/117，且数据旧，无用）。
//   注意：xitter.cf / nitter.cf / nitter.gq / xitter.gq / teapaw* 为同源镜像（HTML/RSS 字节级一致），
//   只能算一个源，不能当多点冗余；真正的独立备份是 nitter.space 等独立实例与 Syndication。
// 稳定性原则：单源单次只打 1 个实例（成功即返回）、新鲜度只标注不重试、归档仅新条目才写，
//   把 KV 写入压到额度安全区，追求长期稳定运行。
//
// Nitter 实例列表（按优先级排序，2026-12-15 全量实测复核）
// 验证方法：WebFetch 独立出口 + 沙箱 curl 直连，两个不同账号（BBCBreaking / OpenAI）交叉测试，
//   以「能否真实返回新鲜推文时间线」为唯一标准（状态页健康度仅供参考，大量高健康度实例实为验证墙）。
// 本轮实测（2026-12-15）：
//   ✅ 可用（返回完整、新鲜时间线，标准 nitter 结构，解析器兼容）：
//     nitter.space / xcopy.uk / nitter.ip6arpa.uk / nitter.catsarch.com
//   ❌ 已失效（Cloudflare/Gandalf/Anubis/dogcaptcha/Aragorn 验证墙，或 fetch failed、520、限流）：
//     nitter.cf、nitterts.pages.dev、nitter.netbub.com、nitter.meowing.monster、xitter.cf、
//     xcancel.com、asia.aguea.com、nitter.r4fo.com、nitter.mizuki.st、nitter.click、
//     shitter.privacy2026.st、nitter.mie.foundation、nitter.tiekoetter.com、nitter.femboy.delivery、
//     nitter.privacyredirect.com
// 说明：fetchFromNitter 只尝试前 3 个（控制回源 CPU），故把最稳的 3 个前置；其余可用实例作回退储备。
//   xcopy.uk 是本轮唯一沙箱 curl 也能直连的实例（1.4s），对数据中心 IP 友好，抗封锁能力最强。
const NITTER_INSTANCES = [
  'https://xitter.cf',                // 首选（2026-12-17 置顶）：HTML 仅 90KB（轻量），
                                      //   标准 Nitter 结构：21 条 timeline-item，15 个 <video><source src=mp4> 直链，
                                      //   图片/封面为 pbs.twimg 直链、头像齐全。根治「视频只有预览图」。
                                      //   注：与 nitter.cf/nitter.gq/xitter.gq/teapaw* 同源（字节级一致），算一个源。
  'https://nitter.space',             // 独立源：两账号两轮均返回完整新鲜时间线，标准结构、路径已兼容
  'https://nitter.ip6arpa.uk',        // 独立源：实测返回完整新鲜时间线（d420 中国节点，但状态页标记异常，以实测为准）
  'https://nitter.catsarch.com',      // 独立源回退：d420 显示 75% 健康，实测返回新鲜时间线，标准 shitter fork 结构
  'https://xcopy.uk',                 // HTML 储备（405KB、94 个 mp4）；仅作 nitter 实例回退，不再走 RSS
  // —— 以下为曾验证可用但本轮失效/受限的实例，保留仅作未来恢复储备 ——
  'https://nitterts.pages.dev',       // 本轮 fetch failed（上轮可用），恢复后再启用
  'https://nitter.cf',                // 与 xitter.cf 同源镜像（同源，无额外冗余）
  'https://xcancel.com',              // 本轮 fetch failed
  'https://asia.aguea.com',           // 本轮 Anubis PoW 验证页
];

// 数据源：xitter.cf HTML（主力，带全视频）→ Nitter 其他实例 HTML → Syndication API → KV 归档。

const SYNDICATION_BASE = 'https://syndication.twitter.com/srv/timeline-profile/screen-name/';

const FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const FETCH_TIMEOUT = 4000;   // 单实例超时 10s→4s：失效实例快速失败，避免回源被挂起拖垮整体耗时
const STALE_THRESHOLD_MS = 48 * 3600 * 1000; // 新鲜度阈值：最新推文距今>48h 视为陈旧快照，不立即采用，换下一个实例重试
                                              // 解决「同一实例对不同账号返回旧快照却因结构完整被采纳」导致多数账号停更的问题

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
    'Access-Control-Allow-Headers': '*',
    ...extra,
  };
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// 从视频变体列表中选择中等码率的 MP4（平衡画质和加载速度）
function pickBestMp4(variants) {
  const mp4s = variants
    .filter(v => v.content_type === 'video/mp4')
    .sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));

  if (mp4s.length === 0) return null;

  const targetBitrate = 832000;
  let best = mp4s[0];
  let bestDiff = Infinity;
  for (const v of mp4s) {
    const diff = Math.abs((v.bitrate || 0) - targetBitrate);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = v;
    }
  }
  return best.url;
}

// 简单哈希函数，用于生成伪推文 ID
function simpleHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

// ─── URL 解码工具 ──────────────────────────────────────────────

// 从 MP4 URL 候选列表中选择低码率视频
// 策略：优先选短边最接近 480 的 MP4（平衡画质和加载速度）
// 如果没有 480p 附近的选择，退而求其次选短边最小的（文件最小）
// Twitter MP4 URL 中包含分辨率信息，如 /vid/avc1/640x480/xxx.mp4、/vid/avc1/1280x720/xxx.mp4
// 注意：480x270 的短边是 270（横屏视频），480x854 的短边是 480（竖屏视频）
// 因此 480p 筛选不能只看短边，需要综合考虑
function pickBestResolutionMp4(urls) {
  if (!urls || urls.length === 0) return '';
  if (urls.length === 1) return urls[0];

  // 解析每个 URL 的分辨率
  const parsed = urls.map(url => {
    const resMatch = url.match(/\/(\d{3,4})x(\d{3,4})\//i);
    if (resMatch) {
      const w = parseInt(resMatch[1]);
      const h = parseInt(resMatch[2]);
      // longSide 用于判断画质等级，shortSide 用于判断文件大小
      return { url, w, h, shortSide: Math.min(w, h), longSide: Math.max(w, h), hasRes: true };
    }
    return { url, w: 0, h: 0, shortSide: 0, longSide: 0, hasRes: false };
  });

  // 策略1：优先选 longSide 在 480-720 范围内的（480p 或 720p 级别）
  // 480x270 → longSide=480 ✓
  // 640x480 → longSide=640 ✓
  // 1280x720 → longSide=1280 ✗ (太大了)
  // 1284x720 → longSide=1284 ✗
  const candidatesMid = parsed.filter(p => p.hasRes && p.longSide >= 400 && p.longSide <= 900);
  if (candidatesMid.length > 0) {
    // 在中等画质中选 longSide 最小的（最接近 480p）
    candidatesMid.sort((a, b) => a.longSide - b.longSide);
    return candidatesMid[0].url;
  }

  // 策略2：没有中等画质，选 shortSide 最小的（文件最小）
  const withRes = parsed.filter(p => p.hasRes);
  if (withRes.length > 0) {
    withRes.sort((a, b) => a.shortSide - b.shortSide);
    return withRes[0].url;
  }

  // 无分辨率信息，返回第一个
  return urls[0];
}

// 从 Nitter 代理 URL 中提取原始 Twitter CDN URL
// 代理格式1: https://cdn.xcancel.com/pic/哈希/pbs.twimg.com%2Fprofile_images%2F...
// 代理格式2: https://cdn.xcancel.com/video/哈希/https%3A%2F%2Fvideo.twimg.com%2F...
// 代理格式3 (asia.aguea.com): https://venexa.site/media/xxx.jpg
// 代理格式4: https://nitter.catsarch.com/pic/...
function decodeNitterProxyUrl(proxyUrl) {
  if (!proxyUrl) return '';
  let url = proxyUrl.replace(/&amp;/g, '&');

  // 通用：代理路径里内嵌了完整原始地址。部分实例（如 asia.aguea.com）的视频下载链接为
  //   /video/<哈希>/https://venexa.site/amplify_video/.../xxx.mp4
  // 形式，前面带 /video/<哈希>/ 前缀，直接提取内嵌的绝对地址并递归解析（venexa.site → twimg 等）。
  // 必须放在 venexa 分支之前，否则 venexa 分支会提前 return 而只替换主机名、残留 /video/<哈希>/ 前缀，
  // 导致前端拿到非法相对 URL → 媒体区黑屏/闪烁。
  const embeddedAny = url.match(/\/(?:pic|video|thumb)\/[A-Za-z0-9]+\/(https?:\/\/[^\s"'<>]+)$/i);
  if (embeddedAny) {
    return decodeNitterProxyUrl(embeddedAny[1]);
  }

  // 格式3: venexa.site → 替换为 pbs.twimg.com 或 video.twimg.com
  if (/venexa\.site/.test(url)) {
    if (/\/media\//.test(url) || /\.(jpg|jpeg|png|gif|webp)/i.test(url)) {
      return url.replace(/https?:\/\/venexa\.site\//, 'https://pbs.twimg.com/');
    }
    return url.replace(/https?:\/\/venexa\.site\//, 'https://video.twimg.com/');
  }

  // 格式5: 部分 Nitter 实例（如 xcancel.com）把图片/视频封面输出为 /i/ 前缀的未编码 twimg 路径，
  // 例如 https://cdn.xcancel.com/i/pbs.twimg.com/ext_tw_video_thumb/.../png
  // 不还原的话前端会去代理 cdn.xcancel.com/i/... 而失败，导致「视频能播、封面不显示」
  const iMatch = url.match(/\/i\/((?:pbs|video|abs)\.twimg\.com\/.+)$/i);
  if (iMatch) {
    return 'https://' + iMatch[1];
  }

  // 格式1/2/4: 从 /pic/ 或 /video/ 路径中提取 URL 编码的原始地址
  // 匹配 /pic/xxx/ 或 /video/xxx/ 后面的部分
  // 注意：哈希段 <xxx> 必须是可选的——部分较新实例（nitter.app / nitter.space /
  // nitter.tiekoetter.com / nitter.tromdienste.de）输出 /pic/https%3A%2F%2Fpbs...（无哈希），
  // 若强制要求哈希段会导致整条正则不匹配、poster 原样吐出相对地址 → 封面黑屏。
  const proxyMatch = url.match(/\/(?:pic|video|thumb)\/(?:[A-Za-z0-9]+\/)?(.+)$/);
  if (proxyMatch) {
    let encoded = proxyMatch[1];
    // URL 解码（可能双重编码）
    try {
      // 先检查是否以 http 开头（未编码）
      if (/^https?:\/\//i.test(encoded)) {
        return encoded;
      }
      // URL 解码
      let decoded = decodeURIComponent(encoded);
      // 如果解码后仍然包含 % 编码，再解一次
      if (decoded.includes('%')) {
        const decoded2 = decodeURIComponent(decoded);
        if (decoded2 !== decoded) decoded = decoded2;
      }
      // 确保是有效的 HTTP URL
      if (/^https?:\/\//i.test(decoded)) {
        return decoded;
      }
      // xcancel.com 格式: /pic/哈希/pbs.twimg.com%2F... → 解码后 pbs.twimg.com/...（缺少协议）
      if (/^(pbs|video)\.twimg\.com\//i.test(decoded)) {
        return 'https://' + decoded;
      }
      // asia.aguea.com 等实例：原始 twimg 地址直接嵌在代理路径里
      // 例如 /video/<哈希>/https://video.twimg.com/...mp4 或 /pic/<哈希>/https://pbs.twimg.com/...
      // 仅解码出末尾的绝对地址即可（否则前缀 /video/<哈希>/ 会让前端拿到非法相对 URL → 媒体区黑屏/闪烁）
      const embedded = decoded.match(/https?:\/\/(?:pbs|video)\.twimg\.com\/.+/i);
      if (embedded) {
        return embedded[0];
      }
    } catch (e) {
      // 解码失败，返回原始
    }
  }

  // 如果已经是原始 Twitter CDN URL，直接返回
  if (/^https?:\/\/(?:pbs|video)\.twimg\.com\//i.test(url)) {
    return url;
  }

  // 其他情况返回原始 URL（可能是直连地址）
  return url;
}

// 归一化 Twitter 图片 URL：去掉尺寸后缀（:large/:orig/:small 等）与尺寸相关查询参数，
// 让同一张图的不同尺寸变体被视为「同一张」。
// 修复：Nitter 的 <a class="still-image" href> 与内部 <img src> 常指向带/不带 :large 后缀的两种代理地址，
// 解码后文本不同，导致后端把同一张图当成两张重复写入 description，前端显示成「两张一样的图」。
function normalizeTwImgUrl(url) {
  if (!url) return url;
  return url
    .replace(/:(large|orig|small|medium|thumb|mini|900x900|4096x4096)(?=$|[?&])/i, '')
    .replace(/[?&](format|name|width|height)=[^&]*/gi, '')
    .replace(/\?$/, '');
}

// ─── 订阅用户头像提取（2026-11-19 新增）────────────────────────
// 目标：只提取「订阅时输入的那个用户名本人」的头像，转推/发推者是谁都不取。
// 数据来源：Nitter 时间线 HTML 本身（头像本来就在页面里，现在只是被 pushImg 丢弃），
//   因此零额外回源请求、零额外 CPU、零 KV 写入额度增加。
//   1) 优先：页面顶部资料卡（profile-card）内的 <img>——一定是订阅用户本人；
//   2) 兜底：全文第一个 profile_images 图片——Nitter 页面结构里资料卡在时间线之前，
//      时间线中转推条目显示的是原作者头像且位于资料卡之后，故全文首个命中仍是本人。
function extractProfileAvatar(html) {
  if (!html) return '';
  try {
    let raw = '';
    const cardIdx = html.indexOf('profile-card');
    if (cardIdx !== -1) {
      const seg = html.slice(cardIdx, cardIdx + 8000);
      const m = seg.match(/<img[^>]*src="([^"]+profile_images[^"]+)"/i);
      if (m) raw = m[1];
    }
    if (!raw) {
      const m2 = html.match(/<img[^>]*src="([^"]+profile_images[^"]+)"/i);
      if (m2) raw = m2[1];
    }
    if (!raw) return '';
    const url = decodeNitterProxyUrl(raw);
    // 必须还原为 twimg 域名下的 profile_images 才可信（防止实例自身图片/横幅混入）
    if (!/https?:\/\/pbs\.twimg\.com\/profile_images\//i.test(url)) return '';
    // 小头像升级：_normal(48px) → _200x200，管理页 28px / 收藏页 18px 在高分屏下更清晰。
    // _200x200 是 Twitter CDN 标准变体；URL 无尺寸后缀时不动。
    return url.replace(/_(normal|bigger|mini)\.(jpe?g|png|gif|webp)$/i, '_200x200.$2');
  } catch (e) {
    return '';
  }
}

// RSS channel 级头像块（RSS 标准 <image> 写法），无头像时不输出，
// 前端/其他阅读器取不到头像时自动回退各自的占位图标，向后兼容。
function buildChannelImage(username, avatarUrl) {
  if (!avatarUrl) return '';
  return (
    '<image>\n' +
    '<url>' + escapeXml(avatarUrl) + '</url>\n' +
    '<title>@' + escapeXml(username) + '</title>\n' +
    '<link>https://x.com/' + escapeXml(username) + '</link>\n' +
    '</image>\n'
  );
}

// 从 RSS 文本中反取头像 URL（供 KV 归档合并、Xitter RSS 直取用，归档兜底时也能带上头像）
// 兼容两种 <image> 结构：本项目自生成的 <image><url>...（url 在前），
// 以及 xitter/nitter 实例的 <image><title>...<link>...<url>...（url 在后）。
function extractRssAvatar(rss) {
  const block = String(rss || '').match(/<image>[\s\S]*?<\/image>/i);
  if (!block) return '';
  const m = block[0].match(/<url>([^<]+)<\/url>/i);
  return m ? m[1].trim() : '';
}

// 宽松判断页面是否含有推文时间线（兼容不同 Nitter 实例/改版的类名）
// 旧版仅认 timeline-item，xcancel 等改版后可能换类名，导致整源被误判为空
function hasTimeline(html) {
  return html.includes('timeline-item')
      || html.includes('tweet-content')
      || html.includes('tweet-header')
      || html.includes('class="tweet"');
}

// 从 RSS item 列表里提取最新的 pubDate 时间戳（毫秒）；无有效日期返回 0
// 用于判断某个实例返回的是否为「陈旧快照」，避免结构完整但内容过期的数据被采纳
function extractLatestItemTime(items) {
  let latest = 0;
  for (const it of items) {
    const m = String(it).match(/<pubDate>([^<]*)<\/pubDate>/i);
    if (!m) continue;
    const t = Date.parse(m[1].trim());
    if (!isNaN(t) && t > latest) latest = t;
  }
  return latest;
}

// ─── 方案 A：Nitter HTML 解析（主力）──────────────────────
async function fetchFromNitter(username, maxItems, diag = [], isReposts = false) {
  const hostOf = (b) => b.replace('https://', '');
  const now = Date.now();
  // 2026-12-17：/reposts 后缀订阅——只抓转推 tab。
  // 仅当订阅地址 user 参数带 /reposts 后缀时 isReposts=true，抓取路径加 /reposts；
  // 普通订阅不加后缀，走原逻辑（默认时间线），互不影响。
  const timelinePath = isReposts ? '/reposts' : '';
  // 稳定优先：新鲜度只做标注、不换实例重试。
  // 旧版「数据旧就继续试下一个实例」会为一个源连打 4 个实例，放大 CPU 与上游账号池压力，
  // 与「长期稳定不超限」目标冲突。现在首个成功实例即返回；若数据陈旧仅在 description 标注。
  // 限制实例尝试数：回源 CPU 峰值主要来自失败/超时后的反复解析。
  // 2026-12-15 起试前 4 个（均为实测可用实例），失效实例已移出前 4，不参与重试。
  // 首个「新鲜」实例成功即 return，正常场景 CPU 与原来持平；仅遇到旧快照/大面积失效时才顺延回退。
  for (const base of NITTER_INSTANCES.slice(0, 4)) {
    try {
      const res = await fetch(base + '/' + username + timelinePath, {
        headers: {
          'User-Agent': FETCH_UA,
          'Accept': 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
        redirect: 'follow',
      });

      if (!res.ok) {
        diag.push(`${hostOf(base)}: HTTP ${res.status}`);
        continue;
      }

      const html = await res.text();

      // 检测用户不存在
      if (html.includes('User not found') || html.includes('does not exist') || html.includes('Account suspended')) {
        return buildEmptyRss(username, '该用户不存在或已被封禁');
      }

      // 检测验证页 / 机器人挑战（Nitter 实例普遍被 Anubis / Cloudflare 拦截，返回 Proof of Work 页面而非推文）
      if (html.includes('Just a moment')
          || html.includes('Making sure you')
          || html.includes('Anubis')
          || html.includes('Proof of Work')
          || html.includes('Enable JavaScript and cookies')
          || (html.includes('cloudflare') && html.includes('challenge'))) {
        diag.push(`${hostOf(base)}: 验证/挑战页`);
        continue;
      }

      // 检测是否有推文内容（宽松判断，兼容改版）
      if (!hasTimeline(html)) {
        diag.push(`${hostOf(base)}: 未识别到推文结构`);
        continue;
      }

      const items = await parseNitterHtml(html, username, maxItems, base);
      const avatarUrl = extractProfileAvatar(html);

      if (items.length === 0) {
        // 当前实例能访问但没有媒体推文，不继续尝试其他实例
        return buildEmptyRss(username, '该用户暂无可获取的公开推文（仅显示含图片或视频的推文）');
      }

      const rss =
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<rss version="2.0">\n' +
        '<channel>\n' +
        '<title>@' + username + (isReposts ? ' / 转推' : '') + ' / Twitter</title>\n' +
        '<link>https://x.com/' + username + '</link>\n' +
        '<description>Twitter ' + (isReposts ? '转推时间线' : '时间线') + ' - @' + username + '（via ' + base.replace('https://', '') + '）</description>\n' +
        '<language>zh-CN</language>\n' +
        buildChannelImage(username, avatarUrl) +
        '<lastBuildDate>' + new Date().toUTCString() + '</lastBuildDate>\n' +
        items.join('\n') + '\n' +
        '</channel>\n' +
        '</rss>';

      // 新鲜度只标注、不换实例（稳定优先）：首个成功实例直接返回，陈旧只在描述里提示。
      const latestTs = extractLatestItemTime(items);
      if (latestTs && (now - latestTs) > STALE_THRESHOLD_MS) {
        const days = Math.max(1, Math.round((now - latestTs) / 86400000));
        return rss.replace(/(<description>[^<]*)/, `$1｜注意：该源最新内容约 ${days} 天前，源站缓存滞后`);
      }

      return rss;
    } catch (e) {
      diag.push(`${hostOf(base)}: ${e && e.message ? e.message : 'fetch失败'}`);
      continue;
    }
  }

  return null;
}

// 解析 Nitter HTML，提取推文、图片、视频
// 兼容多种 Nitter 实例的 HTML 结构（xcancel.com / nitter.catsarch.com / asia.aguea.com 等）
//
// 通用 HTML 结构（基于 Nitter 最新源码 tweet.nim）:
//   <div class="timeline-item ...">
//     <div class="tweet-body">
//       <div class="tweet-header">
//         ... <span class="tweet-date"><a href="..." title="Aug 14, 2026 · 3:08 AM UTC">10h</a></span>
//       </div>
//       <div class="tweet-content media-body" dir="auto">推文文本</div>
//       <div class="attachments">
//         <!-- 图片 -->
//         <div class="attachment">
//           <a class="still-image" href="代理URL"><img src="代理URL" /></a>
//         </div>
//         <!-- 视频 MP4 模式 -->
//         <div class="attachment">
//           <video poster="代理URL" controls>
//             <source src="代理URL" type="video/mp4">
//           </video>
//           <a class="video-download" href="代理URL">Download video</a>
//         </div>
//         <!-- 视频 m3u8 模式 -->
//         <div class="attachment">
//           <video poster="代理URL" data-url="代理URL" data-autoload="false"></video>
//           <div class="video-overlay">...</div>
//         </div>
//       </div>
//     </div>
//   </div>
async function parseNitterHtml(html, username, maxItems, nitterBase) {
  const items = [];

  // 只扫描前 maxItems+3 条 timeline-item，避免对整页 HTML 做全局 split，
  // 这是回源 CPU 的主要消耗之一（长 HTML / 多转推时尤其明显）。
  const tweetBlocks = [];
  const marker = '<div class="timeline-item';
  let searchFrom = 0;
  for (let i = 0; i < maxItems + 3; i++) {
    const idx = html.indexOf(marker, searchFrom);
    if (idx === -1) break;
    const nextIdx = html.indexOf(marker, idx + marker.length);
    tweetBlocks.push(nextIdx === -1 ? html.slice(idx) : html.slice(idx, nextIdx));
    searchFrom = idx + marker.length;
  }

  for (const block of tweetBlocks) {
    if (items.length >= maxItems) break;
    if (!block.includes('tweet-body')) continue;

    // 提取推文文本
    const contentMatch = block.match(/<div class="tweet-content[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!contentMatch) continue;

    // 清理 HTML 标签，保留纯文本和链接文本
    let rawText = contentMatch[1];
    // 将 <a> 标签的文本保留（如 @mention、链接文本）
    rawText = rawText.replace(/<a[^>]*>([^<]*)<\/a>/gi, '$1');
    const text = rawText
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .trim();

    if (!text) continue;

    // 检测转推（RT）：Nitter 在 tweet-badge 中以「转推了 @originalUser」显示原作者，
    // 而 tweet-content 本身通常不含 RT 前缀，故主动提取原作者拼到标题前，
    // 否则转推的「原始作者」信息会丢失，前端标题看不出是谁的内容。
    let rtAuthor = '';
    // 仅从「推文头部区」（tweet-content 之前，含 tweet-badge）检测转推，
    // 切勿扫描整条正文——正文里出现「转推」二字（中文极常见）会被误判，
    // 并错误抓到最近的 <a href> 把作者认错。
    const headerPart = block.split(/<div class="tweet-content/i)[0] || '';
    if (/转推|Retweet/i.test(headerPart)) {
      // 优先从 badge 链接的 href 取 handle（用户名）。部分 Nitter 镜像 badge 文本是「显示名/昵称」
      // （如 Elon Musk），若直接取文本会导致标题里 @ 后面跟着昵称而非用户名。
      // href 路径首段永远是用户名（如 /elonmusk 或 /elonmusk/status/123），可靠。
      const rtHrefMatch = headerPart.match(/<a[^>]*href="\/([A-Za-z0-9_]+)/i);
      if (rtHrefMatch) {
        rtAuthor = rtHrefMatch[1];
      } else {
        // 兜底：从 badge 文本取（去掉可能的 @ 前缀）
        const rtTextMatch = headerPart.match(/<a[^>]*>([^<]*)<\/a>/i);
        if (rtTextMatch) {
          rtAuthor = (rtTextMatch[1] || '').replace(/^@/, '').trim();
        }
      }
    }
    let finalText = text;
    // 避免与 tweet-content 已自带「RT @user」前缀的推文重复拼接
    const alreadyRT = /^rt\s*@/i.test(text);
    if (rtAuthor && !alreadyRT) {
      finalText = 'RT @' + rtAuthor + ': ' + text;
    }

    // 提取日期
    // 优先从 <a title="Aug 14, 2026 · 3:08 AM UTC"> 解析精确时间
    // 回退到 <span class="tweet-date">10h</span> 相对时间
    let pubDate = '';
    const dateTitleMatch = block.match(/<span class="tweet-date"[^>]*>\s*<a[^>]*title="([^"]+)"/i);
    if (dateTitleMatch) {
      pubDate = parseNitterDate(dateTitleMatch[1].trim());
    }
    if (!pubDate) {
      const dateTextMatch = block.match(/<span class="tweet-date"[^>]*>([^<]*<[^>]*>)?([^<]*)<\/span>/i);
      if (dateTextMatch) {
        const dateText = (dateTextMatch[2] || dateTextMatch[1] || '').replace(/<[^>]+>/g, '').trim();
        if (dateText) pubDate = parseNitterDate(dateText);
      }
    }
    if (!pubDate) {
      // 兜底：直接从 tweet-date 块提取所有文本
      const dateFallback = block.match(/<span class="tweet-date"[^>]*>([\s\S]*?)<\/span>/i);
      if (dateFallback) {
        const dateText = dateFallback[1].replace(/<[^>]+>/g, '').trim();
        if (dateText) pubDate = parseNitterDate(dateText);
      }
    }
    if (!pubDate) pubDate = new Date().toUTCString();

    // 提取图片（兼容多种 Nitter 实例 HTML 结构）
    //   1) 标准 <a class="still-image" href="代理URL"> 画廊锚点（xcancel / aguea 通用）
    //   2) 兜底：所有 <img src="代理URL">。部分改版 Nitter 把多图画廊的图片直接放在
    //      <img> 而非 still-image 锚点，若只抓 still-image 会导致「多图卡片只显示一张」。
    //      这里兜底抓取所有指向 pbs.twimg / venexa / xcancel-pic 的图片（排除头像），
    //      用归一化 URL 去重，确保多图全部输出。
    const imageUrls = [];
    const seenImg = new Set();
    const pushImg = (rawUrl) => {
      if (!rawUrl) return;
      // 排除头像（profile_images / avatar），避免把用户头像当推文图片
      if (/avatar|profile_img|profile_images/i.test(rawUrl)) return;
      const originalUrl = decodeNitterProxyUrl(rawUrl);
      if (!originalUrl) return;
      if (!/pbs\.twimg\.com|venexa\.site|video\.twimg\.com/i.test(originalUrl)) return;
      const norm = normalizeTwImgUrl(originalUrl);
      if (seenImg.has(norm)) return;
      seenImg.add(norm);
      imageUrls.push(norm);
    };
    const imageRegex = /<a[^>]*class="still-image"[^>]*href="([^"]+)"/gi;
    let imgMatch;
    while ((imgMatch = imageRegex.exec(block)) !== null) {
      pushImg(imgMatch[1]);
    }
    // 兜底：画廊里的 <img src>（多图场景常见，避免只抓到一张）
    const imgTagRegex = /<img[^>]*\ssrc="([^"]+)"[^>]*>/gi;
    while ((imgMatch = imgTagRegex.exec(block)) !== null) {
      pushImg(imgMatch[1]);
    }

    // 提取视频和对应的 poster（预览图）
    // Nitter 视频渲染有多种模式（取决于实例配置 proxyVideos/hlsPlayback/mp4Playback）：
    //   模式1: <video poster="thumb" controls><source src="mp4" type="video/mp4"></video>
    //   模式2: <video poster="thumb" data-url="m3u8" data-autoload="false"> + video-overlay
    //   模式3（播放被禁用）: <img src="thumb" loading="lazy"> + video-download 链接
    //   模式4: <video poster="thumb" ...> + <a class="video-download" href="mp4">
    // poster 可能在 <video> 标签上，也可能作为单独 <img> 标签在 attachment 内
    const videoUrls = [];
    const videoPosters = [];

    // 用 attachment 容器分割，逐块提取视频 URL 和 poster
    // 每个 <div class="attachment"> 包含一个视频/图片及其缩略图
    // 兼容两种类名：class="attachment"（标准）与 class="attachment video-container"（xitter.cf 等
    //   同源镜像，attachment 后跟空格）。旧正则只认前者，遇到后者不分割 → 整条推文当一个块，
    //   导致多附件推文只能用 videoTagMatch/sourceMatch 取到第一个视频，其余丢失。
    const attachmentBlocks = block.split(/(?=<div class="attachment["\s>])/i);

    for (const attBlock of attachmentBlocks) {
      // 精确匹配 <div class="attachment"> 或 <div class="attachment ...">
      // 避免匹配到 <div class="attachments">（容器），后者不包含单个媒体项
      if (!/<div class="attachment["\s>]/i.test(attBlock)) continue;

      let posterUrl = '';

      // 提取 video 标签上的 poster
      const videoTagMatch = attBlock.match(/<video[^>]*\sposter="([^"]+)"[^>]*>/i);
      if (videoTagMatch) {
        posterUrl = decodeNitterProxyUrl(videoTagMatch[1]);
      }

      // 如果 video 标签没有 poster，查找 attachment 内的 <img> 标签
      // （模式3：播放被禁用时，Nitter 用 <img src="thumb"> 显示缩略图）
      // 排除 avatar 图片（class 包含 "avatar"），避免把头像误当作视频缩略图
      if (!posterUrl) {
        const attImgMatch = attBlock.match(/<img(?![^>]*class="[^"]*avatar[^"]*")[^>]*\ssrc="([^"]+)"[^>]*>/i);
        if (attImgMatch) {
          posterUrl = decodeNitterProxyUrl(attImgMatch[1]);
        }
      }

      // 提取视频 URL
      // 优先 MP4（原生 <video> 播放，无 hls.js 分片/ABR，顺畅且少错误）：
      //   xcancel.com 输出 <source src="mp4"> + <a class="video-download" href="mp4">
      //   从 source 标签和 video-download 链接收集所有 MP4 候选，选 480~720p（不取 1080p 避免吃网速）。
      // 仅当无 MP4 时才回退到 m3u8（asia.aguea.com 只吐 m3u8，作为兜底走 hls.js）。
      const mp4Candidates = [];

      // <source> 标签（xcancel 的 mp4 模式）
      const sourceMatch = attBlock.match(/<source[^>]*\ssrc="([^"]+)"[^>]*>/i);
      if (sourceMatch) {
        const mp4Url = decodeNitterProxyUrl(sourceMatch[1]);
        if (mp4Url && /\.mp4/i.test(mp4Url)) {
          mp4Candidates.push(mp4Url);
        }
      }

      // video-download 链接（xcancel 的下载链接，取最高码率 mp4）
      const downloadRegex = /<a[^>]*class="video-download"[^>]*href="([^"]+)"/gi;
      let dlMatch;
      while ((dlMatch = downloadRegex.exec(attBlock)) !== null) {
        const dlUrl = decodeNitterProxyUrl(dlMatch[1]);
        if (dlUrl && /\.mp4/i.test(dlUrl) && !mp4Candidates.includes(dlUrl)) {
          mp4Candidates.push(dlUrl);
        }
      }

      let videoUrl = '';
      if (mp4Candidates.length > 0) {
        // 从 MP4 候选中选 480~720p（不取 1080p，避免吃网速）
        videoUrl = pickBestResolutionMp4(mp4Candidates);
      }

      // 回退：从 <video data-url="..."> 取直链。
      // 兼容两种：m3u8（asia.aguea.com 等 HLS-only 实例）与 mp4（xcopy.uk 的
      // <video data-url="...mp4" data-type="mp4">）。2026-12-16 前只认 m3u8，
      // 导致 xcopy.uk 视频被误判为「只有封面」——这是视频不加载的根因，此处一并修。
      if (!videoUrl) {
        const dataUrlMatch = attBlock.match(/<video[^>]*\sdata-url="([^"]+)"[^>]*>/i);
        if (dataUrlMatch) {
          const directUrl = decodeNitterProxyUrl(dataUrlMatch[1]);
          if (directUrl && (/\.m3u8/i.test(directUrl) || /\.mp4/i.test(directUrl))) {
            videoUrl = directUrl;
          }
        }
      }

      // 只有提取到视频 URL 才算视频条目（避免把纯图片 attachment 误认为视频）
      if (videoUrl) {
        videoUrls.push(videoUrl);
        videoPosters.push(posterUrl ? normalizeTwImgUrl(posterUrl) : '');
      } else if (posterUrl) {
        // 有 poster 但没有视频 URL：可能视频不可用，把 poster 当作普通图片
        // 统一走 pushImg（已做 decode + twimg 校验 + 去重）
        pushImg(posterUrl);
      }
    }

    // 不再过滤纯文字推文：保留所有推文（含纯文字），确保「及时收到更新」不丢内容。
    // 纯文字条目没有图片/视频，前端卡片会只显示文字，不影响阅读。

    // 生成推文链接
    // 优先从日期链接中提取真实推文 ID
    let tweetId = '';
    const statusLinkMatch = block.match(/href="[^"]*\/status\/(\d+)/i);
    if (statusLinkMatch) {
      tweetId = statusLinkMatch[1];
    }
    if (!tweetId) {
      // 回退：用媒体 URL 文件名或文本哈希生成伪 ID
      if (imageUrls.length > 0) {
        const fnMatch = imageUrls[0].match(/\/media\/([^.\/]+)/);
        if (fnMatch) tweetId = fnMatch[1];
      }
      if (!tweetId && videoUrls.length > 0) {
        const fnMatch = videoUrls[0].match(/\/amplify_video\/([^\/]+)/);
        if (fnMatch) tweetId = fnMatch[1];
      }
      if (!tweetId) tweetId = simpleHash(text + pubDate);
    }

    const tweetLink = 'https://x.com/' + username + '/status/' + tweetId;

    // 构建描述 HTML
    let desc = '<p>' + escapeHtml(text) + '</p>';

    // 添加图片（使用原始 pbs.twimg.com URL，通过 media-proxy 代理播放）
    // 排除视频 poster（已在 <video poster="..."> 中输出，避免前端 imgs[0] 取到 poster 而非普通图片）
    const usedPosterUrls = new Set();

    // 先收集视频 poster URL（归一化），后面输出图片时跳过
    for (let i = 0; i < videoUrls.length; i++) {
      if (videoPosters[i]) usedPosterUrls.add(normalizeTwImgUrl(videoPosters[i]));
    }

    for (const imgUrl of imageUrls) {
      if (usedPosterUrls.has(imgUrl)) continue;
      desc += '<img src="' + escapeHtml(imgUrl) + '" />';
    }

    // 添加视频
    // MP4 视频：直接输出原始 video.twimg.com URL，由阅读器的 media-proxy 代理
    // m3u8 视频：输出原始 m3u8 URL，由 media-proxy 做变体过滤
    // poster 放在 <video poster="..."> 属性中，前端 parseRSS 会优先从该属性提取视频封面
    for (let i = 0; i < videoUrls.length; i++) {
      const videoUrl = videoUrls[i];
      const posterUrl = videoPosters[i] || '';
      const posterAttr = posterUrl ? ` poster="${escapeHtml(posterUrl)}"` : '';
      // 双重保险：同时把 poster 作为 <img> 输出在 <video> 前面。
      // 旧版前端只解析 imgs[0] 作为封面（不识别 <video poster> 属性），
      // 新版前端优先从 <video poster> 属性取封面，两种方式都能正确显示预览图，
      // 避免「只更新了后端 Function、前端 index.html 未同步」时出现黑屏。
      if (posterUrl) {
        desc += '<img src="' + escapeHtml(posterUrl) + '" />';
      }
      desc += `<video src="${escapeHtml(videoUrl)}"${posterAttr} controls></video>`;
    }

    items.push(
      '<item>\n' +
      '<title>' + escapeXml(finalText.slice(0, 100)) + (finalText.length > 100 ? '…' : '') + '</title>\n' +
      '<link>' + tweetLink + '</link>\n' +
      '<description><![CDATA[' + desc + ']]></description>\n' +
      '<pubDate>' + pubDate + '</pubDate>\n' +
      '<guid isPermaLink="false">' + tweetLink + '</guid>\n' +
      '</item>'
    );
  }

  return items;
}

// 解析 Nitter 日期格式
// 支持的格式：
//   精确时间 (title 属性): "Aug 14, 2026 · 3:08 AM UTC"
//   相对时间: "15h", "2d", "3m", "30s"
//   绝对时间: "Aug 4", "Aug 4, 2025", "Jan 5"
function parseNitterDate(dateStr) {
  if (!dateStr) return '';

  const now = new Date();

  // 精确时间格式: "Aug 14, 2026 · 3:08 AM UTC" 或 "Aug 14, 2026, 3:08 AM"
  // 这是 Nitter <a title="..."> 中提供的完整时间戳
  const preciseMatch = dateStr.match(/^([A-Z][a-z]{2})\s+(\d{1,2}),?\s+(\d{4})[,\s·]+(\d{1,2}):(\d{2})\s*(AM|PM)?\s*(UTC)?$/i);
  if (preciseMatch) {
    const months = {
      'Jan': 0, 'Feb': 1, 'Mar': 2, 'Apr': 3, 'May': 4, 'Jun': 5,
      'Jul': 6, 'Aug': 7, 'Sep': 8, 'Oct': 9, 'Nov': 10, 'Dec': 11
    };
    const month = months[preciseMatch[1]];
    if (month !== undefined) {
      const day = parseInt(preciseMatch[2]);
      const year = parseInt(preciseMatch[3]);
      let hour = parseInt(preciseMatch[4]);
      const minute = parseInt(preciseMatch[5]);
      const ampm = preciseMatch[6];
      if (ampm && /PM/i.test(ampm) && hour < 12) hour += 12;
      if (ampm && /AM/i.test(ampm) && hour === 12) hour = 0;
      const d = new Date(Date.UTC(year, month, day, hour, minute, 0));
      if (!isNaN(d.getTime())) return d.toUTCString();
    }
  }

  // "15h" → 15小时前
  const hoursMatch = dateStr.match(/^(\d+)h$/i);
  if (hoursMatch) {
    const d = new Date(now.getTime() - parseInt(hoursMatch[1]) * 3600000);
    return d.toUTCString();
  }

  // "2d" → 2天前
  const daysMatch = dateStr.match(/^(\d+)d$/i);
  if (daysMatch) {
    const d = new Date(now.getTime() - parseInt(daysMatch[1]) * 86400000);
    return d.toUTCString();
  }

  // "3m" → 3分钟前
  const minMatch = dateStr.match(/^(\d+)m$/i);
  if (minMatch) {
    const d = new Date(now.getTime() - parseInt(minMatch[1]) * 60000);
    return d.toUTCString();
  }

  // "30s" → 30秒前
  const secMatch = dateStr.match(/^(\d+)s$/i);
  if (secMatch) {
    const d = new Date(now.getTime() - parseInt(secMatch[1]) * 1000);
    return d.toUTCString();
  }

  // "Aug 4" 或 "Aug 4, 2025" 格式
  const monthDayMatch = dateStr.match(/^([A-Z][a-z]{2})\s+(\d{1,2})(?:,?\s*(\d{4}))?$/);
  if (monthDayMatch) {
    const monthName = monthDayMatch[1];
    const day = parseInt(monthDayMatch[2]);
    const year = monthDayMatch[3] ? parseInt(monthDayMatch[3]) : now.getFullYear();
    const months = {
      'Jan': 0, 'Feb': 1, 'Mar': 2, 'Apr': 3, 'May': 4, 'Jun': 5,
      'Jul': 6, 'Aug': 7, 'Sep': 8, 'Oct': 9, 'Nov': 10, 'Dec': 11
    };
    const month = months[monthName];
    if (month !== undefined) {
      let actualYear = year;
      if (!monthDayMatch[3]) {
        const candidate = new Date(year, month, day);
        if (candidate > now) {
          actualYear = year - 1;
        }
      }
      const d = new Date(actualYear, month, day, 12, 0, 0);
      return d.toUTCString();
    }
  }

  // 尝试直接解析
  const parsed = new Date(dateStr);
  if (!isNaN(parsed.getTime())) {
    return parsed.toUTCString();
  }

  // 无法解析，返回当前时间
  return now.toUTCString();
}

// ─── 方案 B：Syndication API（最终回退）────────────────────────
async function fetchFromSyndication(username, maxItems) {
  try {
    const res = await fetch(SYNDICATION_BASE + username, {
      headers: {
        'User-Agent': FETCH_UA,
        'Accept': 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });

    if (!res.ok) return null;

    const html = await res.text();

    // 检测限速
    if (html.includes('Rate limit exceeded')) return null;

    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) return null;

    const jsonStr = match[1].replace(/[\x00-\x1f]/g, function(ch) {
      if (ch === '\n' || ch === '\r' || ch === '\t') return ch;
      return ' ';
    });
    const data = JSON.parse(jsonStr);
    const entries = data?.props?.pageProps?.timeline?.entries || [];
    const hasResults = data?.props?.pageProps?.contextProvider?.hasResults;

    if (!hasResults || entries.length === 0) {
      return null;
    }

    // 提取订阅用户本人头像：转推条目的 user 是原作者，只认 screen_name 与订阅用户名一致的条目
    let avatarUrl = '';
    for (const entry of entries) {
      const u = entry?.content?.tweet?.user;
      if (u && u.profile_image_url_https
          && String(u.screen_name || '').toLowerCase() === username.toLowerCase()) {
        avatarUrl = String(u.profile_image_url_https)
          .replace(/_(normal|bigger|mini)\.(jpe?g|png|gif|webp)$/i, '_200x200.$2');
        break;
      }
    }

    const items = [];
    for (const entry of entries) {
      if (items.length >= maxItems) break;

      const tweet = entry?.content?.tweet;
      if (!tweet) continue;

      const tweetId = tweet.conversation_id_str || '';
      const text = tweet.text || '';

      let pubDate = '';
      try {
        pubDate = new Date(tweet.created_at).toUTCString();
      } catch (e) {
        continue;
      }

      let desc = '<p>' + escapeHtml(text) + '</p>';

      const mediaList = tweet.entities?.media || [];
      let hasMedia = false;
      for (const m of mediaList) {
        if (m.type === 'photo') {
          desc += '<img src="' + escapeHtml(m.media_url_https || '') + '" />';
          hasMedia = true;
        } else if (m.type === 'video' || m.type === 'animated_gif') {
          const poster = m.media_url_https || '';
          if (poster) {
            desc += '<img src="' + escapeHtml(poster) + '" />';
          }
          const mp4Url = pickBestMp4(m.video_info?.variants || []);
          if (mp4Url) {
            desc += '<video src="' + escapeHtml(mp4Url) + '" controls></video>';
            hasMedia = true;
          }
        }
      }

      // 只保留有媒体的推文
      if (!hasMedia) continue;

      items.push(
        '<item>\n' +
        '<title>' + escapeXml(text.slice(0, 100)) + (text.length > 100 ? '…' : '') + '</title>\n' +
        '<link>https://x.com/' + username + '/status/' + tweetId + '</link>\n' +
        '<description><![CDATA[' + desc + ']]></description>\n' +
        '<pubDate>' + pubDate + '</pubDate>\n' +
        '<guid isPermaLink="true">https://x.com/' + username + '/status/' + tweetId + '</guid>\n' +
        '</item>'
      );
    }

    if (items.length === 0) {
      return null;
    }

    const rss =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<rss version="2.0">\n' +
      '<channel>\n' +
      '<title>@' + username + ' / Twitter</title>\n' +
      '<link>https://x.com/' + username + '</link>\n' +
      '<description>Twitter 时间线 - @' + username + '（via Syndication API）</description>\n' +
      '<language>zh-CN</language>\n' +
      buildChannelImage(username, avatarUrl) +
      '<lastBuildDate>' + new Date().toUTCString() + '</lastBuildDate>\n' +
      items.join('\n') + '\n' +
      '</channel>\n' +
      '</rss>';

    return rss;
  } catch (err) {
    return null;
  }
}

// ─── KV 条目归档（2026-11-18 新增）────────────────────────────
// 每源一个归档键 twarch:<user>，值 = 该源最近 ARCHIVE_MAX_ITEMS 条 <item> XML 字符串数组。
// 作用：回源失败（Nitter 全挂 + Syndication 失败）时兜底返回历史条目，feed 缓存 6h 过期后归档仍在；
//       同时为前端提供最多约 8 天的内容历史（每源 100 条 ÷ 平均 12 条/天）。
// 写入成本：仅回源成功时合并写 1 次/回源（约 80 次/天），加 feed 缓存写入远低于 KV 免费 1000 写/天。
// 存储成本：50 源 × 100 条 × 约 2-3KB ≈ 15MB，KV 免费额度 1GB，可忽略。
const ARCHIVE_TTL = 604800;       // 归档保留 7 天，超期自动清理
const ARCHIVE_MAX_ITEMS = 100;    // 每源归档条目上限

function extractItemLink(itemXml) {
  const m = String(itemXml || '').match(/<link>([^<]+)<\/link>/i);
  return m ? m[1] : '';
}

// 回源成功后合并归档：新条目在前、按 link 去重、超出上限裁剪、TTL 续期
// 存储结构：{ items: [...], avatar: 头像URL }——头像一并归档，回源全挂时的兜底 RSS 也能显示真头像
async function updateArchive(kv, username, freshItems, avatarUrl, keySuffix = '') {
  if (!kv || !freshItems || freshItems.length === 0) return;
  try {
    const archKey = `twarch:${username}${keySuffix}`;
    let old = [];
    let oldAvatar = '';
    try {
      const raw = await kv.get(archKey, { type: 'text' });
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) old = parsed;
        else if (parsed && Array.isArray(parsed.items)) {
          old = parsed.items;
          oldAvatar = parsed.avatar || '';
        }
      }
    } catch (e) { /* 归档读取/解析失败按空处理，不影响主流程 */ }
    const seen = new Set(freshItems.map(extractItemLink).filter(Boolean));
    const merged = [
      ...freshItems,
      ...old.filter(it => {
        const link = extractItemLink(it);
        return link && !seen.has(link);
      }),
    ].slice(0, ARCHIVE_MAX_ITEMS);
    const nextAvatar = avatarUrl || oldAvatar || '';

    // 省 KV 写入额度：只有真正出现新条目、或头像变化时才写。
    // 回源成功但内容与归档完全一致（如 3 小时内无新推文）时跳过写入——
    // 归档 TTL 7 天，读取时会续不上最新过期时间也不影响，因为内容本就没变。
    const oldLinks = new Set(old.map(extractItemLink).filter(Boolean));
    const hasNewItem = freshItems.some(it => {
      const link = extractItemLink(it);
      return link && !oldLinks.has(link);
    });
    if (!hasNewItem && nextAvatar === oldAvatar && merged.length === old.length) {
      return;
    }

    await kv.put(archKey, JSON.stringify({
      items: merged,
      avatar: nextAvatar,
    }), { expirationTtl: ARCHIVE_TTL });
  } catch (e) {
    console.warn('twitter-rss 归档写入失败（不影响本次返回）：', e);
  }
}

// 读取归档（回源失败时兜底）。兼容旧格式（纯数组）与新格式（{items, avatar}）
async function readArchive(kv, username, keySuffix = '') {
  if (!kv) return null;
  try {
    const raw = await kv.get(`twarch:${username}${keySuffix}`, { type: 'text' });
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.length > 0 ? { items: parsed, avatar: '' } : null;
    }
    if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
      return { items: parsed.items, avatar: parsed.avatar || '' };
    }
    return null;
  } catch (e) {
    return null;
  }
}

// 用归档条目拼装 RSS（description 标注来源，便于前端识别这是兜底数据）
function buildArchiveRss(username, archivedItems, avatarUrl) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0">\n' +
    '<channel>\n' +
    '<title>@' + username + ' / Twitter</title>\n' +
    '<link>https://x.com/' + username + '</link>\n' +
    '<description>Twitter 时间线 - @' + username + '（回源失败，以下为 KV 归档的历史条目，共 ' + archivedItems.length + ' 条）</description>\n' +
    '<language>zh-CN</language>\n' +
    buildChannelImage(username, avatarUrl) +
    '<lastBuildDate>' + new Date().toUTCString() + '</lastBuildDate>\n' +
    archivedItems.join('\n') + '\n' +
    '</channel>\n' +
    '</rss>'
  );
}

// ─── 生成空 RSS（无 item，不显示占位内容）──────────────────────
function buildEmptyRss(username, reason) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0">\n' +
    '<channel>\n' +
    '<title>@' + username + ' / Twitter</title>\n' +
    '<link>https://x.com/' + username + '</link>\n' +
    '<description>' + escapeXml(reason) + '</description>\n' +
    '<language>zh-CN</language>\n' +
    '<lastBuildDate>' + new Date().toUTCString() + '</lastBuildDate>\n' +
    '</channel>\n' +
    '</rss>'
  );
}


// ─── 主入口：多源回退 ──────────────────────────────────────────
export async function onRequest({ request, env }) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(request.url);

  // ─── 线上探针（临时诊断，可删）──────────────────────────────────
  // 用法：/twitter-rss?probe=1&user=用户名
  // 从 Cloudflare Worker 出口并发抓取多个候选实例，如实报告：能否抓到、验证墙、
  // 是否有时线（能搜到用户）、带不带视频直链。完全独立于主链：不读不写 KV、不影响订阅。
  if (url.searchParams.get('probe') === '1') {
    const u = (url.searchParams.get('user') || 'Veritasium').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 15) || 'Veritasium';
    // 每个实例都测 HTML 主页 + RSS 两个端点
    const hosts = [
      'xitter.cf', 'xcopy.uk', 'nitter.cf', 'nitter.gq', 'xitter.gq',
      'teapaw.org', 'teapawt.net', 'teapawt.org',
      'nitter.netbub.com', 'shitter.privacy2026.st',
    ];
    const targets = [];
    for (const h of hosts) {
      targets.push({ name: h + ' HTML', url: `https://${h}/${u}` });
      targets.push({ name: h + ' RSS',  url: `https://${h}/${u}/rss` });
    }
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

    // 并发探测，避免 20 个目标串行超时
    const results = await Promise.all(targets.map(async (t) => {
      const row = { name: t.name, http: 0, size: 0, wall: false, isRss: false, items: 0, mp4: 0, m3u8: 0, altVideo: 0, timeline: 0, latest: '', note: '' };
      try {
        const res = await fetch(t.url, {
          headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', 'Accept': 'text/html,application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8' },
          signal: AbortSignal.timeout(12000),
          redirect: 'follow',
        });
        row.http = res.status;
        const body = await res.text();
        row.size = body.length;
        row.wall = /just a moment|quick check|challenge-platform|making sure you|cf-challenge|verify you are human|checking your browser|anubis|proof of work|attention required/i.test(body);
        row.isRss = body.includes('<rss') && body.includes('<item>');
        row.items = (body.match(/<item>/g) || []).length;
        row.mp4 = (body.match(/video\.twimg\.com[^"'< ]{5,140}\.mp4/g) || []).length;
        row.m3u8 = (body.match(/\.m3u8/g) || []).length;
        row.altVideo = (body.match(/alt="Video"/g) || []).length;
        // 时间线/推文结构命中：判断 HTML 是否真的搜到了用户
        row.timeline = (body.match(/timeline-item|tweet-content|tweet-header|class="tweet"|class="tweet /g) || []).length;
        // 最新条目距今
        const ds = body.match(/<pubDate>([^<]*)<\/pubDate>/g) || [];
        if (ds.length) {
          const ts = ds.map(d => Date.parse(d.replace(/<[^>]+>/g, '').trim())).filter(x => !isNaN(x));
          if (ts.length) {
            const h = Math.round((Date.now() - Math.max(...ts)) / 3600000);
            row.latest = h < 720 ? h + 'h' : Math.round(h / 24) + 'd';
          }
        }
        // 结论：区分 RSS/HTML，如实反映视频能力
        if (row.wall) row.note = '验证墙/人机验证';
        else if (row.http !== 200) row.note = '不可达/被拒';
        else if (row.isRss && row.mp4 > 0) row.note = '★RSS可用·带视频直链';
        else if (row.isRss && row.items > 0) row.note = 'RSS可用·无视频直链';
        else if (row.timeline > 0 && row.mp4 > 0) row.note = '★HTML可用·有用户·带视频';
        else if (row.timeline > 0) row.note = 'HTML有用户·无视频标记';
        else if (row.mp4 > 0) row.note = 'HTML带视频·无时间线';
        else row.note = '可达·无有效内容';
      } catch (e) {
        row.note = '抓取失败: ' + (e && e.message ? e.message : String(e));
      }
      return row;
    }));

    // 生成纯文本报告，浏览器直接可读
    const lines = [
      `线上探针报告（Worker出口）用户=@${u} 时间=${new Date().toISOString()}`,
      '',
      '名称'.padEnd(26) + 'HTTP'.padEnd(7) + '大小'.padEnd(9) + '墙'.padEnd(4) + 'RSS'.padEnd(5) + '条目'.padEnd(6) + 'mp4'.padEnd(5) + '封面'.padEnd(6) + '时线'.padEnd(6) + '最新'.padEnd(6) + '结论',
      '-'.repeat(120),
    ];
    for (const r of results) {
      lines.push(
        r.name.padEnd(26) +
        String(r.http).padEnd(7) +
        String(r.size).padEnd(9) +
        (r.wall ? '是' : '否').padEnd(4) +
        (r.isRss ? '是' : '否').padEnd(5) +
        String(r.items).padEnd(6) +
        String(r.mp4).padEnd(5) +
        String(r.altVideo).padEnd(6) +
        String(r.timeline).padEnd(6) +
        r.latest.padEnd(6) +
        r.note
      );
    }
    lines.push('', '说明：墙=验证墙；mp4=视频直链数；封面=alt="Video"纯封面；时线=推文结构命中(能搜到用户)；最新=最新条目距今；★=可直接用于视频');
    return new Response(lines.join('\n'), {
      status: 200,
      headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }
  // ─── 线上探针2：结构采样（临时，可删）─────────────────────────
  // 用法：/twitter-rss?probe=2&user=用户名
  // 抓 xitter.cf HTML，dump 视频标签原始结构 / 时间线类名 / 图片URL样本，
  // 用于判断现有 Nitter HTML 解析器能否直接兼容（不改主链、不读写 KV）。
  if (url.searchParams.get('probe') === '2') {
    const u = (url.searchParams.get('user') || 'Veritasium').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 15) || 'Veritasium';
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const out = [`结构采样 @${u} 时间=${new Date().toISOString()}`, ''];
    try {
      const res = await fetch(`https://xitter.cf/${u}`, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(15000), redirect: 'follow',
      });
      const body = await res.text();
      out.push(`xitter.cf HTML: HTTP ${res.status}, 大小 ${body.length}`);
      out.push(`验证墙: ${/just a moment|quick check|challenge-platform|verify you are human/i.test(body) ? '是' : '否'}`);
      out.push('');
      // 时间线类名统计
      const cls = {};
      for (const k of ['timeline-item','tweet-content','tweet-header','class="tweet"','attachment','tweet-body']) {
        cls[k] = (body.match(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'g')) || []).length;
      }
      out.push('=== 时间线类名命中 ===');
      for (const k in cls) out.push(`  ${k}: ${cls[k]}`);
      out.push('');
      // video 标签样本（原始片段）
      const vids = body.match(/<video[\s\S]{0,400}?<\/video>/g) || [];
      out.push(`=== <video> 标签数: ${vids.length}（前2个原始片段）===`);
      vids.slice(0,2).forEach((v,i)=>out.push(`  [${i+1}] ${v.slice(0,380).replace(/\n/g,' ')}`));
      out.push('');
      // data-url 样本
      const dus = body.match(/data-url="[^"]{5,180}"/g) || [];
      out.push(`=== data-url 数: ${dus.length}（前3个）===`);
      dus.slice(0,3).forEach((d,i)=>out.push(`  [${i+1}] ${d}`));
      out.push('');
      // source src 样本
      const srcs = body.match(/<source[^>]{0,200}>/g) || [];
      out.push(`=== <source> 数: ${srcs.length}（前3个）===`);
      srcs.slice(0,3).forEach((d,i)=>out.push(`  [${i+1}] ${d}`));
      out.push('');
      // 图片 URL 样本（判断是否代理路径）
      const imgs = body.match(/(?:src|data-url)="[^"]*pbs\.twimg\.com[^"]{0,120}"/g) || [];
      out.push(`=== pbs.twimg 图片样本: ${imgs.length}（前2个）===`);
      imgs.slice(0,2).forEach((d,i)=>out.push(`  [${i+1}] ${d}`));
      // 一条完整 attachment 块
      const att = body.match(/<div class="attachment[\s\S]{0,700}?<\/div>/g) || [];
      out.push('');
      out.push(`=== attachment 块: ${att.length}（前1个原始片段）===`);
      if (att.length) out.push('  ' + att[0].slice(0,650).replace(/\n/g,' '));
    } catch (e) {
      out.push('抓取失败: ' + (e && e.message ? e.message : String(e)));
    }
    return new Response(out.join('\n'), {
      status: 200, headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }
  // ─── 线上探针2结束 ────────────────────────────────────────────

  // ─── 线上探针3：候选数据源对比（临时诊断，可删）────────────────
  // 用法：/twitter-rss?probe=3&user=用户名
  // 从 Worker 出口并发抓取 FxTwitter / finchview / Syndication 三类候选，
  // 如实报告 HTTP 状态、是否验证墙、条目数、视频直链数。不读不写 KV、不影响主链。
  if (url.searchParams.get('probe') === '3') {
    const u = (url.searchParams.get('user') || 'NASA').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 15) || 'NASA';
    const targets = [
      { name: 'FxTwitter media.xml', url: `https://fxtwitter.com/${u}/media.xml`, kind: 'rss' },
      { name: 'FxTwitter feed.xml',  url: `https://fxtwitter.com/${u}/feed.xml`,  kind: 'rss' },
      { name: 'fixupx media.xml',    url: `https://fixupx.com/${u}/media.xml`,    kind: 'rss' },
      { name: 'finchview 主页',       url: `https://finchview.com/${u}`,           kind: 'html' },
      { name: 'finchview /rss',      url: `https://finchview.com/${u}/rss`,       kind: 'rss' },
      { name: 'Syndication 时间线',   url: `https://syndication.twitter.com/srv/timeline-profile/screen-name/${u}`, kind: 'html' },
      { name: 'snaplytics viewer页',  url: `https://snaplytics.io/twitter-viewer/zh/`, kind: 'html' },
      { name: 'snaplytics API(无token)', url: `https://twittermedia.b-cdn.net/viewer/?username=${u}&type=profile`, kind: 'json' },
    ];
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const results = await Promise.all(targets.map(async (t) => {
      const row = { name: t.name, http: 0, size: 0, wall: false, isRss: false, items: 0, mp4: 0, nextData: 0, latest: '', note: '' };
      try {
        const res = await fetch(t.url, {
          headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', 'Accept': 'text/html,application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8' },
          signal: AbortSignal.timeout(12000),
          redirect: 'follow',
        });
        row.http = res.status;
        const body = await res.text();
        row.size = body.length;
        row.wall = /just a moment|quick check|challenge-platform|making sure you|cf-challenge|verify you are human|checking your browser|anubis|proof of work|attention required/i.test(body);
        row.isRss = body.includes('<rss') && body.includes('<item>');
        row.items = (body.match(/<item>/g) || []).length;
        row.mp4 = (body.match(/video\.twimg\.com[^"'< ]{5,140}\.mp4/g) || []).length;
        row.nextData = (body.match(/__NEXT_DATA__/g) || []).length;
        const ds = body.match(/<pubDate>([^<]*)<\/pubDate>/g) || [];
        if (ds.length) {
          const ts = ds.map(d => Date.parse(d.replace(/<[^>]+>/g, '').trim())).filter(x => !isNaN(x));
          if (ts.length) {
            const h = Math.round((Date.now() - Math.max(...ts)) / 3600000);
            row.latest = h < 720 ? h + 'h' : Math.round(h / 24) + 'd';
          }
        }
        if (row.wall) row.note = '验证墙/人机验证';
        else if (row.http !== 200) row.note = '不可达/被拒';
        else if (row.isRss && row.mp4 > 0) row.note = '★RSS可用·带视频直链';
        else if (row.isRss && row.items > 0) row.note = 'RSS可用·无视频直链';
        else if (row.nextData > 0 && row.mp4 > 0) row.note = '★NEXT_DATA带视频';
        else if (row.nextData > 0) row.note = 'NEXT_DATA有数据·无视频';
        else row.note = '可达·无有效内容';
      } catch (e) {
        row.note = '抓取失败: ' + (e && e.message ? e.message : String(e));
      }
      return row;
    }));
    const lines = [
      `探针3 候选源对比（Worker出口）用户=@${u} 时间=${new Date().toISOString()}`,
      '',
      '名称'.padEnd(24) + 'HTTP'.padEnd(7) + '大小'.padEnd(9) + '墙'.padEnd(4) + 'RSS'.padEnd(5) + '条目'.padEnd(6) + 'mp4'.padEnd(6) + 'NEXT'.padEnd(6) + '最新'.padEnd(6) + '结论',
      '-'.repeat(110),
    ];
    for (const r of results) {
      lines.push(
        r.name.padEnd(24) + String(r.http).padEnd(7) + String(r.size).padEnd(9) +
        (r.wall ? '是' : '否').padEnd(4) + (r.isRss ? '是' : '否').padEnd(5) +
        String(r.items).padEnd(6) + String(r.mp4).padEnd(6) + String(r.nextData).padEnd(6) +
        r.latest.padEnd(6) + r.note
      );
    }
    lines.push('', '说明：mp4=视频直链数；条目=RSS item数；NEXT=__NEXT_DATA__命中；★=可作为视频源');
    return new Response(lines.join('\n'), {
      status: 200,
      headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }
  // ─── 线上探针3结束 ────────────────────────────────────────────

  // ─── 线上探针4：Syndication 结构采样（临时诊断，可删）──────────
  // 用法：/twitter-rss?probe=4&user=NASA
  // dump Syndication 页面 __NEXT_DATA__ 的 JSON 结构路径，确认现有解析器
  // 的取值路径（props.pageProps.timeline.entries → tweet.entities.media → video_info.variants）
  // 能否命中。只读，不读写 KV、不影响主链。
  if (url.searchParams.get('probe') === '4') {
    const u = (url.searchParams.get('user') || 'NASA').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 15) || 'NASA';
    const lines = [`探针4 Syndication结构采样（Worker出口）指定用户=@${u}`];
    // 轮换用户 + 随机查询串，错开 429 限流（不同 URL = 不同缓存键 + 不同时间线）
    const candidates = [u, 'NASA', 'SpaceX', 'Veritasium', 'BBC', 'CNN', 'Tesla'].filter((v, i, a) => a.indexOf(v) === i);
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    let body = '', okUser = '', okStatus = 0;
    for (let c = 0; c < candidates.length; c++) {
      const who = candidates[c];
      if (c > 0) await new Promise(r => setTimeout(r, 2500)); // 延时 2.5s 避开限流
      const endpoint = 'https://syndication.twitter.com/srv/timeline-profile/screen-name/' + who
        + '?probe=' + Date.now() + '_' + c; // 随机串绕过 CDN 缓存
      try {
        const res = await fetch(endpoint, {
          headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(15000),
        });
        lines.push(`尝试 @${who}: HTTP ${res.status}`);
        if (res.status === 200) {
          const b = await res.text();
          if (b.includes('__NEXT_DATA__')) {
            body = b; okUser = who; okStatus = res.status;
            lines.push(`  ✓ 命中 __NEXT_DATA__，大小 ${b.length}，采用该用户采样`);
            break;
          } else {
            lines.push(`  无 __NEXT_DATA__，片段: ${b.slice(0, 80).replace(/\s+/g, ' ')}`);
          }
        }
      } catch (e) {
        lines.push(`  抓取失败: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (!body) {
      lines.push('', '所有候选均被限流/无数据。建议隔 10 分钟再试，或改用 probe=3 已确认的数据判断。');
      return new Response(lines.join('\n'), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
      });
    }
    lines.push('', `=== @${okUser} 结构采样 (HTTP ${okStatus}) ===`);
    const m = body.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
           || body.match(/__NEXT_DATA__[\s\S]*?<script[^>]*>([\s\S]*?)<\/script>/);
    if (!m) {
      lines.push('未找到可解析的 __NEXT_DATA__ 脚本块');
    } else {
      let data;
      try {
        data = JSON.parse(m[1].replace(/[\x00-\x1f]/g, ' '));
        lines.push('JSON 解析成功');
      } catch (e) {
        lines.push('JSON 解析失败: ' + e.message);
      }
      if (data) {
        const pp = data?.props?.pageProps;
        lines.push('顶层 keys: ' + Object.keys(data).join(','));
        lines.push('props.pageProps keys: ' + (pp ? Object.keys(pp).join(',') : '(无)'));
        const entries = pp?.timeline?.entries;
        lines.push('timeline.entries 存在: ' + !!entries + ' 长度: ' + (Array.isArray(entries) ? entries.length : '非数组'));
        lines.push('contextProvider.hasResults: ' + String(pp?.contextProvider?.hasResults));
        if (Array.isArray(entries) && entries.length) {
          for (let i = 0; i < Math.min(2, entries.length); i++) {
            const e = entries[i];
            const t = e?.content?.tweet;
            lines.push(`--- entry[${i}] keys: ${Object.keys(e || {}).join(',')} | content.tweet存在: ${!!t}`);
            if (t) {
              lines.push(`  tweet keys: ${Object.keys(t).join(',')}`);
              lines.push(`  text: ${String(t.text || '').slice(0, 60)}`);
              lines.push(`  created_at: ${t.created_at}`);
              lines.push(`  conversation_id_str: ${t.conversation_id_str}`);
              const media = t?.entities?.media;
              lines.push(`  entities.media 存在: ${!!media} 长度: ${Array.isArray(media) ? media.length : '非数组'}`);
              if (Array.isArray(media)) {
                for (let j = 0; j < Math.min(3, media.length); j++) {
                  const mm = media[j];
                  lines.push(`    media[${j}] type=${mm.type} media_url=${String(mm.media_url_https || '').slice(0, 70)}`);
                  const vv = mm?.video_info?.variants;
                  if (Array.isArray(vv)) {
                    const mp4s = vv.filter(v => String(v.url || '').includes('.mp4'));
                    lines.push(`      video_info.variants 数=${vv.length} 其中mp4=${mp4s.length}`);
                    if (mp4s.length) lines.push(`      首个mp4: ${mp4s[0].url}`);
                  }
                }
              }
            }
          }
        }
        lines.push('全文 video.twimg mp4 计数: ' + (body.match(/video\.twimg\.com[^"'< ]{5,140}\.mp4/g) || []).length);
      }
    }
    return new Response(lines.join('\n'), {
      status: 200,
      headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }
  // ─── 线上探针4结束 ────────────────────────────────────────────

  // ─── 线上探针5：全源总览（只读诊断，可删）─────────────────────
  // 用法：/twitter-rss?probe=5&user=用户名
  // 把所有讨论过的源放在一张表里，从 Worker 出口同一时点横向对比。
  // 涵盖：Nitter HTML（主链首位+独立源+同源镜像）、各家 RSS、Syndication、
  // finchview、snaplytics。不读不写 KV、不影响主链。
  if (url.searchParams.get('probe') === '5') {
    const u = (url.searchParams.get('user') || 'NASA').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 15) || 'NASA';
    const targets = [
      // ── Nitter HTML：主链 + 独立源 ──
      { name: 'xitter.cf HTML',        url: `https://xitter.cf/${u}`,                kind: 'html' },
      { name: 'nitter.space HTML',     url: `https://nitter.space/${u}`,             kind: 'html' },
      { name: 'nitter.ip6arpa HTML',   url: `https://nitter.ip6arpa.uk/${u}`,        kind: 'html' },
      { name: 'nitter.catsarch HTML',  url: `https://nitter.catsarch.com/${u}`,      kind: 'html' },
      { name: 'xcopy.uk HTML',         url: `https://xcopy.uk/${u}`,                 kind: 'html' },
      // ── Nitter HTML：同源镜像（与 xitter.cf 同源，验证是否仍一致）──
      { name: 'nitter.cf HTML',        url: `https://nitter.cf/${u}`,                kind: 'html' },
      { name: 'nitter.gq HTML',        url: `https://nitter.gq/${u}`,                kind: 'html' },
      { name: 'xitter.gq HTML',        url: `https://xitter.gq/${u}`,                kind: 'html' },
      { name: 'teapaw.org HTML',       url: `https://teapaw.org/${u}`,               kind: 'html' },
      { name: 'teapawt.net HTML',      url: `https://teapawt.net/${u}`,              kind: 'html' },
      { name: 'teapawt.org HTML',      url: `https://teapawt.org/${u}`,              kind: 'html' },
      // ── RSS 系 ──
      { name: 'FxTwitter media.xml',   url: `https://fxtwitter.com/${u}/media.xml`,  kind: 'rss' },
      { name: 'FxTwitter feed.xml',    url: `https://fxtwitter.com/${u}/feed.xml`,   kind: 'rss' },
      { name: 'fixupx media.xml',      url: `https://fixupx.com/${u}/media.xml`,     kind: 'rss' },
      { name: 'xcopy.uk RSS',          url: `https://xcopy.uk/${u}/rss`,             kind: 'rss' },
      // ── 其他候选 ──
      { name: 'Syndication 时间线',     url: `https://syndication.twitter.com/srv/timeline-profile/screen-name/${u}`, kind: 'html' },
      { name: 'finchview 主页',         url: `https://finchview.com/${u}`,           kind: 'html' },
      { name: 'finchview /rss',        url: `https://finchview.com/${u}/rss`,        kind: 'rss' },
      { name: 'snaplytics viewer页',    url: `https://snaplytics.io/twitter-viewer/zh/`, kind: 'html' },
      { name: 'snaplytics API',        url: `https://twittermedia.b-cdn.net/viewer/?username=${u}&type=profile`, kind: 'json' },
    ];
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

    // 从响应体里提取最新条目的时间戳：RSS pubDate / Nitter title 属性 / Syndication created_at
    const latestTsOf = (body) => {
      let best = 0;
      const consider = (raw) => {
        const t = Date.parse(String(raw || '').trim());
        // 只认 2020 年之后、且不晚于当前时间+1天的时间，避免误判
        if (!isNaN(t) && t > 1577836800000 && t < Date.now() + 86400000 && t > best) best = t;
      };
      for (const d of (body.match(/<pubDate>([^<]*)<\/pubDate>/g) || [])) consider(d.replace(/<[^>]+>/g, ''));
      for (const d of (body.match(/title="([^"]{10,45})"/g) || [])) consider(d.slice(7, -1));
      for (const d of (body.match(/"created_at":"([^"]{10,45})"/g) || [])) consider(d.slice(13, -1));
      return best;
    };

    // 并发探测，和 probe1 一样 20 个目标
    const results = await Promise.all(targets.map(async (t) => {
      const row = { name: t.name, http: 0, size: 0, wall: false, isRss: false, items: 0, mp4: 0, altVideo: 0, timeline: 0, nextData: 0, latest: '', note: '' };
      try {
        const res = await fetch(t.url, {
          headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', 'Accept': 'text/html,application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8' },
          signal: AbortSignal.timeout(12000),
          redirect: 'follow',
        });
        row.http = res.status;
        const body = await res.text();
        row.size = body.length;
        row.wall = /just a moment|quick check|challenge-platform|making sure you|cf-challenge|verify you are human|checking your browser|anubis|proof of work|attention required|rate limit exceeded/i.test(body);
        row.isRss = body.includes('<rss') && body.includes('<item>');
        row.items = (body.match(/<item>/g) || []).length;
        row.mp4 = (body.match(/video\.twimg\.com[^"'< ]{5,140}\.mp4/g) || []).length;
        row.altVideo = (body.match(/alt="Video"/g) || []).length;
        row.timeline = (body.match(/timeline-item|tweet-content|tweet-header|class="tweet"|class="tweet /g) || []).length;
        row.nextData = (body.match(/__NEXT_DATA__/g) || []).length;
        const ts = latestTsOf(body);
        if (ts) {
          const h = Math.round((Date.now() - ts) / 3600000);
          row.latest = h < 720 ? h + 'h' : Math.round(h / 24) + 'd';
        }
        if (row.wall) row.note = '验证墙/限流(429)';
        else if (row.http !== 200) row.note = '不可达/被拒';
        else if (row.isRss && row.mp4 > 0) row.note = '★RSS可用·带视频直链';
        else if (row.isRss && row.items > 0) row.note = 'RSS可用·无视频直链';
        else if (row.timeline > 0 && row.mp4 > 0) row.note = '★HTML可用·有用户·带视频';
        else if (row.timeline > 0) row.note = 'HTML有用户·无视频标记';
        else if (row.mp4 > 0) row.note = '带视频·无时间线';
        else if (row.nextData > 0) row.note = 'NEXT_DATA·视频字段不兼容';
        else row.note = '可达·无有效内容';
      } catch (e) {
        row.note = '抓取失败: ' + (e && e.message ? e.message : String(e));
      }
      return row;
    }));

    const lines = [
      `探针5 全源总览（Worker出口）用户=@${u} 时间=${new Date().toISOString()}`,
      '',
      '名称'.padEnd(26) + 'HTTP'.padEnd(7) + '大小'.padEnd(9) + '墙'.padEnd(4) + 'RSS'.padEnd(5) + '条目'.padEnd(6) + '时线'.padEnd(6) + 'mp4'.padEnd(5) + '封面'.padEnd(6) + 'NEXT'.padEnd(6) + '最新'.padEnd(6) + '结论',
      '-'.repeat(125),
    ];
    for (const r of results) {
      lines.push(
        r.name.padEnd(26) +
        String(r.http).padEnd(7) +
        String(r.size).padEnd(9) +
        (r.wall ? '是' : '否').padEnd(4) +
        (r.isRss ? '是' : '否').padEnd(5) +
        String(r.items).padEnd(6) +
        String(r.timeline).padEnd(6) +
        String(r.mp4).padEnd(5) +
        String(r.altVideo).padEnd(6) +
        String(r.nextData).padEnd(6) +
        r.latest.padEnd(6) +
        r.note
      );
    }
    lines.push('', '说明：墙=验证墙/429限流；条目=RSS item数；时线=Nitter推文结构命中(能搜到用户)；mp4=视频直链数；封面=alt="Video"纯封面；NEXT=__NEXT_DATA__命中；最新=最新条目距今；★=可直接用于视频');
    lines.push('提示：大小相同的多个 Nitter 域名为同源镜像，只能算一个源；nitter.space / ip6arpa.uk / catsarch.com 为独立源');
    return new Response(lines.join('\n'), {
      status: 200,
      headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }
  // ─── 线上探针5结束 ────────────────────────────────────────────

  // ─── 线上探针结束 ──────────────────────────────────────────────

  // 2026-12-17：/reposts 后缀订阅——user 参数形如「用户名/reposts」时只抓转推 tab。
  // 必须在下面清洗斜杠之前检测，否则 /reposts 会被 replace 掉而无法识别。
  const rawUser = (url.searchParams.get('user') || '').trim();
  const isReposts = /\/reposts\/?$/i.test(rawUser);
  const username = rawUser
    .replace(/\/reposts\/?$/i, '')   // 去掉转推后缀，只留用户名
    .replace(/[^a-zA-Z0-9_]/g, '')
    .slice(0, 15);

  let maxItems = DEFAULT_MAX_ITEMS;
  const maxParam = parseInt(url.searchParams.get('max'), 10);
  if (maxParam > 0) {
    maxItems = Math.min(maxParam, ABSOLUTE_MAX_ITEMS);
  }

  if (!username) {
    return new Response('缺少 user 参数。用法: /twitter-rss?user=用户名', {
      status: 400,
      headers: corsHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
    });
  }

  // KV 缓存（绑定名 RSS_VIDEO_CACHE，需在 Cloudflare 后台绑定；命名须为合法标识符，不能含连字符）
  // 命中则直接返回，毫秒级、不再回源打 Nitter，既提速又抗 Nitter 限流/封锁
  // 2026-12-17 缓存键升级到 v5：移除 xcopy.uk RSS，主链只保留 Nitter HTML + Syndication，
  //   旧键 twrss:* / twrssv2:* / twrssv3:* / twrssv4:* 存的是旧数据源（RSS 兜底）的缓存，换键名自动失效。
  // 换键名让所有旧缓存自动失效，无需去 KV 后台逐条删；旧键无人读取，TTL 到期后由 Cloudflare 自动清除。
  // fresh=1：跳过读缓存、强制回源并覆盖写入，用于手动强制刷新单个源。
  const kv = env && env.RSS_VIDEO_CACHE;
  const forceFresh = url.searchParams.get('fresh') === '1';
  // reposts 订阅用独立缓存键，避免与同一用户名的普通订阅串内容
  const cacheKey = `twrssv5:${username}:${maxItems}${isReposts ? ':reposts' : ''}`;
  if (kv && !forceFresh) {
    try {
      const cached = await kv.get(cacheKey, { type: "text" });
      if (cached) {
        return new Response(cached, {
          status: 200,
          headers: corsHeaders({
            'Content-Type': 'application/rss+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=60, stale-while-revalidate=240',
            'X-Cache': 'HIT',
          }),
        });
      }
    } catch (e) {
      console.warn("twitter-rss KV 读取失败，回退实时代理：", e);
    }
  }

  const fetchDiag = [];
  // 方案 A（主力）：Nitter HTML 解析——xitter.cf 首位，视频为 <source src=mp4> 直链，
  //   一次抓全文字+图片+视频（21 条含 15 个 mp4）。这是「视频只有预览图」的根治路径。
  let rss = await fetchFromNitter(username, maxItems, fetchDiag, isReposts);
  let gotReal = !!rss;

  // 方案 B：Nitter 全失败，回退 Syndication API
  if (!rss) {
    const syn = await fetchFromSyndication(username, maxItems);
    gotReal = !!syn;
    if (syn) {
      rss = syn;
    }
  }

  // 方案 C：以上全失败 → 读 KV 归档兜底，返回历史条目而非空 feed
  let archiveFallback = false;
  if (!rss) {
    const archived = await readArchive(kv, username, isReposts ? ':reposts' : '');
    if (archived) {
      rss = buildArchiveRss(username, archived.items, archived.avatar);
      archiveFallback = true;
    } else {
      const detail = fetchDiag.length ? fetchDiag.join('；') : '未知原因';
      rss = buildEmptyRss(
        username,
        `所有数据源均不可用（Nitter HTML / Syndication）（${detail}）。可能是实例失效或 Twitter 风控限制，请稍后重试。`
      );
    }
  }

  // 成功与失败都写 KV，但 TTL 不同：
  //   真实内容 → 10800s(3h)，保持低回源频率；
  //   失败/空结果 → 600s(10min) 短缓存，避免对失效源/被墙实例反复回源
  //   （这是本月实例大面积失效时 CPU 暴涨的根因：失败时每次刷新都重抓、且不缓存）。
  //   归档兜底（archiveFallback）也按 600s 短缓存，10 分钟内命中缓存直接返回归档内容。
  // 失败写入约 56 源 × 每 10min 一次 ÷ 1440min ≈ 8 次/天，远低于 1000 次/天额度。
  if (kv && rss) {
    try {
      const ttl = gotReal ? 10800 : 600;
      await kv.put(cacheKey, rss, { expirationTtl: ttl });
    } catch (e) {
      console.warn("twitter-rss KV 写入失败（不影响本次返回）：", e);
    }
  }

  // 回源成功时同步合并条目归档（每源每次回源仅 1 次额外写入）
  if (kv && gotReal) {
    try {
      const itemMatches = rss.match(/<item>[\s\S]*?<\/item>/g) || [];
      await updateArchive(kv, username, itemMatches.slice(0, maxItems), extractRssAvatar(rss), isReposts ? ':reposts' : '');
    } catch (e) {
      console.warn("twitter-rss 归档合并失败（不影响本次返回）：", e);
    }
  }

  return new Response(rss, {
    status: 200,
    headers: corsHeaders({
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=300',
      'ETag': '"' + username + '-' + maxItems + '-' + Math.floor(Date.now() / 300000) + '"',
      'X-Cache': gotReal ? 'MISS' : (archiveFallback ? 'ARCHIVE' : 'BYPASS'),
    }),
  });
}
