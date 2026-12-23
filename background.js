import {
  buildCustomCommandPrompt,
  getCustomCommandSourceContext
} from "./custom-commands.js";
import { appendDiagnosticsLog, getDiagnosticStatusTitle } from "./diagnostics.js";
import { insertTextIntoPage } from "./insertion.js";
import { extractVisiblePageText } from "./page-extractor.js";
import { buildPageOrLinkPrompt, getPageTextWithNote } from "./context-prompts.js";
import { buildMenuDescriptors } from "./menus.js";
import { DEFAULT_SETTINGS } from "./settings.js";
import { LOCAL_SETTINGS_KEYS, SYNC_SETTINGS_KEYS, loadSettingsFromStorage } from "./settings-storage.js";
import {
  QUICK_DEFAULT_MENU_ID,
  CONTEXT_ACTIONS_BY_ID,
  CONTEXT_ACTIONS_QWEN_BY_ID,
  CONTEXT_ACTIONS_GROK_BY_ID,
  CONTEXT_ACTIONS_DEEPSEEK_BY_ID,
  SERVICES_BY_ID,
  SPECIAL_ACTIONS_BY_ID,
  YOUTUBE_MENU_ID_PREFIX,
  YOUTUBE_MENU_IDS
} from "./services.js";
import { normalizeYouTubeUrl } from "./youtube.js";
import { getYouTubeTemplateById, renderYouTubeTemplate } from "./youtube-templates.js";

const ACTION_DEFAULT_TITLE = "Send to AI";
const STATUS_CLEAR_DELAY_MS = 5000;
const PAGE_TEXT_MAX_LENGTH = 30000;

function queryTabs(queryInfo) {
  return new Promise((resolve, reject) => {
    chrome.tabs.query(queryInfo, (tabs) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      resolve(tabs || []);
    });
  });
}

function updateWindow(windowId, updateInfo) {
  return new Promise((resolve, reject) => {
    chrome.windows.update(windowId, updateInfo, (window) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      resolve(window);
    });
  });
}

function createTab(createProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create(createProperties, (tab) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      resolve(tab);
    });
  });
}

function createWindow(createData) {
  return new Promise((resolve, reject) => {
    chrome.windows.create(createData, (window) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      resolve(window);
    });
  });
}

function removeAllMenus() {
  return new Promise((resolve, reject) => {
    chrome.contextMenus.removeAll(() => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      resolve();
    });
  });
}

function executeScript(tabId, text, profile) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(
      {
        target: { tabId },
        func: insertTextIntoPage,
        args: [text, profile || {}]
      },
      (results) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }

        resolve(results?.[0]?.result || { status: "unknown" });
      }
    );
  });
}

function executePageExtraction(tabId) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(
      {
        target: { tabId },
        func: extractVisiblePageText,
        args: [{ maxTextLength: PAGE_TEXT_MAX_LENGTH }]
      },
      (results) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }

        resolve(results?.[0]?.result || { status: "empty", text: "" });
      }
    );
  });
}

function readSelectionFromPage() {
  return window.getSelection()?.toString().trim() || "";
}

// Chrome strips line breaks from info.selectionText, so the selection is read
// from the page; the menu text stays as a fallback where scripts are forbidden.
async function getSelectionWithLineBreaks(info, tab) {
  if (!info.selectionText || !tab?.id) {
    return info.selectionText;
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [info.frameId || 0] },
      func: readSelectionFromPage
    });
    return results?.[0]?.result || info.selectionText;
  } catch (error) {
    console.warn("Selection read failed:", error.message);
    return info.selectionText;
  }
}

async function loadSettings() {
  try {
    return await loadSettingsFromStorage();
  } catch (error) {
    console.warn("settings storage read error:", error.message);
    return DEFAULT_SETTINGS;
  }
}

function safeCreateContextMenu(options) {
  chrome.contextMenus.create(options, () => {
    if (chrome.runtime.lastError) {
      console.warn(`contextMenus.create error for ${options.id}:`, chrome.runtime.lastError.message);
    }
  });
}

async function rebuildContextMenus() {
  const settings = await loadSettings();

  try {
    await removeAllMenus();
  } catch (error) {
    console.warn("contextMenus.removeAll error:", error.message);
  }

  for (const descriptor of buildMenuDescriptors(settings)) {
    safeCreateContextMenu(descriptor);
  }
}

