// Used by the page itself and by the background worker that polishes certificates

const A4_WIDTH = 2480; // A4 at 300 DPI
const A4_HEIGHT = 3508;

// A copy of part of an image, turned around its middle on white
function turnImage(source, crop, degrees, scale) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(crop.w * scale));
    canvas.height = Math.max(1, Math.round(crop.h * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(degrees * Math.PI / 180);
    ctx.scale(scale, scale);
    ctx.drawImage(source, -(crop.x + crop.w / 2), -(crop.y + crop.h / 2));
    return canvas;
}

const MAX_TILT = 10;

// Finds how far a card is tilted, in degrees, or null when its lines give no clear answer.
// Borders, text rows and barcodes are straight: seen along the right angle their edges pile
// up into a few sharp peaks, while at any other angle they smear out.
function detectTilt(source, crop) {
    const scale = Math.min(1, 800 / Math.max(crop.w, crop.h));
    const canvas = document.createElement('canvas');
    const w = canvas.width = Math.max(1, Math.round(crop.w * scale));
    const h = canvas.height = Math.max(1, Math.round(crop.h * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const gray = new Float32Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
        gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }

    // Collect edges that run nearly level (rows) or nearly upright (columns).
    // The rim is skipped, since the photo's own edge is always level.
    const rows = [], columns = [];
    const rim = Math.max(2, Math.round(Math.min(w, h) * 0.01));
    for (let y = rim; y < h - rim; y++) {
        for (let x = rim; x < w - rim; x++) {
            const i = y * w + x;
            const dx = Math.abs(gray[i + 1] - gray[i - 1]);
            const dy = Math.abs(gray[i + w] - gray[i - w]);
            if (dy > 24 && dx < dy * 0.35) rows.push(x - w / 2, y - h / 2, Math.min(dy, 120));
            else if (dx > 24 && dy < dx * 0.35) columns.push(y - h / 2, x - w / 2, Math.min(dx, 120));
        }
    }

    const reach = Math.ceil(Math.hypot(w, h) / 2) + 2;
    const bins = new Float32Array(reach * 2 + 1);
    // How sharply edges pile up when viewed along an angle
    const sharpness = (edges, degrees, direction) => {
        const sin = Math.sin(degrees * Math.PI / 180) * direction;
        const cos = Math.cos(degrees * Math.PI / 180);
        bins.fill(0);
        for (let k = 0; k < edges.length; k += 3) {
            const at = edges[k + 1] * cos - edges[k] * sin + reach;
            const bin = Math.floor(at);
            const part = at - bin;
            bins[bin] += edges[k + 2] * (1 - part);
            bins[bin + 1] += edges[k + 2] * part;
        }
        // Smoothing keeps exact pixel rows (0 degrees) from having an unfair advantage
        let sum = 0;
        for (let b = 1; b < bins.length - 1; b++) {
            const v = (bins[b - 1] + 2 * bins[b] + bins[b + 1]) / 4;
            sum += v * v;
        }
        return sum;
    };
    const score = degrees => sharpness(rows, degrees, 1) + sharpness(columns, degrees, -1);

    if (rows.length + columns.length < 3 * 400) return null; // almost nothing to go by
    const coarse = [];
    for (let a = -MAX_TILT - 2; a <= MAX_TILT + 2; a += 0.5) coarse.push({ a, value: score(a) });
    let best = coarse.reduce((m, c) => c.value > m.value ? c : m);
    const typical = coarse.map(c => c.value).sort((a, b) => a - b)[coarse.length >> 1];
    const center = best.a;
    for (let a = center - 0.5; a <= center + 0.5; a += 0.05) {
        const value = score(a);
        if (value > best.value) best = { a, value };
    }
    // Clear cards score 1.3 to 5 here; noise and patterns stay near 1.1
    const clear = best.value > typical * 1.25;
    return clear && Math.abs(best.a) <= MAX_TILT ? best.a : null;
}
