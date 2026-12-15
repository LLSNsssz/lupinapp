"use strict";
// "Where was I?": shows the reading position of the open episode in the memo title, and a card
// (Ctrl+Shift+S) that copies the spot to the clipboard and shows it as a QR code for the phone.
const HANDOFF_QR_MAX_CSS_PX = 260;
const HANDOFF_QR_MIN_MODULE_CSS_PX = 3;
const readingHandoff = {
    current: null,
    badge: null,
    badgeEpisode: null,
    badgePercent: null,
    layer: null,
    open: false,
    expandedForCard: false,
    refreshRevision: 0
};
function getReadingKeyForShell(url) {
    return String(url || "").split("#")[0];
}
function formatReadingWhere(position) {
    const label = position.episode || position.title || "Episode";
    return `${label} · ${position.percent}%`;
}
function buildReadingHandoffText(position) {
    const lines = [formatReadingWhere(position)];
    if (position.quote) {
        lines.push(`"${position.quote}"`);
    }
    if (position.episode && position.title && !position.title.includes(position.quote)) {
        lines.push(position.title);
    }
    lines.push(position.url);
    return lines.join("\n");
}
function renderReadingBadge() {
    const { badge, badgeEpisode, badgePercent, current } = readingHandoff;
    if (!badge || !badgeEpisode || !badgePercent) {
        return;
    }
    badge.classList.toggle("is-hidden", !current);
    badgeEpisode.textContent = current?.episode ? `${current.episode} · ` : "";
    badgePercent.textContent = current ? `${current.percent}%` : "";
    badge.title = current ? `Reading position: ${formatReadingWhere(current)}` : "";
}
async function refreshReadingPosition() {
    const revision = ++readingHandoff.refreshRevision;
    try {
        const position = await window.stickyDesktop?.getReadingPosition(false);
        if (revision === readingHandoff.refreshRevision) {
            readingHandoff.current = position ?? null;
            renderReadingBadge();
        }
    }
    catch (error) {
        console.error(error);
    }
}
function handleReadingPositionUpdate(position) {
    const readerUrl = readerController.isAttached() ? readerController.getURL() : "";
    if (readerUrl && getReadingKeyForShell(readerUrl) !== getReadingKeyForShell(position.url)) {
        return;
    }
    readingHandoff.refreshRevision += 1;
    readingHandoff.current = position;
    renderReadingBadge();
    if (position.restored) {
        showStealthToast(`Back to ${position.percent}%`);
    }
    if (readingHandoff.open) {
        renderReadingHandoffCard(position);
    }
}
function buildReadingBadge() {
    const titleArea = document.querySelector("#title-hit-area");
    if (!titleArea || readingHandoff.badge) {
        return;
    }
    const badge = document.createElement("span");
    badge.className = "reading-progress is-hidden";
    const episode = document.createElement("span");
    episode.className = "reading-episode";
    const percent = document.createElement("span");
    percent.className = "reading-percent";
    badge.append(episode, percent);
    titleArea.append(badge);
    readingHandoff.badge = badge;
    readingHandoff.badgeEpisode = episode;
    readingHandoff.badgePercent = percent;
}
function ensureReadingHandoffLayer() {
    if (readingHandoff.layer) {
        return readingHandoff.layer;
    }
    const layer = document.createElement("section");
    layer.id = "reading-handoff";
    layer.className = "reading-handoff";
    layer.setAttribute("role", "dialog");
    layer.setAttribute("aria-label", "Reading position");
    document.body.append(layer);
    readingHandoff.layer = layer;
    return layer;
}
function renderReadingHandoffCard(position) {
    const layer = ensureReadingHandoffLayer();
    layer.replaceChildren();
    const close = document.createElement("button");
    close.type = "button";
    close.className = "handoff-close chip-button";
    close.textContent = "DONE";
    close.setAttribute("aria-label", "Close reading position");
    close.addEventListener("click", () => closeReadingHandoff());
    const card = document.createElement("div");
    card.className = "handoff-card";
    if (!position) {
        const empty = document.createElement("div");
        empty.className = "handoff-copy";
        const eyebrow = document.createElement("p");
        eyebrow.className = "handoff-eyebrow";
        eyebrow.textContent = "Continue on phone";
        const message = document.createElement("p");
        message.className = "handoff-title";
        message.textContent = "No reading position yet. Scroll through an episode first and it is saved automatically.";
        empty.append(eyebrow, message, close);
        card.append(empty);
        layer.append(card);
        return;
    }
    const text = buildReadingHandoffText(position);
    const qrBox = document.createElement("div");
    qrBox.className = "handoff-qr";
    const matrix = encodeQrMatrix(text);
    if (matrix) {
        const canvas = document.createElement("canvas");
        const ratio = Math.max(1, window.devicePixelRatio || 1);
        // Whole device pixels per module keep the edges sharp for the phone camera.
        const fitted = Math.floor((HANDOFF_QR_MAX_CSS_PX * ratio) / (matrix.length + 8));
        const moduleSize = Math.max(Math.ceil(HANDOFF_QR_MIN_MODULE_CSS_PX * ratio), fitted);
        drawQrToCanvas(canvas, matrix, moduleSize);
        canvas.style.width = `${canvas.width / ratio}px`;
        canvas.style.height = `${canvas.height / ratio}px`;
        canvas.setAttribute("aria-label", "QR code with the reading position");
        qrBox.append(canvas);
    }
    const copy = document.createElement("div");
    copy.className = "handoff-copy";
    const eyebrow = document.createElement("p");
    eyebrow.className = "handoff-eyebrow";
    eyebrow.textContent = "Continue on phone";
    const where = document.createElement("p");
    where.className = "handoff-where";
    where.textContent = formatReadingWhere(position);
    copy.append(eyebrow, where);
    if (position.title && position.title !== position.episode) {
        const title = document.createElement("p");
        title.className = "handoff-title";
        title.textContent = position.title;
        copy.append(title);
    }
    if (position.quote) {
        const quote = document.createElement("blockquote");
        quote.className = "handoff-quote";
        quote.textContent = position.quote;
        copy.append(quote);
    }
    const hint = document.createElement("p");
    hint.className = "handoff-hint";
    hint.textContent = "Copied to the clipboard. Scan the code with your phone, open the episode and scroll to about "
        + `${position.percent}%. Esc closes.`;
    copy.append(hint, close);
    card.append(qrBox, copy);
    layer.append(card);
}
async function openReadingHandoff() {
    if (readingHandoff.open || currentStealthMode() !== "reader") {
        return;
    }
    closePanelsForStealth();
    readingHandoff.open = true;
    readingHandoff.expandedForCard = false;
    if (state.windowMeta.collapsed) {
        readingHandoff.expandedForCard = true;
        const nextState = await window.stickyDesktop?.toggleCollapsedWindow();
        applyWindowState(nextState);
    }
    let position = null;
    try {
        position = (await window.stickyDesktop?.getReadingPosition(true)) ?? null;
    }
    catch (error) {
        console.error(error);
    }
    if (!readingHandoff.open) {
        return;
    }
    renderReadingHandoffCard(position);
    document.body.classList.add("is-handoff");
    syncReaderBounds();
    if (position) {
        window.stickyDesktop?.copyText(buildReadingHandoffText(position));
    }
}
function closeReadingHandoff() {
    if (!readingHandoff.open) {
        return;
    }
    readingHandoff.open = false;
    document.body.classList.remove("is-handoff");
    readingHandoff.layer?.replaceChildren();
    syncReaderBounds();
    if (readingHandoff.expandedForCard && !state.windowMeta.collapsed && currentStealthMode() === "reader") {
        void window.stickyDesktop?.toggleCollapsedWindow().then(applyWindowState);
    }
    readingHandoff.expandedForCard = false;
}
function toggleReadingHandoff() {
    if (readingHandoff.open) {
        closeReadingHandoff();
        return;
    }
    void openReadingHandoff();
}
function initializeReadingHandoff() {
    buildReadingBadge();
    const api = window.stickyDesktop;
    if (!api) {
        return;
    }
    api.onReadingPosition(handleReadingPositionUpdate);
    ["did-navigate", "did-navigate-in-page", "did-stop-loading"].forEach((type) => {
        readerController.addEventListener(type, () => {
            void refreshReadingPosition();
        });
    });
    document.addEventListener("keydown", (event) => {
        if (readingHandoff.open && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeReadingHandoff();
        }
    }, true);
    void refreshReadingPosition();
}
