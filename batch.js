// Loads certificates, one or many. Each is polished in the background; with more than one,
// a strip of small pages next to the sheet shows them all, and they are saved together.
//
// A scan in the list:
//   file, page       where it comes from; page is the page number in a PDF
//   turns            quarter turns made by hand, or null to find the upright direction
//   status           'waiting', 'ready' or 'failed'
//   data             the polished pages (see prepareScan). Large, so kept only for a few scans
//   state, history   its adjustments, as in takeSnapshot, and its undo steps
//   output           { blob, quality } to save, or null while it is out of date
//   version          goes up with every change, so an outdated result is not kept
const scans = [];
let openScan = null; // the one on the sheet. Its data may still be loading: then certificate is null
const isBatch = () => currentMode === 'certificate' && scans.length > 1;

const SCAN_LIMIT = 3700; // longest side worked with, a little more than A4 at 300 DPI
const saveOneBtn = document.getElementById('save-one');
const batchStrip = document.getElementById('batch');
const batchList = document.getElementById('batch-list');

// ---- Reading and polishing a file ----

async function readScan({ file, page }) {
    if (page) return drawPdfPage(file, size => SCAN_LIMIT / Math.max(size.width, size.height), page);
    const image = await createImageBitmap(file);
    const scale = Math.min(1, SCAN_LIMIT / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    return canvas;
}

let worker = null; // stays null where workers can't run, such as a page opened from disk
const workerJobs = new Map();
let jobCount = 0;

try {
    worker = new Worker(`certificate-worker.js${new URL(document.currentScript.src).search}`); // same version
    worker.onmessage = ({ data: { id, page, error } }) => {
        const job = workerJobs.get(id);
        workerJobs.delete(id);
        if (error) job.reject(new Error(error));
        else job.resolve(page);
    };
    worker.onerror = () => {
        worker = null;
        workerJobs.forEach(job => job.resolve(null));
        workerJobs.clear();
    };
} catch { /* the page does the work itself */ }

async function polish(scan, findDirection) {
    if (worker) {
        const image = await createImageBitmap(scan);
        const page = await new Promise((resolve, reject) => {
            workerJobs.set(++jobCount, { resolve, reject });
            worker.postMessage({ id: jobCount, image, findDirection }, [image]);
        });
        if (page) return page;
    }
    await new Promise(resolve => setTimeout(resolve, 30)); // let the page show its status first
    return prepareScan(scan, findDirection);
}

async function loadData(item) {
    let scan = await readScan(item);
    for (let i = 0; i < (item.turns ?? 0); i++) scan = quarterTurn(scan);
    return polish(scan, item.turns === null);
}

function freeData(item) {
    const { data } = item;
    if (!data) return;
    [data.original, data.whole.clean, data.cut?.clean].forEach(image => image?.close?.());
    item.data = null;
}

function setData(item, data) {
    item.data = data;
    item.status = 'ready';
    // A scan that lay on its side may now be upside down, and an unclear tilt may be wrong
    item.check = !data.tiltFound ? 'Check tilt' : data.turned ? 'Check direction' : '';
    item.state ??= JSON.stringify({
        values: [[{ x: 0, y: 0, polish: 1, cut: 1, crop: null, erase: [], w: 100, h: 100, r: data.level }]],
        tune: { front: newTune() }
    });
}

// ---- Adding, opening and removing scans ----

function newScan(file, name, page = null) {
    return {
        file, name, page, turns: null, status: 'waiting', data: null, state: null, history: null,
        output: null, version: 0, seen: false, check: '', picture: null, card: null
    };
}

let addRun = 0;

async function addScans(files) {
    const run = ++addRun;
    const isPdf = file => file.type === 'application/pdf';
    const usable = files.filter(file => isPdf(file) || file.type.startsWith('image/'));
    if (!usable.length) {
        alert('Please choose image or PDF files.');
        return;
    }
    setStatus(usable.length > 1 ? 'Reading the files…' : 'Polishing the scan…');

    // Every page of a PDF is a scan of its own
    const added = [];
    for (const file of usable) {
        let pages = 1;
        if (isPdf(file)) {
            try {
                const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
                pages = pdf.numPages;
                pdf.destroy();
            } catch { /* reported when the scan itself is read */ }
        }
        for (let page = 1; page <= pages; page++) {
            added.push(newScan(file, pages > 1 ? `${baseName(file.name)} p${page}.pdf` : file.name, isPdf(file) ? page : null));
        }
    }
    const adding = scans.length > 1;
    if (added.length === 1 && !adding) {
        // A single scan takes the place of the present one, but only once it is known to work
        try {
            const data = await loadData(added[0]);
            if (run !== addRun) return; // another file was chosen meanwhile
            setData(added[0], data);
        } catch (error) {
            console.error(error);
            if (run !== addRun) return;
            alert('This file could not be opened. Try a JPG, PNG or PDF.');
            refreshUI();
            return;
        }
    } else if (run !== addRun && !adding) return;

    if (!adding) dropScans();
    currentMode = 'certificate';
    added.forEach(addCard);
    scans.push(...added);
    if (!openScan) showScan(added[0]);
    else showBatch();
    work();
}

const loadCertificate = file => addScans([file]);

// Remembers the adjustments of the open scan before another one takes its place
function parkScan() {
    if (!openScan) return;
    if (certificate) {
        if (currentMode === 'certificate') recordHistory();
        openScan.state = takeSnapshot('certificate');
    }
    openScan.picture = null;
    openScan = certificate = cropping = erasedCache = null;
    straightCache.front = tunedCache.front = null;
}

// Puts a scan on the sheet. If its data has to be loaded first, its last picture shows meanwhile.
function showScan(item) {
    if (item === openScan && certificate) return;
    if (item !== openScan) parkScan();
    openScan = item;
    item.seen = true;
    if (!item.data) {
        item.picture ??= item.card.querySelector('canvas');
        if (item.output) {
            createImageBitmap(item.output.blob).then(picture => {
                if (openScan !== item || certificate) return;
                item.picture = picture;
                if (currentMode === 'certificate') render();
            });
        }
        refreshUI();
        if (item.status !== 'failed') setStatus(item.output ? 'Opening…' : 'Polishing the scan…');
        else setStatus('This file could not be opened.\nTry a JPG, PNG or PDF.', true);
        work();
        return;
    }

    const { data, output } = item;
    item.picture = null;
    certificate = { name: item.name, original: data.original, whole: data.whole, cut: data.cut };
    applySnapshot('certificate', item.state);
    certificateSettings.front.r.defaultValue = data.level; // Reset brings the page back to level
    draftTuning = false;
    const isNew = !item.history;
    item.history ??= { undo: [], redo: [], current: takeSnapshot('certificate') };
    editHistory.certificate = item.history;
    if (currentMode !== 'certificate') return;
    refreshUI();
    if (output) {
        // Nothing has changed, so there is no need to make the file again
        clearTimeout(debounceTimer);
        outputVersion++;
        outputDirty = false;
        finalJpegBlob = output.blob;
        showSize(output);
        item.output = output;
        showBatch();
    }
    if (isNew) showNote(data.notes.join(' · '));
    work();
}

// Turns the open scan a quarter to the right and polishes it afresh
function turnScan() {
    if (!certificate) return;
    const item = openScan;
    const { turns, data } = item;
    const picture = document.createElement('canvas');
    picture.width = previewCanvas.width;
    picture.height = previewCanvas.height;
    picture.getContext('2d').drawImage(previewCanvas, 0, 0);
    parkScan();
    freeData(item);
    Object.assign(item, {
        turns: ((turns ?? (data.turned ? 1 : 0)) + 1) % 4,
        status: 'waiting', state: null, history: null, output: null, version: item.version + 1, picture
    });
    showScan(item);
}

function flip(step) {
    const next = scans[scans.indexOf(openScan) + step];
    if (next) showScan(next);
}

function removeScan(item) {
    const at = scans.indexOf(item);
    if (item === openScan) parkScan();
    scans.splice(at, 1);
    item.card.remove();
    item.version++;
    freeData(item);
    if (openScan) refreshUI();
    else if (scans.length) showScan(scans[Math.min(at, scans.length - 1)]);
    else refreshUI();
}

function dropScans() {
    parkScan();
    scans.forEach(item => {
        item.card.remove();
        item.version++;
        freeData(item);
    });
    scans.length = 0;
}

// For the Clear button. Returns false if the user changed their mind.
function clearScans() {
    if (scans.length > 1 && !confirm(`Remove all ${scans.length} certificates from the list?`)) return false;
    addRun++;
    dropScans();
    return true;
}

// ---- Working through the list ----

// The open scan was adjusted, so its file has to be made again
function scanChanged() {
    if (!certificate) return;
    openScan.output = null;
    openScan.version++;
}

// The file of the open scan is up to date
function scanFinished(output) {
    openScan.output = output;
    drawCard(openScan, renderCanvas);
    showBatch();
}

// Draws a scan that isn't on the sheet, by lending its data to the usual drawing code for a moment
function drawAside(item, canvas) {
    const kept = {
        certificate, currentMode, draftTuning, erasedCache, front: certificateSettings.front, tune: tuning.certificate,
        layout: layout.front, straight: straightCache.front, tuned: tunedCache.front
    };
    const { values, tune } = JSON.parse(item === openScan && certificate ? takeSnapshot('certificate') : item.state);
    try {
        certificate = item.data;
        currentMode = 'certificate';
        draftTuning = false;
        certificateSettings.front = Object.fromEntries(Object.entries(values[0][0]).map(([key, value]) => [key, { value }]));
        tuning.certificate = tune;
        erasedCache = straightCache.front = tunedCache.front = null;
        canvas.width = A4_WIDTH;
        canvas.height = A4_HEIGHT;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, A4_WIDTH, A4_HEIGHT);
        drawCertificate(ctx);
    } finally {
        ({ certificate, currentMode, draftTuning, erasedCache } = kept);
        certificateSettings.front = kept.front;
        tuning.certificate = kept.tune;
        layout.front = kept.layout;
        straightCache.front = kept.straight;
        tunedCache.front = kept.tuned;
    }
}

