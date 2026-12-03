// ==UserScript==
// @name         Smartschool: Bereken percentages (LVS)
// @namespace    https://avantonderwijs.be/
// @version      2026-12-03-2101
// @description  Bereken percentages dynamisch in Smartschool LVS bij laden, filteren en wisselen van leerlingen.
// @author       v-v.c
// @match        https://avant.smartschool.be/?module=LVS*
// @match        https://avant.smartschool.be/*module=LVS*
// @match        https://so-kunstkaai.smartschool.be/?module=LVS*
// @match        https://so-kunstkaai.smartschool.be/*module=LVS*
// @icon         https://static5.smart-school.net/smsc/img/favicon/apple-touch-icon.png
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const IFRAME_SELECTOR = '.js-results-lvs';
    const BADGE_CLASS = 'lvs-calculated-percentage';
    const SCORE_REGEX = /^([\d.,]+)\s*\/\s*([\d.,]+)$/;

    const attachedIframes = new WeakSet();
    const iframeStates = new WeakMap();

    function getContainers() {
        return [
            document.querySelector('#contentContainer'),
            document.querySelector('#contentContainer_split'),
        ].filter(Boolean);
    }

    function calculatePercentages(iframeDoc, state) {
        if (!iframeDoc || !iframeDoc.body) return;

        const rows = iframeDoc.querySelectorAll(
            '.table-page__container__wrapper__table .row--course, .row--course'
        );
        if (rows.length === 0) return;

        state.isUpdating = true;
        try {
            rows.forEach((row) => {
                const courseNameSpan = row.querySelector('.cell__course-name');
                if (!courseNameSpan) return;

                const evaluations = row.querySelectorAll('.graphic__text');
                let totalPoints = 0;
                let maxPoints = 0;

                evaluations.forEach((evaluation) => {
                    const text = evaluation.textContent.trim();
                    const match = text.match(SCORE_REGEX);
                    if (!match) return;

                    const obtained = parseFloat(match[1].replace(',', '.'));
                    const possible = parseFloat(match[2].replace(',', '.'));
                    if (!Number.isNaN(obtained) && !Number.isNaN(possible) && possible > 0) {
                        totalPoints += obtained;
                        maxPoints += possible;
                    }
                });

                let badge = courseNameSpan.querySelector(`.${BADGE_CLASS}`);

                if (maxPoints > 0) {
                    const percentage = Math.round((totalPoints / maxPoints) * 100);
                    const label = ` (${percentage}%)`;
                    const color =
                        percentage < 50 ? 'red' : percentage < 70 ? 'orange' : 'green';

                    if (!badge) {
                        badge = iframeDoc.createElement('span');
                        badge.className = BADGE_CLASS;
                        courseNameSpan.appendChild(badge);
                    }

                    if (badge.textContent !== label) {
                        badge.textContent = label;
                    }
                    if (courseNameSpan.style.color !== color) {
                        courseNameSpan.style.color = color;
                    }
                } else if (badge) {
                    badge.remove();
                    courseNameSpan.style.color = '';
                }
            });
        } finally {
            state.isUpdating = false;
        }
    }

    function scheduleCalculation(iframeDoc, state) {
        if (state.debounceTimer) {
            clearTimeout(state.debounceTimer);
        }
        state.debounceTimer = setTimeout(() => {
            state.debounceTimer = null;
            calculatePercentages(iframeDoc, state);
        }, 80);
    }

    function observeIframeDocument(iframe) {
        let iframeDoc;
        try {
            iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
        } catch (err) {
            console.error('[LVS Percentages] Kan inhoud van iframe niet openen:', err);
            return;
        }

        if (!iframeDoc || !iframeDoc.body) return;

        const existing = iframeStates.get(iframe);
        if (existing) {
            if (existing.doc === iframeDoc) {
                scheduleCalculation(iframeDoc, existing);
                return;
            }
            existing.observer.disconnect();
            if (existing.debounceTimer) clearTimeout(existing.debounceTimer);
        }

        const state = {
            doc: iframeDoc,
            observer: null,
            debounceTimer: null,
            isUpdating: false,
        };

        const observer = new MutationObserver(() => {
            if (state.isUpdating) return;
            scheduleCalculation(iframeDoc, state);
        });

        observer.observe(iframeDoc.body, {
            childList: true,
            subtree: true,
            characterData: true,
        });

        state.observer = observer;
        iframeStates.set(iframe, state);

        calculatePercentages(iframeDoc, state);
    }

    function attachIframe(iframe) {
        if (!iframe || attachedIframes.has(iframe)) return;
        attachedIframes.add(iframe);

        iframe.addEventListener('load', () => {
            observeIframeDocument(iframe);
        });

        // Als de iframe al geladen is voor de load-listener actief was
        try {
            const doc = iframe.contentDocument || iframe.contentWindow?.document;
            if (doc && doc.readyState !== 'loading' && doc.body) {
                observeIframeDocument(iframe);
            }
        } catch (_) {
            // Wacht op load-event
        }
    }

    function scanForIframes(root) {
        if (!root) return;
        root.querySelectorAll(IFRAME_SELECTOR).forEach(attachIframe);
    }

    function init() {
        const containers = getContainers();
        if (containers.length === 0) return;

        containers.forEach((container) => {
            scanForIframes(container);

            const contentObserver = new MutationObserver(() => {
                scanForIframes(container);
            });

            contentObserver.observe(container, {
                childList: true,
                subtree: true,
            });
        });
    }

    init();
})();
