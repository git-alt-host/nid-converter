const controls = document.getElementById('controls');
const downloadBtn = document.getElementById('download-btn');
const sizeInfo = document.getElementById('size-info');
const pageLabel = document.getElementById('page-label');
const alignBtn = document.getElementById('align-btn');
const stage = document.getElementById('stage');
const previewCanvas = document.getElementById('preview-canvas');
const renderCanvas = document.getElementById('render-canvas');
const cardBoxes = document.querySelectorAll('.card-box');
const uploadBoxes = document.querySelectorAll('.upload-box');

// Number fields: [key, label, step of the -/+ buttons, step of the input, default front, default back]
const fieldDefs = {
    // Which part of the PDF page is cut out for each card, in %
    online: [
        ['w', 'Crop width %', 0.1, 0.1, 40.5, 41.5],
        ['h', 'Crop height %', 0.1, 0.1, 24, 24],
        ['x', 'Crop left %', 0.1, 0.1, 8.5, 49],
        ['y', 'Crop top %', 0.1, 0.1, 3.5, 3.5],
        ['r', 'Rotate °', 0.1, 0.1, 0, 0]
    ],
    smart: [
        ['w', 'Width %', 0.5, 0.5, 100, 100],
        ['h', 'Height %', 0.5, 0.5, 100, 100],
        ['z', 'Zoom', 0.01, 0.01, 1.04, 1.04],
        ['r', 'Rotate °', 0.1, 0.1, 0, 0]
    ],
    // One page instead of two cards: it uses the front side only
    certificate: [
        ['w', 'Width %', 0.5, 0.5, 100, 100],
        ['h', 'Height %', 0.5, 0.5, 100, 100],
        ['r', 'Rotate °', 0.1, 0.1, 0, 0]
    ]
};

// Builds one group of fields and returns its inputs by key
function buildFields(mode, side) {
    const group = document.createElement('div');
    group.className = 'fields';
    group.dataset.mode = mode;
    group.dataset.side = side;
    const inputs = {};
    fieldDefs[mode].forEach(([key, label, buttonStep, step, front, back]) => {
        const id = `${mode}-${side}-${key}`;
        const field = document.createElement('div');
        field.className = key === 'r' ? 'field wide' : 'field';
        field.innerHTML = `
            <label for="${id}">${label}</label>
            <div class="stepper">
                <button data-delta="${-buttonStep}" aria-label="Decrease ${label}">−</button>
                <input type="number" id="${id}" value="${side === 'front' ? front : back}" step="${step}">
                <button data-delta="${buttonStep}" aria-label="Increase ${label}">+</button>
            </div>`;
        inputs[key] = field.querySelector('input');
        field.querySelectorAll('button').forEach(btn => {
            const delta = Number(btn.dataset.delta);
            repeatWhileHeld(btn, () => adjustValue(inputs[key], delta));
        });
        group.append(field);
    });
    document.getElementById('fields').append(group);
    return inputs;
}

const settings = { front: buildFields('online', 'front'), back: buildFields('online', 'back') };
// x/y have no number field: they are set by dragging the card or with the arrow pad
const smartSettings = {
    front: { x: { value: 0 }, y: { value: 0 }, ...buildFields('smart', 'front') },
    back: { x: { value: 0 }, y: { value: 0 }, ...buildFields('smart', 'back') }
};
// polish: 1 shows the cleaned-up scan, 0 the scan as it came in
// cut: 1 leaves out the line of small print at the bottom, 0 keeps it
// crop: the part of the page to use as { x, y, w, h }, in fractions of it, or empty for all
// erase: the eraser's strokes, each { size, points: [x, y, x, y, ...] }, in fractions of the page
const certificateSettings = {
    front: { x: { value: 0 }, y: { value: 0 }, polish: { value: 1 }, cut: { value: 1 }, crop: { value: null }, erase: { value: [] }, ...buildFields('certificate', 'front') }
};
const fieldGroups = { online: settings, smart: smartSettings, certificate: certificateSettings };
const sidesOf = mode => mode === 'certificate' ? ['front'] : ['front', 'back'];

// Where each online card sits on the page. Same {value} shape as the smart inputs,
// so both modes share the drag/stretch code: x/y = offset in A4 pixels, w/h = stretch in %.
const newPlacement = () => ({ x: { value: 0 }, y: { value: 0 }, w: { value: 100 }, h: { value: 100 } });
const onlinePlacement = { front: newPlacement(), back: newPlacement() };

const newTune = () => ({ brightness: 0, contrast: 0, saturation: 0, warmth: 0, sharpness: 0 });
const tuning = {
    online: { front: newTune(), back: newTune() },
    smart: { front: newTune(), back: newTune() },
    certificate: { front: newTune() }
};

// Geometry of the last draw, per card, in A4 pixels: { win, base, img, inset }
// win = visible frame, base = card before move/stretch, img = card as drawn,
// inset = white margin around the printed card inside img, as fractions of its size
const layout = { front: null, back: null };

let finalJpegBlob = null;
let cachedSourceCanvas = null; // rendered PDF page
let pdfName = '';
const smartImages = { front: null, back: null };
let frontName = ''; // file name of the front photo, used for the saved file
// { name, original, whole, cut }: the scan as loaded with white space around it, and the
// cleaned page with and without its bottom line. Each of those two is { clean, base, inset },
// with its own place on the A4 sheet; cut is null if there is no line.
let certificate = null;

let currentMode = 'online';
let activeSide = 'front';

function hasCard(side) {
    if (currentMode === 'certificate') return side === 'front' && !!certificate;
    return currentMode === 'online' ? !!cachedSourceCanvas : !!smartImages[side];
}
const isReady = () => hasCard('front') || hasCard('back');
const isComplete = () => sidesOf(currentMode).every(hasCard);

function setStatus(text, warn = false) {
    sizeInfo.innerText = text;
    sizeInfo.classList.toggle('warn', warn);
}

function defaultPageLabel() {
    if (currentMode === 'certificate' && openScan) return openScan.name;
    if (!isReady()) return 'A4 page';
    return currentMode === 'online' ? pdfName : '';
}

// Which mode each kind of file belongs to
const pickModes = { pdf: 'online', front: 'smart', back: 'smart', certificate: 'certificate' };

// Brings the whole interface in line with the current mode and loaded files
function refreshUI() {
    cropping = spots = null;
    erasing = false;
    document.querySelectorAll('#mode-switch button').forEach(b => {
        b.classList.toggle('active', b.dataset.mode === currentMode);
    });

    // An upload box shows while its slot is empty, a replace button once it is filled
    document.querySelectorAll('[data-pick]').forEach(el => {
        const pick = el.dataset.pick;
        const inMode = pickModes[pick] === currentMode;
        const filled = pick === 'certificate' ? scans.length > 0 : hasCard(pick === 'back' ? 'back' : 'front');
        el.hidden = !inMode || filled === el.classList.contains('upload-box');
    });
    document.getElementById('clear-btn').hidden = !isReady() && !(currentMode === 'certificate' && scans.length);
    const single = currentMode === 'certificate';
    alignBtn.hidden = !isReady() || single; // a certificate is aligned as it loads
    turnBtn.hidden = !isReady() || !single;
    showCropTool();
    showEraser();
    showZoom();
    document.getElementById('side-switch').hidden = single;
    document.getElementById('position-title').hidden = !single;
    tuneBoth.parentElement.hidden = single;
    polishBox.parentElement.hidden = !single;
    cutBox.parentElement.hidden = !single || !certificate?.cut;
    if (single) activeSide = 'front';
    showNote('');

    if (!hasCard(activeSide) && isReady()) activeSide = activeSide === 'front' ? 'back' : 'front';
    selectSide(activeSide);
    controls.inert = !isReady();
    downloadBtn.disabled = !isComplete();

    // Whatever was being saved belongs to the previous state
    clearTimeout(debounceTimer);
    outputVersion++;
    outputDirty = false;
    finalJpegBlob = null;
    setStatus('');
    updateHistoryButtons();
    render();
    requestUpdate();
    showBatch();
}

document.querySelectorAll('#mode-switch button').forEach(btn => {
    btn.addEventListener('click', () => {
        currentMode = btn.dataset.mode;
        refreshUI();
        work();
    });
});

document.getElementById('clear-btn').addEventListener('click', () => {
    if (currentMode === 'online') cachedSourceCanvas = null;
    else if (currentMode === 'certificate') { if (!clearScans()) return; }
    else smartImages.front = smartImages.back = null;
    refreshUI();
});

// ---- Uploads: click a box, or drop a file on the page ----

function loadFiles(pick, files) {
    if (!files.length) return;
    if (pick === 'pdf') loadPdf(files[0]);
    else if (pick === 'certificate') addScans([...files]);
    else loadSmartImage(files[0], pick);
}

document.querySelectorAll('[data-pick]').forEach(el => {
    el.addEventListener('click', () => document.getElementById(`file-input-${el.dataset.pick}`).click());
});

Object.keys(pickModes).forEach(pick => {
    const input = document.getElementById(`file-input-${pick}`);
    input.addEventListener('change', () => {
        loadFiles(pick, input.files);
        input.value = ''; // so the same file can be chosen again
    });
});

