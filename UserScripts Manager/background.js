// background.js

let isDebugMode = false;

// Initialize debug mode state
chrome.storage.local.get('debugMode', (data) => {
    isDebugMode = !!data.debugMode;
});

// Custom logger for background.js
function debugLog(...args) {
    if (isDebugMode) {
        console.log('[Userscript Manager]', ...args);
    }
}

function wildcardToRegex(pattern) {
    const regexString = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${regexString}$`);
}

function getScriptWorld(code) {
    const match = code.match(/\/\/\s*@inject-into\s+(content|page)/i);
    const mode = match ? match[1].toLowerCase() : 'page';
    return mode === 'content' ? 'USER_SCRIPT' : 'MAIN';
}

// Opt-in directive: re-run the script when an in-page (SPA) navigation enters its @match URLs, and unload it when one leaves them
function hasSpaNavigation(code) {
    return /\/\/\s*@run-on-spa-navigation\b/i.test(code);
}

// Scripts with this grant get urlchange events and handle URL changes themselves. An in-page navigation that enters their
// @match URLs runs them only if they aren't already running in the page, and they're never unloaded.
function hasUrlChangeGrant(script) {
    return !!(script.grants && script.grants.includes('window.onurlchange'));
}

// Helper files injected before a script's own code (spa-runtime.js and urlchange.js). They're injected as code, not as
// files, because Chrome injects a given file only once per page, even when scripts in both worlds list it.
let helperCodePromise = null;
function getHelperCode() {
    if (!helperCodePromise) {
        const load = (file) => fetch(chrome.runtime.getURL(file))
            .then(response => response.text())
            .then(text => `${text}\n//# sourceURL=userscript-manager/${file}`);
        helperCodePromise = Promise.all([load('spa-runtime.js'), load('urlchange.js')])
            .then(([spaRuntime, urlchange]) => ({ spaRuntime, urlchange }))
            .catch(error => {
                helperCodePromise = null; // Try again next time
                throw error;
            });
    }
    return helperCodePromise;
}

async function updateRegisteredScripts() {
    try {
        if (chrome.userScripts.configureWorld) {
            chrome.userScripts.configureWorld({
                csp: "script-src 'self' 'unsafe-eval' 'unsafe-inline'; object-src 'self'"
            });
        }

        const { scripts = [] } = await chrome.storage.local.get('scripts');
        const enabledScripts = scripts.filter(s => s.enabled);
        const helperCode = await getHelperCode();

        await chrome.userScripts.unregister();

        const scriptsToRegister = enabledScripts.map(script => {
            let combinedCode = "";

            // --- DEBUG INJECTION ---
            // If debug mode is on, inject a console.log into the webpage so you know the script ran.
            if (isDebugMode) {
                combinedCode += `console.log("[Userscript Manager] Running script: ${script.name.replace(/"/g, '\\"')}");\n\n`;
            }

            if (script.requireCodes && script.requireCodes.length > 0) {
                script.requireCodes.forEach(reqCode => {
                    combinedCode += reqCode + "\n\n";
                });
            }

            if (script.grants && script.grants.length > 0 && !script.grants.includes('none')) {
                combinedCode += `
                    window.GM_addStyle = function(css) {
                        const style = document.createElement('style');
                        style.textContent = css;
                        (document.head || document.documentElement).appendChild(style);
                    };
                    window.GM_info = { script: { name: "${script.name.replace(/"/g, '\\"')}" } };
                \n\n`;
            }

            combinedCode += script.code;

            // Helper code injected before the script's own code
            const helpers = [];
            if (hasUrlChangeGrant(script)) {
                // Runs once per page: a copy started by a later in-page navigation skips itself if the script is already running
                helpers.push({ code: helperCode.urlchange });
                const loadedScripts = `globalThis[Symbol.for('userscript-manager.loaded')]`;
                const id = JSON.stringify(script.id);
                combinedCode = `userscriptManagerOnce: {\nif (${loadedScripts}?.has(${id})) break userscriptManagerOnce;\n(${loadedScripts} ??= new Set()).add(${id});\n${combinedCode}\n}`;
            } else if (hasSpaNavigation(script.code)) {
                // The block keeps top-level const, let and class declarations from clashing when the script runs again in the same page,
                // and its label lets a copy skip itself when start() says another copy is already running.
                // spa-runtime.js identifies the script's calls by the source name. "0" marks the copy that runs on a normal page load.
                helpers.push({ code: helperCode.spaRuntime });
                combinedCode = `userscriptManagerSpa: {\nif (globalThis[Symbol.for('userscript-manager.spa')]?.start() === false) break userscriptManagerSpa;\n${combinedCode}\n}\n//# sourceURL=userscript-manager-spa/${script.id}/0.js`;
            }

            return {
                id: script.id,
                matches: script.matches,
                js: [...helpers, { code: combinedCode }],
                world: getScriptWorld(script.code),
                runAt: script.runAt || 'document_idle'
            };
        });

        if (scriptsToRegister.length > 0) {
            await chrome.userScripts.register(scriptsToRegister);
        }
        
        // Log to extension background console
        debugLog(`Registered ${scriptsToRegister.length} scripts.`);
    } catch (error) {
        console.error('[Userscript Manager] Error updating scripts:', error);
    }
}

