import type { Locator, Page } from 'playwright';
import { randomDelay } from './helpers';

/**
 * Interaksi UI panel komentar TikTok. Beda dari FB: top-level comments di
 * TikTok umumnya sudah auto-load & nambah lewat SCROLL (infinite scroll di
 * dalam panel, bukan tombol "load more"), sedangkan reply per-comment tetap
 * lewat tombol klik ("Lihat N balasan") yang trigger fetch terpisah
 * (/api/comment/list/reply/). Jadi drain-nya dua mekanisme berbeda:
 * scrollCommentPanel() buat top-level, findUnclickedReplyExpanders() +
 * clickReplyExpander() buat reply.
 *
 * DIKONFIRMASI lewat live browser (2026-09-17, halaman video publik tanpa
 * login):
 * - Panel kanan video desktop TikTok defaultnya nampilin tab "You may like",
 *   BUKAN "Komentar" — harus klik tab "Komentar" dulu (lihat
 *   openCommentsTab()) sebelum apa pun ke-render/ke-fetch. Tanpa ini,
 *   /api/comment/list/ TIDAK PERNAH terpanggil sama sekali.
 * - `[data-e2e="comment-list"]` yang tadinya diasumsikan sebagai container
 *   panel TERNYATA TIDAK ADA di DOM. Yang ada & terkonfirmasi:
 *   `data-e2e="comment-level-1"` (tiap comment top-level) dan
 *   `data-e2e="comment-reply-1"`. findCommentPanelScope() sekarang jalan
 *   dari situ ke ancestor scrollable-nya, bukan dari selector yang salah.
 * - Tombol reply bisa berupa label leaf di dalam wrapper interaktif. Marker
 *   dipasang pada wrapper-nya agar klik benar-benar membuka balasan.
 */
const CLICKED_MARKER_ATTR = 'data-scraper-reply-expanded';
const CANDIDATE_MARKER_ATTR = 'data-scraper-candidate-id';
const ATTEMPT_MARKER_ATTR = 'data-scraper-reply-attempts';
const PANEL_MARKER_ATTR = 'data-scraper-comment-panel';
const COMMENT_ITEM_SELECTOR = '[data-e2e="comment-level-1"]';
const COMMENT_REPLY_SELECTOR = '[data-e2e="comment-reply-1"]';

const VIEW_REPLIES_PATTERN =
  /^(view\s+\d+\s+repl(y|ies)(?:\s+more)?|lihat\s+\d+\s+balasan(?:\s+lainnya)?)$/i;
const COMMENTS_TAB_PATTERN = /^(comments?|komentar)(?:\s*\(\d+\)|\s+\d+)?$/i;
const COMMENTS_HEADING_PATTERN = /^(\d+\s+)?(comments?|komentar)$/i;
const EMPTY_COMMENTS_PATTERN =
  /^(no comments yet|belum ada komentar|be the first to comment|jadilah yang pertama berkomentar)$/i;

export interface ReplyExpanderCandidate {
  markerId: string;
  text: string;
}

async function clickFirstVisible(locators: Locator[]): Promise<boolean> {
  for (const locator of locators) {
    const count = Math.min(await locator.count().catch(() => 0), 10);
    for (let i = 0; i < count; i++) {
      const candidate = locator.nth(i);
      const visible = await candidate.isVisible({ timeout: 1000 }).catch(() => false);
      if (!visible) continue;

      try {
        await candidate.scrollIntoViewIfNeeded().catch(() => {});
        await candidate.click({ timeout: 3000 });
        return true;
      } catch {
        // Coba locator berikutnya; beberapa node teks terlihat tetapi parent
        // interaktifnya yang harus diklik.
      }
    }
  }
  return false;
}

async function hasCommentsTabContent(page: Page): Promise<boolean> {
  const commentVisible = await page
    .locator(COMMENT_ITEM_SELECTOR)
    .first()
    .isVisible({ timeout: 500 })
    .catch(() => false);
  if (commentVisible) return true;

  return page
    .getByText(EMPTY_COMMENTS_PATTERN, { exact: true })
    .first()
    .isVisible({ timeout: 500 })
    .catch(() => false);
}