// The slot under the pointer: the whole page for a PDF or certificate, its upper or lower half for photos
function dropTarget(e) {
    if (currentMode === 'online') return 'pdf';
    if (currentMode === 'certificate') return 'certificate';
    const rect = stage.getBoundingClientRect();
    const frames = smartFrames();
    const middle = (frames.front.y + frames.front.h + frames.back.y) / 2 / A4_HEIGHT;
    return (e.clientY - rect.top) / rect.height < middle ? 'front' : 'back';
}

function highlightDrop(pick) {
    uploadBoxes.forEach(b => b.classList.toggle('dragover', b.dataset.pick === pick));
    cardBoxes.forEach(b => b.classList.toggle('dragover', pick === 'pdf' || pick === 'certificate' || b.dataset.side === pick));
}

// Catch drops everywhere, so a near miss doesn't make the browser open the file
window.addEventListener('dragover', (e) => {
    e.preventDefault();
    highlightDrop(stage.contains(e.target) || batchStrip.contains(e.target) ? dropTarget(e) : null);
});
window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) highlightDrop(null);
});
window.addEventListener('drop', (e) => {
    e.preventDefault();
    highlightDrop(null);
    if (stage.contains(e.target) || batchStrip.contains(e.target)) loadFiles(dropTarget(e), e.dataTransfer.files);
});

// ---- Number fields ----

function adjustValue(input, delta) {
    // Keep as many decimals as the input's step has
    const decimals = (input.step.split('.')[1] || '').length;
    input.value = (num(input.value, 0) + delta).toFixed(decimals);
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

let adjustInterval;
let adjustTimeout;

// Run once on press, then keep going while the button is held
function repeatWhileHeld(btn, action) {
    btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        stopAdjusting();
        action();
        adjustTimeout = setTimeout(() => {
            adjustInterval = setInterval(action, 100);
        }, 400);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(n => btn.addEventListener(n, stopAdjusting));
    btn.addEventListener('click', (e) => {
        if (e.detail === 0) action(); // keyboard
    });
}

function stopAdjusting() {
    clearTimeout(adjustTimeout);
    clearInterval(adjustInterval);
}

// Arrow pad: moves the selected card on the page, same as dragging it
const PAD_STEP = 10; // A4 pixels, a little under 1 mm

document.querySelectorAll('#move-pad button').forEach(btn => {
    repeatWhileHeld(btn, () => {
        if (!layout[activeSide]) return;
        if (renderFrame !== null) render(); // start from the card's latest position
        const axis = Number(btn.dataset.x) ? AXES.x : AXES.y;
        const step = Number(btn.dataset[axis.pos]) * PAD_STEP;
        const card = layout[activeSide];
        const start = card.img[axis.pos] + step;
        // Half a step: lands exactly on a guide when close, and the next press moves off it
        const snap = snapOffset(activeSide, axis, contentPoints(card, axis, start), PAD_STEP / 2);
        setAxis(activeSide, axis, start + snap, card.img[axis.size]);
        showGuides(activeSide);
        clearTimeout(guideTimer);
        guideTimer = setTimeout(hideGuides, 1000);
        requestUpdate();
    });
});

// Update preview when settings change
let debounceTimer;
let renderFrame = null;
let outputDirty = false; // preview changed since finalJpegBlob was made
let outputVersion = 0;

function render() {
    cancelAnimationFrame(renderFrame);
    renderFrame = null;

    renderCanvas.width = A4_WIDTH;
    renderCanvas.height = A4_HEIGHT;
    const ctx = renderCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, A4_WIDTH, A4_HEIGHT);

    layout.front = layout.back = null;
    if (currentMode === 'smart') drawSmartImages(ctx);
    else if (currentMode === 'certificate') {
        if (cropping) drawCropView(ctx);
        else if (certificate) drawCertificate(ctx);
        else if (openScan?.picture) ctx.drawImage(openScan.picture, 0, 0, A4_WIDTH, A4_HEIGHT);
    }
    else if (cachedSourceCanvas) drawCroppedImages(ctx, cachedSourceCanvas);

    drawPreview();
    updateCardBoxes();
}

// Puts the sheet on the screen, in full detail when zoomed in
function drawPreview() {
    const shrink = zoom > 1 ? 1 : 3;
    previewCanvas.width = Math.round(A4_WIDTH / shrink);
    previewCanvas.height = Math.round(A4_HEIGHT / shrink);
    previewCanvas.getContext('2d').drawImage(renderCanvas, 0, 0, previewCanvas.width, previewCanvas.height);
}

// Redraw at most once per frame, then recalculate the output file once things settle
function requestUpdate() {
    if (!isReady()) return;
    if (spots) finishSpots(false); // their places on the sheet may change
    if (renderFrame === null) renderFrame = requestAnimationFrame(render);
    if (cropping) return; // nothing to save until the crop is applied
    if (currentMode === 'certificate') scanChanged();
    clearTimeout(debounceTimer);
    if (!isComplete()) {
        setStatus(`Add the ${hasCard('front') ? 'back' : 'front'} image to save`);
        return;
    }

    outputDirty = true;
    outputVersion++;
    setStatus('Calculating file size…');
    debounceTimer = setTimeout(() => {
        if (renderFrame !== null) render();
        optimizeAndGenerateBlob();
    }, 500);
}

Object.values(fieldGroups).forEach(group => {
    Object.values(group).forEach(card => {
        Object.values(card).forEach(input => input.addEventListener?.('input', requestUpdate));
    });
});

// ---- Move and stretch cards directly on the preview ----

const num = (value, fallback) => {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
};
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function getPlacement(side) {
    return (currentMode === 'online' ? onlinePlacement : fieldGroups[currentMode])[side];
}

// Apply a card's offset and stretch to its base rectangle (offsets are from its center)
function placeRect(base, p) {
    const w = base.w * Math.max(num(p.w.value, 100), 1) / 100;
    const h = base.h * Math.max(num(p.h.value, 100), 1) / 100;
    return {
        x: base.x + (base.w - w) / 2 + num(p.x.value, 0),
        y: base.y + (base.h - h) / 2 + num(p.y.value, 0),
        w, h
    };
}

const AXES = {
    x: { pos: 'x', size: 'w', before: 'left', after: 'right' },
    y: { pos: 'y', size: 'h', before: 'top', after: 'bottom' }
};

// Start, middle and end of the printed card along an axis, without its white margin
function contentPoints({ img, inset }, { pos, size, before, after }, start = img[pos], length = img[size]) {
    const lo = start + inset[before] * length;
    const hi = start + (1 - inset[after]) * length;
    return [lo, (lo + hi) / 2, hi];
}

// The part of the card visible inside its frame; this is what gets the handles
function visibleBox(card) {
    const { win } = card;
    const box = {};
    Object.values(AXES).forEach(axis => {
        const { pos, size } = axis;
        const [start, , end] = contentPoints(card, axis);
        const lo = Math.max(win[pos], start);
        const hi = Math.min(win[pos] + win[size], end);
        const gone = hi - lo < 40;
        box[pos] = gone ? win[pos] : lo;
        box[size] = gone ? win[size] : hi - lo;
    });
    return box;
}

function updateCardBoxes() {
    cardBoxes.forEach(el => {
        const card = layout[el.dataset.side];
        el.hidden = !card || erasing;
        if (el.hidden) return;
        const box = visibleBox(card);
        el.style.left = `${box.x / renderCanvas.width * 100}%`;
        el.style.top = `${box.y / renderCanvas.height * 100}%`;
        el.style.width = `${box.w / renderCanvas.width * 100}%`;
        el.style.height = `${box.h / renderCanvas.height * 100}%`;
    });
}

// Choose which card the sidebar controls
function selectSide(side) {
    activeSide = side;
    cardBoxes.forEach(b => b.classList.toggle('selected', b.dataset.side === side));
    document.querySelectorAll('#side-switch button').forEach(b => {
        b.classList.toggle('active', b.dataset.side === side);
        b.disabled = !hasCard(b.dataset.side);
    });
    document.getElementById('fields').dataset.mode = currentMode;
    document.querySelectorAll('.fields').forEach(f => {
        f.hidden = f.dataset.mode !== currentMode || f.dataset.side !== side;
    });
    syncTuneInputs();
}

document.querySelectorAll('#side-switch button').forEach(btn => {
    btn.addEventListener('click', () => selectSide(btn.dataset.side));
});

// Write one axis of a card's new rectangle back into its settings
function setAxis(side, { pos, size }, start, length) {
    const { base } = layout[side];
    const p = getPlacement(side);
    const stretch = length / base[size] * 100;
    p[pos].value = start + length / 2 - (base[pos] + base[size] / 2);
    p[size].value = p[size] instanceof HTMLInputElement ? stretch.toFixed(1) : stretch;
}

// ---- Alignment guides ----

// Lines a card can align to: its frame (or the page) and the other card
function guideLines(side, axis) {
    const { win } = layout[side];
    const lines = [win[axis.pos], win[axis.pos] + win[axis.size] / 2, win[axis.pos] + win[axis.size]];
    const other = layout[side === 'front' ? 'back' : 'front'];
    if (!other) return lines;
    // Skip edges of the other card that are hidden outside its frame
    const start = other.win[axis.pos], end = start + other.win[axis.size];
    return lines.concat(contentPoints(other, axis).filter(p => p >= start && p <= end));
}

