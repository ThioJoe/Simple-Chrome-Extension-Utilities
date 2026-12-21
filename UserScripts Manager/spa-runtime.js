// spa-runtime.js
// Injected before scripts that have "// @run-on-spa-navigation" (unless they also have "// @grant window.onurlchange",
// which keeps them running instead). It records what each of those scripts adds to the page,
// so that when an in-page navigation leaves the script's @match URLs, background.js can call leave() to remove it all,
// as if the browser had loaded a new page:
//   - elements and text it inserted into the page, including <style> elements from GM_addStyle
//   - event listeners it added to the window, the document, the page's elements and other objects
//   - timeouts, intervals, animation frames and idle callbacks
//   - MutationObserver, ResizeObserver and IntersectionObserver observations
// After leave(), code the unloaded copy still runs (for example after a fetch) can't start timers, listeners or
// observers, and anything it inserts into the page is taken out again straight away.
//
// It can't undo changes the script made to the page's own elements (attributes, styles, text, removed elements) or to
// the page's functions. A script can undo those itself in a listener for the "userscriptunload" event:
//   window.addEventListener('userscriptunload', () => { ... });
//
// A call is attributed to a script by the source name of the calling code: background.js ends each such script with
// "//# sourceURL=userscript-manager-spa/<script id>/<token>.js", and each copy of the script has its own token.
// Reading the caller costs a few microseconds, so calls that can't affect the live page (such as building elements that
// aren't in the page yet) aren't checked.