async function waitForCommentsTabReady(page: Page): Promise<boolean> {
  const topLevelResponse = page
    .waitForResponse(
      (response) => {
        const url = response.url();
        return (
          url.includes('/api/comment/list/') &&
          !url.includes('/api/comment/list/reply/') &&
          response.status() === 200
        );
      },
      { timeout: 15000 }
    )
    .then(() => true);

  const commentVisible = page
    .locator(COMMENT_ITEM_SELECTOR)
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true);

  const emptyStateVisible = page
    .getByText(EMPTY_COMMENTS_PATTERN, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true);

  return Promise.any([topLevelResponse, commentVisible, emptyStateVisible])
    .then(() => true)
    .catch(() => false);
}

/** Klik tab "Komentar" di panel kanan video — WAJIB dipanggil sebelum
 * findCommentPanelScope/drain, karena defaultnya panel nampilin "You may
 * like". Mendukung role tab, button, dan struktur teks biasa. */
export async function openCommentsTab(page: Page): Promise<boolean> {
  try {
    // `domcontentloaded` belum berarti UI TikTok selesai di-hydrate. Tunggu
    // event load sebentar, lalu polling elemen tab sampai 30 detik.
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    const deadline = Date.now() + 30000;

    while (Date.now() < deadline) {
      // Kalau comment/empty-state sudah tampil, tab sudah aktif dan tidak
      // perlu diklik lagi.
      if (await hasCommentsTabContent(page)) return true;

      // Listener readiness harus dibuat sebelum klik supaya response cepat
      // dari TikTok tidak lolos di antara click dan waitForResponse.
      const readyPromise = waitForCommentsTabReady(page);

      const clicked = await clickFirstVisible([
        page.getByRole('tab', { name: COMMENTS_TAB_PATTERN }),
        page.getByRole('button', { name: COMMENTS_TAB_PATTERN }),
        page.getByText(COMMENTS_TAB_PATTERN, { exact: true }),
        page
          .locator('[role="tab"], [role="button"], button, a, div, span')
          .filter({ hasText: COMMENTS_TAB_PATTERN }),
      ]);

      if (clicked) {
        await page.waitForTimeout(randomDelay(800, 1500));
        const ready = await readyPromise;
        if (!ready) {
          console.warn(
            '[CommentPanel] Tab berhasil diklik tetapi comment response/content tidak muncul.'
          );
        }
        return ready;
      }

      // Pastikan promise yang dipasang sebelum pencarian kandidat tidak
      // menjadi rejection tanpa handler ketika tidak ada elemen yang diklik.
      await readyPromise.catch(() => false);

      await page.waitForTimeout(500);
    }

    console.warn('[CommentPanel] Tab "Komentar" belum tersedia setelah menunggu 30 detik.');
    return false;
  } catch (err) {
    console.warn('[CommentPanel] Gagal membuka tab Komentar:', err);
    return false;
  }
}

/**
 * Cari scope panel komentar: anchor utama ke comment top-level pertama
 * (`data-e2e="comment-level-1"`, dikonfirmasi ada) lalu jalan ke ancestor
 * scrollable-nya. Fallback ke heading-based scan (kalau comment-level-1
 * belum ke-render sama sekali — mis. race condition abis openCommentsTab)
 * kalau kandidat pertama nggak ketemu. Return null kalau keduanya gagal;
 * caller (phase2.ts) menangani null sebagai "scope seluruh halaman".
 */