// The scan on the sheet makes its own file, see requestUpdate
const isOnSheet = item => item === openScan && !!certificate && currentMode === 'certificate';

// What to do next: { item, save }. The open scan comes first, then every scan without a
// file to save, then the one after the open scan, so that flipping on is quick.
function nextJob() {
    if (openScan && !certificate && openScan.status !== 'failed') return { item: openScan, save: false };
    const item = scans.find(s => s.status !== 'failed' && !s.output && !isOnSheet(s));
    if (item) return { item, save: true };
    const next = scans[scans.indexOf(openScan) + 1];
    return next && !next.data && next.status !== 'failed' ? { item: next, save: false } : null;
}

const sideCanvas = document.createElement('canvas');
let working = false;

async function work() {
    if (working) return;
    working = true;
    try {
        for (let job = nextJob(); job; job = nextJob()) await doJob(job);
    } finally {
        working = false;
    }
}

async function doJob({ item, save }) {
    const { version } = item;
    const isCurrent = () => item.version === version && scans.includes(item);
    try {
        if (!item.data) {
            const data = await loadData(item);
            if (!isCurrent()) return freeData({ data });
            setData(item, data);
        }
        if (item === openScan && !certificate) showScan(item);
        else if (save && !isOnSheet(item)) {
            drawAside(item, sideCanvas);
            drawCard(item, sideCanvas);
            const output = await encodeSheet(sideCanvas, isCurrent);
            if (output) item.output = output;
        }
    } catch (error) {
        console.error(error);
        if (!isCurrent()) return;
        item.status = 'failed';
        if (item === openScan && currentMode === 'certificate') setStatus('This file could not be opened.\nTry a JPG, PNG or PDF.', true);
    }
    // Keep only the pages around the open one
    const at = scans.indexOf(openScan);
    scans.forEach((s, i) => { if (Math.abs(i - at) > 1 && (s.output || s.status === 'failed')) freeData(s); });
    showBatch();
}