function pickMostRecentTab(tabs) {
  return [...tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

function clearActionStatus() {
  chrome.action.setBadgeText({ text: "" });
  chrome.action.setTitle({ title: ACTION_DEFAULT_TITLE });
}

function getActionStatusTitle(result) {
  if (result.status === "success") {
    return "Текст успешно вставлен";
  }

  if (result.status === "unsupported_link") {
    return "Команда доступна только для ссылок YouTube";
  }

  if (result.status === "page_text_empty") {
    return "Не удалось извлечь текст страницы";
  }

  if (result.status === "input_not_found") {
    return "Страница открылась, но поле ввода не найдено";
  }

  if (result.status === "insert_failed") {
    return "Поле найдено, но вставка не удалась";
  }

  return getDiagnosticStatusTitle(result.status);
}

function showActionStatus(result) {
  const isSuccess = result.status === "success";
  const badgeText = isSuccess ? "OK" : "ERR";
  const badgeColor = isSuccess ? "#166534" : "#b91c1c";
  const title = getActionStatusTitle(result);

  chrome.action.setBadgeBackgroundColor({ color: badgeColor });
  chrome.action.setBadgeText({ text: badgeText });
  chrome.action.setTitle({ title });

  setTimeout(clearActionStatus, STATUS_CLEAR_DELAY_MS);
}

async function logDiagnosticIfNeeded(result, context = {}) {
  if (!result || result.status === "success") {
    return;
  }

  try {
    await appendDiagnosticsLog({
      status: result.status || "unknown",
      serviceId: context.service?.id || context.serviceId || "",
      serviceTitle: context.service?.title || context.serviceTitle || "",
      actionId: context.actionId || "",
      actionTitle: context.actionTitle || "",
      selector: result.selector || "",
      tagName: result.tagName || "",
      url: result.url || context.url || "",
      message: context.message || getActionStatusTitle(result),
      details: {
        method: result.method || "",
        elapsedMs: result.elapsedMs || 0,
        expectedLength: result.expectedLength || 0,
        actualLength: result.actualLength || 0,
        attemptedSelectors: result.attemptedSelectors || [],
        timeoutMs: result.timeoutMs || 0
      }
    });
  } catch (error) {
    console.warn("Diagnostics log failed:", error.message);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let finished = false;

    const finish = () => {
      if (finished) {
        return;
      }

      finished = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };

    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") {
        return;
      }

      finish();
    };

    chrome.tabs.onUpdated.addListener(listener);

    // Tab may already have reached "complete" before the listener was attached
    // (e.g. fast/cached load). Check its current status to avoid the full timeout.
    chrome.tabs.get(tabId, (tab) => {
      if (finished) {
        return;
      }

      if (chrome.runtime.lastError) {
        finish();
        return;
      }

      if (tab && tab.status === "complete") {
        finish();
      }
    });

    setTimeout(finish, timeoutMs);
  });
}

async function openAndInsertText(service, text) {
  const tabs = await queryTabs({ url: service.urlPattern });
  let newTab;

  if (tabs.length > 0) {
    // A new chat next to the open one: the old conversation must not affect the
    // answer, and an unsent draft must not be erased.
    const { windowId } = pickMostRecentTab(tabs);
    newTab = await createTab({ url: service.newUrl, windowId, active: true });
    await updateWindow(windowId, { focused: true });
  } else {
    const newWindow = await createWindow({
      url: service.newUrl,
      type: "popup",
      width: 1200,
      height: 800
    });
    newTab = newWindow?.tabs?.[0];
  }

  if (!newTab?.id) {
    return { status: "tab_unavailable" };
  }

  await waitForTabComplete(newTab.id);

  const delayMs = Number(service.profile?.delayMs) > 0 ? Number(service.profile.delayMs) : 0;
  if (delayMs > 0) {
    await delay(delayMs);
  }

  return executeScript(newTab.id, text, service.profile);
}

async function runServiceAction(service, text, context = {}) {
  try {
    const result = await openAndInsertText(service, text);
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, { ...context, service });
    return result;
  } catch (error) {
    console.warn("Service action failed:", error.message);
    const result = { status: "error", message: error.message };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, { ...context, service, message: error.message });
    return result;
  }
}

function resolveYouTubeTemplateId(menuItemId) {
  if (menuItemId === YOUTUBE_MENU_IDS.article) {
    return "article";
  }

  if (menuItemId === YOUTUBE_MENU_IDS.summary) {
    return "summary";
  }

  if (typeof menuItemId === "string" && menuItemId.startsWith(YOUTUBE_MENU_ID_PREFIX)) {
    return menuItemId.slice(YOUTUBE_MENU_ID_PREFIX.length);
  }

  return null;
}

