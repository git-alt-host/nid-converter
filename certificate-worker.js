// Polishes scans in the background, so the page stays responsive meanwhile.
// certificate.js makes its canvases through document, which a worker doesn't have.
self.document = { createElement: () => new OffscreenCanvas(1, 1) };
importScripts(`shared.js${self.location.search}`, `certificate.js${self.location.search}`);

self.onmessage = ({ data: { id, image, findDirection } }) => {
    try {
        const scan = new OffscreenCanvas(image.width, image.height);
        scan.getContext('2d').drawImage(image, 0, 0);
        image.close();
        const page = prepareScan(scan, findDirection);
        page.original = page.original.transferToImageBitmap();
        page.whole.clean = page.whole.clean.transferToImageBitmap();
        if (page.cut) page.cut.clean = page.cut.clean.transferToImageBitmap();
        const images = [page.original, page.whole.clean, page.cut?.clean].filter(Boolean);
        self.postMessage({ id, page }, images);
    } catch (error) {
        self.postMessage({ id, error: String(error) });
    }
};
