import test from "node:test";
import assert from "node:assert/strict";

import { buildPageOrLinkPrompt, buildTextPrompt, getPageTextWithNote } from "../context-prompts.js";

test("page prompt carries the page text, title and url", () => {
  const prompt = buildPageOrLinkPrompt("page", "summary", "https://example.com/page", {
    title: "Example Page",
    pageText: "Первый абзац.\nВторой абзац."
  });

  assert.match(prompt, /^Сделай саммари/);
  assert.match(prompt, /Источник: https:\/\/example\.com\/page\nЗаголовок: Example Page/);
  assert.match(prompt, /<текст>\nПервый абзац\.\nВторой абзац\.\n<\/текст>$/);
  assert.doesNotMatch(prompt, /Открой страницу/);
});

test("prompt without page text asks to open the link", () => {
  const prompt = buildPageOrLinkPrompt("link", "factcheck", "https://example.com/link");

  assert.match(prompt, /Проведи фактчекинг/);
  assert.match(prompt, /📌 Статус/);
  assert.match(prompt, /Открой страницу по ссылке.*https:\/\/example\.com\/link/);
  assert.doesNotMatch(prompt, /<текст>|Заголовок:/);
});

test("unknown action gives no prompt", () => {
  assert.equal(buildPageOrLinkPrompt("page", "nope", "https://example.com"), null);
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
