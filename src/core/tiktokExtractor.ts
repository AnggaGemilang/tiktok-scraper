/**
 * Parser untuk respons JSON internal TikTok (bukan endpoint publik yang
 * didokumentasikan — endpoint & nama field ini adalah hasil observasi umum
 * dari traffic browser TikTok, dan TikTok mengganti-ganti bentuknya dari
 * waktu ke waktu). Sama seperti facebookExtractor.ts di proyek FB, fungsi di
 * sini HARUS diverifikasi ulang terhadap traffic live (DevTools → Network →
 * Fetch/XHR) sebelum dipakai serius, karena ditulis tanpa akses ke session
 * TikTok yang login.
 *
 * Endpoint yang diintercept:
 * - Search (keyword)   : /api/search/general/full/ atau /api/search/item/full/
 *                         → item ada di `data[].item` (kadang langsung di `data[]`)
 * - Comment (top-level) : /api/comment/list/        → `comments[]`
 * - Comment (reply)     : /api/comment/list/reply/   → `comments[]` juga,
 *                         tapi tiap entry adalah balasan dari 1 comment induk
 */

export interface ScrapedAuthor {
  id: string;
  uniqueId: string;
  nickname: string;
}

export interface ScrapedVideoStats {
  diggCount: number;
  shareCount: number;
  playCount: number;
  collectCount: number;
}

export interface ScrapedVideo {
  id: string;
  desc: string;
  createTime: Date;
  author: ScrapedAuthor;
  stats: ScrapedVideoStats;
  commentCount: number;
  hashtags: string[];
}

export interface ScrapedComment {
  id: string;
  parentVideoId: string;
  /** cid comment induk kalau ini balasan (dari field `reply_id` TikTok, "0"
   * atau absen = top-level). Dipakai buat nyusun tree tanpa perlu nebak dari
   * DOM — lihat catatan di extractCommentsFromJson. */
  replyToId: string | null;
  depth: number;
  author: ScrapedAuthor;
  text: string;
  timestamp: Date;
  diggCount: number;
  replyCount: number;
  replies: ScrapedComment[];
}

function safeNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function safeStr(v: unknown): string {
  return v == null ? '' : String(v);
}

function parseAuthor(raw: any): ScrapedAuthor {
  return {
    id: safeStr(raw?.id ?? raw?.uid),
    uniqueId: safeStr(raw?.uniqueId ?? raw?.unique_id),
    nickname: safeStr(raw?.nickname ?? raw?.uniqueId ?? raw?.unique_id ?? 'Unknown'),
  };
}

function parseVideoItem(item: any): ScrapedVideo | null {
  if (!item || typeof item !== 'object') return null;
  const id = safeStr(item.id ?? item.video?.id ?? item.aweme_id);
  if (!id) return null;

  const createTimeRaw = item.createTime ?? item.create_time;
  const createTimeSec = safeNum(createTimeRaw);
  if (createTimeSec <= 0) return null;

  const author = parseAuthor(item.author);
  if (!author.id && !author.uniqueId) return null;

  const createTime = new Date(createTimeSec * 1000);

  const stats = item.stats ?? item.statistics ?? {};
  const hashtags: string[] = Array.isArray(item.challenges)
    ? item.challenges.map((c: any) => safeStr(c?.title)).filter(Boolean)
    : Array.isArray(item.textExtra)
      ? item.textExtra
          .map((t: any) => safeStr(t?.hashtagName))
          .filter((s: string) => s.length > 0)
      : [];

  return {
    id,
    desc: safeStr(item.desc),
    createTime,
    author,
    stats: {
      diggCount: safeNum(stats.diggCount ?? stats.digg_count),
      shareCount: safeNum(stats.shareCount ?? stats.share_count),
      playCount: safeNum(stats.playCount ?? stats.play_count),
      collectCount: safeNum(stats.collectCount ?? stats.collect_count),
    },
    commentCount: safeNum(stats.commentCount ?? stats.comment_count),
    hashtags,
  };
}

function isUserOrLiveSearchEntry(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;

  const typeLabel = [
    typeof entry.type === 'string' ? entry.type : null,
    entry.type_name,
    entry.typeName,
    entry.card_type,
    entry.cardType,
    entry.entity_type,
    entry.entityType,
  ]
    .filter((value) => typeof value === 'string')
    .join(' ');
  if (/\b(user|users|account|creator|live)\b/i.test(typeLabel)) return true;

  // Bentuk hasil Teratas bisa berisi kartu pengguna atau LIVE yang tidak
  // punya item post biasa. Jangan menebak dari numeric `type` karena nilainya
  // tidak stabil; gunakan struktur payload yang eksplisit.
  if (entry.user_info || entry.userInfo || entry.user_list || entry.userList || entry.users) {
    return true;
  }
  if (
    entry.live_info ||
    entry.liveInfo ||
    entry.live_room ||
    entry.liveRoom ||
    entry.room_info ||
    entry.roomInfo
  ) {
    return true;
  }

  return false;
}

