// Zooming in on a certificate, to check it and to erase small marks precisely

const view = document.getElementById('view');
const zoomBar = document.getElementById('zoom-bar');
const MAX_ZOOM = 8;
let zoom = 1; // 1 shows the whole page

// Zooms while the given point on the screen (the middle, if none) stays where it is
function setZoom(value, clientX, clientY) {
    const next = Math.min(MAX_ZOOM, Math.max(1, value));
    if (next === zoom || stroke) return;
    const frame = view.getBoundingClientRect();
    clientX ??= frame.left + frame.width / 2;
    clientY ??= frame.top + frame.height / 2;
    const before = stage.getBoundingClientRect();
    const x = (clientX - before.left) / before.width, y = (clientY - before.top) / before.height;

    const sharpen = (next > 1) !== (zoom > 1);
    zoom = next;
    stage.style.setProperty('--zoom', zoom);
    view.classList.toggle('zoomed', zoom > 1);
    const after = stage.getBoundingClientRect();
    view.scrollLeft += after.left + x * after.width - clientX;
    view.scrollTop += after.top + y * after.height - clientY;
    if (sharpen && renderFrame === null) drawPreview();
    showZoom();
}

const canZoom = () => currentMode === 'certificate' && !!openScan && !cropping;

function showZoom() {
    if (!canZoom() && zoom > 1) return setZoom(1);
    zoomBar.hidden = !canZoom();
    document.getElementById('zoom-fit').innerText = `${Math.round(zoom * 100)}%`;
    document.getElementById('zoom-out').disabled = zoom === 1;
    document.getElementById('zoom-in').disabled = zoom === MAX_ZOOM;
    document.getElementById('zoom-hint').innerText = zoom > 1 ? 'Scroll, or hold Space and drag, to move around' : '';
}

// The middle of what is visible, in A4 pixels
function viewCenter() {
    const frame = view.getBoundingClientRect(), page = stage.getBoundingClientRect();
    return [
        (frame.left + frame.width / 2 - page.left) / page.width * A4_WIDTH,
        (frame.top + frame.height / 2 - page.top) / page.height * A4_HEIGHT
    ];
}

document.getElementById('zoom-in').addEventListener('click', () => setZoom(zoom * 1.5));
document.getElementById('zoom-out').addEventListener('click', () => setZoom(zoom / 1.5));
document.getElementById('zoom-fit').addEventListener('click', () => setZoom(1));

// Ctrl and the mouse wheel, which is also what pinching on a touchpad sends
view.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !canZoom()) return;
    e.preventDefault();
    const pixels = e.deltaMode ? e.deltaY * 33 : e.deltaY;
    setZoom(zoom * Math.exp(-Math.max(-100, Math.min(100, pixels)) * 0.003), e.clientX, e.clientY);
}, { passive: false });

const isTyping = (e) => e.target.closest?.('input:not([type="range"], [type="checkbox"]), textarea');

window.addEventListener('keydown', (e) => {
    if (!canZoom() || e.ctrlKey || e.metaKey || e.altKey || isTyping(e)) return;
    if (e.key === '+' || e.key === '=') setZoom(zoom * 1.5);
    else if (e.key === '-') setZoom(zoom / 1.5);
    else if (e.key === '0') setZoom(1);
    else if (e.key === ' ' && zoom > 1) view.classList.add('panning');
    else return;
    e.preventDefault();
});
window.addEventListener('keyup', (e) => {
    if (e.key !== ' ' || !view.classList.contains('panning')) return;
    view.classList.remove('panning');
    e.preventDefault(); // Space would also press the button that has the focus
});
window.addEventListener('blur', () => view.classList.remove('panning'));

// Moving around: Space or the middle mouse button and drag, or two fingers, which also zoom.
// Listens before the page's own tools do, so those don't react.
{
    let pan = null;
    const fingers = new Map();
    const spread = () => {
        const [a, b] = [...fingers.values()];
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
    };

    view.addEventListener('pointerdown', (e) => {
        if (!canZoom()) return;
        if (e.pointerType === 'touch') {
            fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (fingers.size < 2) return;
            e.stopPropagation();
            if (stroke) {
                // The first finger was not meant to erase
                stroke = null;
                drawPreview();
            }
            cardBoxes.forEach(box => box.dispatchEvent(new PointerEvent('pointercancel')));
            return;
        }
        if (zoom === 1 || !(e.button === 1 || (e.button === 0 && view.classList.contains('panning')))) return;
        e.preventDefault();
        e.stopPropagation();
        view.setPointerCapture(e.pointerId);
        pan = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop };
    }, true);

    view.addEventListener('pointermove', (e) => {
        if (pan) {
            e.stopPropagation();
            view.scrollLeft = pan.left - (e.clientX - pan.x);
            view.scrollTop = pan.top - (e.clientY - pan.y);
        }
        if (!fingers.has(e.pointerId)) return;
        if (fingers.size !== 2) {
            fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            return;
        }
        e.stopPropagation();
        const before = spread();
        fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const now = spread();
        view.scrollLeft -= now.x - before.x;
        view.scrollTop -= now.y - before.y;
        setZoom(zoom * now.distance / Math.max(1, before.distance), now.x, now.y);
    }, true);

    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => window.addEventListener(name, (e) => {
        fingers.delete(e.pointerId);
        pan = null;
    }, true));
}