export async function findCommentPanelScope(page: Page): Promise<string | null> {
  const viaCommentItem = await page.evaluate(
    ({ itemSelector, markerAttr }) => {
      const item = document.querySelector(itemSelector);
      if (!item) return null;

      let node: Element | null = item.parentElement;
      let scrollable: Element | null = null;
      let hops = 0;
      while (node && hops < 12) {
        if (node.scrollHeight > node.clientHeight + 4) {
          scrollable = node;
          break;
        }
        node = node.parentElement;
        hops++;
      }
      if (!scrollable) return null;

      const id = `scraper-panel-${Date.now()}`;
      scrollable.setAttribute(markerAttr, id);
      return id;
    },
    { itemSelector: COMMENT_ITEM_SELECTOR, markerAttr: PANEL_MARKER_ATTR }
  );

  if (viaCommentItem) return `[${PANEL_MARKER_ATTR}="${viaCommentItem}"]`;

  const viaHeading = await page.evaluate(
    ({ headingPattern, markerAttr }) => {
      const regex = new RegExp(headingPattern, 'i');
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, span, strong'));
      const heading = headings.find((h) => regex.test((h.textContent || '').trim()));
      if (!heading) return null;

      let node: Element | null = heading.parentElement;
      let scrollable: Element | null = null;
      let fallback: Element | null = null;
      const fallbackHops = 4;
      let hops = 0;
      while (node && hops < 12) {
        if (node.scrollHeight > node.clientHeight + 4) {
          scrollable = node;
          break;
        }
        if (hops === fallbackHops) fallback = node;
        node = node.parentElement;
        hops++;
      }

      const target = scrollable || fallback || heading.parentElement;
      if (!target) return null;

      const id = `scraper-panel-${Date.now()}`;
      target.setAttribute(markerAttr, id);
      return id;
    },
    { headingPattern: COMMENTS_HEADING_PATTERN.source, markerAttr: PANEL_MARKER_ATTR }
  );

  if (!viaHeading) return null;
  return `[${PANEL_MARKER_ATTR}="${viaHeading}"]`;
}

/** Scroll di dalam panel komentar buat trigger infinite-scroll load top-level
 * comments berikutnya. scope null = scroll halaman secara umum (fallback
 * kalau findCommentPanelScope gagal nemu container spesifik). */
export async function scrollCommentPanel(page: Page, scope: string | null): Promise<void> {
  if (scope) {
    const panel = page.locator(scope).first();
    await panel.hover().catch(() => {});
  }
  await page.mouse.wheel(0, Math.floor(Math.random() * 200) + 250);
  await page.waitForTimeout(randomDelay(1500, 3500));
  if (Math.random() < 0.1) await page.waitForTimeout(randomDelay(3000, 6000));
}

export async function findUnclickedReplyExpanders(
  page: Page,
  scope: string | null
): Promise<ReplyExpanderCandidate[]> {
  const payload = await page.evaluate(
    ({ repliesPattern, clickedAttr, candidateAttr, attemptAttr, scope }) => {
      const repliesRegex = new RegExp(repliesPattern, 'i');
      const root: ParentNode | null = scope ? document.querySelector(scope) : document;
      if (!root) return { found: [] };

      const candidates = Array.from(
        root.querySelectorAll(
          'button, a, div[role="button"], span[role="button"], p, span, div'
        )
      );

      const found: { markerId: string; text: string }[] = [];
      let counter = 0;
      for (const el of candidates) {
        if (el.children.length > 0) continue; // cuma leaf node, hindari duplikat parent/child match
        const text = (el.textContent || '').trim();
        if (!text || !repliesRegex.test(text)) continue;

        let clickTarget: Element =
          el.closest('button, [role="button"], a, [tabindex]') || el;

        // Beberapa versi TikTok membungkus TUXButton-label dalam div tanpa
        // role. Naik maksimal 4 level untuk mencari wrapper yang interaktif.
        if (clickTarget === el) {
          let parent = el.parentElement;
          let hops = 0;
          while (parent && hops < 4) {
            const style = window.getComputedStyle(parent);
            const looksInteractive =
              style.cursor === 'pointer' ||
              parent.hasAttribute('onclick') ||
              /button/i.test(parent.className || '');
            if (looksInteractive) {
              clickTarget = parent;
              break;
            }
            parent = parent.parentElement;
            hops++;
          }
        }

        if (clickTarget.hasAttribute(clickedAttr)) continue;
        if (clickTarget.hasAttribute(candidateAttr)) continue;
        const attempts = Number(clickTarget.getAttribute(attemptAttr) || '0');
        if (attempts >= 3) continue;

        const markerId = `reply-expander-${Date.now()}-${counter++}`;
        clickTarget.setAttribute(candidateAttr, markerId);
        found.push({ markerId, text });
      }
      return { found };
    },
    {
      repliesPattern: VIEW_REPLIES_PATTERN.source,
      clickedAttr: CLICKED_MARKER_ATTR,
      candidateAttr: CANDIDATE_MARKER_ATTR,
      attemptAttr: ATTEMPT_MARKER_ATTR,
      scope,
    }
  );

  return payload.found;
}