// Listen for changes to scripts OR the debugMode toggle
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
        if (changes.debugMode !== undefined) {
            isDebugMode = changes.debugMode.newValue;
            // Re-register scripts to add/remove the in-page debug console.log
            updateRegisteredScripts();
        }
        if (changes.scripts) {
            updateRegisteredScripts();
        }
    }
});

chrome.runtime.onInstalled.addListener(updateRegisteredScripts);
chrome.runtime.onStartup.addListener(updateRegisteredScripts);

// --- Soft navigation (SPA) support for "// @run-on-spa-navigation" and "// @grant window.onurlchange" ---
// Single-page applications change the URL with history.pushState() without loading a new page, and Chrome only checks
// @match when a page loads. For scripts with the directive, an in-page navigation that enters the script's @match URLs
// runs a new copy of the script, and one that leaves them unloads it through spa-runtime.js.
// Scripts with the grant are run by an in-page navigation only if they aren't already running, and never unloaded.

// Checks a URL against a Chrome match pattern: https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns
function urlMatchesPattern(url, pattern) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    const scheme = parsed.protocol.slice(0, -1);
    if (pattern === '<all_urls>') {
        return ['http', 'https', 'file', 'ftp', 'ws', 'wss'].includes(scheme);
    }
    const parts = pattern.match(/^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)$/i);
    if (!parts) return false;
    const [, patternScheme, patternHostAndPort, patternPath] = parts;

    if (patternScheme === '*' ? !['http', 'https'].includes(scheme) : patternScheme.toLowerCase() !== scheme) {
        return false;
    }

    // Host, with an optional port (a pattern without a port matches any port)
    const portMatch = patternHostAndPort.match(/^(.*):(\d+|\*)$/);
    const patternHost = (portMatch ? portMatch[1] : patternHostAndPort).toLowerCase();
    const host = parsed.hostname.toLowerCase();
    if (patternHost.startsWith('*.')) {
        const baseHost = patternHost.slice(2);
        if (host !== baseHost && !host.endsWith('.' + baseHost)) return false;
    } else if (patternHost !== '*' && host !== patternHost) {
        return false;
    }
    if (portMatch && portMatch[2] !== '*') {
        const defaultPorts = { http: '80', https: '443', ws: '80', wss: '443', ftp: '21' };
        if ((parsed.port || defaultPorts[scheme]) !== portMatch[2]) return false;
    }

    // Path and query string, without the #fragment
    const pathRegex = new RegExp('^' + patternPath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return pathRegex.test(parsed.pathname + parsed.search);
}

