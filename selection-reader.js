// Injected into the page with chrome.scripting, so it must stay self-contained.
// Returns the selected text with headings, lists, bold, links, code and tables as Markdown.
export function readSelectionAsMarkdown() {
  const selection = window.getSelection();
  const plainText = selection?.toString().trim() || "";
  if (!plainText || selection.rangeCount === 0) {
    return plainText;
  }

  const range = selection.getRangeAt(0);

  const renderText = (node, raw) => {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    const text = node.data.slice(start, end);
    if (raw) {
      return text;
    }

    const keepsLineBreaks = getComputedStyle(node.parentElement).whiteSpace.startsWith("pre");
    return keepsLineBreaks ? text.replace(/[^\S\n]+/g, " ") : text.replace(/\s+/g, " ");
  };

  const renderChildren = (element, context) =>
    Array.from(element.childNodes, (child) => render(child, context)).join("");

  const asBlock = (text) => (text.trim() ? `\n\n${text.trim()}\n\n` : "");

  const renderList = (list, context) => {
    let number = list.tagName === "OL" ? list.start : 0;
    const items = [];

    for (const child of list.children) {
      const marker = list.tagName === "OL" ? `${number}. ` : "- ";
      if (child.tagName === "LI") {
        number += 1;
      }

      const content = render(child, context).trim();
      if (!content) {
        continue;
      }

      // Cards are often marked up as lists; a bullet before a heading breaks both.
      if (child.tagName !== "LI" || child.querySelector("h1, h2, h3, h4, h5, h6")) {
        items.push(`\n${content}\n`);
        continue;
      }

      const indent = " ".repeat(marker.length);
      items.push(marker + content.replace(/\n{2,}/g, "\n").replace(/\n/g, `\n${indent}`));
    }

    return asBlock(items.join("\n"));
  };

  const renderTable = (table, context) => {
    const rows = [];

    for (const row of table.rows) {
      const cells = Array.from(row.cells, (cell) =>
        render(cell, context).trim().replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|"));
      if (cells.some(Boolean)) {
        rows.push(cells);
      }
    }

    // One-column and one-row tables are usually page layout, not data.
    if (rows.length < 2 || rows[0].length < 2) {
      return asBlock(renderChildren(table, context));
    }

    const lines = rows.map((cells) => `| ${cells.join(" | ")} |`);
    lines.splice(1, 0, `|${" --- |".repeat(rows[0].length)}`);
    return asBlock(lines.join("\n"));
  };

  function render(node, context) {
    if (!range.intersectsNode(node)) {
      return "";
    }

    if (node.nodeType === Node.TEXT_NODE) {
      return renderText(node, context.raw);
    }

    if (node.nodeType !== Node.ELEMENT_NODE || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/i.test(node.tagName)) {
      return "";
    }

    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.userSelect === "none") {
      return "";
    }

    if (node.tagName === "BR") {
      return "\n";
    }

    const isInline = style.display.startsWith("inline") || style.display === "contents";

    if (context.raw) {
      const text = renderChildren(node, context);
      return isInline || text.endsWith("\n") ? text : `${text}\n`;
    }

    if (node.tagName === "PRE") {
      const code = renderChildren(node, { ...context, raw: true }).replace(/^\n+|\s+$/g, "");
      return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "";
    }

    if (node.tagName === "UL" || node.tagName === "OL") {
      return renderList(node, context);
    }

    if (node.tagName === "TABLE") {
      return renderTable(node, context);
    }

    if (/^H[1-6]$/.test(node.tagName)) {
      const text = renderChildren(node, { ...context, bold: true }).trim().replace(/\s+/g, " ");
      return text ? `\n\n${"#".repeat(Number(node.tagName[1]))} ${text}\n\n` : "";
    }

    if ((node.tagName === "B" || node.tagName === "STRONG") && !context.bold) {
      const text = renderChildren(node, { ...context, bold: true });
      const [, before, content, after] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
      const marked = content && !content.includes("\n") ? `${before}**${content}**${after}` : text;
      return isInline ? marked : asBlock(marked);
    }

    const text = renderChildren(node, context);

    // Links within the page (footnotes, heading anchors) are useless in a chat.
    if (node.tagName === "A" && /^https?:/.test(node.href) && node.href.split("#")[0] !== location.href.split("#")[0]) {
      const [, before, content, after] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
      if (content && !content.includes("\n")) {
        const url = node.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
        const link = `${before}[${content}](${url})${after}`;
        return isInline ? link : asBlock(link);
      }
    }

    return isInline ? text : asBlock(text);
  }

  let root = range.commonAncestorContainer;
  if (root.nodeType !== Node.ELEMENT_NODE) {
    root = root.parentElement;
  }

  // Inside a code block the browser text already has the right line breaks.
  if (!root || root.closest("pre")) {
    return plainText;
  }

  let markdown;
  if (/^(TABLE|THEAD|TBODY|TFOOT|TR)$/.test(root.tagName)) {
    markdown = render(root.closest("table"), {});
  } else if (/^(UL|OL)$/.test(root.tagName)) {
    markdown = render(root, {});
  } else {
    markdown = renderChildren(root, {});
  }

  markdown = markdown
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n (?=\S)/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Form fields and shadow DOM are not reachable this way: never lose text.
  const countLetters = (text) => (text.replace(/\]\(https?:[^)\s]*\)/g, "").match(/\p{L}/gu) || []).length;
  return countLetters(markdown) >= countLetters(plainText) * 0.95 ? markdown || plainText : plainText;
}