// How far to shift so that the nearest of these points lands on a line, or 0 if none is close
function snapOffset(side, axis, points, reach) {
    let best = 0;
    let distance = reach;
    guideLines(side, axis).forEach(line => points.forEach(point => {
        const d = Math.abs(line - point);
        if (d <= distance) {
            distance = d;
            best = line - point;
        }
    }));
    return best;
}

let guideTimer;

function hideGuides() {
    document.querySelectorAll('.guide').forEach(g => g.remove());
}

// Draw every line the card is aligned with right now
function showGuides(side) {
    clearTimeout(guideTimer);
    hideGuides();
    const card = { ...layout[side], img: placeRect(layout[side].base, getPlacement(side)) };
    Object.values(AXES).forEach(axis => {
        const pageSize = axis.pos === 'x' ? A4_WIDTH : A4_HEIGHT;
        const points = contentPoints(card, axis);
        const drawn = [];
        guideLines(side, axis).forEach(line => {
            if (drawn.some(d => Math.abs(d - line) < 3) || !points.some(p => Math.abs(p - line) < 1.5)) return;
            drawn.push(line);
            const guide = document.createElement('div');
            guide.className = `guide ${axis.pos}`;
            // Keep lines on the very edge of the page visible
            guide.style[axis.before] = `${clamp(line / pageSize * 100, 0.1, 99.8)}%`;
            stage.append(guide);
        });
    });
}

const SNAP_REACH = 6; // screen pixels

// ---- Rotation ----

const MAX_ROTATION = 45;

function rotationInput(side) {
    return fieldGroups[currentMode][side].r;
}

function getRotation(side) {
    return clamp(num(rotationInput(side).value, 0), -MAX_ROTATION, MAX_ROTATION);
}

function setRotation(side, degrees) {
    const input = rotationInput(side);
    input.value = clamp(degrees, -MAX_ROTATION, MAX_ROTATION).toFixed(1);
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

// Tilt belongs to one scan, so a new file starts straight
function clearRotation(mode, sides) {
    const group = fieldGroups[mode];
    sides.forEach(side => { group[side].r.value = 0; });
    editHistory[mode].current = takeSnapshot(mode); // not an undo step of its own
}

// Show level lines over the card while its rotation changes
let levelTimer;
['front', 'back'].forEach(side => {
    const box = [...cardBoxes].find(b => b.dataset.side === side);
    Object.values(fieldGroups).filter(group => group[side]).forEach(group => group[side].r.addEventListener('input', () => {
        draftTuning = true; // keep turning smooth when the image is also tuned
        cardBoxes.forEach(b => b.classList.toggle('leveling', b === box));
        clearTimeout(levelTimer);
        levelTimer = setTimeout(() => box.classList.remove('leveling'), 2000);
    }));
});

const straightCache = { front: null, back: null };

// Returns the part of the source to draw, turned upright. Everything after this
// (margins, guides, stretching, tuning) works on the straightened card.
function straighten(side, source, crop) {
    const angle = getRotation(side);
    if (angle === 0) return { source, crop };

    // A whole page has more detail to keep, but turns smoothly only as a smaller draft
    const limit = currentMode !== 'certificate' ? 3000 : draftTuning ? 1200 : 4200;
    const scale = Math.min(1, limit / Math.max(crop.w, crop.h));
    const key = JSON.stringify([angle, crop, scale]);
    const cached = straightCache[side];
    if (cached && cached.original === source && cached.key === key) return cached.result;

    const canvas = turnImage(source, crop, angle, scale);
    const result = { source: canvas, crop: { x: 0, y: 0, w: canvas.width, h: canvas.height } };
    straightCache[side] = { original: source, key, result };
    return result;
}

cardBoxes.forEach(el => {
    const side = el.dataset.side;
    let drag = null;

    el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (renderFrame !== null) render();
        selectSide(side);
        el.setPointerCapture(e.pointerId);
        drag = {
            edge: e.target.dataset.edge,
            startX: e.clientX,
            startY: e.clientY,
            pxRatio: renderCanvas.width / previewCanvas.getBoundingClientRect().width,
            rotation: getRotation(side),
            rect: el.getBoundingClientRect(),
            card: layout[side],
            box: visibleBox(layout[side])
        };
    });

    el.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const { card, box, edge } = drag;
        const { win, base, img } = card;
        const delta = {
            x: (e.clientX - drag.startX) * drag.pxRatio,
            y: (e.clientY - drag.startY) * drag.pxRatio
        };
        if (!delta.x && !delta.y) return;
        if (edge === 'rotate') {
            const { rect, startX, startY } = drag;
            const angleAt = (x, y) => Math.atan2(y - rect.top - rect.height / 2, x - rect.left - rect.width / 2);
            const turned = (angleAt(e.clientX, e.clientY) - angleAt(startX, startY)) * 180 / Math.PI;
            setRotation(side, drag.rotation + (turned + 540) % 360 - 180);
            return;
        }

        const reach = e.ctrlKey ? 0 : SNAP_REACH * drag.pxRatio; // Ctrl = no snapping

        if (!edge) {
            Object.values(AXES).forEach(axis => {
                const { pos, size } = axis;
                let start = img[pos] + delta[pos];
                if (reach) start += snapOffset(side, axis, contentPoints(card, axis, start), reach);
                // Always leave a bit of the card in view so it can be grabbed again
                start = clamp(start, win[pos] + 80 - img[size], win[pos] + win[size] - 80);
                setAxis(side, axis, start, img[size]);
            });
        } else {
            // Scale along one axis, keeping the opposite edge where it is
            const axis = edge === 'left' || edge === 'right' ? AXES.x : AXES.y;
            const { pos, size } = axis;
            const fromStart = edge === axis.before;
            const boxLength = box[size];
            const anchor = box[pos] + (fromStart ? boxLength : 0);
            let k = (boxLength + (fromStart ? -delta[pos] : delta[pos])) / boxLength;

            // Snap the printed edge being pulled
            const edgeStart = contentPoints(card, axis)[fromStart ? 0 : 2] - anchor;
            const pulled = anchor + edgeStart * k;
            if (reach) k = (pulled + snapOffset(side, axis, [pulled], reach) - anchor) / edgeStart;

            k = clamp(k, 0.1 * base[size] / img[size], 4 * base[size] / img[size]);
            setAxis(side, axis, anchor + (img[pos] - anchor) * k, img[size] * k);
        }
        showGuides(side);
        requestUpdate();
    });

    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => {
        el.addEventListener(name, () => {
            if (drag) hideGuides();
            drag = null;
        });
    });
});

document.getElementById('position-reset').addEventListener('click', () => {
    Object.entries(fieldGroups[currentMode][activeSide]).forEach(([key, input]) => {
        if (!['polish', 'cut', 'erase'].includes(key)) input.value = input.defaultValue ?? 0;
    });
    if (currentMode === 'online') onlinePlacement[activeSide] = structuredClone(startPlacement[activeSide]);
    requestUpdate();
});

// ---- Finding the cards on a PDF page ----

// PDFs differ in page size and in where the cards are printed, so look for them:
// each card's border joins it into one large printed shape. Returns the outlines of
// the front and back in page pixels, or null when there aren't exactly two such shapes.
const foundCards = new WeakMap();

function findCards(page) {
    if (foundCards.has(page)) return foundCards.get(page);

    // Shrink to cells of 4 x 4 pixels that count as printed if any pixel in them is
    const CELL = 4;
    const cols = Math.ceil(page.width / CELL), rows = Math.ceil(page.height / CELL);
    const { data } = page.getContext('2d').getImageData(0, 0, page.width, page.height);
    const printed = new Uint8Array(cols * rows);
    for (let y = 0, p = 0; y < page.height; y++) {
        const row = Math.floor(y / CELL) * cols;
        for (let x = 0; x < page.width; x++, p += 4) {
            if (Math.min(data[p], data[p + 1], data[p + 2]) < 200) printed[row + (x >> 2)] = 1;
        }
    }

    // Outline every connected shape and keep the ones with the size and shape of a card
    const cards = [];
    const stack = [];
    for (let i = 0; i < printed.length; i++) {
        if (!printed[i]) continue;
        printed[i] = 0;
        stack.push(i);
        let left = cols, right = 0, top = rows, bottom = 0;
        while (stack.length) {
            const cell = stack.pop();
            const cx = cell % cols, cy = (cell - cx) / cols;
            left = Math.min(left, cx); right = Math.max(right, cx);
            top = Math.min(top, cy); bottom = Math.max(bottom, cy);
            for (let ny = Math.max(0, cy - 1); ny <= Math.min(rows - 1, cy + 1); ny++) {
                for (let nx = Math.max(0, cx - 1); nx <= Math.min(cols - 1, cx + 1); nx++) {
                    const next = ny * cols + nx;
                    if (printed[next]) { printed[next] = 0; stack.push(next); }
                }
            }
        }
        const w = (right - left + 1) * CELL, h = (bottom - top + 1) * CELL;
        if (w > page.width * 0.2 && w / h > 1.2 && w / h < 2.1) cards.push({ x: left * CELL, y: top * CELL, w, h });
    }

    let found = null;
    if (cards.length === 2 && Math.abs(cards[0].h / cards[1].h - 1) < 0.15) {
        const sideBySide = Math.abs(cards[0].y - cards[1].y) < cards[0].h / 2;
        cards.sort((a, b) => sideBySide ? a.x - b.x : a.y - b.y);
        found = { front: cards[0], back: cards[1] };
    }
    foundCards.set(page, found);
    return found;
}

