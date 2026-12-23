import test from "node:test";
import assert from "node:assert/strict";

import { buildPageOrLinkPrompt, buildTextPrompt, getPageTextWithNote } from "../context-prompts.js";

test("page prompt asks to open the link and names the page", () => {
  const prompt = buildPageOrLinkPrompt("summary", "https://example.com/page", "Example Page");

  assert.match(prompt, /^Сделай саммари/);
  assert.match(prompt, /Открой страницу по ссылке.*https:\/\/example\.com\/page\nЗаголовок страницы: Example Page/);
});

test("link prompt has no title line", () => {
  const prompt = buildPageOrLinkPrompt("factcheck", "https://example.com/link");

  assert.match(prompt, /Проведи фактчекинг/);
  assert.match(prompt, /📌 Статус/);
  assert.match(prompt, /Открой страницу по ссылке.*https:\/\/example\.com\/link/);
  assert.doesNotMatch(prompt, /Заголовок страницы:/);
});

test("unknown action gives no prompt", () => {
  assert.equal(buildPageOrLinkPrompt("nope", "https://example.com"), null);
});

test("buildTextPrompt wraps the selected text", () => {
  assert.match(buildTextPrompt("translate", "Hello"), /^Переведи на русский[\s\S]*<текст>\nHello\n<\/текст>$/);
});

test("getPageTextWithNote tells about truncation only when it happened", () => {
  assert.equal(getPageTextWithNote({ text: "abc", wasTruncated: false }), "abc");
  assert.equal(getPageTextWithNote({ text: "" }), "");
  assert.match(
    getPageTextWithNote({ text: "abc", wasTruncated: true, returnedTextLength: 3, textLength: 9 }),
    /^abc\n\n\[Текст страницы обрезан: передано 3 из 9 символов/
  );
});
