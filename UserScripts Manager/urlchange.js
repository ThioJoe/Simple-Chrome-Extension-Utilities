// urlchange.js
// Injected before scripts that have "// @grant window.onurlchange". Emulates Tampermonkey's urlchange event:
// https://www.tampermonkey.net/documentation.php?q=window#api:window.onurlchange
//
//   if (window.onurlchange === null) {
//       window.addEventListener('urlchange', (info) => console.log(info.url));
//   }
//
// A script with this grant is also run when an in-page navigation reaches one of its @match URLs, if it isn't already
// running in the page. It's never unloaded: it gets an urlchange event for every URL change and handles them itself.

(() => {
    // Once per world (page world and user script world): make "window.onurlchange === null" true, which is how
    // scripts check for the feature, and call window.onurlchange if a script assigns a function to it
    const worldKey = Symbol.for('userscript-manager.urlchange');
    if (!window[worldKey]) {
        window[worldKey] = true;
        if (window.onurlchange === undefined) {
            window.onurlchange = null;
        }
        window.addEventListener('urlchange', (info) => {
            if (typeof window.onurlchange === 'function') {
                window.onurlchange(info);
            }
        });
    }

    // Once per page: a single dispatcher, because listeners in both worlds receive every event dispatched on window.
    // The marker is an attribute because the page's elements are the only thing both worlds share.
    const root = document.documentElement;
    if (root.hasAttribute('data-userscript-manager-urlchange')) return;
    root.setAttribute('data-userscript-manager-urlchange', '');

    // currententrychange fires after pushState, replaceState, back/forward and #hash changes
    let lastUrl = location.href;
    navigation.addEventListener('currententrychange', () => {
        if (location.href === lastUrl) return;
        lastUrl = location.href;
        // A StorageEvent is used because its url property is built in, so listeners in either world can read info.url
        window.dispatchEvent(new StorageEvent('urlchange', { url: lastUrl }));
    });
})();