(() => {
    const API_KEY = Symbol.for('userscript-manager.spa');
    if (globalThis[API_KEY]) return;

    const SOURCE_REGEX = /^userscript-manager-spa\/([^/]+)\/(\d+)\.js$/;
    const UNLOAD_EVENT = 'userscriptunload';
    const UNLOADED = Symbol('unloaded');

    // Saved before they're replaced below
    const ErrorConstructor = Error;
    const captureStackTrace = Error.captureStackTrace;
    const clearFunctions = {
        timeouts: clearTimeout,
        intervals: clearInterval,
        frames: cancelAnimationFrame,
        idleCallbacks: globalThis.cancelIdleCallback
    };

    const copies = new Map();         // "<script id>/<token>" -> what that copy of the script added
    const unloadedBefore = new Map(); // script id -> token of its last leave(); copies with a lower token are unloaded

    // Returns the record of the script copy that called `wrapper`, UNLOADED if that copy was unloaded, or null for any other caller
    function getCaller(wrapper) {
        const holder = {};
        const previousLimit = ErrorConstructor.stackTraceLimit;
        const previousPrepare = ErrorConstructor.prepareStackTrace;
        let callSites;
        try {
            ErrorConstructor.stackTraceLimit = 3;
            ErrorConstructor.prepareStackTrace = (_, sites) => sites;
            captureStackTrace.call(ErrorConstructor, holder, wrapper);
            callSites = holder.stack;
        } finally {
            ErrorConstructor.stackTraceLimit = previousLimit;
            ErrorConstructor.prepareStackTrace = previousPrepare;
        }
        if (!Array.isArray(callSites)) return null;

        for (const site of callSites) {
            const source = site.getScriptNameOrSourceURL();
            if (!source) continue; // Built-in or nameless code: look at its caller
            const match = SOURCE_REGEX.exec(source);
            if (!match) return null;

            const [, scriptId, tokenText] = match;
            const token = Number(tokenText);
            if (token < (unloadedBefore.get(scriptId) ?? 0)) return UNLOADED;

            const key = scriptId + '/' + tokenText;
            let record = copies.get(key);
            if (!record) {
                record = {
                    key, scriptId, token,
                    unloadHandlers: [], listeners: [], observers: new Set(),
                    nodes: [], movedPageNodes: [], nodesPruneAt: 1000,
                    timeouts: new Set(), intervals: new Set(), frames: new Set(), idleCallbacks: new Set()
                };
                copies.set(key, record);
            }
            return record;
        }
        return null;
    }

    function patchMethod(owner, name, makeWrapper) {
        if (owner && typeof owner[name] === 'function') {
            owner[name] = makeWrapper(owner[name]);
        }
    }

    // --- Nodes inserted into the page ---
    const scriptNodes = new WeakSet(); // Nodes any of the scripts inserted into the page

    function isScriptNode(node) {
        for (let current = node; current; current = current.parentNode) {
            if (scriptNodes.has(current)) return true;
        }
        return false;
    }

    // The arguments of each method that are nodes being inserted (the others are strings or a reference node)
    function getInsertedArgs(name, args) {
        if (name === 'appendChild' || name === 'insertBefore' || name === 'replaceChild') return [args[0]];
        if (name === 'insertAdjacentElement') return [args[1]];
        if (name === 'insertAdjacentHTML' || name === 'insertAdjacentText' || name === 'innerHTML' || name === 'outerHTML') return [];
        return args;
    }

    // getParent returns the node whose children the call changes
    function wrapInsertion(name, original, getParent) {
        const wrapper = function (...args) {
            const parent = getParent(this, args);
            if (!parent || !parent.isConnected) return original.apply(this, args);
            const record = getCaller(wrapper);
            if (!record) return original.apply(this, args);

            // Page elements the script moves are not the script's own, so they're never removed
            const moved = getInsertedArgs(name, args).filter(arg => arg && arg.nodeType && arg.isConnected && !isScriptNode(arg));
            const childrenBefore = new Set(parent.childNodes);
            const result = original.apply(this, args);
            const added = [...parent.childNodes].filter(child => !childrenBefore.has(child) && !moved.includes(child));

            if (record === UNLOADED) {
                for (const node of added) node.remove();
            } else {
                for (const node of added) {
                    scriptNodes.add(node);
                    record.nodes.push(new WeakRef(node));
                }
                for (const node of moved) record.movedPageNodes.push(new WeakRef(node));
                if (record.nodes.length > record.nodesPruneAt) {
                    record.nodes = record.nodes.filter(ref => ref.deref()?.isConnected);
                    record.nodesPruneAt = Math.max(1000, record.nodes.length * 2);
                }
            }
            return result;
        };
        return wrapper;
    }

    const itself = (node) => node;
    const parentOf = (node) => node.parentNode;
    const adjacentParent = (node, args) => /^(beforebegin|afterend)$/i.test(args[0]) ? node.parentNode : node;

    const insertions = [
        [Node.prototype, ['appendChild', 'insertBefore', 'replaceChild'], itself],
        [Element.prototype, ['append', 'prepend', 'replaceChildren'], itself],
        [Element.prototype, ['before', 'after', 'replaceWith'], parentOf],
        [Element.prototype, ['insertAdjacentElement', 'insertAdjacentHTML', 'insertAdjacentText'], adjacentParent],
        [CharacterData.prototype, ['before', 'after', 'replaceWith'], parentOf],
        [DocumentFragment.prototype, ['append', 'prepend', 'replaceChildren'], itself]
    ];
    for (const [owner, names, getParent] of insertions) {
        for (const name of names) {
            patchMethod(owner, name, (original) => wrapInsertion(name, original, getParent));
        }
    }

    for (const [owner, name, getParent] of [[Element.prototype, 'innerHTML', itself], [ShadowRoot.prototype, 'innerHTML', itself], [Element.prototype, 'outerHTML', parentOf]]) {
        const descriptor = Object.getOwnPropertyDescriptor(owner, name);
        if (descriptor && descriptor.set) {
            const originalSet = descriptor.set;
            Object.defineProperty(owner, name, {
                ...descriptor,
                set: wrapInsertion(name, function (value) { originalSet.call(this, value); }, getParent)
            });
        }
    }

    // --- Event listeners ---
    patchMethod(EventTarget.prototype, 'addEventListener', (original) => function addEventListener(type, listener, options) {
        // A listener on an element that isn't in the page goes away with the element
        const detachedNode = this && this.nodeType && !this.isConnected;
        const record = detachedNode && type !== UNLOAD_EVENT ? null : getCaller(addEventListener);
        if (record === UNLOADED) return;
        if (record && listener) {
            if (type === UNLOAD_EVENT) {
                record.unloadHandlers.push(listener);
                return;
            }
            const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
            record.listeners.push({ target: new WeakRef(this || globalThis), type, listener, capture });
        }
        return original.apply(this, arguments);
    });

    // --- Timers: setTimeout, requestAnimationFrame and requestIdleCallback forget the ID once the callback has run ---
    for (const [name, kind] of [['setTimeout', 'timeouts'], ['requestAnimationFrame', 'frames'], ['requestIdleCallback', 'idleCallbacks']]) {
        patchMethod(globalThis, name, (original) => {
            const wrapper = function (callback, ...rest) {
                const record = getCaller(wrapper);
                if (record === UNLOADED) return 0;
                if (!record || typeof callback !== 'function') return original.call(this, callback, ...rest);
                const ids = record[kind];
                const id = original.call(this, function () {
                    ids.delete(id);
                    return callback.apply(this, arguments);
                }, ...rest);
                ids.add(id);
                return id;
            };
            return wrapper;
        });
    }

    patchMethod(globalThis, 'setInterval', (original) => function setInterval(callback, ...rest) {
        const record = getCaller(setInterval);
        if (record === UNLOADED) return 0;
        const id = original.call(this, callback, ...rest);
        if (record) record.intervals.add(id);
        return id;
    });

    // --- Observers ---
    for (const name of ['MutationObserver', 'ResizeObserver', 'IntersectionObserver']) {
        patchMethod(globalThis[name] && globalThis[name].prototype, 'observe', (original) => {
            const wrapper = function () {
                const record = getCaller(wrapper);
                if (record === UNLOADED) return;
                if (record) record.observers.add(this);
                return original.apply(this, arguments);
            };
            return wrapper;
        });
    }

    // --- Starting ---
    // Called on the first line of every copy of a script. Returns false if this copy shouldn't run: it was unloaded
    // before it started, or another copy is already running. The second happens when the page changes its URL to a
    // matching one while it's still loading, because Chrome then runs the script too.
    function start() {
        const record = getCaller(start);
        if (record === UNLOADED) return false;
        if (!record) return true;
        for (const other of copies.values()) {
            if (other !== record && other.scriptId === record.scriptId && other.started) {
                copies.delete(record.key);
                return false;
            }
        }
        record.started = true;
        return true;
    }

    // --- Unloading ---
    // Called by background.js. Unloads every copy of the script that started before `token`.
    function leave(scriptId, token) {
        const leaving = [...copies.values()].filter(record => record.scriptId === scriptId && record.token < token);

        // First let the script undo what it changed itself
        for (const record of leaving) {
            for (const handler of record.unloadHandlers) {
                try {
                    const event = new Event(UNLOAD_EVENT);
                    if (typeof handler === 'function') handler.call(window, event);
                    else handler.handleEvent(event);
                } catch (error) {
                    console.error(error);
                }
            }
        }

        // From now on, calls from these copies are ignored
        unloadedBefore.set(scriptId, Math.max(token, unloadedBefore.get(scriptId) ?? 0));

        for (const record of leaving) {
            copies.delete(record.key);
            for (const { target, type, listener, capture } of record.listeners) {
                const object = target.deref();
                if (object) object.removeEventListener(type, listener, capture);
            }
            for (const kind of ['timeouts', 'intervals', 'frames', 'idleCallbacks']) {
                const clear = clearFunctions[kind];
                if (clear) {
                    for (const id of record[kind]) clear.call(globalThis, id);
                }
            }
            for (const observer of record.observers) observer.disconnect();

            const movedPageNodes = record.movedPageNodes.map(ref => ref.deref()).filter(node => node && node.isConnected);
            for (const ref of record.nodes) {
                const node = ref.deref();
                // A node that now holds page elements the script moved into it is left alone, so page content is never removed
                if (node && node.isConnected && !movedPageNodes.some(pageNode => node.contains(pageNode))) {
                    node.remove();
                }
            }
        }
    }

    Object.defineProperty(globalThis, API_KEY, { value: Object.freeze({ start, leave }) });
})();