// Size of a tilted card itself, from the size of the upright box around it
function untiltedSize(w, h, degrees) {
    const angle = Math.min(Math.abs(degrees), MAX_TILT) * Math.PI / 180;
    const sin = Math.sin(angle), cos = Math.cos(angle);
    const shrink = cos * cos - sin * sin;
    return { w: (w * cos - h * sin) / shrink, h: (h * cos - w * sin) / shrink };
}

// Sets both crops to the whole card, border included, with a little paper around it.
// The box around a tilted card reaches into its neighbour, so once the rotation is
// known (straightened) the crop is only as large as the card itself.
function cropToCards(straightened = false) {
    const page = cachedSourceCanvas;
    const cards = findCards(page);
    if (!cards) return false;
    const pad = page.width * 0.004; // the cards are only about 1% of the page apart
    Object.entries(cards).forEach(([side, card]) => {
        const { w, h } = untiltedSize(card.w, card.h, straightened ? getRotation(side) : 0);
        const crop = {
            x: (card.x + (card.w - w) / 2 - pad) / page.width,
            y: (card.y + (card.h - h) / 2 - pad) / page.height,
            w: (w + 2 * pad) / page.width,
            h: (h + 2 * pad) / page.height
        };
        Object.entries(crop).forEach(([key, part]) => { settings[side][key].value = (part * 100).toFixed(1); });
    });
    return true;
}

// Where Reset brings an online card back to
let startPlacement = { front: newPlacement(), back: newPlacement() };

// Crops and lays out a newly loaded PDF
function prepareOnlineCards() {
    fieldDefs.online.forEach(([key, , , , front, back]) => {
        settings.front[key].value = settings.front[key].defaultValue = front;
        settings.back[key].value = settings.back[key].defaultValue = back;
    });
    onlinePlacement.front = newPlacement();
    onlinePlacement.back = newPlacement();
    if (cropToCards()) {
        ['front', 'back'].forEach(side => {
            Object.values(settings[side]).forEach(input => { input.defaultValue = input.value; });
        });
        render();
        autoAlignOnline();
    }
    startPlacement = structuredClone(onlinePlacement);
    editHistory.online = { undo: [], redo: [], current: takeSnapshot('online') };
}

// ---- Tilt detection ----


// ---- Auto-align: both cards at once ----

// Sets every card level, whatever its rotation was, and says what was done.
// A card whose tilt can't be read keeps the rotation it has.
function autoStraighten() {
    const unclear = [];
    let straightened = false;
    ['front', 'back'].filter(hasCard).forEach(side => {
        const img = smartImages[side];
        const tilt = currentMode === 'online'
            ? detectTilt(cachedSourceCanvas, getCropRect(cachedSourceCanvas, settings[side]))
            : detectTilt(img, { x: 0, y: 0, w: img.width, h: img.height });
        if (tilt === null) {
            if (getRotation(side) === 0) unclear.push(side);
            return;
        }
        // Less than 0.15 degrees is not visible, so such a card is left untouched
        const level = Math.abs(tilt) < 0.15 ? 0 : Number((-tilt).toFixed(1));
        if (level === getRotation(side)) return;
        rotationInput(side).value = level;
        straightened = true;
    });
    if (unclear.length) return `Check tilt: ${unclear.join(', ')}`;
    return straightened ? 'Straightened' : '';
}

let noteTimer;

// Shows a short message above the page for a few seconds
function showNote(text) {
    clearTimeout(noteTimer);
    pageLabel.innerText = text || defaultPageLabel();
    if (text) noteTimer = setTimeout(() => { pageLabel.innerText = defaultPageLabel(); }, 5000);
}

function autoAlignOnline() {
    // Natural size of each printed card, without its margin or any stretching
    const cards = ['front', 'back'].map(side => {
        const { base, inset } = layout[side];
        return {
            side, base, inset,
            w: base.w * (1 - inset.left - inset.right),
            h: base.h * (1 - inset.top - inset.bottom)
        };
    });

    // Same width, as wide as looks good while leaving room above, between and below
    const heightPerWidth = cards.reduce((sum, c) => sum + c.h / c.w, 0);
    const width = Math.min(A4_WIDTH * 0.85, A4_HEIGHT * 0.9 / heightPerWidth);
    const gap = (A4_HEIGHT - width * heightPerWidth) / 3;

    let top = gap;
    cards.forEach(({ side, base, inset, w, h }) => {
        const scale = width / w;
        setAxis(side, AXES.x, (A4_WIDTH - width) / 2 - inset.left * base.w * scale, base.w * scale);
        setAxis(side, AXES.y, top - inset.top * base.h * scale, base.h * scale);
        top += h * scale + gap;
    });
}

function autoAlignSmart() {
    const sides = ['front', 'back'].filter(hasCard);
    // A photo already cropped to the card fills its frame edge to edge. One with a clearly
    // different shape would look stretched that way, so it is only centered.
    const cards = {};
    sides.forEach(side => {
        const { width: w, height: h } = smartImages[side];
        const { win } = layout[side];
        // Size of the straightened card inside its photo: a photo cropped tightly around
        // a tilted card is a bit larger than the card itself
        const { w: cardW, h: cardH } = untiltedSize(w, h, getRotation(side));
        const ratio = cardW / cardH / (win.w / win.h);
        cards[side] = { w: w / cardW, h: h / cardH, fits: ratio > 0.9 && ratio < 1.1 };
    });
    sides.forEach(side => {
        const p = smartSettings[side];
        p.x.value = p.y.value = 0;
        p.w.value = p.h.value = 100;
        p.z.value = cards[side].fits ? 1 : p.z.defaultValue;
    });
    render(); // the zoom changes each card's base size
    sides.filter(side => cards[side].fits).forEach(side => {
        const { win } = layout[side];
        Object.values(AXES).forEach(axis => {
            const length = win[axis.size] * cards[side][axis.size];
            setAxis(side, axis, win[axis.pos] + (win[axis.size] - length) / 2, length);
        });
    });
}

alignBtn.addEventListener('click', () => {
    if (currentMode === 'online') cropToCards();
    showNote(autoStraighten());
    if (currentMode === 'online') cropToCards(true);
    render(); // the straightened cards have new borders to align
    if (currentMode === 'online') autoAlignOnline();
    else autoAlignSmart();
    requestUpdate();
});

// ---- Undo and redo ----

const historyGroups = mode => mode === 'online' ? [settings, onlinePlacement] : [fieldGroups[mode]];

// Every adjustment of one mode as text, so two states are easy to compare
function takeSnapshot(mode) {
    const values = historyGroups(mode).map(group => sidesOf(mode).map(side =>
        Object.fromEntries(Object.entries(group[side]).map(([key, field]) => [key, field.value]))));
    return JSON.stringify({ values, tune: tuning[mode] });
}

function applySnapshot(mode, text) {
    const { values, tune } = JSON.parse(text);
    historyGroups(mode).forEach((group, g) => sidesOf(mode).forEach((side, i) => {
        Object.entries(values[g][i]).forEach(([key, value]) => { group[side][key].value = value; });
    }));
    tuning[mode] = tune;
}

const HISTORY_LIMIT = 100;
const editHistory = {
    online: { undo: [], redo: [], current: takeSnapshot('online') },
    smart: { undo: [], redo: [], current: takeSnapshot('smart') },
    certificate: { undo: [], redo: [], current: takeSnapshot('certificate') }
};

function updateHistoryButtons() {
    document.getElementById('undo-btn').disabled = editHistory[currentMode].undo.length === 0;
    document.getElementById('redo-btn').disabled = editHistory[currentMode].redo.length === 0;
}

// Adds one step if anything changed since the last one
function recordHistory() {
    const h = editHistory[currentMode];
    const now = takeSnapshot(currentMode);
    if (now === h.current) return;
    h.undo.push(h.current);
    if (h.undo.length > HISTORY_LIMIT) h.undo.shift();
    h.redo = [];
    h.current = now;
    updateHistoryButtons();
}

function stepHistory(from, to) {
    if (!isReady() || cropping || stroke) return;
    recordHistory();
    const h = editHistory[currentMode];
    if (h[from].length === 0) return;
    h[to].push(h.current);
    h.current = h[from].pop();
    applySnapshot(currentMode, h.current);
    syncTuneInputs();
    hideGuides();
    updateHistoryButtons();
    requestUpdate();
}

const undo = () => stepHistory('undo', 'redo');
const redo = () => stepHistory('redo', 'undo');

document.getElementById('undo-btn').addEventListener('click', undo);
document.getElementById('redo-btn').addEventListener('click', redo);

// A step is saved when an action ends, so a whole drag or button hold is one undo
['pointerup', 'pointercancel', 'click', 'change'].forEach(name => window.addEventListener(name, recordHistory));

window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redo();
    else undo();
});

// ---- Image tuning ----

const tuneInputs = document.querySelectorAll('[data-tune]');
const tuneBoth = document.getElementById('tune-both');
const polishBox = document.getElementById('polish');
const cutBox = document.getElementById('cut-line');
let draftTuning = false; // low-res tuning while a slider moves, full quality once it settles

const tuneSides = () => tuneBoth.checked ? sidesOf(currentMode) : [activeSide];