/**
 * Search Teratas berisi campuran post, pengguna, dan LIVE. Hanya entry yang
 * berbentuk item post normal dan memiliki timestamp + author yang diterima.
 */
function extractFromSearchJson(json: any): ScrapedVideo[] {
  const list = Array.isArray(json?.data) ? json.data : [];
  const out: ScrapedVideo[] = [];
  for (const entry of list) {
    if (isUserOrLiveSearchEntry(entry)) continue;
    const item = entry?.item ?? entry;
    const parsed = parseVideoItem(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function extractVideosFromJson(json: any): ScrapedVideo[] {
  try {
    return extractFromSearchJson(json);
  } catch {
    return [];
  }
}

/**
 * Comment list — dipakai untuk /api/comment/list/ (top-level) DAN
 * /api/comment/list/reply/ (balasan): keduanya sama-sama balikin array
 * `comments[]`, bedanya tiap entry balasan punya field `reply_id` berisi cid
 * comment induknya (top-level punya reply_id="0" atau field-nya absen).
 * Parent linking dibaca dari field ini (bukan dari DOM) — lebih tahan
 * terhadap perubahan struktur halaman, konsisten dengan prinsip proyek FB
 * (JSON dari network > DOM buat data, DOM cuma buat interaksi UI & sinyal
 * visual untuk interaksi halaman).
 *
 * ⚠️ Nama field ini (`cid`, `reply_id`, `reply_comment_total`, `digg_count`,
 * `create_time`) adalah konvensi umum yang dilaporkan berbagai scraper
 * TikTok open-source, BELUM diverifikasi terhadap response live — cek ulang
 * lewat DevTools Network sebelum production run.
 */
export function extractCommentsFromJson(
  json: any,
  videoId: string
): { comments: ScrapedComment[]; cursor: number; hasMore: boolean; total: number } {
  const list = Array.isArray(json?.comments) ? json.comments : [];
  const comments: ScrapedComment[] = [];

  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const id = safeStr(c.cid ?? c.id);
    if (!id) continue;

    const rawReplyToId = safeStr(c.reply_id ?? c.replyId);
    const replyToId = rawReplyToId && rawReplyToId !== '0' ? rawReplyToId : null;

    comments.push({
      id,
      parentVideoId: videoId,
      replyToId,
      depth: replyToId ? 2 : 1,
      author: parseAuthor(c.user),
      text: safeStr(c.text),
      timestamp: (() => {
        const sec = safeNum(c.create_time ?? c.createTime);
        return sec > 0 ? new Date(sec * 1000) : new Date(0);
      })(),
      diggCount: safeNum(c.digg_count ?? c.diggCount),
      replyCount: safeNum(c.reply_comment_total ?? c.reply_comment_count ?? 0),
      replies: [],
    });
  }

  return {
    comments,
    cursor: safeNum(json?.cursor),
    hasMore: !!(json?.hasMore ?? json?.has_more),
    total: safeNum(json?.total),
  };
}

/**
 * Gabungkan comment/reply baru ke dalam tree yang sedang dikumpulkan
 * (dipanggil berulang tiap ada respons network baru selama drain). `byId`
 * dan `roots` dipertahankan oleh caller (lihat phase2.ts) supaya bisa
 * dipanggil incremental tanpa membangun ulang tree dari nol tiap kali.
 *
 * Parent ditentukan dari `c.replyToId` (lihat extractCommentsFromJson) —
 * kalau null, masuk `roots`; kalau ada dan induknya sudah ada di `byId`,
 * dicantolkan ke situ; kalau induknya belum ada (reply datang sebelum
 * comment induknya ke-scan — jarang terjadi tapi mungkin karena timing
 * response), disimpan dulu di `orphanReplies` dan caller boleh manggil
 * fungsi ini lagi belakangan (idempotent, comment yang sudah ada di byId
 * di-skip) untuk nyoba nyantol ulang.
 */
export function mergeCommentsIntoTree(
  byId: Map<string, ScrapedComment>,
  roots: ScrapedComment[],
  incoming: ScrapedComment[]
): void {
  for (const c of incoming) {
    if (byId.has(c.id)) continue;
    byId.set(c.id, c);

    const parent = c.replyToId ? byId.get(c.replyToId) : null;
    if (parent) {
      parent.replies.push(c);
    } else {
      roots.push(c);
    }
  }

  // Re-pass: reply yang tadi kepaksa jadi root (induknya belum ada saat itu)
  // tapi sekarang induknya udah ada — pindahkan ke bawah induknya yang benar.
  for (let i = roots.length - 1; i >= 0; i--) {
    const node = roots[i];
    if (!node.replyToId) continue;
    const parent = byId.get(node.replyToId);
    if (parent && parent !== node) {
      roots.splice(i, 1);
      parent.replies.push(node);
    }
  }
}
