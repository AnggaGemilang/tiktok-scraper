const test = require('node:test');
const assert = require('node:assert/strict');

const { openCommentsTab } = require('../dist/core/commentExpand.js');

function invisibleLocator() {
  return {
    first() {
      return this;
    },
    filter() {
      return this;
    },
    count: async () => 0,
    nth() {
      return this;
    },
    isVisible: async () => false,
    waitFor: async () => {
      throw new Error('not visible');
    },
  };
}

function clickableLocator() {
  return {
    count: async () => 1,
    nth() {
      return this;
    },
    isVisible: async () => true,
    scrollIntoViewIfNeeded: async () => {},
    click: async () => {},
  };
}

test('openCommentsTab returns false when a click produces no comment-ready signal', async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  let roleCalls = 0;
  const page = {
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    waitForResponse: async () => {
      throw new Error('comment request never arrived');
    },
    locator: () => invisibleLocator(),
    getByRole: () => (++roleCalls === 1 ? clickableLocator() : invisibleLocator()),
    getByText: () => invisibleLocator(),
  };

  let opened;
  try {
    opened = await openCommentsTab(page);
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(opened, false);
});