function syncTuneInputs() {
    const values = tuning[currentMode][activeSide];
    tuneInputs.forEach(input => {
        input.value = values[input.dataset.tune];
        input.nextElementSibling.value = input.value;
    });
    polishBox.checked = certificateSettings.front.polish.value === 1;
    cutBox.checked = certificateSettings.front.cut.value === 1;
}

[[polishBox, 'polish'], [cutBox, 'cut']].forEach(([box, key]) => {
    box.addEventListener('change', () => {
        certificateSettings.front[key].value = box.checked ? 1 : 0;
        requestUpdate();
    });
});

tuneInputs.forEach(input => {
    input.addEventListener('input', () => {
        tuneSides().forEach(side => {
            tuning[currentMode][side][input.dataset.tune] = Number(input.value);
        });
        input.nextElementSibling.value = input.value;
        draftTuning = true;
        requestUpdate();
    });
});

document.getElementById('tune-reset').addEventListener('click', () => {
    tuneSides().forEach(side => { tuning[currentMode][side] = newTune(); });
    if (currentMode === 'certificate') {
        certificateSettings.front.polish.value = certificateSettings.front.cut.value = 1;
    }
    syncTuneInputs();
    requestUpdate();
});

const tunedCache = { front: null, back: null };

// Returns what to draw for a card: the untouched source, or a tuned copy of the
// cropped area. The copy is cached, so moving and stretching stay fast.
function getTunedSource(side, source, crop, keepPaperWhite) {
    const tune = tuning[currentMode][side];
    if (Object.values(tune).every(v => v === 0)) return { image: source, ...crop };

    const key = JSON.stringify([tune, crop, draftTuning]);
    const cached = tunedCache[side];
    if (cached && cached.source === source && cached.key === key) return cached.result;

    const full = currentMode === 'certificate' ? 4200 : 3000;
    const scale = Math.min(1, (draftTuning ? 1000 : full) / Math.max(crop.w, crop.h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(crop.w * scale));
    canvas.height = Math.max(1, Math.round(crop.h * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (keepPaperWhite) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);

    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    tunePixels(pixels, tune, keepPaperWhite ? findPaper(pixels) : null);
    ctx.putImageData(pixels, 0, 0);

    const result = { image: canvas, x: 0, y: 0, w: canvas.width, h: canvas.height };
    tunedCache[side] = { source, key, result };
    return result;
}

// Marks the white paper around a card (white pixels connected to the border),
// so that tuning a PDF card doesn't tint the page around it.
function findPaper({ data, width, height }) {
    const paper = new Uint8Array(width * height);
    const stack = new Int32Array(width * height);
    let top = 0;
    const visit = (i) => {
        if (!paper[i] && data[i * 4] > 245 && data[i * 4 + 1] > 245 && data[i * 4 + 2] > 245) {
            paper[i] = 1;
            stack[top++] = i;
        }
    };
    for (let x = 0; x < width; x++) { visit(x); visit((height - 1) * width + x); }
    for (let y = 0; y < height; y++) { visit(y * width); visit(y * width + width - 1); }
    while (top > 0) {
        const i = stack[--top];
        const x = i % width;
        if (x > 0) visit(i - 1);
        if (x < width - 1) visit(i + 1);
        if (i >= width) visit(i - width);
        if (i < width * (height - 1)) visit(i + width);
    }
    return paper;
}

function tunePixels({ data, width, height }, tune, skip) {
    const gamma = Math.pow(2, -tune.brightness / 100);
    const contrast = tune.contrast < 0 ? 1 + tune.contrast / 200 : 1 + tune.contrast / 100;
    const saturation = 1 + tune.saturation / 100;
    const warmth = tune.warmth / 100 * 0.2;
    const sharpness = tune.sharpness / 100 * 2;

    // Per-channel curves
    const curve = (gain) => Float32Array.from({ length: 256 }, (_, v) => {
        const lit = 255 * Math.pow(Math.min(1, v / 255 * gain), gamma);
        return clamp((lit - 128) * contrast + 128, 0, 255);
    });
    const red = curve(1 + warmth), green = curve(1), blue = curve(1 - warmth);

    // Original brightness of each pixel, used to find edges for sharpening
    let luma = null;
    if (sharpness > 0) {
        luma = new Uint8Array(width * height);
        for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
            luma[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        }
    }
    const radius = Math.max(1, Math.round(width / 1200));

    for (let y = 0, i = 0; y < height; y++) {
        const up = Math.max(0, y - radius) * width;
        const down = Math.min(height - 1, y + radius) * width;
        for (let x = 0; x < width; x++, i++) {
            if (skip && skip[i]) continue;
            const p = i * 4;
            const r = red[data[p]], g = green[data[p + 1]], b = blue[data[p + 2]];
            const gray = 0.299 * r + 0.587 * g + 0.114 * b;
            let detail = 0;
            if (luma) {
                const left = Math.max(0, x - radius), right = Math.min(width - 1, x + radius);
                const around = luma[up + x] + luma[down + x] + luma[y * width + left] + luma[y * width + right];
                detail = (luma[i] - around / 4) * sharpness;
            }
            // Uint8ClampedArray clamps to 0-255 for us
            data[p] = gray + (r - gray) * saturation + detail;
            data[p + 1] = gray + (g - gray) * saturation + detail;
            data[p + 2] = gray + (b - gray) * saturation + detail;
        }
    }
}

function loadSmartImage(file, side) {
    if (!file.type.startsWith('image/')) {
        alert('Please choose an image file.');
        return;
    }
    const reader = new FileReader();
    reader.onload = () => {
        const img = new Image();
        img.onload = () => {
            smartImages[side] = img;
            clearRotation('smart', [side]);
            if (side === 'front') frontName = file.name;
            activeSide = side;
            refreshUI();
        };
        img.onerror = () => alert('This image could not be opened. Try a JPG or PNG.');
        img.src = reader.result;
    };
    reader.readAsDataURL(file);
}

// Draws the first page of a PDF; getScale picks the size from the page's own size in points
async function drawPdfPage(file, getScale, number = 1) {
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const page = await pdf.getPage(number);
    const viewport = page.getViewport({ scale: getScale(page.getViewport({ scale: 1 })) });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    pdf.destroy();
    return canvas;
}

let pdfRun = 0;

async function loadPdf(file) {
    if (file.type !== 'application/pdf') {
        alert('Please choose a PDF file.');
        return;
    }
    const run = ++pdfRun;
    setStatus('Reading PDF…');
    try {
        const canvas = await drawPdfPage(file, () => 5); // about 360 DPI on A4

        if (run !== pdfRun) return; // another PDF was chosen meanwhile
        cachedSourceCanvas = canvas;
        pdfName = file.name;
        currentMode = 'online';
        prepareOnlineCards();
    } catch (error) {
        console.error(error);
        if (run !== pdfRun) return;
        alert('This PDF could not be opened.');
    }
    refreshUI();
}

// ---- Certificates ----

// Loading them, one or many, is in batch.js; cleaning them is in certificate.js
const turnBtn = document.getElementById('turn-btn');
turnBtn.addEventListener('click', turnScan);

const certificatePage = () => (certificateSettings.front.cut.value && certificate.cut) || certificate.whole;

const shownPage = () => certificateSettings.front.polish.value ? certificatePage().clean : certificate.original;

// Draws the straightened page, or the given part of it, into a rectangle on the sheet
function drawPage(ctx, part, to) {
    const source = withoutErased(shownPage());
    const { source: straight, crop } = straighten('front', source, { x: 0, y: 0, w: source.width, h: source.height });
    const from = part
        ? { x: part.x * crop.w, y: part.y * crop.h, w: part.w * crop.w, h: part.h * crop.h }
        : crop;
    const src = getTunedSource('front', straight, from, true);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src.image, src.x, src.y, src.w, src.h, to.x, to.y, to.w, to.h);
}

function drawCertificate(ctx) {
    const fields = certificateSettings.front;
    const crop = fields.crop.value;
    let { base, inset } = certificatePage();
    if (crop) {
        // The cropped part fills the sheet, with the same small margin around it
        const w = crop.w * certificate.original.width, h = crop.h * certificate.original.height;
        const scale = fullPageScale({ w, h });
        base = { x: (A4_WIDTH - w * scale) / 2, y: (A4_HEIGHT - h * scale) / 2, w: w * scale, h: h * scale };
        inset = noMargins;
    }
    const img = placeRect(base, fields);
    drawPage(ctx, crop, img);
    layout.front = { win: { x: 0, y: 0, w: A4_WIDTH, h: A4_HEIGHT }, base, img, inset };
}

// ---- Cropping a certificate ----

const cropBox = document.getElementById('crop-box');
const cropBtn = document.getElementById('crop-btn');
const MIN_CROP = 0.05;
let cropping = null; // the crop being drawn, in the same form as the crop setting

// Where the whole page is shown while cropping
function cropView() {
    const { width, height } = certificate.original;
    const scale = Math.min(A4_WIDTH / width, A4_HEIGHT / height);
    return { x: (A4_WIDTH - width * scale) / 2, y: (A4_HEIGHT - height * scale) / 2, w: width * scale, h: height * scale };
}

function drawCropView(ctx) {
    drawPage(ctx, null, cropView());
}

// Shows the crop frame and its buttons while cropping, and the usual ones otherwise
function showCropTool() {
    const single = currentMode === 'certificate' && isReady();
    cropBtn.hidden = !single || !!cropping;
    ['crop-apply', 'crop-cancel'].forEach(id => { document.getElementById(id).hidden = !cropping; });
    cropBox.hidden = !cropping;
    if (!cropping) return;
    ['turn-btn', 'clear-btn', 'erase-btn'].forEach(id => { document.getElementById(id).hidden = true; });
    document.querySelector('.text-btn[data-pick="certificate"]').hidden = true;
    controls.inert = true;
    downloadBtn.disabled = true;
    placeCropBox();
}

function placeCropBox() {
    const view = cropView();
    cropBox.style.left = `${(view.x + cropping.x * view.w) / A4_WIDTH * 100}%`;
    cropBox.style.top = `${(view.y + cropping.y * view.h) / A4_HEIGHT * 100}%`;
    cropBox.style.width = `${cropping.w * view.w / A4_WIDTH * 100}%`;
    cropBox.style.height = `${cropping.h * view.h / A4_HEIGHT * 100}%`;
}

cropBtn.addEventListener('click', () => {
    if (!certificate) return;
    // Start from the present crop, or from the print the app found
    const { inset } = certificatePage();
    cropping = certificateSettings.front.crop.value
        ? { ...certificateSettings.front.crop.value }
        : { x: inset.left, y: inset.top, w: 1 - inset.left - inset.right, h: 1 - inset.top - inset.bottom };
    showZoom();
    clearTimeout(debounceTimer);
    outputVersion++; // stop a save file that is still being made
    outputDirty = false;
    setStatus('');
    showNote('');
    pageLabel.innerText = 'Drag the edges to crop';
    showCropTool();
    render();
});

function finishCrop(apply) {
    if (!cropping) return;
    const fields = certificateSettings.front;
    if (apply) {
        fields.crop.value = cropping;
        // The new crop is fitted to the sheet afresh
        fields.x.value = fields.y.value = 0;
        fields.w.value = fields.h.value = 100;
    }
    cropping = null;
    refreshUI();
    if (apply) recordHistory();
}

document.getElementById('crop-apply').addEventListener('click', () => finishCrop(true));
document.getElementById('crop-cancel').addEventListener('click', () => finishCrop(false));

window.addEventListener('keydown', (e) => {
    if (!cropping || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    if (e.key === 'Enter' && e.target.closest?.('button')) return; // the button's own action
    e.preventDefault();
    finishCrop(e.key === 'Enter');
});

{
    let drag = null;
    cropBox.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        cropBox.setPointerCapture(e.pointerId);
        drag = { edges: e.target.dataset.crop || '', x: e.clientX, y: e.clientY, start: { ...cropping } };
    });
    cropBox.addEventListener('pointermove', (e) => {
        if (!drag || !cropping) return;
        const rect = stage.getBoundingClientRect();
        const view = cropView();
        const { start, edges } = drag;
        const dx = (e.clientX - drag.x) / rect.width * A4_WIDTH / view.w;
        const dy = (e.clientY - drag.y) / rect.height * A4_HEIGHT / view.h;
        let left = start.x, top = start.y, right = start.x + start.w, bottom = start.y + start.h;
        if (!edges) {
            left = clamp(left + dx, 0, 1 - start.w);
            top = clamp(top + dy, 0, 1 - start.h);
            right = left + start.w;
            bottom = top + start.h;
        }
        if (edges.includes('w')) left = clamp(left + dx, 0, right - MIN_CROP);
        if (edges.includes('e')) right = clamp(right + dx, left + MIN_CROP, 1);
        if (edges.includes('n')) top = clamp(top + dy, 0, bottom - MIN_CROP);
        if (edges.includes('s')) bottom = clamp(bottom + dy, top + MIN_CROP, 1);
        cropping = { x: left, y: top, w: right - left, h: bottom - top };
        placeCropBox();
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => {
        cropBox.addEventListener(name, () => { drag = null; });
    });
}

// ---- Erasing marks from a certificate ----

const eraseBtn = document.getElementById('erase-btn');
const eraseLayer = document.getElementById('erase-layer');
const eraseSize = document.getElementById('erase-size');
const brushRing = document.getElementById('brush-ring');
let erasing = false;
let stroke = null; // the stroke being drawn

let erasedCache = null; // { page, strokes, keys, patches, canvas }

// A copy of the page with all eraser strokes applied, for drawing and for erasing more
function erasedPage(page) {
    const strokes = certificateSettings.front.erase.value;
    if (erasedCache?.page === page && erasedCache.strokes === strokes) return erasedCache.canvas;

    // Usually there is just one stroke more than last time, or one less after an undo
    const keys = strokes.map(s => JSON.stringify(s));
    const old = erasedCache?.page === page ? erasedCache : null;
    let same = 0;
    while (old && same < keys.length && old.keys[same] === keys[same]) same++;
    const patches = old ? old.patches.slice(0, same) : [];
    let canvas = old?.canvas;
    if (!old || same < old.keys.length) {
        canvas = document.createElement('canvas');
        canvas.width = page.width;
        canvas.height = page.height;
        canvas.getContext('2d', { willReadFrequently: true }).drawImage(page, 0, 0);
        patches.flat().forEach(patch => canvas.getContext('2d').drawImage(patch.image, patch.x, patch.y));
    }
    const ctx = canvas.getContext('2d');
    const polished = certificateSettings.front.polish.value === 1;
    strokes.slice(same).forEach(s => patches.push(eraseStroke(ctx, s, polished)));
    erasedCache = { page, strokes, keys, patches, canvas };
    straightCache.front = tunedCache.front = null; // made from the canvas as it was before
    return canvas;
}

const withoutErased = page => certificateSettings.front.erase.value.length ? erasedPage(page) : page;

// How the page lies on the sheet: converts between A4 pixels and page pixels
function pageMapping() {
    const { img } = layout.front;
    const page = certificate.original;
    const part = certificateSettings.front.crop.value || { x: 0, y: 0, w: 1, h: 1 };
    const scaleX = img.w / (part.w * page.width), scaleY = img.h / (part.h * page.height);
    const angle = getRotation('front') * Math.PI / 180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const middle = { x: page.width / 2, y: page.height / 2 };
    return {
        scale: Math.sqrt(scaleX * scaleY),
        // Sets a canvas up to draw in page pixels
        apply(ctx) {
            ctx.translate(img.x - part.x * page.width * scaleX, img.y - part.y * page.height * scaleY);
            ctx.scale(scaleX, scaleY);
            ctx.translate(middle.x, middle.y);
            ctx.rotate(angle);
            ctx.translate(-middle.x, -middle.y);
        },
        toPage(x, y) {
            const dx = (x - img.x) / scaleX + part.x * page.width - middle.x;
            const dy = (y - img.y) / scaleY + part.y * page.height - middle.y;
            return { x: middle.x + dx * cos + dy * sin, y: middle.y - dx * sin + dy * cos };
        },
        toSheet(x, y) {
            const dx = x - middle.x, dy = y - middle.y;
            return {
                x: img.x + (middle.x + dx * cos - dy * sin - part.x * page.width) * scaleX,
                y: img.y + (middle.y + dx * sin + dy * cos - part.y * page.height) * scaleY
            };
        }
    };
}

// Shows the brush and its size while erasing, and the usual buttons otherwise
function showEraser() {
    const single = currentMode === 'certificate' && isReady();
    eraseBtn.hidden = !single || erasing || !!cropping;
    document.getElementById('erase-tools').hidden = !erasing || !!spots;
    document.getElementById('spot-tools').hidden = spotLayer.hidden = !spots;
    eraseLayer.hidden = !erasing || !!spots;
    if (single && !cropping) {
        [cropBtn, turnBtn, document.getElementById('clear-btn'), document.querySelector('.text-btn[data-pick="certificate"]')]
            .forEach(button => { button.hidden = erasing; });
    }
}

function setErasing(on) {
    if (on && !certificate) return;
    erasing = on;
    stroke = spots = null;
    showEraser();
    showNote(on ? 'Brush over a mark to erase it' : '');
    if (on) placeRing(...viewCenter());
    render();
}

function placeRing(x, y) {
    brushRing.style.left = `${x / A4_WIDTH * 100}%`;
    brushRing.style.top = `${y / A4_HEIGHT * 100}%`;
    brushRing.style.width = `${eraseSize.value / A4_WIDTH * 100}%`;
}

function setBrushSize(size) {
    eraseSize.value = size;
    brushRing.style.width = `${eraseSize.value / A4_WIDTH * 100}%`;
}

eraseBtn.addEventListener('click', () => setErasing(true));
document.getElementById('erase-done').addEventListener('click', () => setErasing(false));
eraseSize.addEventListener('input', () => placeRing(...viewCenter())); // shows the size on the page

// The app points out what may be spots; only those the user agrees with are erased
const spotLayer = document.getElementById('spot-layer');
let spots = null; // [{ x, y, size, remove }] while they are shown

document.getElementById('find-spots').addEventListener('click', () => {
    if (renderFrame !== null) render();
    const polished = certificateSettings.front.polish.value === 1;
    const page = erasedPage(shownPage()), mapping = pageMapping();
    const onSheet = spot => mapping.toSheet(spot.x * page.width, spot.y * page.height);
    const found = findSpots(page, polished).filter(spot => {
        const { x, y } = onSheet(spot);
        return x > 0 && y > 0 && x < A4_WIDTH && y < A4_HEIGHT;
    });
    if (!found.length) {
        showNote('No loose spots found. Use the brush for marks near the print');
        return;
    }
    spots = found.map(spot => ({ ...spot, remove: true }));
    spotLayer.replaceChildren(...spots.map((spot, i) => {
        const { x, y } = onSheet(spot);
        const ring = document.createElement('button');
        ring.style.left = `${x / A4_WIDTH * 100}%`;
        ring.style.top = `${y / A4_HEIGHT * 100}%`;
        ring.style.width = `${spot.size * page.width * mapping.scale / A4_WIDTH * 140}%`;
        ring.title = 'Click to keep or remove this mark';
        ring.setAttribute('aria-label', `Spot ${i + 1}`);
        ring.addEventListener('click', () => {
            spot.remove = !spot.remove;
            countSpots();
        });
        return ring;
    }));
    showEraser();
    countSpots();
});

function countSpots() {
    [...spotLayer.children].forEach((ring, i) => ring.setAttribute('aria-pressed', spots[i].remove));
    const count = spots.filter(spot => spot.remove).length;
    const button = document.getElementById('spots-remove');
    button.innerText = `Remove ${count}`;
    button.disabled = !count;
    pageLabel.innerText = 'Check the rings. Click one to keep that mark';
}

function finishSpots(remove) {
    if (!spots) return;
    const { erase } = certificateSettings.front;
    const strokes = spots.filter(spot => spot.remove).map(({ x, y, size }) => ({ size, points: [x, y] }));
    spots = null;
    showEraser();
    showNote(remove ? `${strokes.length} ${strokes.length === 1 ? 'spot' : 'spots'} removed` : 'Brush over a mark to erase it');
    if (!remove) return;
    erase.value = [...erase.value, ...strokes];
    requestUpdate();
    recordHistory();
}

document.getElementById('spots-remove').addEventListener('click', () => finishSpots(true));
document.getElementById('spots-cancel').addEventListener('click', () => finishSpots(false));

window.addEventListener('keydown', (e) => {
    if (!erasing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '[') setBrushSize(eraseSize.value * 0.8);
    else if (e.key === ']') setBrushSize(eraseSize.value * 1.25);
    else if (e.key === 'Escape') spots ? finishSpots(false) : setErasing(false);
    else return;
    e.preventDefault();
});

{
    const sheetPoint = (e) => {
        const rect = eraseLayer.getBoundingClientRect();
        return { x: (e.clientX - rect.left) / rect.width * A4_WIDTH, y: (e.clientY - rect.top) / rect.height * A4_HEIGHT };
    };

    // The page itself is redone when the stroke ends
    const addPoint = (e) => {
        const { x, y } = sheetPoint(e);
        const { mapping, page, points } = stroke;
        const spot = mapping.toPage(x, y);
        const short = value => Math.round(value * 1e5) / 1e5;
        const to = [short(spot.x / page.width), short(spot.y / page.height)];
        if (points.at(-2) === to[0] && points.at(-1) === to[1]) return;
        points.push(...to);
    };

    // Shows at once what the new points of the stroke do
    const showStroke = () => {
        const { mapping, page, points, size, shown } = stroke;
        if (shown === points.length) return;
        stroke.shown = points.length;
        const ctx = previewCanvas.getContext('2d');
        const last = points.slice(Math.max(0, shown - 2)).map((value, i) => value * (i % 2 ? page.height : page.width));
        const patch = healPiece(page.getContext('2d'), last, size * page.width / 2, certificateSettings.front.polish.value === 1, true);
        if (!patch) return;
        ctx.save();
        ctx.scale(previewCanvas.width / A4_WIDTH, previewCanvas.height / A4_HEIGHT);
        mapping.apply(ctx);
        ctx.drawImage(patch.image, patch.x, patch.y);
        ctx.restore();
    };

    eraseLayer.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || stroke) return;
        e.preventDefault();
        if (renderFrame !== null) render();
        eraseLayer.setPointerCapture(e.pointerId);
        const mapping = pageMapping(), page = erasedPage(shownPage());
        stroke = { mapping, page, pointer: e.pointerId, size: eraseSize.value / mapping.scale / page.width, points: [], shown: 0 };
        const { x, y } = sheetPoint(e);
        placeRing(x, y);
        addPoint(e);
        showStroke();
    });
    eraseLayer.addEventListener('pointermove', (e) => {
        if (stroke && e.pointerId !== stroke.pointer) return;
        const { x, y } = sheetPoint(e);
        placeRing(x, y);
        if (!stroke) return;
        (e.getCoalescedEvents?.() || []).concat(e).forEach(addPoint);
        showStroke();
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => {
        eraseLayer.addEventListener(name, (e) => {
            if (!stroke || e.pointerId !== stroke.pointer) return;
            const { size, points } = stroke;
            stroke = null;
            const { erase } = certificateSettings.front;
            erase.value = [...erase.value, { size, points }];
            requestUpdate();
        });
    });
}