// ---- The strip of small pages ----

function addCard(item) {
    const card = document.createElement('div');
    card.className = 'batch-item';
    card.innerHTML = `
        <button class="batch-page"><canvas width="1" height="1"></canvas><span></span></button>
        <button class="batch-remove" aria-label="Remove from the list" title="Remove from the list">×</button>
        <small></small>`;
    const [open, remove] = card.querySelectorAll('button');
    open.title = item.name;
    open.setAttribute('aria-label', item.name);
    open.addEventListener('click', () => showScan(item));
    remove.addEventListener('click', () => removeScan(item));
    item.card = card;
    batchList.append(card);
}

function drawCard(item, sheet) {
    const canvas = item.card.querySelector('canvas');
    canvas.width = 180;
    canvas.height = Math.round(180 * A4_HEIGHT / A4_WIDTH);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sheet, 0, 0, canvas.width, canvas.height);
}

let shownCard = null;

// Brings the strip and the save buttons in line with the list
function showBatch() {
    const batch = isBatch();
    batchStrip.hidden = saveOneBtn.hidden = !batch;
    document.querySelector('.text-btn[data-pick="certificate"]').innerText = batch ? 'Add scans' : 'Replace scan';
    document.getElementById('clear-btn').innerText = batch ? 'Clear all' : 'Clear';
    downloadBtn.innerText = 'Save A4 image';
    if (!batch) {
        shownCard = null;
        return;
    }

    scans.forEach(item => {
        const [, state] = item.card.querySelector('.batch-page').children;
        const { classList } = item.card;
        const failed = item.status === 'failed';
        const unsure = !!item.check && !item.seen;
        classList.toggle('open', item === openScan);
        classList.toggle('warn', failed || unsure);
        state.innerText = failed ? 'Can’t open' : item.status === 'waiting' ? '…' : '';
        item.card.querySelector('small').innerText =
            failed ? 'Not saved' : unsure ? item.check : item.seen ? '✓ Checked' : 'New';
    });
    const at = scans.indexOf(openScan);
    document.getElementById('batch-count').innerText = `${at + 1} of ${scans.length}`;
    document.getElementById('batch-prev').disabled = at === 0;
    document.getElementById('batch-next').disabled = at === scans.length - 1;
    if (openScan.card !== shownCard) {
        shownCard = openScan.card;
        // Scrolls the strip only, never the whole page
        const { offsetTop, offsetLeft, offsetWidth, offsetHeight } = shownCard;
        batchList.scrollTo({
            top: offsetTop - (batchList.clientHeight - offsetHeight) / 2,
            left: offsetLeft - (batchList.clientWidth - offsetWidth) / 2,
            behavior: 'smooth'
        });
    }

    const good = scans.filter(s => s.status !== 'failed');
    const left = good.filter(s => !s.output && !isOnSheet(s)).length;
    downloadBtn.innerText = left ? `Polishing ${good.length - left + 1} of ${good.length}…` : `Save all ${good.length} (ZIP)`;
    downloadBtn.disabled = left > 0 || !good.length || !!cropping;
    saveOneBtn.disabled = !certificate || !!cropping;
}

