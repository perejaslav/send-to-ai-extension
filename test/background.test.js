import test from "node:test";
import assert from "node:assert/strict";

const calls = [];
const inserted = [];
let onClicked;
let openTabs = [];
let extraction;
let pageSelection;

const event = { addListener() {}, removeListener() {} };
const area = { get: (keys, cb) => (cb ? cb({}) : Promise.resolve({})), set: (v, cb) => (cb ? cb() : Promise.resolve()), remove: (k, cb) => (cb ? cb() : Promise.resolve()) };

globalThis.chrome = {
  runtime: { onInstalled: event, onStartup: event, onMessage: event },
  storage: { onChanged: event, sync: area, local: area },
  contextMenus: { onClicked: { addListener: (fn) => { onClicked = fn; } } },
  action: { setBadgeText() {}, setTitle() {}, setBadgeBackgroundColor() {} },
  windows: {
    update: (id, info, cb) => cb({ id }),
    create: (info, cb) => { calls.push(["window", info.url]); cb({ tabs: [{ id: 50 }] }); }
  },
  tabs: {
    onUpdated: event,
    query: (info, cb) => cb(openTabs),
    get: (id, cb) => cb({ id, status: "complete" }),
    create: (props, cb) => { calls.push(["tab", props.url, props.windowId]); cb({ id: 60 }); }
  },
  scripting: {
    executeScript: ({ target, func, args }, cb) => {
      if (func.name === "readSelectionFromPage") {
        return pageSelection === null
          ? Promise.reject(new Error("Cannot access page"))
          : Promise.resolve([{ result: pageSelection }]);
      }
      if (func.name === "extractVisiblePageText") {
        cb([{ result: extraction }]);
        return;
      }
      inserted.push({ tabId: target.tabId, text: args[0] });
      cb([{ result: { status: "success" } }]);
    }
  }
};

await import("../background.js");

const sourceTab = { id: 1, title: "Открытая страница", url: "https://example.com/" };

test.beforeEach(() => {
  calls.length = 0;
  inserted.length = 0;
  openTabs = [];
  extraction = { status: "success", text: "Текст страницы", wasTruncated: false };
});

test("page command sends page text in a new chat and leaves the open chat alone", async () => {
  openTabs = [{ id: 7, windowId: 3, lastAccessed: 1 }];
  await onClicked({ menuItemId: "pageSummaryInChatGPT", pageUrl: sourceTab.url }, sourceTab);

  assert.deepEqual(calls, [["tab", "https://chatgpt.com/", 3]]);
  assert.equal(inserted[0].tabId, 60);
  assert.match(inserted[0].text, /<текст>\nТекст страницы\n<\/текст>/);
});

test("page command falls back to the link when the text is unavailable", async () => {
  extraction = { status: "empty", text: "" };
  await onClicked({ menuItemId: "pageSummaryInChatGPT", pageUrl: sourceTab.url }, sourceTab);

  assert.deepEqual(calls, [["window", "https://chatgpt.com/"]]);
  assert.match(inserted[0].text, /Открой страницу по ссылке/);
});

test("link command does not use the title or text of the open page", async () => {
  await onClicked({ menuItemId: "linkSummaryInChatGPT", linkUrl: "https://other.example/a" }, sourceTab);

  assert.match(inserted[0].text, /https:\/\/other\.example\/a/);
  assert.doesNotMatch(inserted[0].text, /Открытая страница|Текст страницы/);
});

test("selected text keeps its line breaks", async () => {
  pageSelection = "Первый абзац\n\nВторой абзац";
  const info = { selectionText: "Первый абзац Второй абзац", pageUrl: sourceTab.url };

  await onClicked({ ...info, menuItemId: "sendToDeepSeek" }, sourceTab);
  assert.equal(inserted[0].text, pageSelection);

  await onClicked({ ...info, menuItemId: "summarizeInChatGPT" }, sourceTab);
  assert.match(inserted[1].text, /<текст>\nПервый абзац\n\nВторой абзац\n<\/текст>/);
});

test("selected text falls back to the menu text when the page is not readable", async () => {
  pageSelection = null;
  await onClicked({ menuItemId: "sendToDeepSeek", selectionText: "Из меню", pageUrl: sourceTab.url }, sourceTab);

  assert.equal(inserted[0].text, "Из меню");
});