const noMargins = { left: 0, top: 0, right: 0, bottom: 0 };
const marginCache = { front: null, back: null };

// Measures the white paper around the printed card in a crop, so that the outline,
// handles and guides follow the card's own border
function findMargins(side, source, crop) {
    const key = JSON.stringify(crop);
    const cached = marginCache[side];
    if (cached && cached.source === source && cached.key === key) return cached.margins;

    let margins = noMargins;
    const w = Math.round(crop.w), h = Math.round(crop.h);
    if (w > 0 && h > 0) {
        const { data } = source.getContext('2d').getImageData(Math.round(crop.x), Math.round(crop.y), w, h);
        const columns = new Uint32Array(w), rows = new Uint32Array(h);
        for (let y = 0, p = 0; y < h; y++) {
            for (let x = 0; x < w; x++, p += 4) {
                const printed = data[p + 3] > 0 && Math.min(data[p], data[p + 1], data[p + 2]) < 235;
                if (printed) { columns[x]++; rows[y]++; }
            }
        }
        // Ignore specks: a line counts once 1% of it is printed
        const inColumn = n => n > h * 0.01, inRow = n => n > w * 0.01;
        const left = columns.findIndex(inColumn), top = rows.findIndex(inRow);
        if (left >= 0 && top >= 0) {
            margins = {
                left: left / w,
                top: top / h,
                right: 1 - (columns.findLastIndex(inColumn) + 1) / w,
                bottom: 1 - (rows.findLastIndex(inRow) + 1) / h
            };
        }
    }
    marginCache[side] = { source, key, margins };
    return margins;
}