async function handleYouTubeTemplateAction(linkUrl, templateId, settings) {
  const cleanUrl = normalizeYouTubeUrl(linkUrl);
  if (!cleanUrl) {
    const result = { status: "unsupported_link" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: `youtube:${templateId}`,
      actionTitle: "YouTube command",
      url: linkUrl
    });
    return;
  }

  const template = getYouTubeTemplateById(settings.youtubeTemplates, templateId);
  if (!template || template.enabled === false) {
    const result = { status: "command_invalid" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: `youtube:${templateId}`,
      actionTitle: "YouTube command",
      url: cleanUrl
    });
    return;
  }

  const targetService = SERVICES_BY_ID[template.serviceId];
  if (!targetService || settings.enabledServices[targetService.id] === false) {
    const result = { status: targetService ? "service_disabled" : "service_not_found" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: `youtube:${template.id}`,
      actionTitle: template.title,
      serviceId: template.serviceId,
      serviceTitle: targetService?.title || "",
      url: cleanUrl
    });
    return;
  }

  const textToInsert = renderYouTubeTemplate(template, { youtubeUrl: cleanUrl });
  if (!textToInsert) {
    const result = { status: "command_invalid" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: `youtube:${template.id}`,
      actionTitle: template.title,
      service: targetService,
      url: cleanUrl
    });
    return;
  }

  await runServiceAction(targetService, textToInsert, {
    actionId: `youtube:${template.id}`,
    actionTitle: template.title,
    url: cleanUrl
  });
}

async function readPageTextForPrompt(tab) {
  if (!tab?.id) {
    return "";
  }

  try {
    return getPageTextWithNote(await executePageExtraction(tab.id));
  } catch (error) {
    // Some pages forbid scripts; the prompt then asks to open the link instead.
    console.warn("Page text extraction failed:", error.message);
    return "";
  }
}

async function handleContextAction(action, info, tab) {
  const sourceUrl = action.contextType === "page"
    ? info.pageUrl || tab?.url || ""
    : info.linkUrl || tab?.url || "";

  if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) {
    const result = { status: "unsupported_link" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: action.id,
      actionTitle: action.title,
      url: sourceUrl
    });
    return;
  }

  const targetService = SERVICES_BY_ID[action.serviceId];
  if (!targetService) {
    const result = { status: "service_not_found" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: action.id,
      actionTitle: action.title,
      serviceId: action.serviceId,
      url: sourceUrl
    });
    return;
  }

  const pageSource = action.contextType === "page"
    ? { title: tab?.title || "", pageText: await readPageTextForPrompt(tab) }
    : {};
  const textToInsert = buildPageOrLinkPrompt(action.contextType, action.actionType, sourceUrl, pageSource);
  if (!textToInsert) {
    const result = { status: "command_invalid" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: action.id,
      actionTitle: action.title,
      service: targetService,
      url: sourceUrl
    });
    return;
  }

  await runServiceAction(targetService, textToInsert, {
    actionId: action.id,
    actionTitle: action.title,
    url: sourceUrl
  });
}

async function buildExtraCustomCommandContext(command, tab) {
  if (command.contextType !== "page_text") {
    return {};
  }

  if (!tab?.id) {
    return { pageText: "" };
  }

  try {
    const result = await executePageExtraction(tab.id);
    if (!result.text) {
      showActionStatus({ status: "page_text_empty" });
      return null;
    }

    return {
      pageText: getPageTextWithNote(result),
      selection: result.selection || "",
      url: result.url || tab.url || "",
      title: result.title || tab.title || ""
    };
  } catch (error) {
    console.warn("Page text extraction failed:", error.message);
    showActionStatus({ status: "page_text_empty" });
    return null;
  }
}

async function handleCustomCommand(command, settings, info, tab) {
  const targetService = SERVICES_BY_ID[command.serviceId];
  if (!targetService || settings.enabledServices[targetService.id] === false) {
    const result = { status: targetService ? "service_disabled" : "service_not_found" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: command.id,
      actionTitle: command.title,
      serviceId: command.serviceId,
      serviceTitle: targetService?.title || "",
      url: info.pageUrl || tab?.url || ""
    });
    return;
  }

  const extraContext = await buildExtraCustomCommandContext(command, tab);
  if (extraContext === null) {
    await logDiagnosticIfNeeded({ status: "page_text_empty" }, {
      actionId: command.id,
      actionTitle: command.title,
      service: targetService,
      url: info.pageUrl || tab?.url || ""
    });
    return;
  }

  const sourceContext = getCustomCommandSourceContext(command, info, tab, {
    ...extraContext,
    service: targetService.title
  });
  const textToInsert = buildCustomCommandPrompt(command, sourceContext);

  if (!textToInsert) {
    const result = { status: "command_invalid" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: command.id,
      actionTitle: command.title,
      service: targetService,
      url: sourceContext.url
    });
    return;
  }

  await runServiceAction(targetService, textToInsert, {
    actionId: command.id,
    actionTitle: command.title,
    url: sourceContext.url
  });
}