document.getElementById('batch-prev').addEventListener('click', () => flip(-1));
document.getElementById('batch-next').addEventListener('click', () => flip(1));

window.addEventListener('keydown', (e) => {
    if (!isBatch() || (e.key !== 'PageDown' && e.key !== 'PageUp')) return;
    e.preventDefault();
    flip(e.key === 'PageDown' ? 1 : -1);
});

// ---- Saving all of them ----

async function saveAll() {
    downloadBtn.disabled = saveOneBtn.disabled = true;
    if (certificate) await finishOutput();
    const names = new Set();
    const files = scans.filter(s => s.output).map(({ name, output }) => {
        // Two scans may have the same name
        let unique = `${baseName(name)}-A4.jpeg`;
        for (let n = 2; names.has(unique.toLowerCase()); n++) unique = `${baseName(name)}-A4 (${n}).jpeg`;
        names.add(unique.toLowerCase());
        return { name: unique, blob: output.blob };
    });
    if (files.length) saveFile(await makeZip(files), `Certificates (${files.length}).zip`);
    showBatch();
    const failed = scans.length - files.length;
    showNote(`Saved ${files.length} certificates${failed ? `, ${failed} left out` : ''}`);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1;
    return n;
});

function crc32(bytes) {
    let crc = ~0;
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    return ~crc >>> 0;
}

// Packs files without compressing them, which JPEGs wouldn't gain from
async function makeZip(files) {
    const now = new Date();
    const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
    const date = now.getFullYear() - 1980 << 9 | now.getMonth() + 1 << 5 | now.getDate();
    // Numbers as [bytes, value] pairs, in the order the ZIP format lists them
    const record = (...fields) => {
        const view = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)));
        let at = 0;
        fields.forEach(([size, value]) => {
            if (size === 4) view.setUint32(at, value, true);
            else view.setUint16(at, value, true);
            at += size;
        });
        return view.buffer;
    };

    const parts = [], index = [];
    let offset = 0, indexSize = 0;
    for (const { name, blob } of files) {
        const title = new TextEncoder().encode(name);
        const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
        // Version, UTF-8 names, not compressed, time, date, checksum, both sizes, name length
        const about = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc], [4, blob.size], [4, blob.size], [2, title.length], [2, 0]];
        const head = record([4, 0x04034B50], ...about);
        parts.push(head, title, blob);
        const entry = record([4, 0x02014B50], [2, 20], ...about, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]);
        index.push(entry, title);
        offset += head.byteLength + title.length + blob.size;
        indexSize += entry.byteLength + title.length;
    }
    const end = record([4, 0x06054B50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, indexSize], [4, offset], [2, 0]);
    return new Blob([...parts, ...index, end], { type: 'application/zip' });
}