// Crop settings (percentages) as pixels of the PDF page
function getCropRect(source, { x, y, w, h }) {
    return {
        x: num(x.value, 0) / 100 * source.width,
        y: num(y.value, 0) / 100 * source.height,
        w: Math.max(num(w.value, 1), 1) / 100 * source.width,
        h: Math.max(num(h.value, 1), 1) / 100 * source.height
    };
}

function drawCroppedImages(ctx, sourceCanvas) {
    const frontRect = getCropRect(sourceCanvas, settings.front);
    const backRect = getCropRect(sourceCanvas, settings.back);

    // We will place the left (front) image on top, and right (back) image on bottom.
    
    // Calculate aspect ratios based on the crop regions
    const frontRatio = frontRect.w / frontRect.h;
    const backRatio = backRect.w / backRect.h;

    // Base width for scaling
    const baseTargetWidth = A4_WIDTH * 0.85;
    
    // The front card has the correct standard aspect ratio.
    // We apply a larger zoom to the front card as requested.
    const frontZoom = 1.035;
    const targetFrontWidth = baseTargetWidth * frontZoom;
    const targetFrontHeight = targetFrontWidth / frontRatio;
    
    // The back card has a wider crop area (41.5%). We base its height on the 
    // UNZOOMED front height so we can scale them independently.
    // We increase the zoom on the back card to make it larger as requested.
    const baseFrontHeight = baseTargetWidth / frontRatio;
    const backZoom = 1.035; 
    const targetBackHeight = baseFrontHeight * backZoom;
    const targetBackWidth = targetBackHeight * backRatio;

    // Center each image horizontally independently
    const drawFrontX = (A4_WIDTH - targetFrontWidth) / 2;
    
    // The back image has a bit more white space on its right side in the PDF crop.
    // When centered mathematically, the actual card looks slightly shifted to the left.
    // We add a small offset to push it to the right so the physical cards align perfectly.
    const backVisualOffsetX = A4_WIDTH * 0.006; // Push right by ~0.6% of page width
    const drawBackX = ((A4_WIDTH - targetBackWidth) / 2) + backVisualOffsetX;
    
    // Calculate vertical positions
    // We will dynamically center both images vertically on the A4 page
    // The crop boxes include extra white padding vertically. To reduce the visual gap 
    // between the cards significantly, we use a negative gap to overlap that white space.
    const gap = A4_HEIGHT * -0.01; 
    
    // Push the images aggressively to the very top of the A4 page (0.5% printable margin)
    const topMargin = A4_HEIGHT * 0.005; 
    const drawFrontY = topMargin;
    const drawBackY = drawFrontY + targetFrontHeight + gap;

    const page = { x: 0, y: 0, w: A4_WIDTH, h: A4_HEIGHT };
    const drawCard = (side, crop, base) => {
        const img = placeRect(base, onlinePlacement[side]);
        const straight = straighten(side, sourceCanvas, crop);
        const src = getTunedSource(side, straight.source, straight.crop, true);
        ctx.drawImage(src.image, src.x, src.y, src.w, src.h, img.x, img.y, img.w, img.h);
        layout[side] = { win: page, base, img, inset: findMargins(side, straight.source, straight.crop) };
    };

    // The crops include white paper that overlaps the other card. Multiply keeps
    // that paper from covering the other card when one is moved or stretched.
    ctx.globalCompositeOperation = 'multiply';
    drawCard('front', frontRect, { x: drawFrontX, y: drawFrontY, w: targetFrontWidth, h: targetFrontHeight });
    drawCard('back', backRect, { x: drawBackX, y: drawBackY, w: targetBackWidth, h: targetBackHeight });
    ctx.globalCompositeOperation = 'source-over';
}