chrome.runtime.onInstalled.addListener(() => {
  rebuildContextMenus();
  clearActionStatus();
});

chrome.runtime.onStartup.addListener(() => {
  rebuildContextMenus();
  clearActionStatus();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  // Sync settings drive context menus; local settings (templates, custom
  // commands) also end up in menu labels, so both areas are watched.
  const watchedKeys = areaName === "local" ? LOCAL_SETTINGS_KEYS : SYNC_SETTINGS_KEYS;
  const shouldRebuild = watchedKeys.some((key) => Object.prototype.hasOwnProperty.call(changes, key));

  if (shouldRebuild) {
    rebuildContextMenus();
  }
});

chrome.contextMenus.onClicked.addListener(async (clickInfo, tab) => {
  const info = { ...clickInfo, selectionText: await getSelectionWithLineBreaks(clickInfo, tab) };
  const settings = await loadSettings();
  const customCommand = settings.customCommands.find((command) => command.id === info.menuItemId);
  if (customCommand) {
    await handleCustomCommand(customCommand, settings, info, tab);
    return;
  }

  const contextAction = CONTEXT_ACTIONS_BY_ID[info.menuItemId] || CONTEXT_ACTIONS_QWEN_BY_ID[info.menuItemId] || CONTEXT_ACTIONS_GROK_BY_ID[info.menuItemId] || CONTEXT_ACTIONS_DEEPSEEK_BY_ID[info.menuItemId];
  if (contextAction) {
    await handleContextAction(contextAction, info, tab);
    return;
  }

  const youtubeTemplateId = resolveYouTubeTemplateId(info.menuItemId);
  if (youtubeTemplateId) {
    await handleYouTubeTemplateAction(info.linkUrl || "", youtubeTemplateId, settings);
    return;
  }

  if (!info.selectionText) {
    return;
  }

  if (info.menuItemId === QUICK_DEFAULT_MENU_ID) {
    if (!settings.defaultServiceId) {
      return;
    }

    const defaultService = SERVICES_BY_ID[settings.defaultServiceId];
    if (!defaultService || settings.enabledServices[defaultService.id] === false) {
      return;
    }

    await runServiceAction(defaultService, info.selectionText, {
      actionId: QUICK_DEFAULT_MENU_ID,
      actionTitle: "Отправить в сервис по умолчанию",
      url: info.pageUrl || tab?.url || ""
    });
    return;
  }

  const directService = SERVICES_BY_ID[info.menuItemId];
  if (directService) {
    if (settings.enabledServices[directService.id] === false) {
      return;
    }

    await runServiceAction(directService, info.selectionText, {
      actionId: directService.id,
      actionTitle: directService.title,
      url: info.pageUrl || tab?.url || ""
    });
    return;
  }

  const specialAction = SPECIAL_ACTIONS_BY_ID[info.menuItemId];
  if (!specialAction) {
    return;
  }

  const targetService = SERVICES_BY_ID[specialAction.serviceId];
  if (!targetService || settings.enabledServices[targetService.id] === false) {
    const result = { status: targetService ? "service_disabled" : "service_not_found" };
    showActionStatus(result);
    await logDiagnosticIfNeeded(result, {
      actionId: specialAction.id,
      actionTitle: specialAction.title,
      serviceId: specialAction.serviceId,
      serviceTitle: targetService?.title || "",
      url: info.pageUrl || tab?.url || ""
    });
    return;
  }

  await runServiceAction(targetService, specialAction.transformText(info.selectionText), {
    actionId: specialAction.id,
    actionTitle: specialAction.title,
    url: info.pageUrl || tab?.url || ""
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "runServiceAction") {
    return false;
  }

  const service = SERVICES_BY_ID[message.serviceId];
  if (!service || typeof message.text !== "string" || message.text.trim().length === 0) {
    sendResponse({ status: "error" });
    return false;
  }

  runServiceAction(service, message.text, {
    actionId: "popup",
    actionTitle: "Popup quick send",
    url: sender?.tab?.url || ""
  })
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.warn("Popup service action failed:", error.message);
      sendResponse({ status: "error" });
    });

  return true;
});