async function markReplyAttempt(page: Page, markerId: string, success: boolean): Promise<void> {
  await page
    .evaluate(
      ({ markerId, candidateAttr, clickedAttr, attemptAttr, success }) => {
        const el = document.querySelector(`[${candidateAttr}="${markerId}"]`);
        if (el) {
          if (success) {
            el.setAttribute(clickedAttr, 'true');
            el.removeAttribute(attemptAttr);
          } else {
            const attempts = Number(el.getAttribute(attemptAttr) || '0') + 1;
            el.setAttribute(attemptAttr, String(attempts));
          }
          el.removeAttribute(candidateAttr);
        }
      },
      {
        markerId,
        candidateAttr: CANDIDATE_MARKER_ATTR,
        clickedAttr: CLICKED_MARKER_ATTR,
        attemptAttr: ATTEMPT_MARKER_ATTR,
        success,
      }
    )
    .catch(() => {});
}

/** Klik 1 tombol "Lihat N balasan", tunggu respons /api/comment/list/reply/
 * (network verification, sama pola dengan clickCommentExpander FB). */
export async function clickReplyExpander(page: Page, markerId: string): Promise<boolean> {
  const locator: Locator = page.locator(`[${CANDIDATE_MARKER_ATTR}="${markerId}"]`).first();
  try {
    const isVisible = await locator.isVisible({ timeout: 1000 }).catch(() => false);
    if (!isVisible) {
      await markReplyAttempt(page, markerId, false);
      return false;
    }

    await locator.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(randomDelay(700, 1600));
    const repliesBefore = await page.locator(COMMENT_REPLY_SELECTOR).count().catch(() => 0);

    const responsePromise = page
      .waitForResponse(
        (res) => res.url().includes('/api/comment/list/reply/') && res.status() === 200,
        { timeout: 6000 }
      )
      .then(() => true)
      .catch(() => false);

    // hover memakai steps agar kursor bergerak bertahap, bukan teleport
    const box = await locator.boundingBox().catch(() => null);
    if (box) {
      await page.mouse
        .move(
          box.x + box.width * (0.3 + Math.random() * 0.4),
          box.y + box.height * (0.3 + Math.random() * 0.4),
          { steps: randomDelay(8, 20) }
        )
        .catch(() => {});
    }
    await page.waitForTimeout(randomDelay(300, 800));
    let clicked = true;
    await locator.click({ timeout: 3000 }).catch(() => {
      clicked = false;
    });
    if (!clicked) {
      // Fallback terakhir untuk wrapper custom yang terlihat/interaktif tetapi
      // tidak dianggap clickable oleh actionability check Playwright.
      clicked = await locator
        .evaluate((el: HTMLElement) => {
          el.click();
          return true;
        })
        .catch(() => false);
    }

    const responseOk = clicked ? await responsePromise : false;
    await page.waitForTimeout(randomDelay(1500, 3500));
    const repliesAfter = await page.locator(COMMENT_REPLY_SELECTOR).count().catch(() => 0);
    const ok = responseOk || repliesAfter > repliesBefore;
    await markReplyAttempt(page, markerId, ok);
    return ok;
  } catch (error) {
    console.warn(`[ReplyExpander] fail ${markerId}:`, error);
    await markReplyAttempt(page, markerId, false);
    return false;
  }
}

/** Drain semua tombol "Lihat N balasan" yang ada di scope saat ini (dipanggil
 * berulang oleh phase2.ts di sela-sela scroll top-level comments). */
export async function drainReplyExpanders(
  page: Page,
  scope: string | null,
  maxConsecutiveFailures = 5
): Promise<number> {
  let consecutiveFailures = 0;
  let totalClicked = 0;

  while (true) {
    const candidates = await findUnclickedReplyExpanders(page, scope);
    if (candidates.length === 0) break;

    const candidate = candidates[0];
    const success = await clickReplyExpander(page, candidate.markerId);
    if (!success) {
      consecutiveFailures++;
      if (consecutiveFailures >= maxConsecutiveFailures) break;
      continue;
    }
    consecutiveFailures = 0;
    totalClicked++;
  }
  return totalClicked;
}
