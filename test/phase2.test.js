const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const commentExpand = require('../dist/core/commentExpand.js');
const { drainJob } = require('../dist/core/phase2.js');

const originalExpanders = {
  openCommentsTab: commentExpand.openCommentsTab,
  findCommentPanelScope: commentExpand.findCommentPanelScope,
  scrollCommentPanel: commentExpand.scrollCommentPanel,
  findUnclickedReplyExpanders: commentExpand.findUnclickedReplyExpanders,
  clickReplyExpander: commentExpand.clickReplyExpander,
};

test.afterEach(() => {
  Object.assign(commentExpand, originalExpanders);
});

function response(url, body, delayMs = 0) {
  return {
    url: () => url,
    json: async () => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return body;
    },
  };
}

function createPage() {
  const page = new EventEmitter();
  page.goto = async () => {};
  page.waitForTimeout = async () => {};
  page.off = page.removeListener.bind(page);
  return page;
}

function createJob() {
  return {
    id: 1,
    search_id: 1,
    video_id: 'video-1',
    video_url: 'https://example.test/video-1',
    comment_count: 100,
    job_type: 'drain',
    status: 'processing',
    worker_id: null,
    claimed_at: null,
    retry_count: 0,
    priority: 0,
    video_payload: {
      id: 'video-1',
      author: { uniqueId: 'author', nickname: 'Author' },
      desc: '',
      createTime: '2026-09-20T00:00:00.000Z',
      scrapedAt: '2026-09-20T00:00:00.000Z',
    },
    result_payload: null,
    last_error: null,
    created_at: new Date('2026-09-20T00:00:00.000Z'),
    done_at: null,
  };
}

test('reply responses do not stop the top-level comment scroll', async () => {
  const page = createPage();
  let scrolls = 0;
  let replyClicks = 0;

  commentExpand.openCommentsTab = async () => {
    page.emit(
      'response',
      response('/api/comment/list/?cursor=0', {
        comments: [{ cid: 'root-1', reply_id: '0', text: 'first root' }],
        has_more: 1,
      })
    );
    await new Promise(setImmediate);
    return true;
  };
  commentExpand.findCommentPanelScope = async () => null;
  commentExpand.scrollCommentPanel = async () => {
    scrolls++;
    if (scrolls === 4) {
      page.emit(
        'response',
        response('/api/comment/list/?cursor=1', {
          comments: [{ cid: 'root-2', reply_id: '0', text: 'last root' }],
          has_more: 0,
        })
      );
      await new Promise(setImmediate);
    }
  };
  commentExpand.findUnclickedReplyExpanders = async () =>
    replyClicks < 6 ? [{ markerId: 'a' }, { markerId: 'b' }, { markerId: 'c' }] : [];
  commentExpand.clickReplyExpander = async () => {
    replyClicks++;
    page.emit(
      'response',
      response('/api/comment/list/reply/?cursor=0', {
        comments: [{ cid: 'root-1', reply_id: '0', text: 'duplicate' }],
        has_more: 1,
      })
    );
    await new Promise(setImmediate);
    return true;
  };

  const outcome = await drainJob(page, createJob());

  assert.equal(outcome.ok, true);
  assert.equal(scrolls, 4);
  assert.equal(outcome.result.comments.length, 2);
});

test('drainJob waits for pending response bodies before serializing replies', async () => {
  const page = createPage();
  let candidatesRead = 0;

  commentExpand.openCommentsTab = async () => {
    page.emit(
      'response',
      response('/api/comment/list/?cursor=0', {
        comments: [{ cid: 'root-1', reply_id: '0', text: 'root' }],
        has_more: 0,
      })
    );
    await new Promise(setImmediate);
    return true;
  };
  commentExpand.findCommentPanelScope = async () => null;
  commentExpand.scrollCommentPanel = async () => {};
  commentExpand.findUnclickedReplyExpanders = async () =>
    candidatesRead++ === 0 ? [{ markerId: 'reply-button' }] : [];
  commentExpand.clickReplyExpander = async () => {
    page.emit(
      'response',
      response(
        '/api/comment/list/reply/?cursor=0',
        {
          comments: [{ cid: 'reply-1', reply_id: 'root-1', text: 'delayed reply' }],
          has_more: 0,
        },
        20
      )
    );
    return true;
  };

  const outcome = await drainJob(page, createJob());

  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.comments[0].replies.length, 1);
  assert.equal(outcome.result.comments[0].replies[0].id, 'reply-1');
});