// The two rounded windows on the page (standard card ratio, 88% of the page width)
function smartFrames() {
    const w = A4_WIDTH * 0.88;
    const h = w / 1.585;
    const x = (A4_WIDTH - w) / 2;
    const top = 150;
    const gap = 160;
    return { front: { x, y: top, w, h }, back: { x, y: top + h + gap, w, h } };
}

// Place the photo upload boxes exactly over those windows
Object.entries(smartFrames()).forEach(([side, frame]) => {
    const box = document.querySelector(`.upload-box[data-pick="${side}"]`);
    box.style.left = `${frame.x / A4_WIDTH * 100}%`;
    box.style.top = `${frame.y / A4_HEIGHT * 100}%`;
    box.style.width = `${frame.w / A4_WIDTH * 100}%`;
    box.style.height = `${frame.h / A4_HEIGHT * 100}%`;
});

function drawSmartImages(ctx) {
    const cornerRadius = 80;
    
    // Helper to draw the curved window, fill it black, and fit the image inside
    function drawRoundedWindowAndImage(side, img, wx, wy, ww, wh, radius) {
        const settings = smartSettings[side];
        ctx.save();
        
        // Create rounded path
        ctx.beginPath();
        ctx.moveTo(wx + radius, wy);
        ctx.lineTo(wx + ww - radius, wy);
        ctx.quadraticCurveTo(wx + ww, wy, wx + ww, wy + radius);
        ctx.lineTo(wx + ww, wy + wh - radius);
        ctx.quadraticCurveTo(wx + ww, wy + wh, wx + ww - radius, wy + wh);
        ctx.lineTo(wx + radius, wy + wh);
        ctx.quadraticCurveTo(wx, wy + wh, wx, wy + wh - radius);
        ctx.lineTo(wx, wy + radius);
        ctx.quadraticCurveTo(wx, wy, wx + radius, wy);
        ctx.closePath();
        
        // Fill black window background
        ctx.fillStyle = '#000000';
        ctx.fill();
        
        // Clip to this rounded rectangle so the image gets the same curved borders
        ctx.clip();
        
        // Fit image into window (using 'cover' logic + a small zoom to crop borders)
        const imgRatio = img.width / img.height;
        const winRatio = ww / wh;
        let dw, dh;
        
        if (imgRatio > winRatio) {
            // Image is wider than window: scale height to fit, width overflows
            dh = wh;
            dw = wh * imgRatio;
        } else {
            // Image is taller than window: scale width to fit, height overflows
            dw = ww;
            dh = ww / imgRatio;
        }
        
        // Apply the dynamic zoom factor
        const zoom = Math.max(num(settings.z.value, 1), 0.05);
        dw = dw * zoom;
        dh = dh * zoom;
        
        // Center the scaled image inside the window, applying user offsets and stretch
        const base = { x: wx + (ww - dw) / 2, y: wy + (wh - dh) / 2, w: dw, h: dh };
        const rect = placeRect(base, settings);
        layout[side] = { win: { x: wx, y: wy, w: ww, h: wh }, base, img: rect, inset: noMargins };
        
        const straight = straighten(side, img, { x: 0, y: 0, w: img.width, h: img.height });
        const src = getTunedSource(side, straight.source, straight.crop, false);
        ctx.drawImage(src.image, src.x, src.y, src.w, src.h, rect.x, rect.y, rect.w, rect.h);
        
        ctx.restore();
        
        // Draw a thin border around the window
        ctx.beginPath();
        ctx.moveTo(wx + radius, wy);
        ctx.lineTo(wx + ww - radius, wy);
        ctx.quadraticCurveTo(wx + ww, wy, wx + ww, wy + radius);
        ctx.lineTo(wx + ww, wy + wh - radius);
        ctx.quadraticCurveTo(wx + ww, wy + wh, wx + ww - radius, wy + wh);
        ctx.lineTo(wx + radius, wy + wh);
        ctx.quadraticCurveTo(wx, wy + wh, wx, wy + wh - radius);
        ctx.lineTo(wx, wy + radius);
        ctx.quadraticCurveTo(wx, wy, wx + radius, wy);
        ctx.closePath();
        
        ctx.lineWidth = 4; // Thin border
        ctx.strokeStyle = '#000000';
        ctx.stroke();
    }
    
    Object.entries(smartFrames()).forEach(([side, { x, y, w, h }]) => {
        const img = smartImages[side];
        if (img) drawRoundedWindowAndImage(side, img, x, y, w, h, cornerRadius);
    });
}

// Browsers save JPEGs without a print size, so other programs have to guess one.
// Stamping 300 DPI makes 2480 x 3508 pixels exactly A4 (210 x 297 mm) everywhere.
async function withPrintSize(blob) {
    const jpeg = new Uint8Array(await blob.arrayBuffer());
    const jfif = [0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 1, 300 >> 8, 300 & 255, 300 >> 8, 300 & 255, 0, 0];
    const hasJfif = jfif.slice(0, 2).concat(jfif.slice(4, 9)).every((b, i) => jpeg[i < 2 ? i + 2 : i + 4] === b);
    // Replace the browser's own header if there is one, otherwise add it after the start marker
    const rest = hasJfif ? 4 + (jpeg[4] << 8 | jpeg[5]) : 2;
    return new Blob([jpeg.subarray(0, 2), new Uint8Array(jfif), jpeg.subarray(rest)], { type: 'image/jpeg' });
}

const TARGET_MIN = 800 * 1024;
const TARGET_MAX = 1000 * 1024;

// Finds the JPEG quality that gives the right file size. Returns { blob, quality },
// or null as soon as the result is no longer wanted.
async function encodeSheet(canvas, isWanted) {
    let minQ = 0.1;
    let maxQ = 1.0;
    let currentQ = 0.8;
    let bestBlob = null;
    let iterations = 0;

    while (iterations < 10) {
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', currentQ));
        if (!isWanted()) return null;
        const size = blob.size;

        bestBlob = blob; // Keep latest as fallback

        if (size >= TARGET_MIN && size <= TARGET_MAX) {
            // Found perfect size
            break;
        } else if (size < TARGET_MIN) {
            minQ = currentQ;
            currentQ = (currentQ + maxQ) / 2;
        } else {
            maxQ = currentQ;
            currentQ = (minQ + currentQ) / 2;
        }
        iterations++;
    }

    const blob = await withPrintSize(bestBlob);
    return isWanted() ? { blob, quality: currentQ } : null;
}

function showSize({ blob, quality }) {
    const summary = `${Math.round(blob.size / 1024)} KB, quality ${Math.round(quality * 100)}%`;
    if (blob.size < TARGET_MIN) setStatus(`${summary}\nBelow the 800 KB target`, true);
    else if (blob.size > TARGET_MAX) setStatus(`${summary}\nAbove the 1000 KB target`, true);
    else setStatus(summary);
}

async function optimizeAndGenerateBlob() {
    clearTimeout(debounceTimer);
    const run = ++outputVersion;
    outputDirty = true;
    if (draftTuning) {
        draftTuning = false;
        render();
    }

    const output = await encodeSheet(renderCanvas, () => run === outputVersion);
    if (!output) return; // the preview changed meanwhile, a newer run takes over
    finalJpegBlob = output.blob;
    outputDirty = false;
    showSize(output);
    if (currentMode === 'certificate') scanFinished(output);
}

// Online: same name as the PDF. Others: name of the certificate or front photo plus "-A4".
const baseName = name => name.replace(/\.[^.]+$/, '');

function outputName() {
    if (currentMode === 'online') return `${baseName(pdfName)}.jpeg`;
    return `${baseName(currentMode === 'certificate' ? certificate.name : frontName)}-A4.jpeg`;
}

function saveFile(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// Makes sure the very latest adjustments are in the file to save
async function finishOutput() {
    while (outputDirty) {
        if (renderFrame !== null) render();
        await optimizeAndGenerateBlob();
    }
}

async function saveOne() {
    downloadBtn.disabled = saveOneBtn.disabled = true;
    await finishOutput();
    downloadBtn.disabled = !isComplete();
    showBatch();
    if (finalJpegBlob) saveFile(finalJpegBlob, outputName());
}

downloadBtn.addEventListener('click', () => isBatch() ? saveAll() : saveOne());
saveOneBtn.addEventListener('click', saveOne);

refreshUI();