// Enabled scripts that soft navigations run, cached until the scripts change: script ID -> whether leaving unloads it
let spaScriptsPromise = null;
function getSpaScripts() {
    if (!spaScriptsPromise) {
        spaScriptsPromise = chrome.storage.local.get('scripts').then(({ scripts = [] }) => new Map(scripts
            .filter(s => s.enabled && (hasSpaNavigation(s.code) || hasUrlChangeGrant(s)))
            .map(s => [s.id, !hasUrlChangeGrant(s)])));
    }
    return spaScriptsPromise;
}

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.scripts) {
        spaScriptsPromise = null;
    }
});

// Increasing numbers that tell copies of a script apart: a copy is unloaded by any leave() sent after it started
let lastSpaToken = 0;
function nextSpaToken() {
    lastSpaToken = Math.max(Date.now(), lastSpaToken + 1);
    return lastSpaToken;
}

// Navigation events are handled one at a time, because each one reads and then saves the tab's previous URL.
// The previous URL is kept in session storage because the service worker is stopped when idle.
let spaQueue = Promise.resolve();
function queueSpaTask(task) {
    spaQueue = spaQueue.then(task).catch(error => console.error('[Userscript Manager] Soft navigation error:', error));
}

async function handleSpaNavigation(details) {
    const spaScripts = await getSpaScripts();
    if (spaScripts.size === 0 || !chrome.userScripts || !chrome.userScripts.execute) return;

    // The URL before this navigation, if it was recorded for the same document
    const key = `spaUrl_${details.tabId}`;
    const stored = (await chrome.storage.session.get(key))[key];
    const previousUrl = stored && stored.documentId === details.documentId ? stored.url : null;
    await chrome.storage.session.set({ [key]: { documentId: details.documentId, url: details.url } });

    const target = { tabId: details.tabId, documentIds: [details.documentId] };
    const registeredScripts = await chrome.userScripts.getScripts({ ids: [...spaScripts.keys()] });

    for (const script of registeredScripts) {
        const matchesNow = script.matches.some(pattern => urlMatchesPattern(details.url, pattern));
        const matchedBefore = previousUrl !== null && script.matches.some(pattern => urlMatchesPattern(previousUrl, pattern));

        if (matchesNow && !matchedBefore) {
            // Entered the script's URLs: run a new copy, with its own token in the source name.
            // A copy skips itself if the script is already running (see updateRegisteredScripts).
            const token = nextSpaToken();
            const js = script.js.map(source => source.code
                ? { code: source.code.replace(/(\/\/# sourceURL=userscript-manager-spa\/[^/]+\/)\d+\.js$/, `$1${token}.js`) }
                : source);
            debugLog(`Soft navigation to ${details.url}: running ${script.id}`);
            chrome.userScripts.execute({ target, js, world: script.world, injectImmediately: script.runAt === 'document_start' })
                .catch(error => console.error('[Userscript Manager] Error running script after soft navigation:', error));
        } else if (spaScripts.get(script.id) && !matchesNow && (matchedBefore || previousUrl === null)) {
            // Left the script's URLs (or might have, if the previous URL is unknown): unload every copy of it
            debugLog(`Soft navigation to ${details.url}: unloading ${script.id}`);
            const code = `globalThis[Symbol.for('userscript-manager.spa')]?.leave(${JSON.stringify(script.id)}, ${nextSpaToken()});`;
            chrome.userScripts.execute({ target, js: [{ code }], world: script.world, injectImmediately: true })
                .catch(error => console.error('[Userscript Manager] Error unloading script after soft navigation:', error));
        }
    }
}

// A normal page load: record its URL as the starting point for later soft navigations
chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId !== 0 || details.documentLifecycle === 'prerender') return;
    queueSpaTask(async () => {
        if ((await getSpaScripts()).size === 0) return;
        await chrome.storage.session.set({ [`spaUrl_${details.tabId}`]: { documentId: details.documentId, url: details.url } });
    });
});

// A soft navigation (history.pushState or history.replaceState)
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.frameId !== 0) return;
    queueSpaTask(() => handleSpaNavigation(details));
});

chrome.tabs.onRemoved.addListener((tabId) => {
    queueSpaTask(() => chrome.storage.session.remove(`spaUrl_${tabId}`));
});
